/**
 * Getting CONNECTED: the endpoint ladder, the context wiring, and the tab claim — everything
 * between "a session was asked for a browser" and "we hold a live page that is ours".
 *
 * The chain is `ChromiumPageDriver` → `BrowserDriverCore` → `BrowserDriverTabs` (which page is
 * ours) → this → `BrowserDriverVerbs` (the verbs) → `BrowserDriver`; everything here CALLS the
 * ownership slice, never the reverse.
 *
 * Connection is lazy. A caller-provided endpoint is strict (explicit sessions stay
 * deterministic); otherwise the environment hint, the conventional local endpoint, then the
 * managed Chrome, adopt-or-launch on a persistent profile (acquire.ts has the ladder).
 */

import type { Browser, Frame, Page } from "playwright-core";
import { connectBrowserCdp } from "./cdp-connection.ts";
import { unansweringTabs } from "./stalled-tabs.ts";
import { acquireManagedBrowser, adoptManagedBrowser, openBlankTab, publishTabIdentity } from "./acquire.ts";
import { ownedTabsStore } from "./owned-tabs.ts";
import { acquireBridge, bridgeJustStarted, extensionHeldElsewhere, waitForExtension } from "./bridge/acquire-bridge.ts";
import { claimIsolatedTab, claimNamedTab, claimSessionTab, newBackgroundPage, newBackgroundPageIn, opensAt, pageForTarget, pageTargetInfo, stampTab } from "./tabs.ts";
import { bridgeBrowserSession } from "./bridge-tabs.ts";
import { BROWSER_SWITCHED_NOTE, endpointStalledTabs, isBridgeExtensionGone, msgBridgeExtensionElsewhere, msgBridgeExtensionGone, msgBridgeJustStarted, msgEndpointUnavailable, REOPENED_NOTE, SURFACE_REIDENTIFIED_NOTE, TAB_DETACHED_NOTE, TAB_REOPENED_AFTER_SELF_CLOSE_NOTE, TAB_REOPENED_NOTE, tabRefusedNote, tabUnansweredNote } from "./messages.ts";
import { SurfaceUnreadableError } from "../types.ts";
import { PAGE_TAB_ANSWER, PAGE_TABS_BINDING, PAGE_TABS_HOLD, PAGE_TABS_JS, PAGE_TABS_OFF } from "./page-tabs.ts";
import { landedNote, NAV_TIMEOUT_MS, navVerdict } from "./navigate.ts";
import { ActionJournal } from "./journal.ts";
import { captureEvidenceShot } from "../chromium/shot.ts";
import { pageOpenedNote, pageTabFailedNote, REIDENTIFIED_WHY } from "./driver-core.ts";
import { BrowserDriverTabs } from "./driver-tabs.ts";
import { answerJsDialog } from "../chromium/js-dialogs.ts";

/** How long a disconnect waits for the pages to give the page-tabs script up, and a verb for a
 *  page to take it. */
const PAGE_TABS_WAIT_MS = 1_500;

/** How long a connect may take before the browser is asked whether one of its tabs is holding it up. */
const SLOW_CONNECT_MS = 4_000;

/** The endpoint answers, and a tab of it does not: nothing a blank tab or a retry gets past. */
class StalledTabs extends Error {}

/** A verb about to open a page (`open_url` / `new_tab`): what it opens, when it names a page. */
export interface Opening {
  url?: string;
}

export abstract class BrowserDriverConnect extends BrowserDriverTabs {
  /**
   * The tab this session just opened ON its page (tabs.ts `opensAt`), whose navigation is already
   * under way: the open_url that asked for it waits for that load instead of navigating again,
   * then stamps the tab with the session's claim (`stamp`), which a page mid-load can refuse.
   */
  protected preOpened: { page: Page; url: string; stamp: string | null } | null = null;

  private endpoints(): string[] {
    const urls = this.explicit ? [this.cdpUrl] : [this.cdpUrl, this.fallbackCdpUrl];
    return [...new Set(urls.filter((url): url is string => !!url))];
  }

  /**
   * Have the session connected, and on its tab when it has one. `opening`: the call is a verb that
   * opens a page, so a managed browser that is not running is launched for it — on that page.
   * Without it a managed browser is only ADOPTED: a listing or an observation before anything
   * was opened launched one, whose first window then sat blank until the agent named a page.
   */
  protected async ensure(opening?: Opening): Promise<void> {
    // Every path below reaches the browser through the endpoint, so one wrapper covers them all:
    // a bridge whose extension has gone is UNREADABLE, not failed (see msgBridgeExtensionGone).
    try {
      await this.ensureInner(opening);
    } catch (e) {
      if (isBridgeExtensionGone(e)) throw new SurfaceUnreadableError(await this.extensionGoneMessage());
      throw e;
    }
  }

  /** The extension-gone refusal, sharpened when this session found the bridge itself. */
  private async extensionGoneMessage(): Promise<string> {
    if (!this.cfg.extension || this.cfg.cdpUrl) return msgBridgeExtensionGone();
    const owner = await extensionHeldElsewhere(this.cfg.home);
    if (owner) return msgBridgeExtensionElsewhere(owner);
    return bridgeJustStarted(this.cfg.home, 90_000) ? msgBridgeJustStarted() : msgBridgeExtensionGone();
  }

  /**
   * Why the bridge could not get back into the tab this session lost, if it recorded a refusal —
   * `Mirasim.attachRefusals` (bridge/model-commands.ts). The re-attach is tried ~150 ms after the
   * detach, so a loss noticed sooner gets one more look. A non-bridge endpoint errors: no record.
   */
  private async attachRefusal(lostUrl: string): Promise<{ reason: string; unanswered?: boolean } | null> {
    if (!this.browser) return null;
    // A tab that never left about:blank has no address to match a refusal by; the one record that
    // still fits it is a tab the bridge let go of for not answering, written before the loss.
    const named = !!lostUrl && lostUrl !== "about:blank";
    for (let look = 0; look < (named ? 2 : 1); look++) {
      if (look) await new Promise((r) => setTimeout(r, 500));
      try {
        const session = await this.browser.newBrowserCDPSession();
        try {
          const res = await (session as unknown as { send(m: string): Promise<{ refusals?: { url: string; reason: string; unanswered?: boolean }[] }> })
            .send("Mirasim.attachRefusals");
          const hit = (named ? res.refusals?.find((r) => r.url === lostUrl) : undefined) ?? res.refusals?.findLast((r) => r.unanswered);
          if (hit) return hit;
        } finally {
          await session.detach().catch(() => {});
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * Record the bridge's browser-session nonce, and act on a CHANGE of it.
   *
   * The extension bridge serves one extension at a time (bridge/server.ts `attachExtension`): when
   * the active browser goes, another browser's extension that was waiting takes over, and a
   * restarted browser comes back as a new session; the nonce is the only thing that tells. Measured
   * before this: the bound tab read as merely "closed", a blank tab was opened in the browser that
   * had just connected (one the task never named), and nothing said the browser itself had
   * changed. Now the session is left holding NO tab and the model is told, as on a first connect
   * to the bridge. A null nonce (off the bridge, or a bridge too old to name one) is never a change.
   * Returns whether the browser changed.
   */
  protected noteBridgeSession(session: string | null): boolean {
    if (!session) return false;
    const before = this.bridgeSession;
    this.bridgeSession = session;
    if (!before || before === session) return false;
    this.resetObservationState();
    this.fileChooser.clear();
    this.setActive(undefined);
    this.appendNote(BROWSER_SWITCHED_NOTE);
    return true;
  }

  private async ensureInner(opening?: Opening): Promise<void> {
    if (this.browser?.isConnected()) {
      // Holding no tab is not having lost one: on the extension bridge the session opens none up front.
      if (!this.active) return;
      const open = await this.ownPages();
      // None of our own, but a live tab of the USER'S bound: nothing went away, so there is nothing
      // to reopen — a blank tab here would be one nobody asked for (the session only binds theirs).
      if (!open.length && this.active.isClosed()) {
        // Dormant on purpose: reopening is right for a tab that went away UNDER us, wrong for
        // one this session closed deliberately.
        if (this.closedItsLastTab) return;
        // Not a tab that went away: the whole browser behind the bridge changed. Open nothing there.
        if (this.noteBridgeSession(await bridgeBrowserSession(this.browser))) return;
        // Every window is gone while the process lingers (macOS keeps Chrome alive) — the user
        // closed it. Open a fresh BACKGROUND tab and tell the model. The note is set on every
        // endpoint, not just managed ones: a silent reopen on the bridge or electron yields a
        // right-looking answer about a different page. Only the WORDING varies: "the browser had
        // been closed" would be a lie on a bridge, so the tab wording is the default.
        this.resetObservationState(); // refs died with the closed pages
        const lostUrl = this.active?.url() ?? "";
        // Attached: the window that vanished was OURS, and the user's own windows may well
        // still be on screen — take a new window rather than a tab in one of theirs.
        // First our own tab under a new page object, as a bridged browser hands back on every
        // extension reconnection — found by Chrome's targetId, never by "some open page", which on
        // this endpoint is as likely the user's.
        const reminted = this.attached || this.tab ? null : await this.findReminted();
        const landed = reminted ?? (this.attached ? await this.openOwnWindow()
          : this.tab ? await this.reclaimTab()
          : await newBackgroundPage(this.context));
        this.setActive(landed);
        // The tab it was on comes back as whose it was: its own again, or still not its own.
        if (!reminted) this.claim(landed);
        // What happened is readable from what we landed on: our tab found again, or a re-claimed
        // one with a URL, means nothing closed and the ids were re-minted under us; a blank page
        // means the tab (or browser) really went away.
        const blank = !landed.url() || landed.url() === "about:blank";
        this.pendingNote = reminted || !blank ? SURFACE_REIDENTIFIED_NOTE
          : this.wokeAfterSelfClose ? TAB_REOPENED_AFTER_SELF_CLOSE_NOTE
          : this.managedProfileDir && !this.tab ? REOPENED_NOTE
          : this.explicit && !this.managedProfileDir && !this.attached
            ? ((r) => r?.unanswered ? tabUnansweredNote(r.reason, "a fresh blank tab was claimed")
              : r ? tabRefusedNote(r.reason) : TAB_DETACHED_NOTE)(await this.attachRefusal(lostUrl))
          : TAB_REOPENED_NOTE;
        this.wokeAfterSelfClose = false;
        await this.publishClaim();
      } else if (this.active.isClosed()) {
        // Our tab went away but others remain: a tab close, not a shutdown. Prefer real
        // content: a stray about:blank must not shadow the page the task lives in.
        const real = open.filter((p) => p.url() !== "about:blank");
        const next = real[real.length - 1] ?? open[open.length - 1]!;
        // …unless it is the SAME page under a new object (a bridge reconnection, e.g. after a
        // service-worker eviction): "the tab was closed" would be false of the TAB.
        const known = await this.recognise(next).catch(() => null);
        // Not closed when the bridge let go of it for answering nothing: say which tab, and why.
        const letGo = known === "same" || !this.explicit || this.managedProfileDir || this.attached ? null
          : await this.attachRefusal(this.active.url());
        if (letGo?.unanswered) {
          this.makeActive(next, null);
          this.appendNote(tabUnansweredNote(letGo.reason, "the session is on another of its tabs now, so refs from earlier observations no longer apply"));
        } else this.makeActive(next, known === "same" ? REIDENTIFIED_WHY : "the tab it was on was closed");
      }
      return;
    }
    // Whether a connection this driver held went away under it, as against one it closed itself.
    const dropped = !!this.browser;
    if (this.browser) {
      this.browser = null;
      // The binding and the init script went with that connection: the next one installs them
      // again. Left set, every reconnect drove pages Chrome opened tabs for by itself.
      this.pageTabsInstalled = false;
      // The managed browser died under us; the ladder below relaunches it off-screen, and the
      // model is told so it re-observes instead of trusting stale refs.
      if (this.managedProfileDir) this.pendingNote = REOPENED_NOTE;
      this.resetObservationState();
      this.fileChooser.clear();
      // Its page object died with that connection; the claim below names the next one, or none.
      this.setActive(undefined);
    }

    // Extension mode without a named endpoint: find this home's bridge, or start one. Asked on
    // every (re)connect, so a bridge restarted since the last one is found again.
    if (this.cfg.extension && !this.cfg.cdpUrl) {
      const bridge = await acquireBridge(this.cfg.home);
      this.cdpUrl = bridge.cdpUrl;
      if (!(await waitForExtension(bridge.cdpUrl, bridge.fresh ? 0 : 15_000, this.cfg.home))) throw new SurfaceUnreadableError(await this.extensionGoneMessage());
    }
    const attempted = this.endpoints();
    let lastError: unknown;
    for (const url of attempted) {
      try {
        this.browser = await this.connectPastSlowness(url);
      } catch (e) {
        lastError = e;
        // A browser with zero page targets rejects Playwright's handshake; one blank tab over
        // HTTP revives it. EXTERNAL endpoints only: for the managed browser a closed window is
        // the user's decision.
        if (!(e instanceof StalledTabs) && await openBlankTab(url)) {
          try { this.browser = await connectBrowserCdp(url); }
          catch (retryError) { lastError = retryError; }
        }
      }
      if (this.browser) {
        this.cdpUrl = url;
        break;
      }
    }

    /** The tab a launch just opened for this session (acquire.ts `firstTargetId`). */
    let launchedTarget: string | null = null;
    if (!this.browser && !this.explicit) {
      // The managed browser (acquire.ts): keeps logins and OUTLIVES this process, so the next
      // run attaches through its published port. Throws with guidance when no Chrome exists —
      // never a silent degrade.
      // Not for a session's reads before it opens anything: those only adopt a running browser,
      // and without one the session holds nothing yet — the verb that opens a page launches the
      // browser ON that page. A connection that dropped under the session is relaunched as before.
      // Attached: the user's own Chrome, whose own window is theirs either way.
      const adoptOnly = !opening && !dropped && !this.attached;
      // The first tab opens on the page only where it is the session's own tab: an isolated claim
      // opens its tab in a context of its own, and attached mode a window of its own.
      const firstUrl = !this.attached && !this.tab?.isolated && opensAt(opening?.url) ? opening.url : undefined;
      const acquired = adoptOnly ? await adoptManagedBrowser(this.cfg.profileDir, this.cfg)
        : await acquireManagedBrowser(this.cfg.profileDir, this.cfg, firstUrl ? { firstUrl } : {});
      if (!acquired) return;
      launchedTarget = !this.attached && !this.tab?.isolated ? acquired.firstTargetId ?? null : null;
      this.browser = acquired.browser;
      this.cdpUrl = acquired.cdpUrl;
      this.managedProfileDir = acquired.profileDir;
      this.journal = new ActionJournal(
        acquired.profileDir,
        () => captureEvidenceShot(() => this.page()),
        () => { try { return this.page().url(); } catch { return ""; } }, // a lost page is still an action to record
        this.cfg,
      );
      this.attached = this.cfg.attached;
      // What getting in took, when a tab of the browser had to be closed for it.
      for (const note of acquired.notes ?? []) this.appendNote(note);
    }
    if (!this.browser) {
      const detail = lastError instanceof Error ? lastError.message : String(lastError ?? "unknown error");
      throw new Error(msgEndpointUnavailable(this.cdpUrl ?? "(none)", detail));
    }
    this.context = this.browser.contexts()[0] ?? (await this.browser.newContext());
    // A reconnect that lands on a different browser behind the bridge says so too.
    this.noteBridgeSession(await bridgeBrowserSession(this.browser));
    this.keepOwnedTabs();
    if (this.attached) {
      // The profile is the user's: taking one of their tabs, even a blank one, puts the agent in
      // a window they are looking at. Open our own; `ownPages` keeps every other window out of
      // reach (see {@link openOwnWindow}).
      this.setActive(await this.openOwnWindow());
    } else if (this.tab?.isolated) {
      // The claim picks the context. `this.context` stays the wrapper (where page events fire);
      // the ID is what separates our pages from everyone else's.
      const claim = await claimIsolatedTab(this.browser, this.tab.key);
      this.setActive(claim.page);
      this.ctxId = claim.ctxId;
      this.pageCtxIds.set(claim.page, claim.ctxId);
      this.context = claim.page.context();
    } else if (launchedTarget && (await this.takeLaunchedTab(launchedTarget, opening))) {
      // Taken: the tab the launch opened is this session's (see takeLaunchedTab).
    } else {
      // A connection this driver has made before (a turn ended and closed it, or it dropped):
      // the tabs the session owned are still open, under new page objects. They are its own
      // again, and it goes back to the one it was on. Taking a fresh tab instead left its own
      // listed as somebody else's, each under a new id, with the session on a blank page.
      const known = this.tab ? null : await this.reclaimOwn();
      // Not on one of its own when the connection went (on the user's tab, or its tab has been
      // closed since): another of its own, where the alternative is opening one more. Not on the
      // extension bridge, where a session holds no tab until it opens or binds one.
      const back = known?.same ?? (this.browser.version() === "mirasim-bridge" ? null : known?.other ?? null);
      if (back) {
        this.setActive(back);
        // Refs from before the drop are dead; after a close of its own there were none to keep.
        if (dropped) this.pendingNote = SURFACE_REIDENTIFIED_NOTE;
      } else {
        // Tab selection policy (new tab / reuse / named claim / none) lives with acquisition.
        // On the managed browser a named claim with no tab yet holds none until it opens one.
        const claimed = await claimSessionTab(this.context, this.tab?.key ?? null, this.cfg, { lazyNamed: !!this.managedProfileDir });
        this.setActive(claimed ?? undefined);
        // A claim holds more than its stamped tab: the others it opened before a respawn are its own
        // again (owned-tabs.ts), and the session stays on the stamped one.
        if (this.tab) await this.reclaimOwn();
      }
    }
    if (this.active) this.claim(this.active);
    this.wireContext();
    await this.installPageTabs(this.active);
    await this.publishClaim();
  }

  /**
   * The tabs this session opened in an earlier process of it — a host reaps an idle child and
   * starts another for the same session — taken back once, on the first connection, as a
   * reconnect takes back its own (owned-tabs.ts). Not attached (its window is the boundary) nor
   * isolated (its context is). Keyed by the browser: the bridge (the user's Chrome, whatever its
   * address), the managed profile, or the endpoint a host named.
   */
  private keepOwnedTabs(): void {
    if (this.ownedTabsKept || !this.browser || this.attached || this.tab?.isolated) return;
    this.ownedTabsKept = true;
    const endpoint = this.browser.version() === "mirasim-bridge" ? "extension"
      : this.managedProfileDir ? `managed:${this.managedProfileDir}`
      : `cdp:${(this.cdpUrl ?? "").replace(/[?#].*$/, "")}`;
    const store = ownedTabsStore(this.cfg, endpoint);
    if (store) this.tabs.keepIn(store);
  }

  /**
   * Take the tab a launch of the managed browser opened as the session's: nobody else can have a
   * tab in a browser this call started. Left out, a named claim opened a second window beside it
   * and the launch's sat blank for the browser's life. Opened on `opening.url` (when it named a
   * page it could open on), the tab is {@link preOpened}; a blank one is stamped at once.
   */
  private async takeLaunchedTab(targetId: string, opening: Opening | undefined): Promise<boolean> {
    const page = await pageForTarget(this.context, targetId);
    if (!page) return false;
    this.setActive(page);
    const stamp = this.tab && !this.tab.isolated ? this.tab.key : null;
    if (opensAt(opening?.url)) this.preOpened = { page, url: opening.url, stamp };
    else if (stamp) await stampTab(page, stamp);
    return true;
  }

  /**
   * Make the session's tabs its own again on a connection made anew, by Chrome's identity.
   * Answers the one it was on (`same`) when that was its own and is still open, and another of
   * its own (`other`: the last with real content, else the last) when any is. Null on a first
   * connection.
   */
  private async reclaimOwn(): Promise<{ same: Page | null; other: Page | null } | null> {
    if (!this.tabs.ownsAny()) return null;
    const open = this.context.pages().filter((p) => !p.isClosed());
    // Bounded: a tab that answers nothing must not hold up the connection being made.
    await this.tabs.identify(open);
    let same: Page | null = null;
    const others: Page[] = [];
    for (const p of open) {
      if (!this.tabs.identified(p)) continue;
      const known = await this.recognise(p).catch(() => null);
      // Its own only: the tab it was on may have been the user's, bound by the script. A session
      // that connects again starts on a tab of its own, as a new one does.
      if (!known || !this.tabs.owns(p)) continue;
      if (known === "same") same ??= p;
      else others.push(p);
    }
    // A stray about:blank must not shadow the page the task lives in.
    return { same, other: others.filter((p) => p.url() !== "about:blank").at(-1) ?? others.at(-1) ?? null };
  }

  /** An open page that is one of this session's tabs by Chrome's identity although not by object
   *  (see {@link recognise}) — the one `active` pointed at first. Null when there is none. */
  private async findReminted(): Promise<Page | null> {
    let ours: Page | null = null;
    for (const p of this.context.pages()) {
      if (p.isClosed()) continue;
      const known = await this.recognise(p).catch(() => null);
      if (known === "same") return p;
      if (known === "ours") ours ??= p;
    }
    return ours;
  }

  /**
   * Connect to an endpoint, and when that is slow, find out why before waiting it out. The
   * handshake waits on every open tab, so one tab that answers nothing fails it after the full
   * 30 s with a bare timeout, in a browser whose other tabs are fine. Past
   * {@link SLOW_CONNECT_MS} the browser is asked which of its tabs answer (stalled-tabs.ts): with
   * one that does not, the connect is given up at once and the error names that tab. Nothing is
   * closed here: an endpoint we were pointed at is someone else's browser.
   */
  private async connectPastSlowness(url: string): Promise<Browser> {
    const connecting = connectBrowserCdp(url);
    connecting.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), SLOW_CONNECT_MS); });
    try {
      const first = await Promise.race([connecting, slow]);
      if (first) return first;
    } finally {
      clearTimeout(timer);
    }
    const silent = await unansweringTabs(url, 1_500).catch(() => null);
    if (!silent?.length) return await connecting;
    // The handshake left behind ends by itself; should it get through after all, it is let go.
    void connecting.then((late) => late.close().catch(() => {}), () => {});
    throw new StalledTabs(endpointStalledTabs(silent));
  }

  /** After every claim, a tab surface records in its endpoint file WHICH slice of the shared
   *  browser is its own, so a host acting on the file (the preview card's ×) closes that slice,
   *  never the whole browser (`publishTabIdentity` in acquire.ts). */
  protected async publishClaim(): Promise<void> {
    if (!this.tab || !this.managedProfileDir || !this.active) return;
    try {
      const { targetId, ctxId } = await pageTargetInfo(this.active);
      publishTabIdentity(this.managedProfileDir, { key: this.tab.key, isolated: this.tab.isolated, ctxId, targetId });
    } catch {
      // Observer data — never fail the claim over it.
    }
  }

  /**
   * Per-context wiring, registered once per BrowserContext — on fresh connect, and again when an
   * isolated re-claim minted a new context (see {@link reclaimTab}).
   *
   * Page adoption: a new tab becomes active, as when a user follows a link, but only once it is
   * REAL (see adoptWhenReal): a tab that stays at about:blank (an extension's scratch page) would
   * otherwise strand every later action on an empty page. Attached: only tabs in OUR window.
   *
   * JS dialogs: answered and worded by chromium/js-dialogs.ts; the `dialog` verb's answer goes to
   * the dialog the next action raises, never a later one (DialogArming). Attached mode answers
   * only dialogs on OUR pages.
   */
  private wireContext(): void {
    // What is open when the connection is made has been seen; what is announced later is new
    // only the first time (tab-ledger.ts `saw`).
    for (const p of this.context.pages()) void this.tabs.saw(p);
    this.context.on("page", (p) => {
      void this.tabs.saw(p);
      // A page appearing is the ONE thing that makes Chrome frontmost, so it is the only moment
      // the focus net has to run (see focus-guard.ts); ours open in the background and never do.
      this.windowAppeared = true;
      this.adoptWhenReal(p);
    });
    this.context.on("dialog", (dialog) => {
      void (async () => {
        const dialogPage = dialog.page();
        if (this.attached && (!dialogPage || !(await this.ownsPage(dialogPage).catch(() => false)))) return;
        const { note } = await answerJsDialog(dialog, this.dialogArming.take());
        if (note) this.appendNote(note);
      })();
    });
  }

  /**
   * Open the tabs a page asks for ourselves, in the background, so the browser never grabs the
   * user's keyboard (see page-tabs.ts). Added once per context; the current page gets the script
   * directly because an init script only reaches documents created after it. NOT gated on window
   * position: a tab Chrome opens makes it frontmost wherever its window sits.
   *
   * ATTACHED: not installed. The session's boundary there is its own WINDOW, a tab opened over
   * CDP cannot be placed in a given window, and a context-wide script would take over the
   * user's own links. Chrome opens such a tab itself, in our window, where `adoptWhenReal`
   * claims it and the focus net (focus-guard.ts) hands the keyboard back.
   */
  private async installPageTabs(page: Page | undefined): Promise<void> {
    if (this.pageTabsInstalled || this.attached) return;
    this.pageTabsInstalled = true;
    try {
      await this.context.exposeBinding(PAGE_TABS_BINDING, (source: { page: Page; frame: Frame }, raw: unknown) => {
        const job = this.answerPageTab(source, raw).catch(() => {});
        this.pageTabJobs.add(job);
        void job.finally(() => this.pageTabJobs.delete(job));
      });
      await this.context.addInitScript(this.pageTabsScript());
    } catch {
      this.pageTabsInstalled = false;
    }
    if (page) await this.seedPageTabs(page);
  }

  /**
   * Run the page-tabs script in the documents `page` ALREADY holds, once per page. The init
   * script only reaches documents created after it was registered, so a tab that was open before
   * this connection (the person's tab a session binds, its own tab after a reconnect) had none
   * until it next navigated: Chrome opened that page's tabs itself, and raised the browser doing
   * it. Called before each verb for the page it acts on; one that answers nothing is not waited on.
   */
  /** The page-tabs script, and this driver's hold on the document it runs in (page-tabs.ts
   *  `PAGE_TABS_HOLD`): another driver's copy may have got there first, and the hold is what
   *  keeps the script in the document when that one leaves. */
  private pageTabsScript(): string {
    const hold = JSON.stringify(PAGE_TABS_HOLD);
    return `${PAGE_TABS_JS};typeof window[${hold}] === "function" && window[${hold}](${JSON.stringify(this.pageTabsHolder)});`;
  }

  protected async seedPageTabs(page: Page): Promise<void> {
    if (!this.pageTabsInstalled || this.attached || this.pageTabsSeeded.has(page)) return;
    this.pageTabsSeeded.add(page);
    const frames = page.frames().filter((f) => f.parentFrame() === null || f.url() !== "");
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(frames.map((f) => f.evaluate(this.pageTabsScript()).catch(() => {}))),
      new Promise((resolve) => { timer = setTimeout(resolve, PAGE_TABS_WAIT_MS); }),
    ]);
    clearTimeout(timer);
  }

  /**
   * Take the page-tabs script out of the documents this session leaves open, before it
   * disconnects (page-tabs.ts `PAGE_TABS_OFF`). The tabs stay, and with the script still in them
   * the person's own clicks waited a second on a driver that is gone, and `window.open` gave the
   * page's code a stand-in that is no window.
   *
   * Every page of the context, since the init script reached every one of them. On a browser
   * several sessions share those include the others' pages, which is why a document is HELD by
   * each driver and gives the script up only with the last (page-tabs.ts `PAGE_TABS_OFF`).
   * Bounded: a page that answers nothing must not hold a disconnect up, and it loses the script
   * with its next document anyway.
   */
  protected async removePageTabs(): Promise<void> {
    const installed = this.pageTabsInstalled;
    // Whatever happens below, the connection this was installed on is ending.
    this.pageTabsInstalled = false;
    if (!installed || !this.browser?.isConnected()) return;
    const pages = this.context.pages().filter((p) => !p.isClosed());
    const off = `typeof window[${JSON.stringify(PAGE_TABS_OFF)}] === "function" && window[${JSON.stringify(PAGE_TABS_OFF)}](${JSON.stringify(this.pageTabsHolder)})`;
    const frames = pages.flatMap((p) => p.frames().filter((f) => f.parentFrame() === null || f.url() !== ""));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(frames.map((f) => f.evaluate(off).catch(() => {}))),
      new Promise((resolve) => { timer = setTimeout(resolve, PAGE_TABS_WAIT_MS); }),
    ]);
    clearTimeout(timer);
  }

  /** Is this frame, or one it is nested in, an iframe whose `sandbox` withholds allow-popups?
   *  The flags are inherited downwards, so every owner element up to the top is read. */
  private async popupsSandboxed(frame: Frame): Promise<boolean> {
    for (let f: Frame | null = frame; f?.parentFrame(); f = f.parentFrame()) {
      const sandbox = await f.frameElement()
        .then((el) => el.getAttribute("sandbox").finally(() => { void el.dispose().catch(() => {}); }))
        .catch(() => null);
      if (sandbox !== null && !/(^|\s)allow-popups(\s|$)/i.test(sandbox)) return true;
    }
    return false;
  }

  /**
   * One message from the page-side script (page-tabs.ts): a tab to open, or what the page did
   * with the stand-in window an earlier `window.open` returned.
   *
   * Every driver connected to this browser hears every page's request, so the first question
   * is whose page it is: one we own or are acting on is ours to answer, and any other is left
   * to its owner (or, with none, to the page's own fallback).
   */
  private async answerPageTab(source: { page: Page; frame: Frame }, raw: unknown): Promise<void> {
    let msg: { op?: unknown; id?: unknown; url?: unknown; what?: unknown };
    try { msg = JSON.parse(String(raw)); } catch { return; }
    const from = source.page;
    const id = typeof msg.id === "string" ? msg.id : "";
    const url = typeof msg.url === "string" ? msg.url : "";
    if (from !== this.active && !(await this.ownPages().catch(() => [] as Page[])).includes(from)) return;
    if (msg.op === "kept") {
      this.appendNote(msg.what === "form"
        ? `a form asked for a new tab but was submitted in its own tab, to ${url} — `
          + "a POST cannot be carried into a tab opened in the background, so whether it opens a new tab cannot be checked here"
        : `a link asked for a new tab but was followed in its own tab, to ${url} — `
          + "the page could not hold that navigation back, so whether it opens a new tab cannot be checked here");
      return;
    }
    if (msg.op === "go" || msg.op === "close") {
      const opened = this.pageOpenedTabs.get(id);
      if (!opened || opened.from !== from || opened.tab.isClosed()) return;
      if (msg.op === "close") await opened.tab.close().catch(() => {});
      else if (url) await opened.tab.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }).catch(() => {});
      return;
    }
    if (msg.op !== "open" || !id || !url) return;
    const answer = (taken: boolean) => source.frame
      .evaluate(`typeof window.${PAGE_TAB_ANSWER} === "function" && window.${PAGE_TAB_ANSWER}(${JSON.stringify(id)}, ${taken})`)
      .then((waiting) => waiting === true, () => false);
    if (Date.now() > this.pageTabBudget.until || this.pageTabBudget.left <= 0) { await answer(false); return; }
    // Chrome refuses a new tab to a frame sandboxed without allow-popups, and so must we: hand
    // the request back, where Chrome blocks it, and say why nothing opened.
    if (await this.popupsSandboxed(source.frame)) {
      await answer(false);
      this.appendNote(`a frame asked for a new tab (${url}), but its sandbox attribute has no allow-popups, `
        + "so the browser blocks it — no tab was opened");
      return;
    }
    this.pageTabBudget.left--;
    // The page stopped waiting and opened the tab itself: a second one here would be a duplicate.
    if (!(await answer(true))) return;
    // In the opener's own cookie jar: an isolated surface's tabs live in its context.
    // Loading the requested document after a committed about:blank gives the child two
    // history entries. Chrome then refuses window.close() in this opener-less tab.
    const at = opensAt(url) ? url : undefined;
    let tab: Page;
    try {
      tab = this.tab?.isolated && this.ctxId && this.browser
        ? await newBackgroundPageIn(this.browser, this.ctxId, at)
        : await newBackgroundPage(this.context, at);
    } catch (e) {
      // The page was told the tab is ours to open, so it opened none: say so, or the click reads as done.
      const why = (e instanceof Error ? e.message : String(e)).replace(/^mirasim-cu: /, "").split(/\n| — /)[0]!;
      this.appendNote(pageTabFailedNote(url, why));
      return;
    }
    if (this.tab?.isolated && this.ctxId) this.pageCtxIds.set(tab, this.ctxId);
    this.claim(tab);
    this.pageOpenedTabs.set(id, { from, tab });
    tab.once("close", () => this.pageOpenedTabs.delete(id));
    this.makeActive(tab, null);
    let landed: string;
    try {
      if (at) {
        await tab.waitForURL((u) => u.href !== "about:blank", { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
        if (tab.url().startsWith("chrome-error://")) throw new Error("Chrome could not load the requested page");
      } else {
        await tab.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
      }
      landed = landedNote("opened", url, tab.url());
    } catch (e) {
      landed = `asked to open ${url}: ${navVerdict(e).note ?? "its navigation did not finish"}`;
    }
    this.appendNote(pageOpenedNote(this.shownTabId(tab), landed));
  }

  /**
   * Re-claim this surface's tab after every one of our pages closed. Shared mode reopens a
   * stamped tab in the shared context; isolated mode re-claims by stamp — and when the old
   * context died with its tab (nothing durable names an empty context), the claim minted a
   * fresh one, so the ownership id moves with it.
   */
  private async reclaimTab(): Promise<Page> {
    const tab = this.tab!;
    if (!tab.isolated) return claimNamedTab(this.context, tab.key);
    const { page, ctxId } = await claimIsolatedTab(this.browser!, tab.key);
    this.ctxId = ctxId;
    this.pageCtxIds.set(page, ctxId);
    if (page.context() !== this.context) {
      // Only on a Playwright that tracks foreign contexts as real wrappers: re-wire the new one.
      this.context = page.context();
      this.pageTabsInstalled = false;
      this.wireContext();
      await this.installPageTabs(page);
    }
    return page;
  }
}
