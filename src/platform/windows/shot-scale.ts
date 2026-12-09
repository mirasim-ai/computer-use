/**
 * The size of the picture a full window screenshot is sent as, and the ratio that maps a point
 * read off it back to physical pixels.
 *
 * Vision APIs shrink a picture whose long side or area passes their limit before the model sees
 * it, and say nothing (Claude: 1568 px on the long side up to Opus/Sonnet 4.6, 2576 px / 3.75 MP
 * from Opus 4.7 and Sonnet 5; other providers less). Sent at native size, a large window (a
 * maximized one on a 2560- or 2880-wide panel) reached the model smaller than it was, the model's
 * x/y were pixels of THAT picture, and the driver mapped them 1:1: every real click and move landed
 * short of its spot, by more the further right or down it was. So the helper sends the picture
 * already inside the limit (uia/src/shrink.rs, the same rounding), and every coordinate the model
 * reads or gives — screenshot points, region crops, the listed elements' rects — is a pixel of
 * that picture. The macOS driver holds its screenshots to the same long side.
 */

/** Same as the macOS driver's (`macos/ax-shapes.ts`). */
export const SHOT_MAX_LONG_SIDE = 1568;

/** The picture for a `w`×`h` window: unchanged within the limit, else the long side held to it. */
export function shotSize(w: number, h: number, max = SHOT_MAX_LONG_SIDE): { width: number; height: number } {
  const long = Math.max(w, h);
  if (!(long > max)) return { width: w, height: h };
  const k = max / long;
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

/** Physical pixels per picture pixel, per axis, for a window of this size (1 within the limit). */
export function shotScale(frame: { w: number; h: number }): { x: number; y: number } {
  const { width, height } = shotSize(frame.w, frame.h);
  return { x: width > 0 ? frame.w / width : 1, y: height > 0 ? frame.h / height : 1 };
}

export const NATIVE_SCALE: Readonly<{ x: number; y: number }> = Object.freeze({ x: 1, y: 1 });
