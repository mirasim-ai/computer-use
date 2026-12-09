/**
 * Unit tests for loopback CDP detection (`isLoopbackCdpUrl`) and armed file-chooser
 * completion / error propagation (`FileChooserArming`).
 */

import { isLoopbackCdpUrl } from "../src/platform/browser/cdp-connection.ts";
import {
  applyChooserOutcome,
  FileChooserArming,
  type FileChooserLike,
  type FileChooserPageLike,
} from "../src/platform/browser/file-chooser.ts";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakePage implements FileChooserPageLike {
  private listeners: Array<(fc: FileChooserLike) => void> = [];
  closed = false;
  evaluateDelayMs = 0;

  once(event: "filechooser", listener: (fc: FileChooserLike) => void): void {
    if (event === "filechooser") this.listeners.push(listener);
  }

  off(event: "filechooser", listener: (fc: FileChooserLike) => void): void {
    if (event === "filechooser") this.listeners = this.listeners.filter((l) => l !== listener);
  }

  isClosed(): boolean {
    return this.closed;
  }

  async evaluate(_expression: string): Promise<unknown> {
    if (this.evaluateDelayMs > 0) await sleep(this.evaluateDelayMs);
    return 0;
  }

  listenerCount(): number {
    return this.listeners.length;
  }

  emitFileChooser(fc: FileChooserLike): void {
    const current = this.listeners.splice(0);
    for (const l of current) l(fc);
  }
}

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => { unhandled.push(reason); });

async function main() {
  // ── Loopback CDP URL detection ────────────────────────────────────────────
  for (const url of [
    "http://127.0.0.1:9222",
    "http://127.0.0.1:54321/abc-uuid",
    "http://localhost:9222",
    "http://LOCALHOST:9222/x",
    "http://[::1]:9222",
    "ws://127.0.0.2:9222/devtools/browser/1",
  ]) {
    check(`isLoopbackCdpUrl accepts ${url}`, isLoopbackCdpUrl(url) === true);
  }
  for (const url of [
    "http://192.168.1.10:9222",
    "https://browser.example.com:9222",
    "http://localhost.example.com:9222",
    "not-a-url",
    "",
  ]) {
    check(`isLoopbackCdpUrl rejects ${url || "(empty)"}`, isLoopbackCdpUrl(url) === false);
  }

  // ── Sync fire during action: success reported once on action result ───────
  {
    const late: string[] = [];
    const arming = new FileChooserArming((n) => late.push(n), { graceMs: 60, arrivalCapMs: 250 });
    const page = new FakePage();
    let received: string[] = [];
    arming.arm(page, ["/tmp/large.bin"]);
    const entry = arming.beginAction(page);
    page.emitFileChooser({
      async setFiles(files) { received = files; },
    });
    const outcome = await arming.finishAction(entry, { allowGrace: true });
    await sleep(20);
    check("sync chooser resolves with ok=true", outcome?.ok === true && outcome.count === 1, JSON.stringify(outcome));
    check("...passes the armed paths", received.length === 1 && received[0] === "/tmp/large.bin");
    check("...does not duplicate into late note", late.length === 0, JSON.stringify(late));
    const applied = applyChooserOutcome({ ok: true }, outcome!);
    check("...keeps action ok=true with confirmation note",
      applied.ok === true && /set 1 file via the file chooser/.test(applied.note ?? ""), JSON.stringify(applied));
  }

  // ── Async fire during grace window + setFiles failure -> action ok=false ──
  {
    const late: string[] = [];
    const arming = new FileChooserArming((n) => late.push(n), { graceMs: 120, arrivalCapMs: 400 });
    const page = new FakePage();
    arming.arm(page, ["/tmp/huge.bin"]);
    const entry = arming.beginAction(page);
    setTimeout(() => {
      page.emitFileChooser({
        async setFiles() { throw new Error("native message exceeds 1048576-byte limit\nstack line"); },
      });
    }, 25);
    const outcome = await arming.finishAction(entry, { allowGrace: true });
    await sleep(20);
    check("async failing chooser is caught by finishAction", outcome?.ok === false && /exceeds 1048576/.test(outcome.why ?? ""),
      JSON.stringify(outcome));
    const applied = applyChooserOutcome({ ok: true }, outcome!);
    check("...flips action result to ok=false with exact reason",
      applied.ok === false && /file chooser opened.*failed \(native message exceeds 1048576/.test(applied.note ?? ""),
      JSON.stringify(applied));
    check("...does not duplicate into late note", late.length === 0, JSON.stringify(late));
  }

  // ── Slow CDP round trip past graceMs: barrier keeps waiting until arrival ─
  {
    const late: string[] = [];
    const arming = new FileChooserArming((n) => late.push(n), { graceMs: 30, arrivalCapMs: 500 });
    const page = new FakePage();
    page.evaluateDelayMs = 120;
    arming.arm(page, ["/tmp/slow.bin"]);
    const entry = arming.beginAction(page);
    setTimeout(() => {
      page.emitFileChooser({
        async setFiles() { throw new Error("DOM.setFileInputFiles refused"); },
      });
    }, 80);
    const outcome = await arming.finishAction(entry, { allowGrace: true });
    check("slow bridge arrival caught via evaluate barrier",
      outcome?.ok === false && /DOM\.setFileInputFiles refused/.test(outcome.why ?? ""), JSON.stringify(outcome));
  }

  // ── Non-chooser click keeps arming intact for the following click ─────────
  {
    const late: string[] = [];
    const arming = new FileChooserArming((n) => late.push(n), { graceMs: 30, arrivalCapMs: 200 });
    const page = new FakePage();
    arming.arm(page, ["/tmp/a.bin", "/tmp/b.bin"]);
    const first = arming.beginAction(page);
    const firstOutcome = await arming.finishAction(first, { allowGrace: true });
    check("click opening no chooser returns null", firstOutcome === null);
    check("...and keeps listener armed for the next click", page.listenerCount() === 1);

    const second = arming.beginAction(page);
    page.emitFileChooser({ async setFiles() {} });
    const secondOutcome = await arming.finishAction(second, { allowGrace: true });
    check("following click receives the armed chooser", secondOutcome?.ok === true && secondOutcome.count === 2,
      JSON.stringify(secondOutcome));
  }

  // ── Late chooser (after action returned) surfaces failure via late note ───
  {
    const late: string[] = [];
    const arming = new FileChooserArming((n) => late.push(n), { graceMs: 20, arrivalCapMs: 100 });
    const page = new FakePage();
    arming.arm(page, ["/tmp/late.bin"]);
    const entry = arming.beginAction(page);
    const outcome = await arming.finishAction(entry, { allowGrace: true });
    check("action finishes when chooser did not open in time", outcome === null);
    page.emitFileChooser({
      async setFiles() { throw new Error("permission denied"); },
    });
    await sleep(20);
    check("late chooser failure surfaces via onLateOutcome once",
      late.length === 1 && /opened after the last action.*failed \(permission denied\)/.test(late[0]!),
      JSON.stringify(late));
  }

  // ── Aborted action (dispatch threw) still reports fired chooser once ──────
  {
    const late: string[] = [];
    const arming = new FileChooserArming((n) => late.push(n), { graceMs: 20, arrivalCapMs: 100 });
    const page = new FakePage();
    arming.arm(page, ["/tmp/aborted.bin"]);
    const entry = arming.beginAction(page);
    page.emitFileChooser({
      async setFiles() { throw new Error("aborted click failure"); },
    });
    await sleep(10);
    arming.abortAction(entry);
    await sleep(20);
    check("aborted action reports already-fired chooser once",
      late.length === 1 && /aborted click failure/.test(late[0]!), JSON.stringify(late));
  }

  // ── Re-arming on another page detaches the previous page's listener ───────
  {
    const arming = new FileChooserArming(() => {});
    const pageA = new FakePage();
    const pageB = new FakePage();
    arming.arm(pageA, ["/tmp/a.bin"]);
    check("arming registers listener on pageA", pageA.listenerCount() === 1);
    arming.arm(pageB, ["/tmp/b.bin"]);
    check("re-arming on pageB detaches listener from pageA", pageA.listenerCount() === 0 && pageB.listenerCount() === 1);
    arming.clear();
    check("clear detaches listener from pageB", pageB.listenerCount() === 0);
  }

  await sleep(30);
  check("no unhandled promise rejections occurred", unhandled.length === 0, JSON.stringify(unhandled));

  console.log(failures === 0 ? "\nFILE CHOOSER OK" : `\nFILE CHOOSER FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
