/**
 * Hermetic unit + native-socket bridge tests for the `DOM.setFileInputFiles` fallback
 * (`bridge/file-upload.ts`, T-6790 / D-25790) — `node scripts/test.mjs bridge-file-upload`.
 *
 * Drives the real `BridgeServer` over a real native-messaging socket (so `HOST_TO_BROWSER_MAX`
 * framing is enforced on every frame) with a scripted fake extension simulating Chrome Web Store
 * `{"code":-32000,"message":"Not allowed"}` refusals, native allow, Mira access errors, single-shot
 * small uploads, chunked multi-MiB uploads, `backendNodeId` resolution, and runtime errors.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import {
  isFileAccessNotAllowed,
  mimeTypeForPath,
  setFileInputFilesViaRuntime,
} from "../src/platform/browser/bridge/file-upload.ts";
import { BROWSER_TO_HOST_MAX, encodeFrame, FrameDecoder, HOST_TO_BROWSER_MAX } from "../src/platform/browser/bridge/native-frames.ts";
import { BridgeServer } from "../src/platform/browser/bridge/server.ts";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: () => boolean, ms = 3000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (what()) return true;
    await sleep(10);
  }
  return what();
}

/** Fake extension over the real native-messaging socket, simulating a page's remote objects. */
class FakeUploadExtension {
  readonly seen: Array<{ method: string; params: any; frameBytes: number }> = [];
  readonly released: string[] = [];
  mode: "allow" | "not-allowed" | "paused" = "not-allowed";
  runtimeFailOnApply: string | null = null;
  lastAppliedFiles: Array<{ name: string; mimeType: string; lastModified: number; bytes: Buffer }> = [];
  maxInboundFrame = 0;

  private socket: net.Socket | null = null;
  private nextTab = 0;
  private nextObj = 0;
  private bags = new Map<string, { files: Array<{ name: string; mimeType: string; lastModified: number; bytes: Buffer }>; parts: Buffer[] }>();

  constructor(private readonly socketPath: string) {}

  async connect(): Promise<void> {
    const socket = net.connect(this.socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    this.socket = socket;
    // Enforce Chrome's real 1 MiB HOST_TO_BROWSER_MAX on frames received from the bridge.
    const decoder = new FrameDecoder(HOST_TO_BROWSER_MAX);
    socket.on("data", (chunk: Buffer) => {
      for (const frame of decoder.push(chunk)) {
        const bytes = Buffer.byteLength(frame, "utf8");
        if (bytes > this.maxInboundFrame) this.maxInboundFrame = bytes;
        this.onCommand(JSON.parse(frame), bytes);
      }
    });
    socket.on("error", () => {});
    this.write({ method: "extension.connected", params: ["browser-session-upload"] });
    this.write({ method: "extension.initialized", params: [{ id: "khflooofmndpmafhofjdcpjfgnlpikhg", version: "0.1.8", protocol: 1, capabilities: [] }] });
  }

  disconnect(): void { this.socket?.destroy(); }

  private write(message: unknown): void {
    this.socket?.write(encodeFrame(JSON.stringify(message), BROWSER_TO_HOST_MAX));
  }

  private onCommand(message: { id: number; method: string; params: any[] }, frameBytes: number): void {
    const { id, method, params } = message;
    const answer = (result: unknown) => this.write({ id, result });
    const fail = (error: string) => this.write({ id, error });

    switch (method) {
      case "chrome.tabs.query": return answer([]);
      case "chrome.debugger.getTargets": return answer([]);
      case "chrome.tabs.create": return answer({ id: ++this.nextTab, url: params[0].url, title: "", status: "complete" });
      case "chrome.debugger.sendCommand": {
        const [{ tabId }, cdpMethod, cdpParams] = params;
        this.seen.push({ method: cdpMethod, params: cdpParams, frameBytes });
        if (cdpMethod === "Target.getTargetInfo") {
          return answer({ targetInfo: { targetId: `target-${tabId}`, type: "page", url: "about:blank", title: "", attached: true, browserContextId: "ctx" } });
        }
        if (cdpMethod === "DOM.setFileInputFiles") {
          if (this.mode === "allow") return answer({});
          if (this.mode === "paused") return fail("The user paused the agent from the Mira extension; wait until they resume it.");
          return fail(JSON.stringify({ code: -32000, message: "Not allowed" }));
        }
        if (cdpMethod === "DOM.resolveNode") {
          const objectId = `resolved-${++this.nextObj}`;
          return answer({ object: { objectId } });
        }
        if (cdpMethod === "Runtime.releaseObject") {
          this.released.push(cdpParams.objectId);
          this.bags.delete(cdpParams.objectId);
          return answer({});
        }
        if (cdpMethod === "Runtime.callFunctionOn") {
          return answer(this.emulateCallFunctionOn(cdpParams));
        }
        return answer({});
      }
      default:
        return answer({});
    }
  }

  private emulateCallFunctionOn(cdpParams: {
    objectId: string;
    functionDeclaration: string;
    arguments?: Array<{ value?: any; objectId?: string }>;
    returnByValue?: boolean;
  }): unknown {
    const fn = cdpParams.functionDeclaration;
    const args = cdpParams.arguments ?? [];
    if (fn.includes("new DataTransfer") && !args[0]?.objectId) {
      if (this.runtimeFailOnApply) {
        return { exceptionDetails: { text: "Uncaught", exception: { description: `Error: ${this.runtimeFailOnApply}\n    at eval:1:1` } } };
      }
      const items = (args[0]?.value ?? []) as Array<{ name: string; mimeType: string; lastModified: number; b64: string }>;
      this.lastAppliedFiles = items.map((i) => ({
        name: i.name,
        mimeType: i.mimeType,
        lastModified: i.lastModified,
        bytes: i.b64 ? Buffer.from(i.b64, "base64") : Buffer.alloc(0),
      }));
      return { result: { type: "undefined" } };
    }
    if (fn.includes("parts: []")) {
      if (this.runtimeFailOnApply) {
        return { exceptionDetails: { text: "Uncaught", exception: { description: `Error: ${this.runtimeFailOnApply}\n    at eval:1:1` } } };
      }
      const bagId = `bag-${++this.nextObj}`;
      this.bags.set(bagId, { files: [], parts: [] });
      return { result: { objectId: bagId } };
    }
    if (fn.includes("this.parts.push")) {
      const bag = this.bags.get(cdpParams.objectId)!;
      bag.parts.push(Buffer.from(args[0]!.value as string, "base64"));
      return { result: { type: "undefined" } };
    }
    if (fn.includes("new File(this.parts")) {
      const bag = this.bags.get(cdpParams.objectId)!;
      bag.files.push({
        name: args[0]!.value,
        mimeType: args[1]!.value,
        lastModified: args[2]!.value,
        bytes: Buffer.concat(bag.parts),
      });
      bag.parts = [];
      return { result: { type: "undefined" } };
    }
    if (fn.includes("this.files.push(new File([bytes]")) {
      const bag = this.bags.get(cdpParams.objectId)!;
      const b64 = args[0]!.value as string;
      bag.files.push({
        name: args[1]!.value,
        mimeType: args[2]!.value,
        lastModified: args[3]!.value,
        bytes: b64 ? Buffer.from(b64, "base64") : Buffer.alloc(0),
      });
      return { result: { type: "undefined" } };
    }
    if (fn.includes("bag.files")) {
      if (this.runtimeFailOnApply) {
        return { exceptionDetails: { text: "Uncaught", exception: { description: `Error: ${this.runtimeFailOnApply}\n    at eval:1:1` } } };
      }
      const bag = this.bags.get(args[0]!.objectId!)!;
      this.lastAppliedFiles = [...bag.files];
      return { result: { type: "undefined" } };
    }
    throw new Error(`Unexpected functionDeclaration: ${fn.slice(0, 80)}`);
  }
}

class CdpClient {
  readonly sessions: string[] = [];
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  private constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.id === undefined) {
        if (message.method === "Target.attachedToTarget") this.sessions.push(message.params.sessionId);
        return;
      }
      const callback = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      if (message.error) callback.reject(new Error(message.error.message));
      else callback.resolve(message.result);
    });
  }

  static async connect(cdpUrl: string): Promise<CdpClient> {
    const version = (await (await fetch(`${cdpUrl}/json/version`)).json()) as { webSocketDebuggerUrl: string };
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    return new CdpClient(ws);
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  close(): void { this.ws.close(); }
}

async function main() {
  // ── Error classification & MIME helper ───────────────────────────────────
  check("isFileAccessNotAllowed matches Chrome debugger JSON error",
    isFileAccessNotAllowed(new Error('{"code":-32000,"message":"Not allowed"}')) === true);
  check("isFileAccessNotAllowed matches plain protocol error suffix",
    isFileAccessNotAllowed(new Error("Protocol error (DOM.setFileInputFiles): Not allowed")) === true);
  check("isFileAccessNotAllowed rejects Mira paused AccessError",
    isFileAccessNotAllowed(new Error("The user paused the agent from the Mira extension; wait until they resume it.")) === false);
  check("isFileAccessNotAllowed rejects Mira site-blocked AccessError",
    isFileAccessNotAllowed(new Error("bank.com is blocked by the user's Mira site rules; the agent cannot open or read it.")) === false);
  check("isFileAccessNotAllowed rejects unrelated CDP error",
    isFileAccessNotAllowed(new Error('{"code":-32000,"message":"Could not find node with given id"}')) === false);

  check("mimeTypeForPath maps common extensions case-insensitively",
    mimeTypeForPath("/tmp/photo.PNG") === "image/png"
    && mimeTypeForPath("/tmp/doc.pdf") === "application/pdf"
    && mimeTypeForPath("/tmp/clip.mp4") === "video/mp4"
    && mimeTypeForPath("/tmp/unknown.xyz") === "application/octet-stream");

  // ── End-to-end through BridgeServer + native-messaging framing ───────────
  const workDir = mkdtempSync(join(tmpdir(), "cu-bridge-upload-"));
  const smallPng = join(workDir, "avatar.png");
  const emptyTxt = join(workDir, "empty.txt");
  const largeBin = join(workDir, "video.mp4");
  const smallBytes = Buffer.from("PNG-BYTES-1234567890");
  // 2.1 MiB (> HOST_TO_BROWSER_MAX and > 3 chunks) with distinct pattern across chunk boundaries.
  const largeBytes = Buffer.alloc(2_200_000);
  for (let i = 0; i < largeBytes.length; i += 4096) largeBytes.writeUInt32BE(i, i);
  writeFileSync(smallPng, smallBytes);
  writeFileSync(emptyTxt, Buffer.alloc(0));
  writeFileSync(largeBin, largeBytes);

  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\cu-upload-${process.pid}`
    : join(tmpdir(), `cu-upload-${process.pid}.sock`);
  const server = new BridgeServer({ socketPath, log: () => {} });
  await server.start();
  const extension = new FakeUploadExtension(socketPath);
  await extension.connect();
  await server.ensureExtension();
  const client = await CdpClient.connect(server.cdpUrl());

  try {
    await client.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await client.send("Target.createTarget", { url: "about:blank" });
    await until(() => client.sessions.length > 0);
    const sid = client.sessions.at(-1)!;

    // 1. Native DOM.setFileInputFiles allowed: no fallback invoked
    extension.mode = "allow";
    extension.seen.length = 0;
    await client.send("DOM.setFileInputFiles", { objectId: "input-1", files: [smallPng] }, sid);
    check("when Chrome allows DOM.setFileInputFiles, bridge uses native path with no fallback",
      extension.seen.map((s) => s.method).join(",") === "DOM.setFileInputFiles",
      JSON.stringify(extension.seen.map((s) => s.method)));

    // 2. Chrome Web Store Not allowed + small file: single-shot Runtime.callFunctionOn
    extension.mode = "not-allowed";
    extension.seen.length = 0;
    extension.lastAppliedFiles = [];
    await client.send("DOM.setFileInputFiles", { objectId: "input-1", files: [smallPng] }, sid);
    check("Not allowed + small file falls back to single Runtime.callFunctionOn",
      extension.seen.map((s) => s.method).join(",") === "DOM.setFileInputFiles,Runtime.callFunctionOn",
      JSON.stringify(extension.seen.map((s) => s.method)));
    check("...delivers exact bytes, filename, and MIME type",
      extension.lastAppliedFiles.length === 1
      && extension.lastAppliedFiles[0]!.name === "avatar.png"
      && extension.lastAppliedFiles[0]!.mimeType === "image/png"
      && extension.lastAppliedFiles[0]!.bytes.equals(smallBytes));

    // 3. Empty array clears the input in one shot
    extension.seen.length = 0;
    await client.send("DOM.setFileInputFiles", { objectId: "input-1", files: [] }, sid);
    check("empty files array clears input via single Runtime.callFunctionOn",
      extension.seen.map((s) => s.method).join(",") === "DOM.setFileInputFiles,Runtime.callFunctionOn"
      && extension.lastAppliedFiles.length === 0);

    // 4. Large file (> 2 MiB) + 0-byte sibling: chunked streaming under 1 MiB native frame cap
    extension.seen.length = 0;
    extension.released.length = 0;
    extension.maxInboundFrame = 0;
    await client.send("DOM.setFileInputFiles", { objectId: "input-1", files: [largeBin, emptyTxt] }, sid);
    const runtimeCalls = extension.seen.filter((s) => s.method === "Runtime.callFunctionOn");
    check("large file (>2 MiB) streams in multiple chunks under HOST_TO_BROWSER_MAX",
      runtimeCalls.length >= 6 && extension.maxInboundFrame < HOST_TO_BROWSER_MAX,
      `runtimeCalls=${runtimeCalls.length}, maxFrame=${extension.maxInboundFrame} < ${HOST_TO_BROWSER_MAX}`);
    check("...reconstructs exact 2.2 MB bytes + 0-byte sibling with MIME types",
      extension.lastAppliedFiles.length === 2
      && extension.lastAppliedFiles[0]!.name === "video.mp4"
      && extension.lastAppliedFiles[0]!.mimeType === "video/mp4"
      && extension.lastAppliedFiles[0]!.bytes.equals(largeBytes)
      && extension.lastAppliedFiles[1]!.name === "empty.txt"
      && extension.lastAppliedFiles[1]!.bytes.length === 0);
    check("...and releases the temporary remote bag object",
      extension.released.some((id) => id.startsWith("bag-")),
      JSON.stringify(extension.released));

    // 5. backendNodeId without objectId resolves via DOM.resolveNode and releases it
    extension.seen.length = 0;
    extension.released.length = 0;
    await client.send("DOM.setFileInputFiles", { backendNodeId: 42, files: [smallPng] }, sid);
    check("backendNodeId resolves via DOM.resolveNode and releases resolved object",
      extension.seen.some((s) => s.method === "DOM.resolveNode")
      && extension.released.some((id) => id.startsWith("resolved-")),
      JSON.stringify({ methods: extension.seen.map((s) => s.method), released: extension.released }));

    // 6. Runtime exception propagates cleanly (e.g. non-multiple input)
    extension.runtimeFailOnApply = "Non-multiple file input can only accept single file";
    let runtimeErr = "";
    try {
      await client.send("DOM.setFileInputFiles", { objectId: "input-1", files: [smallPng, emptyTxt] }, sid);
    } catch (e) {
      runtimeErr = e instanceof Error ? e.message : String(e);
    } finally {
      extension.runtimeFailOnApply = null;
    }
    check("page-side exceptionDetails surfaces as a clean CDP error",
      /Non-multiple file input/.test(runtimeErr), runtimeErr);

    // 7. Mira access refusal (paused) does NOT trigger fallback
    extension.mode = "paused";
    extension.seen.length = 0;
    let pausedErr = "";
    try {
      await client.send("DOM.setFileInputFiles", { objectId: "input-1", files: [smallPng] }, sid);
    } catch (e) {
      pausedErr = e instanceof Error ? e.message : String(e);
    }
    check("Mira AccessError rethrows without invoking fallback",
      /paused/i.test(pausedErr) && extension.seen.length === 1,
      JSON.stringify({ pausedErr, methods: extension.seen.map((s) => s.method) }));

    // 8. Directory path & oversize cap fail fast before touching page
    let dirErr = "";
    try {
      await setFileInputFilesViaRuntime(async () => { throw new Error("should not call CDP"); }, { objectId: "x", files: [workDir] });
    } catch (e) {
      dirErr = e instanceof Error ? e.message : String(e);
    }
    check("directory upload fails clearly before any CDP call", /Directory upload/i.test(dirErr), dirErr);

    let capErr = "";
    try {
      await setFileInputFilesViaRuntime(
        async () => { throw new Error("should not call CDP"); },
        { objectId: "x", files: [largeBin] },
        { maxTotalBytes: 1024 * 1024 },
      );
    } catch (e) {
      capErr = e instanceof Error ? e.message : String(e);
    }
    check("oversize upload fails clearly at maxTotalBytes before any CDP call", /exceeds the 1 MiB limit/i.test(capErr), capErr);
  } finally {
    client.close();
    extension.disconnect();
    server.stop();
    rmSync(workDir, { recursive: true, force: true });
  }

  console.log(failures ? `\n${failures} check(s) failed` : "\nall bridge-file-upload checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
