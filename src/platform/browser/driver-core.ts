/**
 * BrowserDriverCore — the connection/claim half of the browser driver: a live browser, a
 * context, and OUR tab. The first slice of a single class: `driver-tabs.ts` → `driver-connect.ts`
 * → `driver-verbs.ts` → `driver.ts` extend it in that order, up to the observe/act primitives.
 *
 * Connection is lazy. A caller-provided endpoint is strict; otherwise we try the environment
 * hint, the conventional local endpoint, then the managed Chrome (adopt-or-launch on a
 * persistent profile; the ladder is in acquire.ts). Explicit sessions stay deterministic while
 * normal use recovers from stale ports, frozen leftovers and browser restarts.
 */

import { type Browser, type BrowserContext, type Page } from "playwright-core";
import { ChromiumPageDriver } from "../chromium/page-driver.ts";
import { browserConfigFromEnv, type BrowserConfig, type BrowserConfigOptions, type TabClaim } from "./config.ts";
import { isAttachedProfile } from "./acquire.ts";
import { NO_TAB_OPEN_NOTE } from "./messages.ts";
import { ActionJournal } from "./journal.ts";
import { BrowserDownloads } from "./downloads.ts";
import { TabLedger } from "./tab-ledger.ts";
import { DialogArming } from "../chromium/js-dialogs.ts";
import { FileChooserArming } from "./file-chooser.ts";

const DEFAULT_CDP_URL = "http://127.0.0.1:9222";

/** Why the adopt paths moved: a tab this session opened reached real content. Shared by
 *  all four of them so one wording covers popups, named-tab openers and own-window tabs. */
export const ADOPTED_WHY = "a tab this session opened navigated to real content";
/** The unclaimed branch adopts a page it did NOT open (on a managed browser another client's
 *  fresh tab arrives here). "A tab this session opened" would be false exactly where the model
 *  uses it: deciding whether the move followed from its own last action. */
export const APPEARED_WHY = "a tab this session did not open appeared in the browser and reached real content";
/** The same page, back under a new Page object. Ownership is first kept by playwright's object, and a
 *  bridged browser re-announces every tab when the extension reconnects, so without this the
 *  driver's OWN tab would get {@link APPEARED_WHY}. Chrome's targetId survives the reconnect,
 *  so it is what this is decided on. */
export const REIDENTIFIED_WHY = "this session's own tab came back under a new id, because the connection to the browser dropped and returned";
/**
 * What a run is told when the page asked for a tab (a `target=_blank` link, `window.open`) and
 * the driver opened it — see page-tabs.ts. It names the tab and where it landed, so "did that
 * open a new tab, and to what?" is answered by the click's own line, and it says how to bind
 * it: the handle the script clicked through stays on its own tab (as with new_tab).
 */
export const pageOpenedNote = (id: string, landed: string) =>
  `the page opened a new tab, ${id} (${landed}) — it is now the active tab, and the tab it was opened from is unchanged: `
  + `const t = await computer.surface('${id}') binds the new one, the handle you acted through stays on its own tab, `
  + "and refs from earlier observations belong to that tab";

/**
 * What a run is told when the page asked for a tab and the driver could not open it. The page was
 * told the tab was being opened for it, so it did not open one itself: without this line the
 * click's receipt read like any click that opens nothing, and the model went on as if the link
 * had been followed (the embedded browser lost about one new-tab link in seven this way, N5).
 */
export const pageTabFailedNote = (url: string, why: string) =>
  `the page asked for a new tab (${url}) and it was not opened: ${why} — the session stays on the tab it was on, `
  + "and the link was not followed; open it with newTab({url}) if it is still needed";

export abstract class BrowserDriverCore extends ChromiumPageDriver {
  protected readonly downloads = new BrowserDownloads();
  protected browser: Browser | null = null;
  protected context!: BrowserContext;
  private current: Page | undefined;
  /** The page every verb acts on. Unset until connected, and on the extension bridge until the
   *  session opens a tab or binds one — it starts holding none there (tabs.ts `claimSessionTab`).
   *  Read-only: it changes through {@link setActive}, so the ledger always knows which tab the
   *  session is on. */
  protected get active(): Page | undefined {
    return this.current;
  }
  /** Put the session on a page, or on none. The ONE place `active` changes, whoever asked: an
   *  adopt path ({@link makeActive}, which also says so), the script (`focus`, `new_tab`,
   *  `close_tab`), a connection being made. Holding none forgets nothing: the tab it was on is
   *  still the one to come back to. */
  protected setActive(p: Page | undefined): void {
    this.current = p;
    if (p) this.tabs.noteActive(p);
  }
  /** Which tabs are this session's, by object and by Chrome's targetId, and the ids the model
   *  knows them by (tab-ledger.ts). */
  protected readonly tabs = new TabLedger(() => this.active);
  /** Set only when the managed path acquired the browser: attached browsers have no run
   * dir, so there is nowhere (and no mandate) to publish action points for them. */
  protected managedProfileDir: string | null = null;
  /** A fact the NEXT result must carry (e.g. "the browser had been closed, a new one is up").
   *  Held on the driver rather than thrown, so both actions and observations can deliver it. */
  protected pendingNote: string | null = null;
  /** The answer the `dialog` verb armed, for the dialog the NEXT action raises and never a later
   *  one (DialogArming): no standing policy that accepts some later, unrelated action's dialog. */
  protected readonly dialogArming = new DialogArming("on the page");
  /** Armed file-chooser state for `upload` without a ref (file-chooser.ts): awaits `setFiles`,
   *  surfaces failures on the triggering verb instead of swallowing rejections, and detaches cleanly. */
  protected readonly fileChooser = new FileChooserArming((note) => this.appendNote(note));
  /** Whether this context already carries the page-tabs binding and init script (page-tabs.ts). */
  protected pageTabsInstalled = false;
  /** Pages whose already-loaded documents were given the page-tabs script (driver-connect.ts `seedPageTabs`). */
  protected readonly pageTabsSeeded = new WeakSet<Page>();
  /** This driver's name in the documents it holds the page-tabs script in (page-tabs.ts `PAGE_TABS_HOLD`). */
  protected readonly pageTabsHolder = Math.random().toString(36).slice(2);
  /** Page-tab requests being answered right now. `perform` waits for them, so the tab a click
   *  opened is listed and observed in the run that clicked. */
  protected readonly pageTabJobs = new Set<Promise<void>>();
  /** The tabs opened for `window.open` calls, by request id, with the page that asked: the
   *  only page whose stand-in window may navigate or close them. */
  protected readonly pageOpenedTabs = new Map<string, { from: Page; tab: Page }>();
  /**
   * When a page's request for a tab is honoured: while a verb runs and for Chrome's own 5s of
   * transient activation after it, and a few times per verb at most. The page-side script only
   * asks with a user activation behind it, but the binding is callable by any page script, and
   * unbounded it would be a way to open windows on the user's machine with no click at all.
   */
  protected pageTabBudget = { until: 0, left: 0 };
  /** The profile belongs to the USER (browser takeover) — see {@link isAttachedProfile}. */
  protected attached = false;
  /** A page appeared since the last action — the focus net reads and clears it (driver.ts). */
  protected windowAppeared = false;
  /** Tab-claim mode: this driver owns ONE stamped tab in a SHARED browser — in the default
   *  context (`name:`), or in an isolated context with its own cookie jar (`ctx:`). */
  protected readonly tab: TabClaim | null;
  /** Isolated mode's ownership boundary: the CDP browser-context id of OUR context. Playwright
   *  files foreign-created contexts' pages under the default wrapper (see claimIsolatedTab), so
   *  pages are proven ours by this id instead. */
  protected ctxId: string | null = null;
  /** Per-page context ids, resolved once (one CDP round trip) then cached — the sync
   *  `page()` fallback may only trust pages already proven. */
  protected readonly pageCtxIds = new WeakMap<Page, string>();
  /** Owned pages that already carry the save-picker shim (save-picker.ts), so a re-claim does
   *  not register its init script twice. */
  protected readonly savePickerPages = new WeakSet<Page>();
  /** The action journal (observer side-channel) — built when the managed path acquires
   *  the browser; attached browsers have no run dir, so no journal. See journal.ts. */
  protected journal: ActionJournal | null = null;
  /** The session closed its own last tab: it holds none and must NOT take another
   *  (see {@link NO_TAB_OPEN_NOTE}). Cleared by the verbs that open one, and by binding a tab
   *  (`focusTarget`). */
  protected closedItsLastTab = false;
  /** The session's tabs from an earlier process have been looked for (driver-connect.ts keepOwnedTabs). */
  protected ownedTabsKept = false;
  /** The extension bridge's nonce for the browser session behind it, last seen; null until known
   *  (and always off the bridge). See {@link BrowserDriverConnect.noteBridgeSession}. */
  protected bridgeSession: string | null = null;
  /** …and a verb that opens one has just woken it. Only the WORDING needs this: the reclaim
   *  would otherwise blame the USER for a close this session did itself, which reads as the
   *  person taking the browser back mid-task (the one reading under which a model should stop). */
  protected wokeAfterSelfClose = false;
  /** CDP windowId of the window the agent opened for itself; null until it has one.
   *  While set, it is the boundary of everything this driver may see or touch. */
  protected ownWindowId: number | null = null;
  /** Which window each page lives in — one CDP round trip per page, then cached. */
  protected windowIds = new WeakMap<Page, number>();

  /** An endpoint was NAMED (`--cdp`, `COMPUTER_USE_CDP_URL`, `COMPUTER_USE_CDP_STRICT`): the browser is
   *  someone else's, not one we launched — read by the focus posture in `driver.ts`. */
  protected readonly explicit: boolean;
  /** The conventional local endpoint, tried when nothing named a browser; null where something did. */
  protected readonly fallbackCdpUrl: string | null;

  /** The per-session surface knobs (profile dir, tab claim, window posture, attachment).
   *  Resolved ONCE, at construction rather than module load (so hosts can set the env after
   *  import), and nothing below reads `process.env` — see config.ts. */
  protected readonly cfg: BrowserConfig;

  constructor(
    cdpUrl?: string,
    fallbackCdpUrl = DEFAULT_CDP_URL,
    cfgOpts: BrowserConfigOptions = {},
    env: NodeJS.ProcessEnv = process.env,
  ) {
    super();
    // Explicit constructor values are strict; environment values are hints, because shell state
    // outlives an ephemeral browser port. `cdpStrict` makes the config's URL strict too (no :9222
    // fallback, no managed launch): a host that picked the user's own browser means THAT browser,
    // so when it is down the answer is the endpoint error, never a separate managed Chrome.
    this.cfg = browserConfigFromEnv({ ...cfgOpts, ...(cdpUrl !== undefined ? { cdpUrl } : {}) }, env);
    // Extension mode is strict too: the user picked their own browser, never a managed one.
    this.explicit = this.cfg.cdpStrict || (this.cfg.extension && !this.cfg.cdpUrl);
    // Attached mode has NO claim: it opens a window of its own instead of stamping a tab, so the
    // claim's filters would match nothing and every `ensure()` would read "all tabs gone" and
    // open yet another window in the USER'S browser. Dropping the claim here keeps them honest.
    this.tab = this.cfg.attached ? null : this.cfg.tab;
    // :9222 is a GUESS that whatever answers there is a browser meant for this session, and it is
    // made only where nothing named one. A host that named the profile (its managed dir, or the
    // user's own with `attached`) picked THAT browser: the program on :9222 is someone else's — an
    // Electron app being debugged, the user's own Chrome started with a debugging port — and the
    // guess drove it instead, before the managed Chrome was even tried and again whenever that one
    // was down (measured: an Electron app on :9222 answered every call with
    // `Target.createTarget: Not supported` until it quit). A strict session keeps its endpoint.
    this.fallbackCdpUrl = this.cfg.profileNamed && !this.cfg.cdpStrict ? null : fallbackCdpUrl;
    this.cdpUrl = this.cfg.cdpUrl ?? this.fallbackCdpUrl;
  }
  /** The endpoint connected to, or to try first; null before a session that guesses nothing connects. */
  protected cdpUrl: string | null;

  /** Hand over (and clear) the pending fact, so it is delivered exactly once. Read by
   *  `perform` here and by the base class's observation path. */
  protected override takePendingNote(): string | null {
    const note = this.pendingNote;
    this.pendingNote = null;
    return note;
  }

  /**
   * Add a fact to the pending note, unless that exact sentence is already in it.
   *
   * Two DIFFERENT facts from one round must both survive (a dialog note beside a surface move),
   * but only a `perform` or an observation drains the note, so a read-only round can repeat the
   * same sentence (an `ensure()` moving the active tab three times). Repetition carries nothing.
   */
  protected appendNote(note: string): void {
    if (!this.pendingNote) this.pendingNote = note;
    else if (!this.pendingNote.includes(note)) this.pendingNote = `${this.pendingNote}; ${note}`;
  }

  /**
   * Move the active surface and SAY so — the adopt paths, the attached ownership check, and the
   * closed-tab fallbacks. Reassigned silently, the next observation shows a different page that
   * the model reads as the effect of its own last action.
   *
   * Not one of the reopened notes: the browser did not close, so that wording would send the
   * model looking for a page that never died. Model-requested moves do not come here:
   * `focusTarget` assigns `active` and journals its own line. A null `why` is a caller that
   * says the move in its own words ({@link pageOpenedNote}).
   */
  protected makeActive(p: Page, why: string | null): void {
    if (this.active === p) return;
    this.setActive(p);
    // Observation continuity does not survive a surface move (see resetObservationState). Stale
    // refs are caught by the per-page identity mark in locate(), not the ref table: ref NUMBERS
    // are minted per page and COLLIDE across tabs. The reset is for the delta base and rect
    // table, keyed by those same refs, which would otherwise invent geometry changes.
    this.resetObservationState();
    if (why !== null) {
      this.appendNote(`the active tab changed (${why}) — nothing was lost, but refs from earlier `
        + `observations belong to the previous tab, so re-observe before acting on them`);
    }
    // Observers need it too: later lines' url and shot refer to the new tab. `auto` separates it
    // from the model's own focus switches.
    this.journal?.publishAction("focus", { auto: true }, null, { ok: true });
  }
}
