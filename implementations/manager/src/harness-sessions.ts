import type { ExecutionConnector } from "./execution-connector.js";
/**
 * `harness-sessions` lists saved sessions for one directory or the exact live source the owner
 * selected. Rows expose only opaque `ncs1_` handles. A `spawn` can redeem one on the same Manager,
 * from the same caller, connector and directory, within 120 seconds. Admission checks the saved
 * record again or captures the approved bytes over authenticated local seat control. The connector
 * forks a separate destination and does not write the source.
 */
import { createHash, randomBytes } from "node:crypto";
import { readSync } from "node:fs";
import { homedir } from "node:os";
import { EpEnvelopeError, LOCAL_FORK_SNAPSHOT_MAX_BYTES, loadCotalConfig, ProjectConfigTrustError, RECEIVED_SESSION_STORE, rejectionText, SEAT_MODE_OPTION, spawnEnvAllow, type ControlEndpoint, type EpCaller, type LocalForkSnapshotFile, type ReceivedSession, type SavedSessionFile, type SavedSessionInfo, type SavedSessionListOpts, type SavedSessionSource, type SeatModeInfo } from "@cotal-ai/core";
import { isCommandFailure, isTrustedProject, openFolderWriterGap } from "@cotal-ai/workspace";
import type { ManagerParts } from "./manager-parts.js";
import type { ExecutionRuntime } from "./runtime/index.js";
import type { SessionCopy } from "./session-transfer-file.js";
import { listLocalForkSource, readLocalForkSource, type LiveForkPin } from "./control-fork-source.js";

/** The prefix every handle starts with. A legacy plain `resume` value never takes it. */
export const SESSION_HANDLE_PREFIX = "ncs1_";
/** How long a listed handle resolves. */
export const SESSION_HANDLE_TTL_MS = 120_000;
/** The most rows one reply carries, and the default page. */
export const SESSION_LIST_MAX = 32;
export const SESSION_LIST_DEFAULT = 20;
/** The most live handles, and the most live cursors, this Manager keeps at once. A listing is
 *  admitted only when a handle for every row it may hand out, on this page and on the pages its cursor
 *  serves later, fits beside those already held; one that does not is refused `resource-exhausted` and
 *  issues nothing. So a live handle or cursor is never dropped before its 120 seconds end, and a
 *  cursor's next page always fits. */
export const HANDLE_TABLE_MAX = 4096;
/** The longest store identity and record revision a connector may name. */
const NATIVE_KEY_MAX = 512;
/** The title a row shows when the connector's own title would show its id, a path or its store. */
const NEUTRAL_TITLE = "Untitled session";
const stale = "resume: the saved-session handle has expired or was not issued by this Manager; list the saved sessions again (harness-sessions)";
const taken = "resume: the saved-session handle was already taken by another launch; list the saved sessions again (harness-sessions)";
const TITLE_MAX = 120;
const SEAT_MODES_MAX = 8;
const SEAT_MODE_ID = /^[a-z0-9-]{1,32}$/;
const RFC3339_UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SESSION_STATES = new Set(["saved", "active", "archived", "unknown"]);
const CURSOR = /^[A-Za-z0-9_-]{24,96}$/;

type SessionRow = { handle: string; title: string; updatedAt?: string; state: SavedSessionInfo["state"] };
export type HarnessSessionsOutput = {
  modes?: { id: string; label: string }[];
  sessions: { supported: true; items: SessionRow[] } | { supported: false; reason: string };
  nextCursor?: string;
};

/** What one handle is bound to. Resolution compares every field. */
interface HandleBinding {
  caller: EpCaller;
  connector: string;
  cwd: string;
  /** The native store the listing read, as the connector names it. */
  store: string;
  sessionId: string;
  /** The record's revision in that store as listed. */
  revision: string;
  /** The session's `updatedAt` as listed, or empty when it gave none. */
  snapshot: string;
  live?: LiveForkPin;
  fileBytes?: number;
  /** A session that another computer sent: the folder its messages name, and what hands its one copy to a start. */
  received?: { cwd: string; take: () => LocalForkSnapshotFile | undefined };
  stopped?: true;
  expiresAt: number;
  /** The spawn request that took the handle, so a retry of that same request resolves it again and
   *  no other request does. It is set before the native record is read again, so two requests
   *  checking the same handle at once cannot both take it. */
  boundTo?: string;
}

/** A listing kept for its next page: the caller, connector and directory it answers, and the rows
 *  left to hand out. */
interface Page {
  caller: EpCaller;
  connector: string;
  cwd: string;
  store: string;
  live?: LiveForkPin;
  fileBytes?: number;
  rest: SavedSessionInfo[];
  limit: number;
  expiresAt: number;
}

export const sameCaller = (a: EpCaller, b: EpCaller): boolean => a.owner === b.owner && a.actor === b.actor && a.uid === b.uid;
const tableFull = (): EpEnvelopeError => new EpEnvelopeError("resource-exhausted", `this Manager holds the ${HANDLE_TABLE_MAX} saved-session handles and cursors it keeps at once; each expires 120 seconds after its listing, so list again then (harness-sessions)`, undefined, "not-executed");
const cannotSend = (message: string): never => { throw new EpEnvelopeError("failed-precondition", message.replace(/^resume: /, ""), undefined, "not-executed"); };
const exportless = (connector: ExecutionConnector): string => `${connector.name} can't send a saved chat to another computer on this host`;
const token = (bytes: number): string => randomBytes(bytes).toString("base64url");
const nativeKey = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= NATIVE_KEY_MAX;
/** A connector's own words (a rejection or a `supported: false` reason) stay on this host: they can
 *  name a native path or session, and no reply carries one. */
const logLocal = (agent: string, what: string, detail: unknown): void => {
  console.error(`! harness-sessions ${agent}: ${what}: ${rejectionText(detail)}`);
};

/** Code points, not UTF-16 units, so a cut never splits a surrogate pair. Control characters are
 *  dropped: a title is shown as text. */
function displayTitle(title: unknown): string | undefined {
  if (typeof title !== "string") return undefined;
  const clean = [...title.replace(/\p{C}/gu, " ").replace(/\s+/g, " ").trim()];
  if (clean.length === 0) return undefined;
  return clean.length > TITLE_MAX ? `${clean.slice(0, TITLE_MAX - 1).join("")}…` : clean.join("");
}

/** The handle a `resume` names, or undefined for a legacy session id. */
export function isSessionHandle(resume: string | undefined): resume is string {
  return resume !== undefined && resume.startsWith(SESSION_HANDLE_PREFIX);
}

/** The connector's seat modes as the reply carries them: one to eight unique rows, or absent when the
 *  connector offers no selector. A malformed list is the connector's fault and refuses the read. */
async function connectorSeatModes(connector: ExecutionConnector, resolvedBinaries?: Readonly<Record<string, string>>, resolvedPath?: string): Promise<SeatModeInfo[] | undefined> {
  if (!connector.seatModes) return undefined;
  const modes = await connector.seatModes({ ...(resolvedBinaries ? { resolvedBinaries } : {}), ...(resolvedPath !== undefined ? { resolvedPath } : {}) });
  const ids = new Set<string>();
  const ok = Array.isArray(modes) && modes.length >= 1 && modes.length <= SEAT_MODES_MAX && modes.every((m) => {
    const fresh = typeof m?.id === "string" && SEAT_MODE_ID.test(m.id) && !ids.has(m.id);
    ids.add(m?.id);
    return fresh && typeof m.label === "string" && [...m.label].length >= 1 && [...m.label].length <= 80;
  });
  if (!ok) throw new EpEnvelopeError("internal", `${connector.name} lists seat modes this Manager cannot carry: 1 to ${SEAT_MODES_MAX} unique ids of [a-z0-9-] with a label of 1 to 80 characters`, undefined, "not-executed");
  return modes.map((m) => ({ id: m.id, label: m.label }));
}

/** Why a launch cannot run its `launchOptions["seat-mode"]`, or undefined when it can. A launch that
 *  does not name one keeps the connector's default. A value the connector does not list is refused,
 *  and so is any value but the default on a runtime that does not run the seat as a local child. */
export async function seatModeRefusal(connector: ExecutionConnector, runtime: Pick<ExecutionRuntime, "kind" | "spawnDelegated">, launchOptions: Record<string, unknown> | undefined, resolvedBinaries?: Readonly<Record<string, string>>, resolvedPath?: string): Promise<string | undefined> {
  if (launchOptions === undefined || !Object.hasOwn(launchOptions, SEAT_MODE_OPTION)) return undefined;
  const asked = launchOptions[SEAT_MODE_OPTION];
  let modes: SeatModeInfo[] | undefined;
  try {
    modes = await connectorSeatModes(connector, resolvedBinaries, resolvedPath);
  } catch (e) {
    return rejectionText(e);
  }
  if (!modes) return `${connector.name} connector offers no seat modes (launchOptions.${SEAT_MODE_OPTION})`;
  const chosen = modes.find((m) => m.id === asked);
  if (!chosen) return `${connector.name} offers seat modes ${modes.map((m) => JSON.stringify(m.id)).join(", ")} on this host, not ${JSON.stringify(asked)} (launchOptions.${SEAT_MODE_OPTION})`;
  if (chosen.id !== modes[0]!.id && (runtime.kind !== "pty" || runtime.spawnDelegated))
    return `runtime "${runtime.kind}" does not run the seat as a local child, so it cannot run seat mode ${JSON.stringify(chosen.id)} (launchOptions.${SEAT_MODE_OPTION})`;
  return undefined;
}

/** The saved-session listings and the handles they issued, held in memory for this Manager process
 *  only: a restarted Manager knows none, so every handle it issued refuses as expired. */
export class HarnessSessions {
  private readonly handles = new Map<string, HandleBinding>();
  private readonly pages = new Map<string, Page>();
  /** The handle slots the kept cursors hold for the rows they have still to hand out. */
  private reserved = 0;

  constructor(
    private readonly parts: Pick<ManagerParts, "connectorInventory" | "harnessResolution">,
    private readonly host: {
      workspaceRoot: () => string;
      /** The owner this Manager runs for, or undefined when it cannot name one (a static or open
       *  mesh, or a local user-auth Manager that launches for several owners). */
      owner: () => string | undefined;
      userMode: () => boolean;
      runtime: () => Pick<ExecutionRuntime, "kind" | "spawnDelegated">;
      resolveSpawnCwd: (value: unknown) => { cwd: string };
      liveControl: (pin: LiveForkPin, owner: string, agent: string, cwd: string) => ControlEndpoint | undefined;
      now?: () => number;
    },
  ) {}

  private now(): number { return (this.host.now ?? Date.now)(); }

  private sweep(): void {
    const now = this.now();
    for (const [k, v] of this.handles) if (v.expiresAt <= now) this.handles.delete(k);
    for (const [k, v] of this.pages) if (v.expiresAt <= now) { this.pages.delete(k); this.reserved -= v.rest.length; }
  }

  /** Offer one exact saved chat after the source seat's exit was confirmed. */
  async offerStopped(caller: EpCaller, agent: string, cwd: string, chat: { sessionId: string; store: string }): Promise<Pick<SessionRow, "title" | "handle"> | undefined> {
    try {
      if (this.host.userMode()) this.admit(caller);
      const connector = await this.parts.harnessResolution.resolveConnector(agent);
      const revision = await this.stoppedRevision(connector, cwd, chat.sessionId, chat.store);
      this.sweep();
      if (!nativeKey(revision) || this.handles.size + this.reserved >= HANDLE_TABLE_MAX) return undefined;
      const handle = `${SESSION_HANDLE_PREFIX}${token(24)}`;
      this.handles.set(handle, { caller, connector: agent, cwd, store: chat.store, sessionId: chat.sessionId,
        revision, snapshot: "", stopped: true, expiresAt: this.now() + SESSION_HANDLE_TTL_MS });
      return { handle, title: "Saved conversation" };
    } catch { return undefined; }
  }

  private stoppedRevision(connector: ExecutionConnector, cwd: string, id: string, store: string, harness?: SavedSessionListOpts) {
    const envAllow = harness ? harness.envAllow : spawnEnvAllow(loadCotalConfig(this.host.workspaceRoot(), isTrustedProject));
    return connector.sessions?.stoppedRevision?.({ ...harness, cwd, id, store, envAllow, folderWriterGap: openFolderWriterGap });
  }

  /** The listing's directory, resolved as `resolve-cwd` does. A refusal names only the value the
   *  caller sent; the filesystem's own diagnostic stays in this host's log. */
  private cwdOf(agent: string, value: unknown): string {
    try {
      return this.host.resolveSpawnCwd(value).cwd;
    } catch (e) {
      if (!(e instanceof EpEnvelopeError) || e.code !== "failed-precondition") throw e;
      logLocal(agent, "cwd", e);
      throw new EpEnvelopeError("failed-precondition", `cwd does not resolve on this host as an absolute, searchable directory: ${JSON.stringify(String(value))} (harness-sessions)`, e.details, "not-executed");
    }
  }

  /** The owner check: the caller must be the person this Manager runs for, on a runtime that runs
   *  seats on this host. An installation that cannot name that person or that host serves no saved
   *  sessions. */
  admit(caller: EpCaller): void {
    const owner = this.host.owner();
    if (owner === undefined)
      throw new EpEnvelopeError("unimplemented", "this Manager runs for no single signed-in owner, so it lists no saved sessions (harness-sessions)", undefined, "not-executed");
    if (caller.owner !== owner)
      throw new EpEnvelopeError("permission-denied", "saved sessions on this Manager are listed only for the owner it runs for (harness-sessions)", undefined, "not-executed");
    const runtime = this.host.runtime();
    if (runtime.spawnDelegated)
      throw new EpEnvelopeError("unimplemented", `runtime "${runtime.kind}" starts seats outside this host, so this Manager lists no saved sessions (harness-sessions)`, undefined, "not-executed");
  }

  /** The connector and directory that a listing or a received session is for, checked as a launch checks them. */
  async launchTarget(agent: string, cwdAsked: unknown): Promise<{ connector: ExecutionConnector; cwd: string; harness: { binaries?: Readonly<Record<string, string>>; path?: string } }> {
    const cwd = this.cwdOf(agent, cwdAsked);
    let connector: ExecutionConnector;
    try {
      connector = await this.parts.harnessResolution.resolveConnector(agent);
    } catch (e) {
      throw new EpEnvelopeError("not-found", rejectionText(e), undefined, "not-executed");
    }
    await this.parts.connectorInventory.refreshConnectors(connector.name, true);
    const harness = this.parts.harnessResolution.launchHarness(connector);
    if ("refusal" in harness) throw new EpEnvelopeError("failed-precondition", harness.refusal, undefined, "not-executed");
    return { connector, cwd, harness };
  }

  /** What every read of a connector's own store is asked with. */
  private storeOptions(cwd: string, harness: { binaries?: Readonly<Record<string, string>>; path?: string }): SavedSessionListOpts {
    let envAllow: ReturnType<typeof spawnEnvAllow>;
    try { envAllow = spawnEnvAllow(loadCotalConfig(this.host.workspaceRoot(), isTrustedProject)); }
    catch (e) {
      if (!(e instanceof ProjectConfigTrustError) && !isCommandFailure(e)) throw e;
      throw new EpEnvelopeError("failed-precondition", e.message, undefined, "not-executed");
    }
    return { cwd, folderWriterGap: openFolderWriterGap, ...(harness.binaries ? { resolvedBinaries: harness.binaries } : {}), ...(harness.path !== undefined ? { resolvedPath: harness.path } : {}), ...(envAllow ? { envAllow } : {}) };
  }

  /** A direct resume ID reads the same private store as the picker, under the same owner gate. */
  async resolveResume(id: string, opts: { caller: EpCaller | undefined; connector: ExecutionConnector; cwd: string } &
    Pick<SavedSessionListOpts, "resolvedBinaries" | "resolvedPath" | "envAllow">): Promise<SavedSessionSource | { refusal: string }> {
    const capture = opts.connector.sessions?.captureResume;
    if (!capture || !opts.caller) return { refusal: "resume: the Manager requires the authenticated host owner to read a native session ID" };
    this.admit(opts.caller);
    try {
      const source = await capture({ id, cwd: opts.cwd, folderWriterGap: openFolderWriterGap, resolvedBinaries: opts.resolvedBinaries, resolvedPath: opts.resolvedPath, envAllow: opts.envAllow });
      if (source.cwd !== opts.cwd || !nativeKey(source.store) || !nativeKey(source.revision) ||
          !(source.snapshot instanceof Uint8Array) || source.snapshot.byteLength < 1 || source.snapshot.byteLength > LOCAL_FORK_SNAPSHOT_MAX_BYTES)
        throw new Error("the connector did not capture a bounded snapshot for this launch directory");
      return Object.freeze({ cwd: source.cwd, store: source.store, revision: source.revision, snapshot: source.snapshot });
    } catch (error) {
      logLocal(opts.connector.name, "capture for resume failed", error);
      return { refusal: `resume: ${opts.connector.name} could not read an idle saved session with that ID in the launch directory; see the Manager log` };
    }
  }

  /** Serve one `harness-sessions` request. */
  async list(args: Record<string, unknown>, caller: EpCaller): Promise<HarnessSessionsOutput> {
    this.admit(caller);
    this.sweep();
    if (args.cursor !== undefined) {
      if (args.source !== undefined) throw new EpEnvelopeError("bad-request", "a live source does not take a saved-session cursor", undefined, "not-executed");
      return this.nextPage(String(args.cursor), args, caller);
    }
    const { connector, cwd, harness } = await this.launchTarget(String(args.agent), args.cwd);
    const agent = connector.name;
    const modes = await this.launchModes(connector, harness.binaries, harness.path);
    const limit = typeof args.limit === "number" ? args.limit : SESSION_LIST_DEFAULT;
    if (args.source !== undefined) {
      if (!connector.supportsSnapshotFork)
        return { ...modes, sessions: { supported: false, reason: `${agent} does not offer a live fork source` } };
      const live = args.source as LiveForkPin;
      const source = this.host.liveControl(live, caller.owner, agent, cwd);
      const prepared = source && await listLocalForkSource(source, cwd, live.runtimeId, connector.supportsFileSnapshotFork === true);
      if (!prepared || this.host.liveControl(live, caller.owner, agent, cwd) !== source)
        return { ...modes, sessions: { supported: false, reason: "the selected live session is not available for a fork" } };
      if ("refusal" in prepared) return { ...modes, sessions: { supported: false, reason: prepared.refusal } };
      const row = { id: prepared.sessionId, revision: prepared.revision, title: "Current session", state: "active" } as const;
      return { ...modes, ...this.page({ caller, connector: agent, cwd, store: `live:${live.runtimeId}`, live, fileBytes: prepared.fileBytes, rest: [row], limit, expiresAt: 0 }) };
    }
    if (!connector.sessions)
      return { ...modes, sessions: { supported: false, reason: `the ${agent} connector does not list saved sessions` } };
    // A connector that takes only approved sources forks a saved row through its handle alone.
    if (!connector.supportsResume && !connector.supportsSnapshotFork)
      return { ...modes, sessions: { supported: false, reason: `${agent} seats do not fork a saved session` } };
    const options = this.storeOptions(cwd, harness);
    let listed;
    try {
      listed = await connector.sessions.list(options);
    } catch (e) {
      logLocal(agent, "listing failed", e);
      throw new EpEnvelopeError("unavailable", `${agent} did not list its saved sessions; the reason is in this Manager's log (harness-sessions)`, undefined, "not-executed");
    }
    if (!listed.supported) {
      logLocal(agent, "lists no saved sessions", listed.reason);
      return { ...modes, sessions: { supported: false, reason: `${agent} lists no saved sessions for this directory on this host` } };
    }
    if (!nativeKey(listed.store))
      throw new EpEnvelopeError("internal", `${agent} listed saved sessions without naming the store it read, so no handle can be bound to it`, undefined, "not-executed");
    const rows = this.fit(agent, listed.sessions, { cwd, store: listed.store });
    return { ...modes, ...this.page({ caller, connector: agent, cwd, store: listed.store, rest: rows, limit, expiresAt: 0 }) };
  }

  private async liveSource(pin: LiveForkPin, owner: string, agent: string, cwd: string, revision: string, file?: number) {
    const endpoint = this.host.liveControl(pin, owner, agent, cwd);
    if (!endpoint) return undefined;
    const reply = await readLocalForkSource(endpoint, cwd, pin.runtimeId, revision, file);
    if (this.host.liveControl(pin, owner, agent, cwd) === endpoint) return reply;
    if (reply && !("refusal" in reply)) reply.snapshotFile?.close();
    return undefined;
  }

  /** The seat modes this launch catalog offers, or nothing for a connector without a selector. A
   *  runtime that does not run seats as local children offers only the default. */
  private async launchModes(connector: ExecutionConnector, binaries: Readonly<Record<string, string>> | undefined, path: string | undefined): Promise<Pick<HarnessSessionsOutput, "modes">> {
    const modes = await connectorSeatModes(connector, binaries, path);
    if (!modes) return {};
    const runtime = this.host.runtime();
    return { modes: runtime.kind === "pty" && !runtime.spawnDelegated ? modes : modes.slice(0, 1) };
  }

  /** The connector's rows, checked: a row with no usable id, title, revision or state is the
   *  connector's fault. A title is cut to 120 characters, and one that shows the session's id, the
   *  directory, the store or this host's home directory is replaced with a neutral title. A time that
   *  is not RFC 3339 UTC is left out. */
  private fit(agent: string, sessions: unknown, where: { cwd: string; store: string }): SavedSessionInfo[] {
    if (!Array.isArray(sessions)) throw new EpEnvelopeError("internal", `${agent} listed saved sessions that are not an array`, undefined, "not-executed");
    const home = homedir();
    return sessions.map((s: Partial<SavedSessionInfo>) => {
      const shown = displayTitle(s?.title);
      if (typeof s?.id !== "string" || s.id === "" || shown === undefined || !nativeKey(s.revision) || !SESSION_STATES.has(String(s.state)))
        throw new EpEnvelopeError("internal", `${agent} listed a saved session without an id, a title, a revision or a known state`, undefined, "not-executed");
      const raw = String(s.title);
      const leaks = [s.id, where.cwd, where.store, ...(home.length > 1 ? [home] : [])].some((secret) => raw.includes(secret) || shown.includes(secret));
      return { id: s.id, title: leaks ? NEUTRAL_TITLE : shown, revision: s.revision!, state: s.state!, ...(typeof s.updatedAt === "string" && RFC3339_UTC_MS.test(s.updatedAt) ? { updatedAt: s.updatedAt } : {}) };
    });
  }

  /** One page of `listing`, issuing a handle per row, and the cursor to the rest when any is left.
   *  `spent` is the cursor this page continues: its reserved slots pay for this page and the next. */
  private page(listing: Page, spent?: string): Pick<HarnessSessionsOutput, "sessions" | "nextCursor"> {
    const shown = listing.rest.slice(0, listing.limit);
    const rest = listing.rest.slice(listing.limit);
    const freed = spent === undefined ? 0 : this.pages.get(spent)?.rest.length ?? 0;
    const handlesAfter = this.handles.size + this.reserved - freed + shown.length + rest.length;
    const cursorsAfter = this.pages.size - (spent === undefined ? 0 : 1) + (rest.length > 0 ? 1 : 0);
    if (handlesAfter > HANDLE_TABLE_MAX || cursorsAfter > HANDLE_TABLE_MAX)
      throw tableFull();
    if (spent !== undefined) { this.pages.delete(spent); this.reserved -= freed; }
    const expiresAt = this.now() + SESSION_HANDLE_TTL_MS;
    const items = shown.map((s) => {
      const handle = `${SESSION_HANDLE_PREFIX}${token(24)}`;
      this.handles.set(handle, { caller: listing.caller, connector: listing.connector, cwd: listing.cwd, store: listing.store, sessionId: s.id,
        revision: s.revision, snapshot: s.updatedAt ?? "", ...(listing.live && { live: listing.live, fileBytes: listing.fileBytes }), expiresAt });
      return { handle, title: s.title, state: s.state, ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}) };
    });
    if (rest.length === 0) return { sessions: { supported: true, items } };
    const cursor = token(24);
    this.pages.set(cursor, { ...listing, rest, expiresAt });
    this.reserved += rest.length;
    return { sessions: { supported: true, items }, nextCursor: cursor };
  }

  /** The next page of a kept listing. The cursor, its caller and its agent are checked before any
   *  directory work, and a `cwd` that does not resolve, or resolves elsewhere, is `not-found` like
   *  any other use the cursor was not issued for. */
  private nextPage(cursor: string, args: Record<string, unknown>, caller: EpCaller): Pick<HarnessSessionsOutput, "sessions" | "nextCursor"> {
    const kept = CURSOR.test(cursor) ? this.pages.get(cursor) : undefined;
    const notFound = () => new EpEnvelopeError("not-found", "the cursor has expired or names another listing; list again without a cursor (harness-sessions)", undefined, "not-executed");
    if (!kept || !sameCaller(kept.caller, caller) || kept.connector !== String(args.agent)) throw notFound();
    let cwd: string;
    try {
      cwd = this.cwdOf(kept.connector, args.cwd);
    } catch (e) {
      if (e instanceof EpEnvelopeError && e.code === "failed-precondition") throw notFound();
      throw e;
    }
    if (kept.cwd !== cwd) throw notFound();
    const limit = typeof args.limit === "number" ? args.limit : kept.limit;
    return this.page({ ...kept, limit }, cursor);
  }

  /** The row of the session that a handle stands for, or why it can't be used now: it is read again from the native
   *  record, so one removed or written since it was listed, or a listing from another store, is refused rather than
   *  taken as it is today. `requestId` is the request that claimed the handle, or undefined for one that only looks. */
  private async listedStill(handle: string, bound: HandleBinding, requestId: string | undefined, claimedNow: boolean, connector: ExecutionConnector, options: SavedSessionListOpts): Promise<{ row: SavedSessionInfo } | { refusal: string }> {
    let current;
    try {
      current = await connector.sessions!.list(options);
    } catch (e) {
      logLocal(connector.name, "listing to check a handle failed", e);
      if (claimedNow && this.handles.get(handle) === bound && bound.boundTo === requestId) bound.boundTo = undefined;
      return { refusal: `resume: ${connector.name} did not list its saved sessions to check the handle; the reason is in this Manager's log (harness-sessions)` };
    }
    if (this.handles.get(handle) !== bound || bound.expiresAt <= this.now()) {
      this.handles.delete(handle);
      return { refusal: stale };
    }
    if (bound.boundTo !== requestId) return { refusal: taken };
    const rows = current.supported && nativeKey(current.store) && current.store === bound.store && Array.isArray(current.sessions) ? current.sessions : undefined;
    if (!rows) logLocal(connector.name, "listing to check a handle", current.supported ? "it names another store, or none" : current.reason);
    const row = rows?.find((s) => s?.id === bound.sessionId);
    if (row && row.revision === bound.revision && ((typeof row.updatedAt === "string" && RFC3339_UTC_MS.test(row.updatedAt)) ? row.updatedAt : "") === bound.snapshot) return { row };
    this.handles.delete(handle);
    return { refusal: rows
      ? "resume: the saved session changed or is gone since it was listed; list the saved sessions again (harness-sessions)"
      : "resume: the saved session can no longer be read from the store it was listed from; list the saved sessions again (harness-sessions)" };
  }

  /** Resolve a spawn's handle to the session id it stands for, before anything is provisioned. The
   *  handle must have been issued by this Manager process to this exact caller for this connector and
   *  directory, within the last 120 seconds, and the session must still be listed unchanged from the
   *  same native store. The request id binds it: a retry of the same request resolves it again, and
   *  any other request is refused. The request claims the handle before the native record is read
   *  again, and the claim, the handle and its expiry are checked once more after that read, so two
   *  requests at once never both take it and a read that ends after the 120 seconds refuses. A read
   *  that failed releases a claim this request made, so a later request may try again; a record that
   *  changed, left or moved store revokes the handle. A refusal never falls back to reading the value
   *  as a session id. */
  async resolve(handle: string, opts: { caller: EpCaller | undefined; connector: ExecutionConnector; cwd: string; requestId: string | undefined; resolvedBinaries?: Readonly<Record<string, string>>; resolvedPath?: string; envAllow?: readonly string[] }): Promise<{ sessionId: string; source: SavedSessionSource } | { refusal: string }> {
    this.sweep();
    const bound = this.handles.get(handle);
    if (!bound) return { refusal: stale };
    if (opts.caller === undefined || !sameCaller(bound.caller, opts.caller))
      return { refusal: "resume: the saved-session handle was issued to another caller (harness-sessions)" };
    if (bound.connector !== opts.connector.name)
      return { refusal: `resume: the saved-session handle names a ${bound.connector} session, and this launch resolves agent "${opts.connector.name}"` };
    if (bound.cwd !== opts.cwd)
      return { refusal: "resume: the saved-session handle was listed for another directory than this launch's cwd" };
    const requestId = opts.requestId;
    if (requestId === undefined || (bound.boundTo !== undefined && bound.boundTo !== requestId)) return { refusal: taken };
    if (bound.received) {
      // Its one copy goes to this start, whatever comes of it, and the transfer is over.
      this.handles.delete(handle);
      const snapshotFile = bound.received.take();
      if (!snapshotFile) return { refusal: stale };
      return { sessionId: bound.sessionId, source: Object.freeze({ cwd: bound.cwd, store: bound.store, revision: bound.revision, recordedCwd: bound.received.cwd, snapshotFile }) };
    }
    const claimedNow = bound.boundTo === undefined;
    bound.boundTo = requestId;
    if (bound.stopped) {
      if (this.host.userMode()) this.admit(bound.caller);
      let revision: string | undefined;
      try { revision = await this.stoppedRevision(opts.connector, bound.cwd, bound.sessionId, bound.store, opts); }
      catch { /* Do not expose native diagnostics or use a different file. */ }
      if (this.handles.get(handle) !== bound || bound.expiresAt <= this.now()) return { refusal: stale };
      if (bound.boundTo !== requestId) return { refusal: taken };
      if (revision !== bound.revision) {
        this.handles.delete(handle);
        return { refusal: "resume: the stopped seat's saved conversation changed or is gone" };
      }
      return { sessionId: bound.sessionId, source: Object.freeze({ cwd: bound.cwd, store: bound.store, revision }) };
    }
    if (bound.live) {
      if (!opts.connector.supportsSnapshotFork) return { refusal: "resume: this connector no longer accepts a live fork source" };
      if (bound.fileBytes !== undefined && !opts.connector.supportsFileSnapshotFork) return { refusal: "resume: this connector no longer accepts a live fork file" };
      const capture = await this.liveSource(bound.live, bound.caller.owner, bound.connector, bound.cwd, bound.revision, bound.fileBytes);
      const result = capture && !("refusal" in capture) ? capture : undefined;
      let refusal: string | undefined;
      if (this.handles.get(handle) !== bound || bound.expiresAt <= this.now()) refusal = stale;
      else if (bound.boundTo !== requestId) refusal = taken;
      else if (!result || (!result.snapshot && !result.snapshotFile) || result.sessionId !== bound.sessionId) {
        this.handles.delete(handle);
        refusal = capture && "refusal" in capture ? `resume: ${capture.refusal}` :
          "resume: the live source changed or is no longer available; list the session again (harness-sessions)";
      }
      if (refusal !== undefined) { result?.snapshotFile?.close(); return { refusal }; }
      return { sessionId: bound.sessionId, source: Object.freeze({ cwd: bound.cwd, store: bound.store, revision: bound.revision,
        ...(result?.snapshotFile ? { snapshotFile: result.snapshotFile } : { snapshot: result?.snapshot }) }) };
    }
    if (!opts.connector.sessions) return { refusal: "resume: this connector no longer lists saved sessions" };
    const { cwd, resolvedBinaries, resolvedPath, envAllow } = opts;
    const still = await this.listedStill(handle, bound, requestId, claimedNow, opts.connector, { cwd, folderWriterGap: openFolderWriterGap,
      ...(resolvedBinaries && { resolvedBinaries }), ...(resolvedPath !== undefined && { resolvedPath }), ...(envAllow && { envAllow }) });
    if ("refusal" in still) return still;
    const capture = opts.connector.sessions.capture;
    if (!capture) return { sessionId: bound.sessionId, source: Object.freeze({ cwd: bound.cwd, store: bound.store, revision: bound.revision }) };
    // A launch that cannot read its store itself gets the listed row's exact bytes, read now, so the
    // seat forks the conversation as it was listed and the record keeps no source id.
    let snapshot: unknown;
    try {
      snapshot = await capture({ cwd: opts.cwd, folderWriterGap: openFolderWriterGap, id: bound.sessionId, store: bound.store, revision: bound.revision,
        ...(opts.resolvedBinaries ? { resolvedBinaries: opts.resolvedBinaries } : {}), ...(opts.resolvedPath !== undefined ? { resolvedPath: opts.resolvedPath } : {}),
        ...(opts.envAllow ? { envAllow: opts.envAllow } : {}) });
    } catch (e) {
      logLocal(opts.connector.name, "capture to redeem a handle failed", e);
    }
    if (this.handles.get(handle) !== bound || bound.expiresAt <= this.now()) {
      this.handles.delete(handle);
      return { refusal: stale };
    }
    if (bound.boundTo !== requestId) return { refusal: taken };
    if (!(snapshot instanceof Uint8Array) || snapshot.byteLength < 1 || snapshot.byteLength > LOCAL_FORK_SNAPSHOT_MAX_BYTES) {
      this.handles.delete(handle);
      return { refusal: "resume: the saved session changed or is gone since it was listed; list the saved sessions again (harness-sessions)" };
    }
    return { sessionId: bound.sessionId, source: Object.freeze({ cwd: bound.cwd, store: bound.store, revision: bound.revision, snapshot }) };
  }
  /** The handle of a session that another computer sent (SPEC 13.22): `current` while it still resolves, else a new one. */
  receivedHandle(current: string | undefined, received: { caller: EpCaller; connector: string; cwd: string; transfer: string; session: ReceivedSession; take: () => LocalForkSnapshotFile | undefined }): string {
    this.sweep();
    if (current !== undefined && this.handles.has(current)) return current;
    if (this.handles.size + this.reserved >= HANDLE_TABLE_MAX) throw tableFull();
    const { caller, connector, cwd, transfer, session, take } = received, handle = `${SESSION_HANDLE_PREFIX}${token(24)}`;
    this.handles.set(handle, { caller, connector, cwd, store: `${RECEIVED_SESSION_STORE}${transfer}`, sessionId: session.sessionId, revision: session.revision, snapshot: "",
      received: { cwd: session.recordedCwd, take }, expiresAt: this.now() + SESSION_HANDLE_TTL_MS });
    return handle;
  }

  forget(handle: string): void { this.handles.delete(handle); }

  /** The binding of a handle whose session its caller may send to another computer. */
  private sendable(handle: string, caller: EpCaller): HandleBinding {
    this.sweep();
    const bound = this.handles.get(handle);
    if (!bound || !sameCaller(bound.caller, caller)) return cannotSend(stale);
    if (bound.boundTo !== undefined) return cannotSend(taken);
    if (bound.received) return cannotSend("this chat came from another computer; start it here before it moves on");
    if (bound.stopped) return cannotSend("this chat belongs to an agent that was just stopped; start it here, or list the saved chats and send it from that list");
    return bound;
  }

  /** The size of a session that {@link forTransfer} would take, by the same checks. The handle stays as it is. */
  async sizeForTransfer(handle: string, caller: EpCaller): Promise<number> {
    const bound = this.sendable(handle, caller);
    const { connector, harness } = await this.launchTarget(bound.connector, bound.cwd);
    if (bound.live) {
      if (bound.fileBytes !== undefined) return bound.fileBytes;
      const source = await this.liveSource(bound.live, bound.caller.owner, bound.connector, bound.cwd, bound.revision);
      if (!source || "refusal" in source || !source.snapshot) return cannotSend(source && "refusal" in source ? source.refusal : "the live source changed or is no longer available");
      return source.snapshot.byteLength;
    }
    if (!connector.sessions?.exportFile) return cannotSend(exportless(connector));
    const still = await this.listedStill(handle, bound, undefined, false, connector, this.storeOptions(bound.cwd, harness));
    if ("refusal" in still) return cannotSend(still.refusal);
    const { size } = still.row;
    return Number.isSafeInteger(size) && size! > 0 ? size! : cannotSend(`${connector.name} does not say how large that chat is`);
  }

  /** Redeem a handle for a move of its session to another computer (SPEC 13.22), by the rules a `spawn` redeems it by.
   *  The handle is taken from here on. */
  async forTransfer(handle: string, opts: { caller: EpCaller; requestId: string }): Promise<SessionForTransfer> {
    const bound = this.sendable(handle, opts.caller);
    bound.boundTo = opts.requestId;
    const { connector, harness } = await this.launchTarget(bound.connector, bound.cwd);
    const { live, cwd, sessionId: id, store, revision } = bound;
    if (live) {
      this.handles.delete(handle);
      return { copyTo: async (copy, { begin }) => {
        const source = await this.liveSource(live, bound.caller.owner, bound.connector, cwd, revision, bound.fileBytes);
        if (!source || "refusal" in source || source.sessionId !== id) throw new Error(source && "refusal" in source ? source.refusal : "the live source changed or is no longer available");
        const { snapshot, snapshotFile } = source;
        try {
          const size = snapshotFile?.size ?? snapshot?.byteLength ?? 0;
          begin(size);
          return { size, sha256: copyBytes(copy, size, (piece, at) => snapshot ? snapshot.copy(piece, 0, at) : readSync(snapshotFile!.fd, piece, 0, piece.byteLength, at)) };
        } finally { snapshotFile?.close(); }
      } };
    }
    const exportFile = connector.sessions?.exportFile;
    if (!exportFile) return cannotSend(exportless(connector));
    const options = this.storeOptions(cwd, harness);
    const still = await this.listedStill(handle, bound, opts.requestId, true, connector, options);
    if ("refusal" in still) return cannotSend(still.refusal);
    this.handles.delete(handle);
    return { copyTo: (copy, { signal, begin }) => exportFile({ ...options, id, store, revision, fd: copy.fd, begin, signal }) };
  }
}

/** A session whose handle a transfer took. `copyTo` reads it as it was listed, and rejects one that changed. */
export interface SessionForTransfer {
  copyTo(copy: SessionCopy, opts: { signal: AbortSignal; begin: (size: number) => void }): Promise<SavedSessionFile>;
}

function copyBytes(copy: SessionCopy, size: number, read: (piece: Buffer, at: number) => number): string {
  const hash = createHash("sha256"), piece = Buffer.allocUnsafe(1024 * 1024);
  for (let at = 0; at < size;) {
    const count = Math.min(read(piece, at), size - at);
    if (count < 1) throw new Error("the live source ended early");
    copy.write(piece.subarray(0, count));
    hash.update(piece.subarray(0, count));
    at += count;
  }
  return hash.digest("hex");
}
