/** Hermetic coverage of the Windows screenshot's size and the points read off it — no helper
 * process, no desktop. A canned transport answers the helper's protocol and records what each
 * real-input op was sent.
 *
 * A window larger than the vision limit was sent at native size, the vision API shrank it before
 * the model saw it, and the model's x/y — pixels of the SMALLER picture — were used 1:1, so every
 * real click landed short of its spot, the more so the further right it was. The picture is now
 * held to SHOT_MAX_LONG_SIDE by the helper and every coordinate the model reads or gives is a
 * pixel of it; this suite pins the mapping both ways.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WindowsDriver } from "../src/platform/windows/driver.ts";
import { SHOT_MAX_LONG_SIDE, shotScale, shotSize } from "../src/platform/windows/shot-scale.ts";
import { UiaRequestError, type UiaTransport } from "../src/platform/windows/uia-client.ts";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

type Rect = { x: number; y: number; w: number; h: number };
interface Stub { transport: UiaTransport; sent: Array<{ op: string; params: Record<string, any> }>; frame: Rect; oldHelper: boolean }

/** One window of `frame` (physical screen pixels) with a button near its bottom-right corner. */
function stub(frame: Rect, oldHelper = false): Stub {
  const s: Stub = {
    sent: [], frame, oldHelper,
    transport: {
      async request(op, params = {}) {
        s.sent.push({ op, params });
        const f = s.frame;
        switch (op) {
          case "windows":
            return { windows: [{ hwnd: 5, pid: 1005, process: "notepad", title: "Notes", class: "Notepad", rect: { ...f }, minimized: false, foreground: true }] };
          case "tree":
            return { title: "Notes", frame: { ...f }, dialogs: [], partial: null, elements: [
              { key: "k1", type: "Button", name: "Save", rect: { x: f.x + f.w - 120, y: f.y + f.h - 60, w: 100, h: 40 }, actions: ["invoke"], offscreen: false },
            ] };
          case "shot": {
            // What the helper answers: the frame's physical size, and — from a helper that knows
            // `maxLongSide` — the picture's (uia/src/shrink.rs rounds as shotSize does).
            const max = Number(params.maxLongSide ?? 0);
            const pic = max > 0 ? shotSize(f.w, f.h, max) : { width: f.w, height: f.h };
            return { png: "iVBORw0KGgo=", x: f.x, y: f.y, width: f.w, height: f.h,
              ...(s.oldHelper ? {} : { pixelWidth: pic.width, pixelHeight: pic.height }), method: "printwindow" };
          }
          case "shotscoped": {
            const r = params.region as { x: number; y: number; width: number; height: number };
            const region = { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.x + r.width) - Math.floor(r.x), height: Math.ceil(r.y + r.height) - Math.floor(r.y) };
            return { png: "iVBORw0KGgo=", x: f.x, y: f.y, width: f.w, height: f.h, region, pixelWidth: region.width, pixelHeight: region.height, trimmed: false, method: "printwindow" };
          }
          case "humanidle": return { seconds: 60, listening: true };
          case "foreground": return { hwnd: 5, pid: 1005, process: "notepad", title: "Notes" };
          case "activate": return { foreground: true, method: "already", restored: false };
          case "click": case "move": case "drag": return {};
          default: throw new UiaRequestError("unknown_op", `unknown op '${op}'`);
        }
      },
      async close() {},
    },
  };
  return s;
}

const consent = { available: () => true, ask: async () => ({ allowed: true, persist: "session" as const }), onRevoke: () => {} };

async function bound(s: Stub): Promise<WindowsDriver> {
  const drv = new WindowsDriver({ interaction: "desktop", transport: s.transport, consent,
    env: { COMPUTER_USE_WINDOWS_APPROVALS: join(mkdtempSync(join(tmpdir(), "computer-use-win-shot-")), "approvals.json") } });
  const r = await drv.focusTarget("5");
  if (!r.ok) throw new Error(`bind failed: ${r.note}`);
  return drv;
}

const last = (s: Stub, op: string) => [...s.sent].reverse().find((c) => c.op === op)?.params;

async function main() {
  // ── The size rule, the same on both sides of the wire ────────────────────────────────────
  check("a window within the limit keeps its size", JSON.stringify(shotSize(1200, 800)) === '{"width":1200,"height":800}');
  check("a maximized 1920×1040 window is sent 1568 wide, its height kept in proportion",
    JSON.stringify(shotSize(1920, 1040)) === '{"width":1568,"height":849}', JSON.stringify(shotSize(1920, 1040)));
  check("a portrait window is held by its height", JSON.stringify(shotSize(1080, 1920)) === '{"width":882,"height":1568}');
  check("the limit is the macOS driver's", SHOT_MAX_LONG_SIDE === 1568);

  // ── A point at the far right of a big window lands at the far right ──────────────────────
  {
    const s = stub({ x: 0, y: 0, w: 1920, h: 1040 });
    const drv = await bound(s);
    await drv.screenshot();
    check("the screenshot asks the helper for the vision limit", last(s, "shot")?.maxLongSide === SHOT_MAX_LONG_SIDE, JSON.stringify(last(s, "shot")));
    // The model sees a 1568×849 picture; the Save button's centre there is about (1470, 800).
    const k = shotScale({ w: 1920, h: 1040 });
    const r = await drv.perform("click", { x: 1470, y: 800 });
    const p = last(s, "click")!;
    check("a click read off the picture is scaled back to physical pixels", r.ok && p.x === Math.round(1470 * k.x) && p.y === Math.round(800 * k.y), JSON.stringify(p));
    check("...which puts it on the button near the right edge, not 350 px short of it",
      p.x >= 1920 - 120 && p.x <= 1920 - 20 && p.y >= 1040 - 60 && p.y <= 1040 - 20, `${p.x},${p.y}`);
    await drv.perform("click", { x: 1567, y: 848 });
    const edge = last(s, "click")!;
    check("the picture's last pixel reaches the window's last pixel", edge.x >= 1918 && edge.x <= 1920 && edge.y >= 1038 && edge.y <= 1040, JSON.stringify(edge));

    await drv.perform("hover", { x: 784, y: 424 });
    const m = last(s, "move")!;
    check("hover maps the same way", m.x === 960 && m.y === Math.round(424 * k.y), JSON.stringify(m));
    await drv.perform("drag", { x: 100, y: 100, toX: 1500, toY: 700 });
    const d = last(s, "drag")!;
    check("both ends of a drag map the same way", d.x === Math.round(100 * k.x) && d.toX === Math.round(1500 * k.x) && d.toY === Math.round(700 * k.y), JSON.stringify(d));

    const data = await drv.readElements();
    const save = data.elements.find((e) => e.name === "Save")!;
    check("listed rects are in the picture's pixels too, so a rect read off the listing clicks where it says",
      save.rect.x === Math.round((1920 - 120) / k.x) && save.rect.w === Math.round(100 / k.x) && save.rect.y === Math.round((1040 - 60) / k.y), JSON.stringify(save.rect));

    const scoped = await drv.screenshotScoped({ region: { x: 1400, y: 760, width: 100, height: 50 } });
    const asked = last(s, "shotscoped")!.region;
    check("a region in full-screenshot pixels is cropped at the physical spot", Math.abs(asked.x - 1400 * k.x) < 1e-6 && Math.abs(asked.width - 100 * k.x) < 1e-6, JSON.stringify(asked));
    const map = scoped.capture?.toFullScreenshot as { origin: { x: number; y: number }; scale: { x: number; y: number } } | null | undefined;
    check("...and the crop maps back onto the full screenshot", !!map && Math.abs(map.origin.x - Math.floor(1400 * k.x) / k.x) < 1e-6
      && Math.abs(map.scale.x - 1 / k.x) < 1e-9, JSON.stringify(map));
  }

  // ── A window off the screen's origin: the origin is added in physical pixels ─────────────
  {
    const s = stub({ x: 1920, y: 100, w: 2560, h: 1400 });
    const drv = await bound(s);
    await drv.screenshot();
    await drv.perform("click", { x: 1568 / 2, y: 100 });
    const p = last(s, "click")!;
    check("a window on a second screen maps from its own origin", p.x === 1920 + 1280 && p.y === 100 + Math.round(100 * 2560 / 1568), JSON.stringify(p));
  }

  // ── Within the limit nothing changes ─────────────────────────────────────────────────────
  {
    const s = stub({ x: 40, y: 30, w: 1200, h: 800 });
    const drv = await bound(s);
    await drv.screenshot();
    await drv.perform("click", { x: 1100, y: 700 });
    const p = last(s, "click")!;
    check("a window within the limit maps 1:1, as before", p.x === 1140 && p.y === 730, JSON.stringify(p));
  }

  // ── A helper from before maxLongSide sends native pictures: keep its points 1:1 ──────────
  {
    const s = stub({ x: 0, y: 0, w: 1920, h: 1040 }, true);
    const drv = await bound(s);
    await drv.screenshot();
    await drv.perform("click", { x: 1800, y: 1000 });
    const p = last(s, "click")!;
    check("an older helper's native picture keeps 1:1 points", p.x === 1800 && p.y === 1000, JSON.stringify(p));
  }

  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

void main();
