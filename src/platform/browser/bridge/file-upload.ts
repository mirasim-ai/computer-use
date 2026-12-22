/**
 * Fallback for `DOM.setFileInputFiles` when Chrome refuses it over `chrome.debugger`.
 *
 * Chromium gates `DOMHandler::SetFileInputFiles` on `ExtensionDevToolsClientHost::MayReadLocalFiles`
 * (`util::AllowFileAccess`). Unpacked extensions (`--load-extension`) get file access by default,
 * while Chrome Web Store extensions without `file:///*` in their manifest never have it — and Chrome
 * does not even show the "Allow access to file URLs" toggle in `chrome://extensions`. Every
 * `DOM.setFileInputFiles` call from a Web Store extension therefore fails with
 * `{"code":-32000,"message":"Not allowed"}`.
 *
 * When the bridge sees that refusal, it already sits on the same machine as the browser and reads
 * the local files itself, streaming them into the target `<input type="file">` via
 * `Runtime.callFunctionOn` + `DataTransfer` (the same DOM mechanism Playwright uses for remote
 * browsers), chunked below Chrome's 1 MiB native-messaging limit (`HOST_TO_BROWSER_MAX`) so both
 * small and large (>1 MiB / >50 MiB) uploads keep working with the existing Web Store extension.
 */

import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";

/** Raw bytes per chunk (~819 KiB base64, comfortably under Chrome's 1 MiB HOST_TO_BROWSER_MAX).
 *  Multiple of 3 so every full chunk encodes without base64 padding. */
export const CHUNK_RAW_BYTES = 600 * 1024;
/** Single-shot fast-path ceiling: total raw bytes across all files that fit in one CDP frame. */
const SINGLE_SHOT_MAX_BYTES = 512 * 1024;
/** Max files in a single-shot frame (keeps metadata overhead negligible). */
const SINGLE_SHOT_MAX_FILES = 32;
/** Safety ceiling on in-memory `DataTransfer` fallback to avoid OOMing the target tab. */
export const MAX_FALLBACK_BYTES = 100 * 1024 * 1024;

export type SessionCdpCommand = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

interface CallFunctionResult {
  result?: { objectId?: string; value?: unknown; description?: string };
  exceptionDetails?: {
    text?: string;
    exception?: { description?: string; value?: unknown };
  };
}

interface ResolveNodeResult {
  object?: { objectId?: string };
}

interface FileMeta {
  filePath: string;
  name: string;
  mimeType: string;
  size: number;
  lastModified: number;
}

const MIME_BY_EXT: Record<string, string> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".bz2": "application/x-bzip2",
  ".css": "text/css",
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".epub": "application/epub+zip",
  ".flac": "audio/flac",
  ".gif": "image/gif",
  ".gz": "application/gzip",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".htm": "text/html",
  ".html": "text/html",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".m4a": "audio/mp4",
  ".m4v": "video/x-m4v",
  ".md": "text/markdown",
  ".mjs": "text/javascript",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rar": "application/vnd.rar",
  ".rtf": "application/rtf",
  ".svg": "image/svg+xml",
  ".tar": "application/x-tar",
  ".tgz": "application/gzip",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".ts": "text/typescript",
  ".tsv": "text/tab-separated-values",
  ".ttf": "font/ttf",
  ".txt": "text/plain",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xml": "application/xml",
  ".xz": "application/x-xz",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".zip": "application/zip",
  ".7z": "application/x-7z-compressed",
  ".aac": "audio/aac",
  ".avi": "video/x-msvideo",
};

/** Best-effort MIME type from a file's extension, matching Playwright's default fallback. */
export function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/**
 * Whether an error from `chrome.debugger.sendCommand(..., "DOM.setFileInputFiles", ...)` is
 * Chromium's `MayReadLocalFiles` refusal (`{"code":-32000,"message":"Not allowed"}`).
 * Deliberately narrow so Mira's own `AccessError` messages (paused, site-blocked, out-of-scope)
 * never trigger a fallback.
 */
export function isFileAccessNotAllowed(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (!msg) return false;
  try {
    const parsed = JSON.parse(msg) as { code?: unknown; message?: unknown };
    if (parsed && typeof parsed === "object" && parsed.message === "Not allowed") return true;
  } catch {
    /* not raw JSON */
  }
  return /(?:^|:\s*)Not allowed$/i.test(msg.trim());
}

const SINGLE_SHOT_FN = `function(items) {
  if (this.nodeType !== 1 || this.nodeName !== "INPUT" || (this.getAttribute("type") || "").toLowerCase() !== "file") {
    throw new Error("Node is not a file input");
  }
  if (items.length > 1 && !this.multiple) {
    throw new Error("Non-multiple file input can only accept single file");
  }
  const decode = (b64) => {
    if (!b64) return new Uint8Array(0);
    if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(b64);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };
  const dt = new DataTransfer();
  for (const item of items) {
    dt.items.add(new File([decode(item.b64)], item.name, { type: item.mimeType, lastModified: item.lastModified }));
  }
  this.files = dt.files;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
}`;

const INIT_BAG_FN = `function(fileCount) {
  if (this.nodeType !== 1 || this.nodeName !== "INPUT" || (this.getAttribute("type") || "").toLowerCase() !== "file") {
    throw new Error("Node is not a file input");
  }
  if (fileCount > 1 && !this.multiple) {
    throw new Error("Non-multiple file input can only accept single file");
  }
  return { files: [], parts: [] };
}`;

const APPEND_CHUNK_FN = `function(b64) {
  let bytes;
  if (typeof Uint8Array.fromBase64 === "function") {
    bytes = Uint8Array.fromBase64(b64);
  } else {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  }
  this.parts.push(bytes);
}`;

const FINISH_FILE_FN = `function(name, mimeType, lastModified) {
  this.files.push(new File(this.parts, name, { type: mimeType, lastModified }));
  this.parts.length = 0;
}`;

const ADD_SINGLE_CHUNK_FILE_FN = `function(b64, name, mimeType, lastModified) {
  let bytes;
  if (!b64) {
    bytes = new Uint8Array(0);
  } else if (typeof Uint8Array.fromBase64 === "function") {
    bytes = Uint8Array.fromBase64(b64);
  } else {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  }
  this.files.push(new File([bytes], name, { type: mimeType, lastModified }));
}`;

const APPLY_BAG_FN = `function(bag) {
  const dt = new DataTransfer();
  for (const file of bag.files) dt.items.add(file);
  this.files = dt.files;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
}`;

function formatRuntimeException(details: NonNullable<CallFunctionResult["exceptionDetails"]>): string {
  const raw = details.exception?.description
    ?? (typeof details.exception?.value === "string" ? details.exception.value : undefined)
    ?? details.text
    ?? "Runtime.callFunctionOn failed";
  return raw.split("\n")[0]?.replace(/^Error:\s*/, "") || "Runtime.callFunctionOn failed";
}

async function callOnObject(
  sendCdp: SessionCdpCommand,
  objectId: string,
  functionDeclaration: string,
  args: Array<{ value?: unknown; objectId?: string }> = [],
  returnByValue = true,
): Promise<CallFunctionResult> {
  const res = (await sendCdp("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration,
    arguments: args,
    returnByValue,
  })) as CallFunctionResult | undefined;
  if (res?.exceptionDetails) throw new Error(formatRuntimeException(res.exceptionDetails));
  return res ?? {};
}

async function resolveTargetObjectId(
  sendCdp: SessionCdpCommand,
  params: Record<string, unknown>,
): Promise<{ objectId: string; owned: boolean }> {
  if (typeof params.objectId === "string" && params.objectId) {
    return { objectId: params.objectId, owned: false };
  }
  const hasBackend = typeof params.backendNodeId === "number";
  const hasNode = typeof params.nodeId === "number";
  if (!hasBackend && !hasNode) {
    throw new Error("DOM.setFileInputFiles requires objectId, backendNodeId, or nodeId");
  }
  const resolved = (await sendCdp("DOM.resolveNode", {
    ...(hasBackend ? { backendNodeId: params.backendNodeId } : { nodeId: params.nodeId }),
  })) as ResolveNodeResult | undefined;
  const objectId = resolved?.object?.objectId;
  if (!objectId) throw new Error("Could not resolve file input element");
  return { objectId, owned: true };
}

async function inspectFiles(paths: string[], maxTotalBytes: number): Promise<{ metas: FileMeta[]; totalBytes: number }> {
  const metas: FileMeta[] = [];
  let totalBytes = 0;
  for (const filePath of paths) {
    const info = await stat(filePath);
    if (info.isDirectory()) {
      throw new Error("Directory upload is not supported when Chrome extension file access is disabled; pass individual files instead");
    }
    if (!info.isFile()) {
      throw new Error(`Upload path is not a regular file: ${filePath}`);
    }
    totalBytes += info.size;
    if (totalBytes > maxTotalBytes) {
      const limitMb = Math.round(maxTotalBytes / (1024 * 1024));
      throw new Error(`Upload exceeds the ${limitMb} MiB limit for Chrome extension file-transfer fallback`);
    }
    metas.push({
      filePath,
      name: path.basename(filePath),
      mimeType: mimeTypeForPath(filePath),
      size: info.size,
      lastModified: Math.round(info.mtimeMs),
    });
  }
  return { metas, totalBytes };
}

/**
 * Populate an `<input type="file">` by streaming local files into the page via
 * `Runtime.callFunctionOn` + `DataTransfer`, keeping every CDP frame under Chrome's 1 MiB
 * native-messaging limit.
 */
export async function setFileInputFilesViaRuntime(
  sendCdp: SessionCdpCommand,
  params: Record<string, unknown>,
  opts: { chunkRawBytes?: number; maxTotalBytes?: number } = {},
): Promise<Record<string, never>> {
  const rawFiles = params.files;
  if (!Array.isArray(rawFiles) || !rawFiles.every((f): f is string => typeof f === "string")) {
    throw new Error("DOM.setFileInputFiles requires a files array of paths");
  }
  const chunkRawBytes = opts.chunkRawBytes ?? CHUNK_RAW_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_FALLBACK_BYTES;
  const { metas, totalBytes } = await inspectFiles(rawFiles, maxTotalBytes);
  const target = await resolveTargetObjectId(sendCdp, params);
  try {
    // Fast path: empty clear or small upload fits comfortably in one Runtime.callFunctionOn frame.
    const singleShotCap = Math.min(SINGLE_SHOT_MAX_BYTES, chunkRawBytes);
    if (metas.length === 0 || (totalBytes <= singleShotCap && metas.length <= SINGLE_SHOT_MAX_FILES)) {
      const items = await Promise.all(metas.map(async (m) => ({
        name: m.name,
        mimeType: m.mimeType,
        lastModified: m.lastModified,
        b64: m.size === 0 ? "" : (await readFile(m.filePath)).toString("base64"),
      })));
      await callOnObject(sendCdp, target.objectId, SINGLE_SHOT_FN, [{ value: items }], true);
      return {};
    }

    // Streaming path: keep chunks in an unreferenced remote object inside the same execution
    // context (never on `window`), so page scripts cannot observe them and GC frees on release.
    const init = await callOnObject(sendCdp, target.objectId, INIT_BAG_FN, [{ value: metas.length }], false);
    const bagObjectId = init.result?.objectId;
    if (!bagObjectId) throw new Error("Failed to allocate file-transfer buffer in page");
    try {
      const buf = Buffer.allocUnsafe(chunkRawBytes);
      let transferred = 0;
      for (const m of metas) {
        if (m.size <= chunkRawBytes) {
          const data = m.size === 0 ? Buffer.alloc(0) : await readFile(m.filePath);
          transferred += data.length;
          if (transferred > maxTotalBytes) {
            const limitMb = Math.round(maxTotalBytes / (1024 * 1024));
            throw new Error(`Upload exceeds the ${limitMb} MiB limit for Chrome extension file-transfer fallback`);
          }
          await callOnObject(sendCdp, bagObjectId, ADD_SINGLE_CHUNK_FILE_FN, [
            { value: data.length === 0 ? "" : data.toString("base64") },
            { value: m.name },
            { value: m.mimeType },
            { value: m.lastModified },
          ], true);
          continue;
        }
        const fh = await open(m.filePath, "r");
        try {
          for (;;) {
            const { bytesRead } = await fh.read(buf, 0, chunkRawBytes, null);
            if (bytesRead === 0) break;
            transferred += bytesRead;
            if (transferred > maxTotalBytes) {
              const limitMb = Math.round(maxTotalBytes / (1024 * 1024));
              throw new Error(`Upload exceeds the ${limitMb} MiB limit for Chrome extension file-transfer fallback`);
            }
            const b64 = buf.subarray(0, bytesRead).toString("base64");
            await callOnObject(sendCdp, bagObjectId, APPEND_CHUNK_FN, [{ value: b64 }], true);
          }
        } finally {
          await fh.close().catch(() => {});
        }
        await callOnObject(sendCdp, bagObjectId, FINISH_FILE_FN, [
          { value: m.name },
          { value: m.mimeType },
          { value: m.lastModified },
        ], true);
      }
      await callOnObject(sendCdp, target.objectId, APPLY_BAG_FN, [{ objectId: bagObjectId }], true);
      return {};
    } finally {
      await sendCdp("Runtime.releaseObject", { objectId: bagObjectId }).catch(() => {});
    }
  } finally {
    if (target.owned) {
      await sendCdp("Runtime.releaseObject", { objectId: target.objectId }).catch(() => {});
    }
  }
}
