//! Fit a full-window capture to the picture a vision model is actually shown.
//!
//! Vision APIs downscale a picture whose long side passes their limit before the model sees it,
//! and do not say so. The model then reads coordinates off the smaller picture while the driver
//! maps them as pixels of the one it sent: every point lands short of the spot meant, by more the
//! further right or down it is. So the helper sends a picture that is already inside the limit,
//! and says how big it is; the driver maps points with the same ratio (`windows/shot-scale.ts`).
//!
//! Pure arithmetic on BGRA bytes, no Win32: unit-tested on any host.

/// The picture's size for a `w`×`h` window with its long side held to `max` (0 or above it:
/// unchanged). The rounding is the driver's `shotSize`, so both sides agree on the ratio.
pub fn fit(w: i32, h: i32, max: u32) -> (i32, i32) {
    let long = w.max(h);
    if max == 0 || long <= 0 || i64::from(long) <= i64::from(max) {
        return (w, h);
    }
    let k = f64::from(max) / f64::from(long);
    (((f64::from(w) * k).round() as i32).max(1), ((f64::from(h) * k).round() as i32).max(1))
}

/// For each destination index, the source indices it covers and their weights (summing to 1).
fn spans(src: i32, dst: i32) -> Vec<Vec<(usize, f32)>> {
    let step = f64::from(src) / f64::from(dst);
    (0..dst)
        .map(|d| {
            let start = f64::from(d) * step;
            let end = (f64::from(d + 1) * step).min(f64::from(src));
            let mut out = Vec::new();
            let mut s = start.floor() as i32;
            while f64::from(s) < end {
                let covered = end.min(f64::from(s + 1)) - start.max(f64::from(s));
                if covered > 0.0 {
                    out.push((s as usize, (covered / (end - start)) as f32));
                }
                s += 1;
            }
            out
        })
        .collect()
}

/// Area-average downscale of top-down BGRA `sw`×`sh` to `dw`×`dh` (each no larger than the
/// source): every output pixel is the coverage-weighted mean of the source pixels under it, so
/// thin strokes of text fade rather than vanish the way they would with nearest-neighbour.
pub fn downscale(src: &[u8], sw: i32, sh: i32, dw: i32, dh: i32) -> Vec<u8> {
    let stride = sw as usize * 4;
    debug_assert!(src.len() >= stride * sh as usize && dw <= sw && dh <= sh && dw > 0 && dh > 0);
    let (cols, rows) = (spans(sw, dw), spans(sh, dh));
    let mut out = Vec::with_capacity(dw as usize * dh as usize * 4);
    let mut line = vec![0f32; stride];
    for row in &rows {
        line.iter_mut().for_each(|v| *v = 0.0);
        for &(sy, wy) in row {
            for (acc, &p) in line.iter_mut().zip(&src[sy * stride..(sy + 1) * stride]) {
                *acc += f32::from(p) * wy;
            }
        }
        for col in &cols {
            let mut px = [0f32; 4];
            for &(sx, wx) in col {
                for (c, v) in px.iter_mut().enumerate() {
                    *v += line[sx * 4 + c] * wx;
                }
            }
            out.extend(px.iter().map(|v| v.round().clamp(0.0, 255.0) as u8));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fit_keeps_small_windows_and_holds_the_long_side() {
        assert_eq!(fit(1200, 800, 1568), (1200, 800));
        assert_eq!(fit(1568, 900, 1568), (1568, 900));
        assert_eq!(fit(1920, 1080, 1568), (1568, 882));
        assert_eq!(fit(2560, 1440, 1568), (1568, 882));
        assert_eq!(fit(1080, 1920, 1568), (882, 1568));
        assert_eq!(fit(3000, 1, 1568), (1568, 1));
        assert_eq!(fit(1920, 1080, 0), (1920, 1080));
    }

    #[test]
    fn halving_averages_each_two_by_two_block() {
        // 4×2 source: left block all 0/100/200/255, right block a 2×2 of 0 and 255.
        let p = |b: u8, g: u8, r: u8| [b, g, r, 255];
        let src: Vec<u8> = [
            p(0, 100, 200), p(0, 100, 200), p(0, 0, 0), p(255, 255, 255),
            p(0, 100, 200), p(0, 100, 200), p(255, 255, 255), p(0, 0, 0),
        ].concat();
        let out = downscale(&src, 4, 2, 2, 1);
        assert_eq!(out, vec![0, 100, 200, 255, 128, 128, 128, 255]);
    }

    #[test]
    fn a_fractional_ratio_weighs_partly_covered_pixels() {
        // 3 → 2 columns: the middle source pixel is split evenly between both outputs.
        let src: Vec<u8> = [[0u8, 0, 0, 0], [90, 90, 90, 90], [180, 180, 180, 180]].concat();
        let out = downscale(&src, 3, 1, 2, 1);
        assert_eq!(out, vec![30, 30, 30, 30, 150, 150, 150, 150]);
    }

    #[test]
    fn a_full_window_keeps_its_far_edge() {
        // The rightmost column of a 1920-wide capture must still reach the picture's last column.
        let (sw, sh) = (1920, 2);
        let mut src = vec![0u8; sw as usize * sh as usize * 4];
        for y in 0..sh as usize {
            let i = (y * sw as usize + sw as usize - 1) * 4;
            src[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
        }
        let (dw, dh) = fit(sw, sh, 1568);
        let out = downscale(&src, sw, sh, dw, dh);
        assert_eq!(out.len(), dw as usize * dh as usize * 4);
        let last = &out[(dw as usize - 1) * 4..dw as usize * 4];
        assert!(last[0] > 200, "far-right column kept: {last:?}");
    }
}
