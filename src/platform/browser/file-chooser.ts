/**
 * Armed file-chooser handling for the browser driver (`upload` without `ref`).
 *
 * A page's file chooser opens asynchronously in response to a click or key press — over the
 * extension bridge `Page.fileChooserOpened` + Playwright's `DOM.resolveNode` often lands AFTER
 * `click()` has already resolved. Firing `void fc.setFiles(paths)` inside a one-shot listener
 * hid both timing and errors: a failed `setFiles` became an unhandled rejection while `click`
 * returned `{ ok: true }`.
 *
 * This tracks the armed listener, waits briefly after a triggering verb for an in-flight chooser
 * to arrive, awaits `fc.setFiles(paths)` before the verb answers, and turns any failure into
 * `{ ok: false }` — or records it as a pending note if a chooser opened after the verb ended.
 */

import type { ActResult } from "../types.ts";

/** How long `fc.setFiles(paths)` may take — matches `performUploadToRef`. */
export const FILE_CHOOSER_SET_TIMEOUT_MS = 8_000;
/** Minimum grace window after a triggering verb for an async click handler or bridge event to
 *  deliver `filechooser` before assuming this verb did not open one. */
const ARRIVAL_GRACE_MS = 400;
/** Hard upper bound on waiting for a chooser to arrive, even when the page barrier stalls. */
const ARRIVAL_CAP_MS = 2_000;

/** Verbs that can trigger a page's file chooser when one is armed. */
export const CHOOSER_TRIGGER_KINDS = new Set(["click", "keys", "run_js"]);

export interface FileChooserLike {
  setFiles(files: string[], options?: { timeout?: number }): Promise<void>;
}

export interface FileChooserPageLike {
  once(event: "filechooser", listener: (fc: FileChooserLike) => void): unknown;
  off(event: "filechooser", listener: (fc: FileChooserLike) => void): unknown;
  isClosed(): boolean;
  evaluate(expression: string): Promise<unknown>;
}

export interface ChooserOutcome {
  ok: boolean;
  count: number;
  why?: string;
}

export interface ArmedChooserEntry {
  readonly page: FileChooserPageLike;
  readonly paths: string[];
  handler: (fc: FileChooserLike) => void;
  readonly firedPromise: Promise<void>;
  readonly resolveFired: () => void;
  fired: boolean;
  activeAction: boolean;
  claimed: boolean;
  lateReported: boolean;
  outcomePromise: Promise<ChooserOutcome> | null;
}

export interface FileChooserArmingOptions {
  setTimeoutMs?: number;
  graceMs?: number;
  arrivalCapMs?: number;
}

function fileWord(count: number): string {
  return `${count} file${count === 1 ? "" : "s"}`;
}

function chooserFailureNote(outcome: ChooserOutcome, late = false): string {
  const when = late ? "a file chooser opened after the last action" : "the file chooser opened";
  return `${when}, but setting ${fileWord(outcome.count)} failed (${outcome.why || "unknown error"})`;
}

function chooserSuccessNote(outcome: ChooserOutcome): string {
  return `set ${fileWord(outcome.count)} via the file chooser`;
}

export function applyChooserOutcome(res: ActResult, outcome: ChooserOutcome): ActResult {
  if (outcome.ok) {
    const note = chooserSuccessNote(outcome);
    return { ...res, note: res.note ? `${res.note}; ${note}` : note };
  }
  const fail = chooserFailureNote(outcome, false);
  return { ...res, ok: false, note: res.note ? `${res.note}; ${fail}` : fail };
}

export class FileChooserArming {
  private armed: ArmedChooserEntry | null = null;
  private readonly setTimeoutMs: number;
  private readonly graceMs: number;
  private readonly arrivalCapMs: number;

  constructor(
    private readonly onLateOutcome: (note: string) => void,
    opts: FileChooserArmingOptions = {},
  ) {
    this.setTimeoutMs = opts.setTimeoutMs ?? FILE_CHOOSER_SET_TIMEOUT_MS;
    this.graceMs = opts.graceMs ?? ARRIVAL_GRACE_MS;
    this.arrivalCapMs = opts.arrivalCapMs ?? ARRIVAL_CAP_MS;
  }

  /** Arm the next file chooser on `page` with `paths`, replacing any earlier armed listener. */
  arm(page: FileChooserPageLike, paths: string[]): string {
    this.clear();
    let resolveFired!: () => void;
    const firedPromise = new Promise<void>((resolve) => { resolveFired = resolve; });
    const entry: ArmedChooserEntry = {
      page,
      paths: [...paths],
      handler: () => {},
      firedPromise,
      resolveFired,
      fired: false,
      activeAction: false,
      claimed: false,
      lateReported: false,
      outcomePromise: null,
    };
    const handler = (fc: FileChooserLike) => {
      entry.fired = true;
      if (this.armed === entry) this.armed = null;
      entry.outcomePromise = (async (): Promise<ChooserOutcome> => {
        try {
          await fc.setFiles(entry.paths, { timeout: this.setTimeoutMs });
          return { ok: true, count: entry.paths.length };
        } catch (e) {
          const why = e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e);
          return { ok: false, count: entry.paths.length, why };
        }
      })();
      void entry.outcomePromise.then((outcome) => {
        this.maybeReportLate(entry, outcome);
      });
      entry.resolveFired();
    };
    entry.handler = handler;
    this.armed = entry;
    page.once("filechooser", handler);
    return `the next file chooser will receive ${fileWord(paths.length)} — nothing has changed yet; click the control that opens it`;
  }

  /** Mark that an action on `page` is starting, so any chooser it opens belongs to that action. */
  beginAction(page: FileChooserPageLike): ArmedChooserEntry | null {
    const entry = this.armed;
    if (!entry || entry.page !== page) return null;
    if (entry.page.isClosed()) {
      this.armed = null;
      return null;
    }
    entry.activeAction = true;
    return entry;
  }

  /** Wait for an armed chooser triggered by the action to arrive and finish `setFiles`. */
  async finishAction(entry: ArmedChooserEntry | null, opts: { allowGrace: boolean }): Promise<ChooserOutcome | null> {
    if (!entry) return null;
    try {
      if (!entry.fired && opts.allowGrace && this.armed === entry && !entry.page.isClosed()) {
        await this.waitForArrival(entry);
      }
      if (entry.fired) {
        entry.claimed = true;
        return await entry.outcomePromise!;
      }
      return null;
    } finally {
      entry.activeAction = false;
    }
  }

  /** The action threw before `finishAction`: release ownership so any fired chooser still reports. */
  abortAction(entry: ArmedChooserEntry | null): void {
    if (!entry) return;
    entry.activeAction = false;
    if (entry.fired && !entry.claimed && entry.outcomePromise) {
      void entry.outcomePromise.then((outcome) => {
        this.maybeReportLate(entry, outcome);
      });
    }
  }

  /** Detach any waiting listener (when re-arming, closing, or switching browsers). */
  clear(): void {
    const prev = this.armed;
    this.armed = null;
    if (!prev) return;
    try {
      if (!prev.page.isClosed()) prev.page.off("filechooser", prev.handler);
    } catch {
      /* page already gone */
    }
  }

  private maybeReportLate(entry: ArmedChooserEntry, outcome: ChooserOutcome): void {
    if (entry.activeAction || entry.claimed || entry.lateReported) return;
    entry.lateReported = true;
    this.onLateOutcome(outcome.ok ? chooserSuccessNote(outcome) : chooserFailureNote(outcome, true));
  }

  private async waitForArrival(entry: ArmedChooserEntry): Promise<void> {
    let graceTimer: NodeJS.Timeout | undefined;
    let capTimer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => {
      graceTimer = setTimeout(resolve, this.graceMs);
      graceTimer.unref?.();
    });
    const barrier = Promise.resolve().then(() => entry.page.evaluate("0")).then(() => {}, () => {});
    const settled = Promise.all([grace, barrier]).then(() => {});
    const cap = new Promise<void>((resolve) => {
      capTimer = setTimeout(resolve, this.arrivalCapMs);
      capTimer.unref?.();
    });
    try {
      await Promise.race([entry.firedPromise, settled, cap]);
    } finally {
      clearTimeout(graceTimer);
      clearTimeout(capTimer);
    }
  }
}
