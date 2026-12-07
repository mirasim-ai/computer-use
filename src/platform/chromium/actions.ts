import { embeddedClickEvidence } from "./embedded-click.ts";
/**
 * Compound act-verb implementations — set_text's fallback ladder, drag, and select_option.
 * Pure page-level logic: no driver state; the driver passes its locate() in, exactly like
 * scroll.ts receives the page.
 */

import { existsSync } from "node:fs";
import type { Download, ElementHandle, JSHandle, Locator, Page, Request } from "playwright-core";
import { Type } from "typebox";
import type { ActResult, VerbSpec } from "../types.ts";
import { hearPress, type ClickReceipt } from "./click-receipt.ts";
import { coverOf, isEditorProxy } from "./coverer-label.ts";

/**
 * Refuse to act on a control the page has switched OFF, instead of letting Playwright's
 * actionability wait burn 8 s and throw a timeout that never mentions disabled.
 *
 * Only the two states Playwright itself refuses are checked, so this changes NO outcome —
 * just the latency and the wording. The class-name greying `collect.ts` also marks stays out
 * on purpose: it is a heuristic, and a click on a control only guessed to be off may work.
 */
export async function refuseIfGated(loc: Locator, ref?: string, name?: string): Promise<ActResult | null> {
  let gated: { why: string | null; unmet: boolean };
  try {
    gated = await loc.evaluate((el: any) => {
      const why = el.matches && el.matches(":disabled") ? "natively disabled"
        : el.getAttribute && el.getAttribute("aria-disabled") === "true" ? "aria-disabled"
        : null;
      // Is there an unsatisfied FIELD to point at? Scope: the control's own form, else the document.
      const scope = (el.closest && el.closest("form")) || el.ownerDocument;
      const unmet = !!(scope && scope.querySelector
        && scope.querySelector("input:invalid, select:invalid, textarea:invalid"));
      return { why, unmet };
    }, undefined, { timeout: 2000 }) as { why: string | null; unmet: boolean };
  } catch {
    return null; // unreadable target — let the real dispatch be the arbiter, as before
  }
  const { why, unmet } = gated;
  if (!why) return null;
  const who = `${ref ?? "the target"}${name ? ` "${name}"` : ""}`;
  // Verb-neutral (this refuses set_text too). aria-disabled is only a LABEL: a coordinate click
  // still reaches the handler.
  const tail = why === "aria-disabled"
    ? "the page only LABELS it disabled, so a click by x/y from a screenshot may still reach it"
    : "the browser delivers no input to it";
  // Point at fields only when one is unmet: a gate can be a STATE (Undo disabled on an empty
  // history), and fields advice there sends the model hunting for inputs that do not exist.
  const cure = unmet
    ? "fill what it is waiting on (the [empty] / [invalid] fields in the list), then re-observe"
    : "no unfilled field is waiting here, so the gate is a STATE, not a form: some step has not "
      + "happened yet (nothing selected, an empty history, a mode not entered). Do that step, "
      + "then re-observe";
  return {
    ok: false,
    journal: { refused: why, gate: unmet ? "fields" : "state" },
    note: `${who} is ${why} — ${tail}. The page is gating this control, `
      + `so acting on a different element will not unlock it: ${cure} — the [disabled] mark `
      + "disappears once it becomes usable",
  };
}

/** How long one attempt at a click by ref may wait on actionability before the page is asked
 *  what is in the way: {@link coveredBy}, and whether the node is still there at all. */
const COVER_CHECK_AFTER_MS = 2_000;
/** The whole actionability budget, unchanged: the later attempts share what the first left. */
const CLICK_BUDGET_MS = 8_000;
/** How long {@link removed} may take to answer; a page too busy to say is taken as "still there". */
const REMOVED_PROBE_MS = 500;

/**
 * Click, but find out early when something is COVERING the target, or when the target is no
 * longer in the document, instead of only after the full 8 s actionability wait. Measured on
 * front-end QA tasks: ten clicks on a covered button cost 80 s, a third of all browser time in
 * that run; and one click on a Cancel button, which the page removed when the work it cancelled
 * finished, waited 14 s for a node that was never coming back.
 *
 * Attempts of {@link COVER_CHECK_AFTER_MS} sharing the old budget. One is enough for Playwright
 * to try each of its scroll alignments, which is how a click under a sticky header succeeds, so a
 * click that resolves at all resolves inside it. When the first times out without having
 * dispatched, a cover still on top is answered at once; anything else (an element still moving
 * or appearing) gets the rest of the budget, as before, but in attempts: between them a node
 * that has left the document is noticed, where one long attempt went on waiting for the ref to
 * match again. A timeout AFTER dispatch is never retried: that click may have landed. It is not
 * yet a verdict either ({@link afterDispatch}): an attempt's 2 s is short for a page to HANDLE a
 * click, so what is left of the budget is spent finding out what the click did.
 *
 * Null means the node is gone and nothing was clicked; the caller words that as its own miss.
 */
export async function clickNamingCover(
  target: Pick<Locator, "click"> | Pick<ElementHandle, "click">, loc: Locator,
  opts: { button: "left" | "right" | "middle"; clickCount: number }, ref?: string, name?: string, embeddedInput = false,
): Promise<ActResult | null> {
  const embedded = embeddedInput && opts.button === "left" && opts.clickCount === 1;
  const evidence = embedded ? await embeddedClickEvidence(loc, COVER_CHECK_AFTER_MS) : null;
  const watch = watchClick(loc.page(), evidence?.destination);
  // Armed before the click and read only if the click is sent and not heard back about (click-receipt.ts).
  const receipt = await hearPress(target);
  try {
    const sent = { ...watch, receipt, embedded, what: `${ref ?? "the target"}${name ? ` "${name}"` : ""}` };
    let result: ActResult | null;
    try {
      result = await clickWatched(target, loc, opts, sent, ref, name);
    } catch (err) {
      // A delayed embedded release may change the control or navigate after the press grace.
      if (!(err instanceof UnconfirmedClick)) throw err;
      if (!evidence || !await evidence.confirm(watch.started + CLICK_BUDGET_MS)) throw err;
      return { ok: true, note: evidence.confirmation };
    }
    if (evidence?.checkbox && result?.ok && !await evidence.confirm(watch.started + CLICK_BUDGET_MS)) {
      throw new Error("Checkbox click dispatched; the original control did not confirm a state change. Inspect before retrying.");
    }
    return result;
  } finally {
    evidence?.drop();
    receipt?.drop();
    watch.stop();
  }
}

/** Dispatch began but neither delivery nor a wrong target could be established. */
class UnconfirmedClick extends Error {}

/** What is known of a click from outside the page: when it began, and whether a navigation
 *  started while it ran. */
interface ClickWatch {
  started: number;
  destination?: string | null;
  navigating(): boolean;
  downloaded(url: string): boolean;
  stop(): void;
}
/** The watch, with the page's own account of the press and the target's name for a refusal. */
interface ClickSent extends ClickWatch {
  receipt: ClickReceipt | null; what: string; embedded?: boolean;
  /** A forced click at an editor proxy's point lands on the editor's own text, by design: any press on the page is its press. */
  anywhere?: boolean;
}

function watchClick(page: Page, destination?: string | null): ClickWatch {
  const urlBefore = page.url();
  let requested = false;
  const onRequest = (request: Request) => {
    if (!request.isNavigationRequest()) return;
    if (!destination) requested = true;
    else if (request.url() === destination) {
      // A request from a not-yet-attached frame has no readable frame identity.
      try { if (request.frame() === page.mainFrame()) requested = true; } catch {}
    }
  };
  const onNavigated = () => { if (!destination) requested = true; };
  const downloads = new Set<string>();
  const onDownload = (download: Download) => { downloads.add(download.url()); };
  page.on("download", onDownload);
  page.on("request", onRequest);
  page.on("framenavigated", onNavigated);
  return {
    destination,
    started: Date.now(),
    navigating: () => requested || (destination ? page.url() === destination : page.url() !== urlBefore),
    downloaded: url => downloads.has(url),
    stop: () => { page.off("download", onDownload); page.off("request", onRequest); page.off("framenavigated", onNavigated); },
  };
}

async function clickWatched(
  target: Pick<Locator, "click"> | Pick<ElementHandle, "click">, loc: Locator,
  opts: { button: "left" | "right" | "middle"; clickCount: number }, watch: ClickSent, ref?: string, name?: string,
): Promise<ActResult | null> {
  // For a same-tab link, keep Playwright's navigation barrier on the normal return path:
  // the next step in this run can consult history as soon as this one returns.
  const clickOptions = { ...opts, noWaitAfter: !!watch.embedded && !watch.destination };
  let last: unknown;
  try {
    await target.click({ ...clickOptions, timeout: COVER_CHECK_AFTER_MS });
    return { ok: true };
  } catch (e) {
    const after = await afterDispatch(e, loc.page(), watch);
    if (after) return after;
    if (!undispatchedTimeout(e)) throw e;
    last = e;
  }
  // Before the probes below: each waits out its own 2 s for a node that is no longer there.
  if (await removed(loc)) return null;
  // An editor's input proxy never passes Playwright's hit check: the editor's own text is on top
  // of it by design (coverer-label.ts). A click at its point is the one a person makes there.
  if (await isEditorProxy(loc)) {
    try {
      await target.click({ ...opts, force: true, timeout: CLICK_BUDGET_MS - COVER_CHECK_AFTER_MS });
    } catch (e) {
      const after = await afterDispatch(e, loc.page(), { ...watch, anywhere: true });
      if (after) return after;
      throw e;
    }
    return { ok: true };
  }
  const early = await coveredBy(loc, ref, name);
  if (early) return { ok: false, journal: { covered: true }, note: early };
  for (let spent = COVER_CHECK_AFTER_MS; spent < CLICK_BUDGET_MS; spent += COVER_CHECK_AFTER_MS) {
    if (await removed(loc)) return null;
    // In a throttled webview the two animation frames needed to establish stability can
    // span an entire probe. Restarting every 2 s discards both samples on every attempt.
    const timeout = watch.destination ? watch.started + CLICK_BUDGET_MS - Date.now() : COVER_CHECK_AFTER_MS;
    if (timeout <= 0) break;
    try {
      await target.click({ ...clickOptions, timeout });
      return { ok: true };
    } catch (e) {
      const after = await afterDispatch(e, loc.page(), watch);
      if (after) return after;
      last = e;
      if (watch.destination || !undispatchedTimeout(e)) break;
    }
  }
  if (await removed(loc)) return null;
  const late = await coveredBy(loc, ref, name);
  if (!late) throw last;
  return { ok: false, journal: { covered: true }, note: late };
}

/**
 * The node a click on `loc` lands on. `pick` runs in the page on the located node and answers
 * another one for a checkbox or radio whose own box is hidden (checkable-target.ts), and nothing
 * for every other control.
 *
 * `evaluateHandle` waits for the locator to match, 30 s by default. On a page too busy to answer
 * the calls before this one promptly, the node can be gone by the time this is asked, and the
 * click then waited out those 30 s before it was tried at all: 34 s under a 4x CPU slowdown, on
 * the fixture {@link clickNamingCover} answers in 6 s. So it is asked the way the click is, in
 * attempts of {@link COVER_CHECK_AFTER_MS} with {@link removed} between them.
 *
 * Null means the node is gone, as from {@link clickNamingCover}.
 */
export async function clickTargetOf(loc: Locator, pick: unknown): Promise<JSHandle | null> {
  let last: unknown;
  for (let spent = 0; spent < CLICK_BUDGET_MS; spent += COVER_CHECK_AFTER_MS) {
    try {
      return await loc.evaluateHandle(pick as any, undefined, { timeout: COVER_CHECK_AFTER_MS });
    } catch (e) {
      if ((e as { name?: string } | null)?.name !== "TimeoutError") throw e;
      last = e;
      if (await removed(loc)) return null;
    }
  }
  throw last;
}

/**
 * Has the node this locator named left the document? Asked between a click's steps, so it must not
 * become a wait of its own: `count()` takes no timeout and a page whose main thread is busy
 * answers late, so the question is dropped after {@link REMOVED_PROBE_MS} and the answer is "no".
 */
export async function removed(loc: Locator): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      loc.count().then((n) => n === 0),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), REMOVED_PROBE_MS); }),
    ]);
  } catch {
    return false; // cannot tell (mid-navigation): the click's own failure is the honest answer
  } finally {
    clearTimeout(timer);
  }
}

/** How long a page that has just been clicked gets, at least, to show it is done handling it. */
const HANDLED_MIN_MS = 2_000;

/**
 * A Playwright timeout or lost target AFTER click dispatch began, said in this tool's terms.
 *
 * Playwright's own message is its call log, which the model read verbatim ("Timeout 2000ms
 * exceeded. Call log: …") and took for a failed click. The attempt that timed out had 2 s, which
 * says little about a click the page is still HANDLING: a Save whose handler works for 3 s was
 * reported as "sent but not confirmed", thrown, and the run stopped on a click that had worked.
 * So the page is given the rest of the click's budget to answer one trivial question. Its main
 * thread is what handles the click and what answers, in that order, so an answer means the
 * click's handlers have run.
 *
 *  · The page answers, and no navigation started: the click is done, IF the page saw its press
 *    (click-receipt.ts). Said plainly, with how long the page took when that was long. A page
 *    that answers and never saw a press was not clicked: its input went somewhere else, and
 *    "the page answers" was all that used to be asked. That is refused, and so is a press that
 *    fell on another element. Without a receipt (it could not be armed) the answer stands alone,
 *    as before.
 *  · A navigation started (a request for a document went out, or the address changed): the click
 *    landed and its navigation is still loading, e.g. a form posting to a slow server. Only then
 *    is a navigation named: Playwright waits after EVERY click for navigations it may have
 *    started, and a page merely busy after a click used to be called "still loading" too.
 *  · The page answers nothing in the whole budget: it may have landed, so it is not retried, and
 *    the refusal says how long was really waited.
 *  · The page closes during dispatch: a button may have closed its own tab before Playwright
 *    heard back. "performing click action" precedes the input, so it alone proves no delivery.
 *    Only "click action done" confirms dispatch; otherwise stop as uncertain, never retry or
 *    claim that nothing was clicked. The receipt died with the page and cannot settle it.
 *
 * Null for a timeout before dispatch, which the caller handles (cover check, second attempt).
 */
async function afterDispatch(e: unknown, page: Page, watch: ClickSent): Promise<ActResult | null> {
  const err = e as { name?: string; message?: string } | null;
  const msg = String(err?.message ?? "");
  const closed = /Target page, context or browser has been closed/.test(msg);
  if (err?.name !== "TimeoutError" && !closed) return null;
  if (!/performing (?:click|dblclick) action/.test(msg)) return null;
  const closedDuringClick = (): ActResult | null => {
    if (!page.isClosed()) return null;
    if (/(?:click|dblclick) action done/.test(msg)) {
      return { ok: true, note: "clicked — the page closed before the click call returned" };
    }
    throw new Error("the page closed during click dispatch — the click may have landed, but its completion is uncertain; "
      + "inspect the remaining tabs or the action's result before continuing; do not repeat the click");
  };
  const gone = closedDuringClick();
  if (gone) return gone;
  // A lost connection without a closed Page is not a timeout and proves no delivery either.
  if (err?.name !== "TimeoutError") return null;
  const navigation = (): ActResult => ({ ok: true, note: "clicked — it started a navigation that was still loading when the click returned; "
    + "wait({loaded}) or wait({text}) for the next page before reading it" });
  if (watch.navigating()) return navigation();
  const left = Math.max(HANDLED_MIN_MS, CLICK_BUDGET_MS - (Date.now() - watch.started));
  const answered = await answersWithin(page, left);
  const goneAfterWait = closedDuringClick();
  if (goneAfterWait) return goneAfterWait;
  if (watch.navigating()) return navigation();
  const took = Math.round((Date.now() - watch.started) / 100) / 10;
  if (answered) {
    const landing = await landed(watch);
    const goneAfterReceipt = closedDuringClick();
    if (goneAfterReceipt) return goneAfterReceipt;
    if (landing?.on === "nothing" && landing.downloadLink) {
      if (landing.downloadUrl && watch.downloaded(landing.downloadUrl)) {
        return { ok: true, note: "the target link started its download; check the download receipt for completion" };
      }
      throw new Error("the click on the download link is unconfirmed; inspect the download receipt before repeating it");
    }
    if (watch.embedded && (!landing || landing.on === "nothing")) {
      throw new UnconfirmedClick("the click was sent through the embedded page, but its effect is uncertain; read the document state before repeating it");
    }
    if (landing?.on === "nothing") {
      throw new Error(`the click was sent, but the page never received it: no press reached ${watch.what} or anything else on this page${took >= 1 ? ` in the ${took}s since` : ""}, `
        + "so nothing here was clicked — the input may have gone to something in front of the page; observe before clicking again");
    }
    if (landing?.on === "elsewhere" && !watch.anywhere) {
      throw new Error(`the click was sent, and its press fell on ${landing.who}, not on ${watch.what} — what that did is unknown; observe before clicking again`);
    }
    return { ok: true, note: `clicked — the page was busy for ${took}s handling it` };
  }
  throw new UnconfirmedClick(`the click was sent, and the page has not answered in the ${took}s since — it may have landed; `
    + "observe before clicking again");
}

/** How long a receipt that has seen nothing is given before that is taken as its answer. */
const PRESS_GRACE_MS = 500;

/**
 * What the receipt says once the page has answered. Input and the question that found the page
 * answering travel different roads, so a press sent before the question can still arrive just
 * after it: a receipt that has seen nothing is asked once more, {@link PRESS_GRACE_MS} later.
 */
async function landed(watch: ClickSent) {
  const first = await watch.receipt?.read() ?? null;
  if (first?.on !== "nothing") return first;
  // A queued background release can reach a download link after the general press grace.
  // Keep its listener until the click budget expires, without sending another input.
  const deadline = first.downloadLink ? watch.started + CLICK_BUDGET_MS : Date.now() + PRESS_GRACE_MS;
  let last = first;
  while (Date.now() < deadline) {
    if (last.downloadUrl && watch.downloaded(last.downloadUrl)) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(PRESS_GRACE_MS, deadline - Date.now())));
    const next = await watch.receipt?.read();
    if (!next) break;
    if (next.on !== "nothing") return next;
    last = next;
  }
  return last;
}

/** Does the page's main document answer a trivial evaluate within `ms`? */
async function answersWithin(page: Page, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      page.mainFrame().evaluate("1").then(() => true, () => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A Playwright timeout whose call log never reached the dispatch step ("performing click action"). */
function undispatchedTimeout(e: unknown): boolean {
  const err = e as { name?: string; message?: string } | null;
  return err?.name === "TimeoutError" && !/performing \w+ action/.test(String(err.message ?? ""));
}

/**
 * Why an action on the right element failed, when something is COVERING it.
 *
 * Deliberately NOT a pre-check like {@link refuseIfGated}: under a sticky header a "covered"
 * element's click SUCCEEDS (Playwright scrolls it out from under), while under a modal backdrop
 * it times out with no mention of the overlay. So this runs only after a click attempt failed
 * ({@link clickNamingCover}), and turns the timeout into a named culprit ({@link coverOf}). A
 * pseudo-element layer is named as page styling, since it is in no element list and there is
 * nothing to close.
 */
async function coveredBy(loc: Locator, ref?: string, name?: string): Promise<string | null> {
  const found = await coverOf(loc);
  if (!found) return null;
  const target = `${ref ?? "the target"}${name ? ` "${name}"` : ""}`;
  if (found.pseudo) {
    return `${target} is covered by the ${found.pseudo} layer of «${found.who}», which takes the click instead — `
      + "that is the page's own styling, not an element: it is in no element list and there is nothing to "
      + "close, so a user's mouse click does not reach this control either. The keyboard still does "
      + "(Tab to it, then Enter or Space)";
  }
  return `${target} is covered by «${found.who}», which took the click instead — the element is the right one, `
    + "so acting on a different one will not help: close or dismiss what is on top (find('close') reaches its close control when "
    + "the page marks one; an unmarked one shows only in a screenshot), or "
    + (ref ? `scroll({into:'${ref}'}) to bring it clear` : "scroll until this control sits clear of it")
    + ", then act on this ref again";
}

/**
 * The dialog verb: how the JS dialog the NEXT action raises gets answered.
 *
 * A dialog blocks the page until answered, so the driver answers on the spot (js-dialogs.ts)
 * and there is never one on screen to find. The decision must be armed BEFORE the action that
 * raises it: this verb, then that action. It covers that action's dialog only (DialogArming).
 */
export const DIALOG_VERB: VerbSpec = {
  kind: "dialog",
  schema: Type.Object({
    kind: Type.Literal("dialog"),
    answer: Type.Union([Type.Literal("accept"), Type.Literal("dismiss")], {
      description: "\"accept\" or \"dismiss\" for the JS dialog the NEXT action raises; dropped if that action raises none. Default without this verb: alert accepted, confirm/prompt dismissed.",
    }),
    text: Type.Optional(Type.String({ description: "Text to type into a prompt() before accepting" })),
  }),
};

/** Both upload routes start here: a missing file would make the page report a generic failure
 *  that reads as "upload not supported". */
export function refuseMissingFiles(paths: string[]): ActResult | null {
  const missing = paths.filter((f) => !existsSync(f));
  if (!missing.length) return null;
  return { ok: false, note: `no such file: ${missing.join(", ")} — `
    + "give an absolute path to a file that exists on this machine" };
}

/**
 * The file input a visible control triggers. An attach button is often a `<button>` with a
 * `display:none` `<input type=file>` behind it, which no ref names, so `ref` names what the
 * model CAN see and the input is found from there.
 *
 * Deliberately narrow: the NEAREST ancestor holding a file input, and only when it holds
 * exactly one. A page can show several composers at once, so a page-wide search would fill a
 * neighbour's.
 */
export async function fileInputFor(loc: Locator): Promise<Locator | null> {
  // Duck-typed: naming a DOM global (`instanceof HTMLInputElement`) would need the DOM lib,
  // which the tsconfig does not carry.
  const isInput = await loc
    .evaluate((el: { tagName?: string; type?: string }) => el.tagName === "INPUT" && el.type === "file")
    .catch(() => false);
  if (isInput) return loc;
  // ancestor-or-self is a reverse axis, so [1] is the closest match, not the outermost.
  const found = loc.locator('xpath=ancestor-or-self::*[.//input[@type="file"]][1]//input[@type="file"]');
  return (await found.count().catch(() => 0)) === 1 ? found : null;
}

/**
 * Set files on a visible `<input type=file>` directly, so no native chooser opens — the ONLY
 * upload route an app shell has (electron/driver.ts).
 */
export async function performUploadToRef(
  paths: string[],
  ref: string,
  locate: () => Promise<Locator | null>,
  missing: () => Promise<ActResult>,
): Promise<ActResult> {
  const loc = await locate();
  if (!loc) return await missing();
  try {
    await loc.setInputFiles(paths, { timeout: 8000 });
  } catch (e) {
    // Usually the ref is the BUTTON next to the file input, which has a precise fix.
    const why = e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e);
    const wrongControl = /not an? (?:HTMLInputElement|file input)/i.test(why);
    return {
      ok: false,
      note: wrongControl
        ? `${ref} did not take the files (${why}) — pass ref only for an element the list shows as \`file\``
        : `${ref} did not take the files (${why})`,
    };
  }
  return { ok: true, note: `set ${paths.length} file${paths.length === 1 ? "" : "s"} on ${ref}` };
}

/**
 * The upload verb, two routes:
 *  - `ref` names a visible `<input type=file>` → the files are set on it directly;
 *  - no `ref` → the next file chooser a click opens is answered with these files, armed like
 *    the dialog verb because a native chooser blocks the page.
 */
export const UPLOAD_VERB: VerbSpec = {
  kind: "upload",
  schema: Type.Object({
    kind: Type.Literal("upload"),
    paths: Type.Array(Type.String(), {
      description: "Absolute path(s) of the file(s) to upload. They must already exist on this machine.",
      minItems: 1,
    }),
    ref: Type.Optional(Type.String({ description: "A visible file input to fill directly. Omit to answer the next file chooser a click opens." })),
  }),
};

/** The drag verb's schema. Start and destination each take a ref OR coordinates — a slider's
 * knob is an element but its target position usually is not. */
export const DRAG_VERB: VerbSpec = {
  kind: "drag",
  schema: Type.Object({
    kind: Type.Literal("drag"),
    ref: Type.Optional(Type.String({ description: "Element to drag — REQUIRED unless x/y are given (this pair is drag-only; click/hover still require ref or x/y)" })),
    name: Type.Optional(Type.String({ description: "The ref's expected name — an identity check on ref, never a start of its own; a non-control (a list row) has no ref, so take its x/y off a screenshot" })),
    x: Type.Optional(Type.Number({ description: "Drag start x (instead of ref)" })),
    y: Type.Optional(Type.Number({ description: "Drag start y" })),
    toRef: Type.Optional(Type.String({ description: "Element to drop onto — REQUIRED unless toX/toY are given" })),
    toX: Type.Optional(Type.Number({ description: "Destination x (instead of toRef)" })),
    toY: Type.Optional(Type.Number({ description: "Destination y" })),
  }, { description: "Press, drag, release: move sliders, resize handles, reorder/sort items, drag into bins, or select text by dragging across it. Needs a start (ref or x/y) AND a destination (toRef or toX/toY)." }),
};


/** How long a drag end may take to measure before the press: both were located and scrolled into
 *  view a moment earlier, so an element that takes longer than this is not there. */
const DRAG_MEASURE_MS = 2000;
/** ...and how long the grabbed element may take to measure after the release. Short: when the
 *  drop replaced it, it never comes back, and every millisecond here is the caller's. */
const DRAG_LANDED_MS = 500;

/**
 * drag — press, interpolated move, release. Start and destination each resolve from a ref
 * (element center) or raw coordinates. Returns the release point for the journal.
 *
 * Raw mouse events get no actionability scroll, so an off-screen element would measure a
 * negative center and "succeed" into nothing. Both refs are therefore scrolled into view
 * FIRST and measured after — measuring one before scrolling the other lets the second scroll
 * move the first end away. Ends that no single scroll position holds refuse by name.
 */
export async function performDrag(
  page: Page,
  a: Record<string, any>,
  locate: (ref: string, name: string | undefined) => Promise<Locator | null>,
): Promise<{ res: ActResult; point: { x: number; y: number } | null }> {
  /** A ref's locator, scrolled into view; coordinates resolve to no locator at all. */
  const reveal = async (ref: unknown, name: string | undefined, what: string): Promise<Locator | ActResult | null> => {
    if (typeof ref !== "string") return null;
    const loc = await locate(ref, name);
    if (!loc) return { ok: false, note: `no element for ${what} ${ref}` };
    await loc.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
    return loc;
  };
  // Bounded: with no timeout a measurement waits Playwright's 30 s for an element that is gone.
  const center = async (loc: Locator, what: string, ref: unknown): Promise<{ x: number; y: number } | ActResult> => {
    const box = await loc.boundingBox({ timeout: DRAG_MEASURE_MS }).catch(() => null);
    if (!box) return { ok: false, note: `no element for ${what} ${String(ref)}` };
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const hasFromPoint = typeof a.x === "number" && typeof a.y === "number";
  const hasToPoint = typeof a.toX === "number" && typeof a.toY === "number";
  if (!hasFromPoint && typeof a.ref !== "string") return { res: { ok: false, note: `drag needs a start: ref or x/y${typeof a.name === "string" ? " — name only checks a ref, it does not locate one; find() it for a ref, or read x/y off a screenshot for a non-control" : ""}` }, point: null };
  if (!hasToPoint && typeof a.toRef !== "string") return { res: { ok: false, note: "drag needs a destination: toRef or toX/toY" }, point: null };

  // Both scrolls happen before either measurement.
  const fromLoc = hasFromPoint ? null : await reveal(a.ref, a.name, "ref");
  if (fromLoc && "ok" in fromLoc) return { res: fromLoc, point: null };
  const toLoc = hasToPoint ? null : await reveal(a.toRef, undefined, "toRef");
  if (toLoc && "ok" in toLoc) return { res: toLoc, point: null };

  let from: { x: number; y: number };
  if (hasFromPoint) from = { x: a.x, y: a.y };
  else {
    const r = await center(fromLoc as Locator, "ref", a.ref);
    if ("ok" in r) return { res: r, point: null };
    from = r;
  }
  let to: { x: number; y: number };
  if (hasToPoint) to = { x: a.toX, y: a.toY };
  else {
    const r = await center(toLoc as Locator, "toRef", a.toRef);
    if ("ok" in r) return { res: r, point: null };
    to = r;
  }

  // Both ends must be reachable by the pointer at the same time.
  const size = await page.evaluate("({ w: innerWidth, h: innerHeight })").catch(() => null) as { w: number; h: number } | null;
  const outside = (p: { x: number; y: number }) => !!size && (p.x < 0 || p.y < 0 || p.x > size.w || p.y > size.h);
  if (outside(from) || outside(to)) {
    return {
      res: { ok: false, note: `drag needs both ends on screen at once, and (${Math.round(from.x)},${Math.round(from.y)}) → (${Math.round(to.x)},${Math.round(to.y)}) is not — scroll until both are visible, then drag` },
      point: null,
    };
  }
  // Interpolated moves, not a jump: mousemove-driven widgets only follow a pointer that
  // travels, and many arm the drag only after a small movement threshold.
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
  // Where the grabbed element ENDED (a handle at its limit stops short). Reported, not judged:
  // a text-selection drag or a drop into a bin legitimately leaves the start where it was.
  //
  // A drop often REPLACES the grabbed element (a board card re-rendered in its new column), and
  // then there is nothing left to measure: the wait is kept short, and the note says the element
  // is gone instead of leaving the landing out, so the caller looks for it under a new ref.
  let landed = "";
  if (fromLoc) {
    const box = await (fromLoc as Locator).boundingBox({ timeout: DRAG_LANDED_MS }).catch(() => "gone" as const);
    if (box === "gone" || !box) {
      landed = ` — ${String(a.ref)} is no longer ${box === "gone" ? "on the page" : "visible"} (the drop removed, re-rendered or hid it), `
        + "so where it landed was not measured: re-observe to find it under its new ref";
    } else {
      const end = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const off = Math.round(Math.hypot(end.x - to.x, end.y - to.y));
      const moved = Math.round(Math.hypot(end.x - from.x, end.y - from.y));
      landed = moved < 2
        ? ` — ${String(a.ref)} did not move`
        : off < 2
          ? ` — ${String(a.ref)} followed to the release point`
          : ` — ${String(a.ref)} now sits at (${Math.round(end.x)},${Math.round(end.y)}), ${off}px short of the release point`;
    }
  }
  return {
    res: {
      ok: true,
      note: `dragged (${Math.round(from.x)},${Math.round(from.y)}) → (${Math.round(to.x)},${Math.round(to.y)})${landed}`,
      journal: { fromX: Math.round(from.x), fromY: Math.round(from.y) },
    },
    point: to,
  };
}
