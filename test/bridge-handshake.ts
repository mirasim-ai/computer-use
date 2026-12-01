/**
 * A line whose handshake never finishes is closed, so the extension dials again —
 * `node scripts/test.mjs bridge-handshake`.
 *
 * The extension opens its line with `extension.connected` and ends the handshake with
 * `extension.initialized` (relay.js `didInitialize`); until the second arrives the bridge reports
 * the extension as not connected and holds every session. When the extension's handshake threw or
 * stalled on a Chrome call (seen when Chrome starts before the bridge, at login), the line stayed
 * up and kept answering pings, and an extension up to 0.1.5 never redialled it: every session
 * heard "the browser extension is not connected" until the browser restarted.
 *
 * Hermetic: the REAL bridge and its native-messaging socket, a scripted extension on the other end.
 */

import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeServer } from "../src/platform/browser/bridge/server.ts";
import { BROWSER_TO_HOST_MAX, encodeFrame, FrameDecoder } from "../src/platform/browser/bridge/native-frames.ts";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) { if (what()) return true; await sleep(20); }
  return what();
}

const RUNTIME = { id: "khflooofmndpmafhofjdcpjfgnlpikhg", version: "0.1.5", build: null, protocol: 1, capabilities: ["discarded-tabs", "safe-reload"] };
const HANDSHAKE_MS = 1_500;

/** One extension on the native socket. `finish: false` opens the handshake and never ends it — the
 *  extension stuck in `_initialize` — while still answering every ping and command. */
class FakeExtension {
  closed = false;
  pings = 0;
  private socket: net.Socket | null = null;

  constructor(private readonly finish: boolean) {}

  async connect(socketPath: string): Promise<this> {
    const socket = net.connect(socketPath);
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    this.socket = socket;
    const decoder = new FrameDecoder(BROWSER_TO_HOST_MAX);
    socket.on("data", (chunk: Buffer) => { for (const frame of decoder.push(chunk)) this.onCommand(JSON.parse(frame)); });
    socket.on("close", () => { this.closed = true; });
    socket.on("error", () => {});
    this.write({ method: "extension.connected", params: ["session-A"] });
    if (this.finish) this.write({ method: "extension.initialized", params: [RUNTIME] });
    return this;
  }

  drop(): void { this.socket?.destroy(); }

  private write(message: unknown): void {
    if (!this.socket?.destroyed) this.socket?.write(encodeFrame(JSON.stringify(message), BROWSER_TO_HOST_MAX));
  }

  private onCommand(message: { id: number; method: string }): void {
    if (message.method === "bridge.ping") this.pings += 1;
    this.write({ id: message.id, result: message.method === "chrome.tabs.query" ? [] : {} });
  }
}

async function main() {
  const socketPath = join(tmpdir(), `cu-handshake-${process.pid}.sock`);
  const warnings: string[] = [];
  const server = new BridgeServer({
    port: 0, socketPath, handshakeTimeoutMs: HANDSHAKE_MS,
    log: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
  });
  await server.start();
  const status = async () => (await (await fetch(`${server.cdpUrl()}/status`)).json()) as { extensionConnected: boolean; extension: { version: string | null } };
  try {
    // ── The handshake never finishes ───────────────────────────────────────────────────────
    const stuck = await new FakeExtension(false).connect(socketPath);
    await sleep(300);
    check("a line that opened its handshake but did not end it is not reported connected", (await status()).extensionConnected === false);
    check("...is kept while the handshake still has time", !stuck.closed);
    check("...and is closed once the handshake is overdue, so the extension dials again", await until(() => stuck.closed, HANDSHAKE_MS + 2_000),
      `closed=${stuck.closed}`);
    check("...saying why in the log", warnings.some((w) => /handshake did not finish/.test(w)), warnings.slice(-3).join(" | "));

    // ── The redial finishes it ─────────────────────────────────────────────────────────────
    const redial = await new FakeExtension(true).connect(socketPath);
    let connected = false;
    for (let i = 0; i < 50 && !connected; i++) { connected = (await status()).extensionConnected; if (!connected) await sleep(50); }
    check("the redialled line that finishes its handshake is reported connected", connected);
    await sleep(HANDSHAKE_MS + 500);
    const after = await status();
    check("...and a finished handshake is never timed out", !redial.closed && after.extensionConnected && after.extension.version === "0.1.5",
      JSON.stringify(after));
    redial.drop();
  } finally {
    server.stop();
  }

  console.log(failures ? `\n${failures} check(s) failed` : "\nall bridge-handshake checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
