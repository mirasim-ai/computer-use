/**
 * BrowserDriver — ComputerUseDriver over playwright-core via CDP: the observe/act primitives.
 * The other slice of the class — connection, tab claim and ownership — is
 * {@link BrowserDriverCore} (`driver-core.ts` → `driver-tabs.ts` → `driver-connect.ts`), with the
 * verbs in `driver-verbs.ts` between it and this file; those headers map the chain and the ladder.
 */

import { Type } from "typebox";
import type { Page } from "playwright-core";
import { type ActResult, type HeaderChanges, type OwnershipResource, type Snapshot, type TargetInfo, SurfaceUnreadableError, text, type ToolResult, type VerbSpec, type Verdict } from "../types.ts";
import { NO_TAB_OPEN_NOTE, NO_TAB_YET_NOTE, PAUSED_BY_USER, accessMissNote, userTabCloseRefusal } from "./messages.ts";
import { PASTE_VERB, SELECT_OPTION_VERB } from "../chromium/actions-value.ts";
import { SELECT_TEXT_VERB } from "../chromium/select-text.ts";
import { DIALOG_VERB, DRAG_VERB, UPLOAD_VERB } from "../chromium/actions.ts";
import { RUN_JS_CODE_DESC, RUN_JS_MAX_MS, RUN_JS_MIN_MS, RUN_JS_MS_DESC } from "../chromium/run-js.ts";
import { BrowserDriverVerbs } from "./driver-verbs.ts";
import { previewPage } from "../chromium/preview.ts";
import { withPageCapture } from "../chromium/shot.ts";
import { DOWNLOAD_VERB } from "./downloads.ts";
import { bridgeAccess, bridgeRequest, bridgeTabs, closeBridgeTab, holdOnlyBridgeTab, restoreBridgeTab } from "./bridge-tabs.ts";
import type { ExtensionAccess } from "./bridge/model-core.ts";
import { pageTargetInfo } from "./tabs.ts";
import { boundedTitle } from "../chromium/bounded-title.ts";

/** How long `close()` waits for the journal's queued line (one evidence shot's worth: the shot
 *  itself is capped at 4s, and a whole run's exit must not hang on an observer channel). */
const JOURNAL_DRAIN_MS = 5_000;

/** How long dropping the connection may take when a session is abandoned ({@link BrowserDriver.abandon}). */
const DISCONNECT_MS = 2_000;

/** A surface name that is really an address: a scheme, or a host (localhost, an IP, any name)
 *  with a port — what a model passes when the task told it where the app runs. */
const URLISH = /^(?:[a-z][a-z\d+.-]*:\/\/|(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:]+\])(?::\d+)?(?:[/?#]|$)|[\w.-]+:\d+(?:[/?#]|$))/i;

/** A bridge tab this session holds no page for, named by Chrome's tab id and the browser session
 *  that id belongs to — stable across binding and releasing it, so a handle outlives both. */
const DORMANT_ID = /^tab:(\d+):(.*)$/;

type DormantTab = { id: string; tabId: number; targetId: string; browserSession: string };

export class BrowserDriver extends BrowserDriverVerbs {
  /**
   * A user's tab on the extension bridge, selected but not yet attached: the bridge attaches only
   * the agent's tabs and those a session binds (bridge/model-core.ts `wants`), so binding one of the
   * rest selects it here, and {@link prepareTarget} attaches it once ownership is held.
   */
  private dormantSelection: DormantTab | null = null;
  /** The pages that are user's tabs this session borrowed (bound, or a popup of one), as the
   *  bridge named them ({@link syncHeld}): what going idle turns back into a selection. */
  private borrowed = new Map<Page, DormantTab>();
  /** The page {@link syncHeld} last told the bridge this session is on; null: nothing told yet. */
  private reported: Page | undefined | null = null;
  /** The bridge has no `Mirasim.holdOnly` (an older one, which attaches every tab): stop asking. */
  private holdUnsupported = false;
  /** The user's access settings, as the last listing on the bridge carried them. */
  private access: ExtensionAccess | null = null;
  /** Verbs in progress: above 0 a `perform` is the driver's own, run inside the model's verb. */
  private performing = 0;

  override async activeTarget(): Promise<string | null> {
    return this.dormantSelection?.id ?? super.activeTarget();
  }

  override async ownershipResources(): Promise<OwnershipResource[]> {
    if (this.dormantSelection) return [{ key: `chromium:${this.dormantSelection.targetId}`, mode: "exclusive" }];
    return super.ownershipResources();
  }

  override async prepareTarget(): Promise<void> {
    const selected = this.dormantSelection;
    if (!selected) return;
    const { page, reloaded, viewport } = await restoreBridgeTab(this.browser!, selected.tabId, selected.targetId, selected.browserSession);
    this.tabs.nameId(page, selected.id);
    this.borrowed.set(page, selected);
    this.setActive(page);
    this.reported = page; // the bridge holds it for us already (restoreTab)
    this.dormantSelection = null;
    this.resetObservationState();
    if (!reloaded) return;
    const size = await page.evaluate("({ width: innerWidth, height: innerHeight })") as { width: number; height: number };
    if (size.width <= 0 || size.height <= 0) {
      // Reuse the viewport verb and its disconnect cleanup; no activation or native input.
      // With no measurable peer, the verb's documented default supplies a working viewport.
      const resized = await this.perform("viewport", viewport ?? {});
      if (!resized.ok) throw new SurfaceUnreadableError(`The restored tab has no usable viewport: ${resized.note ?? "resize failed"}`);
      this.appendNote("Chrome restored this background tab with a zero-size viewport; applied a temporary viewport, cleared when this driver disconnects.");
    }
    this.appendNote("Chrome had unloaded this tab; restored the same tab in the background. Read its current state before continuing.");
  }

  /** On the extension bridge, where a user's tab is attached only while a session drives it. */
  private onBridge(): boolean {
    return !this.tab && !this.attached && !this.managedProfileDir && this.browser?.version() === "mirasim-bridge";
  }

  /**
   * Tell the bridge which tab this session is on, whenever that changed: it lets go of every
   * other user's tab the session borrowed (a bound tab it moved off, a popup of one), by Chrome's
   * tab id — so a page object a cross-process navigation replaced is let go of all the same. A
   * borrowed page is named by its tab (`tab:<id>:<session>`) unless it was already listed, so the
   * handle keeps working after the page is let go of: binding it attaches the tab again.
   */
  private async syncHeld(): Promise<void> {
    if (this.holdUnsupported || !this.onBridge()) return;
    const page = this.active && !this.active.isClosed() ? this.active : undefined;
    if (page === this.reported) return;
    this.reported = page;
    for (const p of [...this.borrowed.keys()]) if (p.isClosed()) this.borrowed.delete(p);
    try {
      const targetId = page ? (await pageTargetInfo(page)).targetId : undefined;
      const res = await holdOnlyBridgeTab(this.browser!, targetId);
      if (!page || !targetId || !res.held || res.tabId === undefined || !res.browserSession) return;
      const id = `tab:${res.tabId}:${res.browserSession}`;
      // A page already listed under a `tN` keeps it: the model holds that id.
      this.borrowed.set(page, { id: this.tabs.nameId(page, id, true), tabId: res.tabId, targetId, browserSession: res.browserSession });
    } catch (e) {
      // A bridge too old to answer attaches every tab anyway; a gone one holds nothing.
      if (/wasn't found|not found|unknown method/i.test(String(e))) this.holdUnsupported = true;
      this.reported = null;
    }
  }

  /**
   * Idle: the user's tab this session was on goes back to the bridge, and stays selected — the
   * next bind attaches it again under the same id ({@link prepareTarget}), so nothing the model
   * holds goes stale but its refs.
   */
  override async releaseIdle(): Promise<void> {
    await this.syncHeld();
    const active = this.active;
    const selected = active ? this.borrowed.get(active) : undefined;
    if (!selected) return;
    this.setActive(undefined);
    this.borrowed.clear();
    await this.syncHeld();
    this.dormantSelection = selected;
    this.resetObservationState();
  }

  protected override page(): Page {
    if (this.dormantSelection) throw new SurfaceUnreadableError(`Tab ${this.dormantSelection.id} has not been restored; no other page was observed or operated.`);
    return super.page();
  }

  protected override adoptWhenReal(page: Page): void {
    if (!this.dormantSelection) super.adoptWhenReal(page);
  }
  protected override previewTarget() {
    if (this.dormantSelection) return Promise.resolve(null);
    if (!this.browser?.isConnected() || !this.active || this.active.isClosed() || !this.cdpUrl) return Promise.resolve(null);
    return previewPage(this.active, this.cdpUrl, "browser");
  }
  readonly platform = "browser";

  /** Close only tabs owned by this managed session unless the user chose to keep them. Attached
   * user Chrome is left alone; the host lifecycle still disconnects the driver afterwards. */
  override async turnEnded(info: { sessionId: string; turnId: string; hookEventName: string; keepBrowserTabs?: boolean }): Promise<void> {
    if (this.attached || info.keepBrowserTabs === true) return;
    const own = await this.ownPages().catch(() => []);
    for (const page of own) await page.close().catch(() => {});
    if (own.length) {
      this.closedItsLastTab = true;
      this.resetObservationState();
    }
  }

  // ── Declared variance ───────────────────────────────────────────────────────

  override extraVerbs(): VerbSpec[] {
    const verbs: VerbSpec[] = [
      { kind: "open_url", schema: Type.Object({ kind: Type.Literal("open_url"), url: Type.String({ description: "Full URL to open. Only URLs that appeared on a page or were given in the task — never guess domains." }) }) },
      { kind: "activate", schema: Type.Object({ kind: Type.Literal("activate") }, { description: "Bring this browser tab and its window to the foreground. This changes the user's foreground window: explain the effect and obtain permission unless it is already authorized. focus() only selects the target. Embedded writes normally wait for the person to yield the window; activate() is an explicit foreground handoff, revoked by subsequent human input. Do not use it to bypass an input wait without the user handing over control." }) },
      { kind: "back", schema: Type.Object({ kind: Type.Literal("back") }) },
      { kind: "reload", schema: Type.Object({ kind: Type.Literal("reload") }) },
      // A second tab of the session's own, on request. Popups a page opens are adopted where the
      // browser allows it, but in extension mode the bridge collects only tabs the agent itself
      // created — so multi-tab work needs a verb that creates one deliberately.
      { kind: "new_tab", schema: Type.Object({
        kind: Type.Literal("new_tab"),
        url: Type.Optional(Type.String({ description: "URL to open in it; omit for a blank tab" })),
      }, { description: "Open a NEW tab of this session's own. The tab the handle is on keeps its state, and both are listed afterwards. It answers with a note naming the new tab's id, not a handle; the handle it was called on stays on its own tab and acts there, so bind the new one with computer.surface('<that id>')." }) },
      // The counterpart of new_tab: in extension mode the session's tabs sit in the USER'S
      // window, and every one left behind is litter in a borrowed browser. A VERB, deliberately
      // with no lifecycle behind it: most hosts announce no turn end, `extension/group.js` makes
      // the group DURABLE so the next session adopts what is in it, and a tab can be waiting for
      // the person (a security-key prompt) when the turn ends. So nothing closes them, and the
      // description has the model close them only when its host states a policy that asks for it
      // (Mirasim says it in call results) or the user asks. By default they stay: a model that
      // tidied up "once the job was done" closed its tab between turns of one task and had to
      // reopen it for the next.
      { kind: "close_tab", schema: Type.Object({
        kind: Type.Literal("close_tab"),
        id: Type.Optional(Type.String({ description: "Tab id from computer.surfaces(); omit to close the one you are on" })),
        all: Type.Optional(Type.Boolean({ description: "Close every tab this session opened or claimed — for a tidy-up the host's tab policy or the user asks for. Never the user's own, whatever else is set. Refused together with id." })),
        confirmed: Type.Optional(Type.Boolean({ description: "Only for a tab marked (user's): you ASKED the user in the conversation and they said yes. Never set it because closing would be convenient — the first refusal tells you to ask, and asking is the point." })),
      }, { description: "Close a tab: the tabs you open outlive your turn and nothing closes them for you. Leave them open unless the host states a tab policy that asks you to close them, or the user asks — the person may want to see the page, and a later turn may need it again. Never close a page that is waiting for the person (a sign-in, a security-key or 2FA prompt, a form for them to confirm). This session's own always; one of the user's (marked (user's) in the listing) only after you asked them in the conversation and they agreed — then pass confirmed: true." }) },
      // The one thing a virtualized list actually responds to. See the perform branch for the
      // measurement and for why the order (set, THEN navigate) is the whole contract.
      { kind: "viewport", schema: Type.Object({
        kind: Type.Literal("viewport"),
        width: Type.Optional(Type.Number({ description: "Viewport width in CSS pixels (default 1200)" })),
        height: Type.Optional(Type.Number({ description: "Viewport height in CSS pixels — this is the one that decides how much of a long list exists (default 1700)" })),
        reset: Type.Optional(Type.Boolean({ description: "Put the tab back to the real window size" })),
      }, { description: "Give THIS tab a viewport of your own size, so a virtualized list (a feed, a search page, a long transcript) mounts more of itself per read. Set it BEFORE opening the page: rows mount against the viewport in effect at load." }) },
      // What the PAGE knows about itself (localStorage, its own variables, an API it exposes) is
      // on no screen, so no verb can be shaped for it (chromium/run-js.ts has the line it must not
      // cross). Not in the grounding text: a channel to reach for, never the route to a control.
      { kind: "run_js", readOnly: true, schema: Type.Object({
        kind: Type.Literal("run_js"),
        code: Type.String({ description: RUN_JS_CODE_DESC }),
        ms: Type.Optional(Type.Integer({ minimum: RUN_JS_MIN_MS, maximum: RUN_JS_MAX_MS, description: RUN_JS_MS_DESC })),
      }, { description: "Ask the PAGE something no observation carries — read its data in bulk, its stored state, or an API it exposes. This is a stranger's site holding the user's logged-in session: read and compute here, act through the interaction verbs." }) },
      DRAG_VERB, // press-drag-release; schema lives beside its implementation in actions.ts
      DIALOG_VERB, // arms the answer for the dialog the NEXT action raises (DialogArming)
      UPLOAD_VERB, // fills a file input, or arms the next file chooser
      DOWNLOAD_VERB,
      SELECT_OPTION_VERB,
      SELECT_TEXT_VERB,
      PASTE_VERB,
    ];
    return verbs;
  }

  /** Both observation channels answer plainly while the session holds no tab. They are the only
   * paths that must not throw for it: the repl takes one observation at the end of EVERY run, so
   * a close_tab({all}) that ends a job would otherwise report itself as a failed re-observation —
   * and a run on the user's browser that only listed tabs holds none yet ({@link NO_TAB_YET_NOTE}).
   * Everything else reaches {@link page} and gets the same note from there. */
  override async observeElements(opts: { prefix?: string; afterAction?: string } = {}): Promise<ToolResult> {
    const none = await this.noTabNote();
    if (none) return this.noTabObservation(none, opts.prefix);
    try { return await super.observeElements(opts); }
    catch (e) { throw await this.userPaused() ? new Error(PAUSED_BY_USER) : e; }
  }

  override async observeImage(opts: Parameters<BrowserDriverVerbs["observeImage"]>[0] = {}): Promise<ToolResult> {
    const none = await this.noTabNote();
    if (none) return this.noTabObservation(none);
    try { return await super.observeImage(opts); }
    catch (e) { throw await this.userPaused() ? new Error(PAUSED_BY_USER) : e; }
  }

  /** Why the session holds no tab, or null when it holds one. Connects first: before that,
   *  `active` is unset in every mode, and only a connected session can be said to hold none. */
  private async noTabNote(): Promise<string | null> {
    if (this.closedItsLastTab) return NO_TAB_OPEN_NOTE;
    if (this.dormantSelection) return null;
    await this.ensure();
    return this.active ? null : NO_TAB_YET_NOTE;
  }

  override async heldNothing(): Promise<"closed" | "not-yet" | null> {
    if (this.closedItsLastTab) return "closed";
    if (this.dormantSelection) return null;
    await this.ensure();
    return this.active ? null : "not-yet";
  }

  private noTabObservation(note: string, prefix?: string): ToolResult {
    // A one-shot fact rides this too (a browser change behind the bridge leaves the session here).
    const pending = this.takePendingNote();
    return text(`${prefix ? `${prefix}\n` : ""}${pending ? `NOTE: ${pending}.\n` : ""}${note}.`, { verdict: "unknown" });
  }

  /** A page's refs live in the document, so they die with it. */
  protected override staleRefCause(): string {
    return "it predates a navigation, a reload or a tab switch";
  }

  /**
   * A URL handed to computer.surface() is a page the model meant to OPEN: binding never navigates,
   * and a tab is named by id or title, so the bare listing left it to work out why it missed.
   */
  override explainMiss(query: string): string | null {
    // The listing just before the miss carried the user's settings: a tab they did not hand over is
    // not a tab that is not open.
    const limited = this.access ? accessMissNote(this.access) : null;
    const q = query.trim();
    if (!URLISH.test(q)) return limited;
    const url = JSON.stringify(/^[a-z][a-z\d+.-]*:\/\//i.test(q) ? q : `http://${q}`);
    const byUrl = "mirasim-cu: computer.surface() binds a tab that is already open, by its id or title — never by URL — "
      + "and opens nothing. Bind a tab and go there: const w = await computer.surface('<id>'); "
      + `await w.openUrl({url: ${url}}) — or await w.newTab({url: ${url}}) to leave that tab as it is.`;
    return limited ? `${byUrl}\n${limited}` : byUrl;
  }

  override promptFragment(): string {
    // Both routes out of a viewport-clipped list are named, find() first: with scrolling as the
    // only one named, the model scrolled even after a query handed it the ref. This text is NOT
    // free: it is the MCP initialize `instructions` (entries/mcp.ts), resident in every session,
    // so runtime facts belong in the observation instead.
    return "Grounding: observations are text lists of interactive elements with refs, for the CURRENT viewport only. " +
      "Act by ref from the latest observation. When what you want is NOT in the list: if you can name it, " +
      "w.find('<name>') searches EVERY control on the page and hands back a handle — act on it " +
      "directly, the click scrolls it into view, so do not scroll first. Scroll only to discover what you cannot name. " +
      "Observations may show only changes since the previous one; refs stay valid across observations (until navigation). " +
      "Use w.text() to read full page text.";
  }

  // ── Primitives ──────────────────────────────────────────────────────────────

  async listTargets(): Promise<TargetInfo[]> {
    await this.ensure();
    // A managed browser that is not running yet: nothing to list, and nothing launched to list it.
    if (!this.browser) return [];
    // Refresh metadata before reading Page objects: reconciliation may retire a renderer
    // Chrome just discarded, and no title read should revive it as a side effect.
    const { dormant, browserSession, access } = !this.tab && !this.attached && !this.managedProfileDir
      ? await bridgeTabs(this.browser!) : { dormant: [], browserSession: null, access: null };
    this.access = access;
    // The listing carries the bridge's nonce for free: a session holding no tab learns of a
    // browser change here, not only one whose bound tab vanished (driver-connect.ts).
    this.noteBridgeSession(browserSession);
    // Every visible tab, each marked with whether it is THIS SESSION'S. Hiding the user's tabs
    // would protect nothing; ownership does: `own: false` cannot be closed.
    const own = new Set(await this.ownPages());
    const pages = await this.visiblePages();
    // Before any of them is given an id: a tab back under a new page object keeps the one it had.
    await this.tabs.identify(pages);
    const targets: TargetInfo[] = await Promise.all(pages.map(async (p) => ({
      id: this.tabId(p), kind: "tab" as const,
      title: (await boundedTitle(p)) || p.url(), active: !this.dormantSelection && p === this.active,
      own: own.has(p), mine: this.tabs.owns(p),
    })));
    // Preserve named-slot and attached-window visibility: only an unrestricted extension
    // connection can discover the user's other tabs — the ones it holds no page for, unloaded or not.
    for (const tab of dormant) {
      const id = `tab:${tab.tabId}:${tab.browserSession}`;
      const title = tab.title || tab.url;
      targets.push({ id, kind: "tab", title: tab.unloaded ? `${title} [unloaded — use this handle to restore in background]` : title,
        active: this.dormantSelection?.id === id, own: false, ...(tab.unloaded ? { unloaded: true } : {}) });
    }
    return targets;
  }

  protected override noteBridgeSession(session: string | null): boolean {
    const switched = super.noteBridgeSession(session);
    // A dormant tab was selected, or bound, by the previous browser's tab id; it names nothing now.
    if (switched) {
      this.dormantSelection = null;
      this.borrowed.clear();
      this.reported = null;
    }
    return switched;
  }

  override async actionResources(kind: string, args: Record<string, unknown>): Promise<OwnershipResource[]> {
    if (kind !== "close_tab") return [];
    const id = typeof args.id === "string" ? args.id.replace(/^browser\//, "") : null;
    const pages = args.all ? await this.ownPages() : id
      ? (await this.visiblePages()).filter(p => this.tabId(p) === id) : [this.page()];
    return Promise.all(pages.filter(p => !p.isClosed()).map(p => this.pageOwnership(p)));
  }

  async focusTarget(id: string): Promise<ActResult> {
    await this.ensure();
    const res = await this.selectTarget(id);
    await this.syncHeld();
    return res;
  }

  /** Every verb can move the session to another tab (new_tab, close_tab, a popup adopted). */
  override async perform(kind: string, a: Record<string, any>): Promise<ActResult> {
    // An action is starting, for the `dialog` verb's answer (DialogArming): the model's verb, not
    // one this driver runs for itself inside it (restoring a tab resizes it with `viewport`).
    if (!this.performing && kind !== "dialog") {
      const dropped = this.dialogArming.actionStarts(kind);
      if (dropped) this.appendNote(dropped);
    }
    this.performing++;
    try {
      const res = await super.perform(kind, a);
      return !res.ok && await this.userPaused() ? { ...res, note: PAUSED_BY_USER } : res;
    } catch (e) {
      throw await this.userPaused() ? new Error(PAUSED_BY_USER) : e;
    } finally {
      this.performing--;
      await this.syncHeld();
    }
  }

  /** An answer the `dialog` verb armed never carries into the next call; the next result says so. */
  override endCall(): void {
    const dropped = this.dialogArming.callEnds();
    if (dropped) this.appendNote(dropped);
  }

  /**
   * Asked only after something failed: a paused extension refuses every command, and Playwright
   * rewrites the refusal of an evaluate into "Execution context was destroyed", which would send
   * the model chasing a navigation that never happened.
   */
  private async userPaused(): Promise<boolean> {
    if (!this.onBridge()) return false;
    return (await bridgeAccess(this.browser!))?.paused === true;
  }

  private async selectTarget(id: string): Promise<ActResult> {
    let res: ActResult = { ok: false, note: `no target with id ${id}; call computer.surfaces() for current ids` };
    // A managed browser not running yet has no tab to switch to (driver-connect.ts `ensure`).
    if (!this.browser) return res;
    // Visible, not own: switching INTO the user's tab is the point of seeing it. What stays
    // refused is closing it — see the close_tab branch.
    const visible = await this.visiblePages();
    await this.tabs.identify(visible);
    for (const p of visible) {
      if (p.isClosed() || this.tabId(p) !== id) continue;
      this.dormantSelection = null;
      this.setActive(p);
      // Binding a tab ends the dormancy close_tab left behind; left set, `page()` would refuse
      // every read and act on the tab just bound (new_tab included).
      this.closedItsLastTab = false;
      // NOTHING is raised: `bringToFront()` activates the whole application, and CDP needs no
      // frontmost tab. Raising a window is for a person (the host's preview card).
      res = { ok: true };
      break;
    }
    // A listed tab with no page here: selected now, attached by prepareTarget once ownership is held.
    const dormant = res.ok ? null : DORMANT_ID.exec(id);
    if (dormant && !this.tab && !this.attached && !this.managedProfileDir && this.browser!.version() === "mirasim-bridge") {
      const tabId = Number(dormant[1]);
      const browserSession = dormant[2]!;
      const { targetId } = await bridgeRequest<{ targetId: string }>(this.browser!, "Mirasim.tabTarget", { tabId, browserSession });
      this.dormantSelection = { id, tabId, targetId, browserSession };
      this.setActive(undefined);
      this.closedItsLastTab = false; // holds a target again — see the visible-tab branch above
      return { ok: true };
    }
    // Journaled: a tab switch changes what every later line's url and shot MEAN.
    this.journal?.publishAction("focus", { target: id }, null, res);
    return res;
  }

  /** close_tab on a listed tab this session holds no page for: the same refusal as for any user
   *  tab, and once confirmed, closed through the bridge without attaching to it. */
  protected override async closeDormantTab(id: string, confirmed: boolean): Promise<ActResult | null> {
    const dormant = DORMANT_ID.exec(id);
    if (!dormant || !this.browser || this.browser.version() !== "mirasim-bridge") return null;
    if (!confirmed) return { ok: false, note: userTabCloseRefusal(this.shownId(id)) };
    if (this.dormantSelection?.id === id) this.dormantSelection = null;
    try { await closeBridgeTab(this.browser, Number(dormant[1]), dormant[2]!); }
    catch (e) { return { ok: false, note: `could not close tab ${this.shownId(id)}: ${e instanceof Error ? e.message : String(e)}` }; }
    return { ok: true, note: `closed tab ${this.shownId(id)} — the user's own, closed on the agreement you reported; the target is unchanged` };
  }

  /** Drop the connection first: every command still pending is waiting on it, and `close()`
   *  below asks the pages things (a viewport put back, a blank tab closed) that a page which
   *  stopped answering never finishes. With the connection gone those steps find nothing to ask. */
  override async abandon(): Promise<void> {
    const browser = this.browser;
    if (browser) await Promise.race([browser.close().catch(() => {}), new Promise((r) => setTimeout(r, DISCONNECT_MS))]);
    await super.abandon();
  }

  async close(): Promise<void> {
    // Disconnecting releases every tab this client held, borrowed ones included (bridge removeClient).
    this.dormantSelection = null;
    this.dialogArming.clear();
    this.fileChooser.clear();
    this.borrowed.clear();
    this.reported = null;
    await this.downloads.close();
    // The journal's pending line screenshots through the page handle we are about to drop, so
    // it lands FIRST (bounded, never fatal: journal.drain).
    await this.journal?.drain(JOURNAL_DRAIN_MS);
    // Put every tab we resized back first: the "mirasim" group is durable, so a tab left at a
    // size the user never chose would outlive this session on their screen.
    for (const page of this.overridden) {
      if (page.isClosed()) continue;
      await withPageCapture(page, () => this.cdpFor(page).then((s) => s.send("Emulation.clearDeviceMetricsOverride"))).catch(() => {});
    }
    this.overridden.clear();
    // An endpoint we did not launch opens the session a fresh tab (tabs.ts `claimSessionTab`) and
    // keeps every tab after we disconnect, so one nobody used was left behind per session
    // (measured: 17 sessions, 17 blank tabs). Close only what is ours AND still blank — there is
    // nothing in it to lose. Named tabs are claims meant to be found again, so they stay.
    if (!this.managedProfileDir && !this.tab && this.browser) {
      for (const page of await this.ownPages().catch(() => [])) {
        if (page.url() === "about:blank") await page.close().catch(() => {});
      }
    }
    // The pages stay open; what was put into them to open their tabs for them does not.
    await this.removePageTabs();
    // Disconnect only — never close the browser. Attached ones belong to the user; the managed
    // one is a device that outlives the command: its profile keeps logins and its published
    // port lets the next session adopt it instead of paying a launch (acquire.ts).
    await this.browser?.close().catch(() => {});
    this.browser = null;
    this.resetObservationState();
    this.resetPageState();
    await this.disconnected();
  }

  /** Frozen verdicts go to the journal too — see `ActionJournal.publishVerdict` (journal.ts). */
  protected override journalVerdict(verdict: Verdict): void {
    this.journal?.publishVerdict(verdict);
  }

  /**
   * A blank surface says so IN the observation, not only when a locate misses: an empty list on
   * about:blank reads as a page not yet rendered, and the model spends a step observing again.
   * The line names the way out: another tab holds the page, or nothing has been opened.
   *
   * Gated on the ACTUAL surface being blank and empty, never on a knob: `COMPUTER_USE_TAB` is the
   * durable tab claim, so keying on it would fire on a named surface that re-adopted a real page.
   */
  protected override renderHeadLines(s: Snapshot, targets: TargetInfo[], targetsUnchanged = false, changes?: HeaderChanges): string[] {
    const lines = super.renderHeadLines(s, targets, targetsUnchanged, changes);
    if (s.url === "about:blank" && s.elements.length === 0 && !s.text) {
      // Titles come from `title || url`, so a blank tab reads as its url here.
      const elsewhere = targets.some((t) => t.title !== "about:blank");
      lines.push(elsewhere
        ? "NOTE: this tab is blank — your page may be in another tab; computer.surfaces() lists it — act through its handle."
        : "NOTE: this tab is blank and nothing has been opened in it — navigate (openUrl({url})) instead of observing again.");
    }
    return lines;
  }

  /** Non-empty only when the active tab is about:blank while another tab has content. */
  protected override async blankSurfaceHint(): Promise<string> {
    try {
      if (this.page().url() !== "about:blank") return "";
      const others = (await this.ownPages()).some((p) => p !== this.page() && p.url() !== "about:blank");
      return others
        ? "the active tab is a blank page — your page may be in another tab; computer.surfaces() lists it — act through its handle"
        : "";
    } catch {
      return "";
    }
  }
}
