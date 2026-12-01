/**
 * The manager's `harness-sessions` read and the `ncs1_` handles it issues (Manager revision 59):
 * the saved sessions a harness keeps for one directory on this host, listed for the person who owns
 * this Manager before any seat exists, and the seat modes its launch catalog offers. A row never
 * carries the harness's session id. It carries an opaque handle that only this Manager instance
 * resolves, only for the same caller, connector, directory and listing, only within 120 seconds, and
 * only in a `spawn` whose `resume` names it, where it resolves to that id before anything is
 * provisioned. The connector still forks the session (`--resume <id> --fork-session` for Claude), so
 * the saved source is never written.
 */
import { randomBytes } from "node:crypto";
import { EpEnvelopeError, loadCotalConfig, ProjectConfigTrustError, rejectionText, SEAT_MODE_OPTION, spawnEnvAllow, type Connector, type EpCaller, type SavedSessionInfo, type SeatModeInfo } from "@cotal-ai/core";
import { isCommandFailure, isTrustedProject } from "@cotal-ai/workspace";
import type { ManagerParts } from "./manager-parts.js";
import type { Runtime } from "./runtime/index.js";

/** The prefix every handle starts with. A legacy plain `resume` value never takes it. */
export const SESSION_HANDLE_PREFIX = "ncs1_";
/** How long a listed handle resolves. */
export const SESSION_HANDLE_TTL_MS = 120_000;
/** The most rows one reply carries, and the default page. */
export const SESSION_LIST_MAX = 32;
export const SESSION_LIST_DEFAULT = 20;
/** The most handles this Manager keeps at once. A listing past it drops the oldest, which then
 *  refuses as expired. */
const HANDLE_TABLE_MAX = 4096;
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
  sessionId: string;
  /** The listing the handle came from: the session's `updatedAt` as listed, so a session that
   *  changed since refuses as stale. */
  snapshot: string;
  expiresAt: number;
  /** The spawn request that took the handle, so a retry of that same request resolves it again and
   *  no other request does. */
  boundTo?: string;
}

/** A listing kept for its next page: the caller, connector and directory it answers, and the rows
 *  left to hand out. */
interface Page {
  caller: EpCaller;
  connector: string;
  cwd: string;
  rest: SavedSessionInfo[];
  limit: number;
  expiresAt: number;
}

const sameCaller = (a: EpCaller, b: EpCaller): boolean => a.owner === b.owner && a.actor === b.actor && a.uid === b.uid;
const token = (bytes: number): string => randomBytes(bytes).toString("base64url");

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
export function connectorSeatModes(connector: Connector, resolvedBinaries?: Readonly<Record<string, string>>): SeatModeInfo[] | undefined {
  if (!connector.seatModes) return undefined;
  const modes = connector.seatModes({ ...(resolvedBinaries ? { resolvedBinaries } : {}) });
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
export function seatModeRefusal(connector: Connector, runtime: Pick<Runtime, "kind" | "spawnDelegated">, launchOptions: Record<string, unknown> | undefined, resolvedBinaries?: Readonly<Record<string, string>>): string | undefined {
  if (launchOptions === undefined || !Object.hasOwn(launchOptions, SEAT_MODE_OPTION)) return undefined;
  const asked = launchOptions[SEAT_MODE_OPTION];
  let modes: SeatModeInfo[] | undefined;
  try {
    modes = connectorSeatModes(connector, resolvedBinaries);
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

  constructor(
    private readonly parts: Pick<ManagerParts, "connectorInventory" | "harnessResolution">,
    private readonly host: {
      workspaceRoot: () => string;
      /** The owner this Manager runs for, or undefined when it cannot name one (a static or open
       *  mesh, or a local user-auth Manager that launches for several owners). */
      owner: () => string | undefined;
      runtime: () => Pick<Runtime, "kind" | "spawnDelegated">;
      resolveSpawnCwd: (value: unknown) => { cwd: string };
      now?: () => number;
    },
  ) {}

  private now(): number { return (this.host.now ?? Date.now)(); }

  private sweep(): void {
    const now = this.now();
    for (const [k, v] of this.handles) if (v.expiresAt <= now) this.handles.delete(k);
    for (const [k, v] of this.pages) if (v.expiresAt <= now) this.pages.delete(k);
  }

  /** The owner check: the caller must be the person this Manager runs for, on a runtime that runs
   *  seats on this host. An installation that cannot name that person or that host serves no saved
   *  sessions. */
  private admit(caller: EpCaller): void {
    const owner = this.host.owner();
    if (owner === undefined)
      throw new EpEnvelopeError("unimplemented", "this Manager runs for no single signed-in owner, so it lists no saved sessions (harness-sessions)", undefined, "not-executed");
    if (caller.owner !== owner)
      throw new EpEnvelopeError("permission-denied", "saved sessions on this Manager are listed only for the owner it runs for (harness-sessions)", undefined, "not-executed");
    const runtime = this.host.runtime();
    if (runtime.spawnDelegated)
      throw new EpEnvelopeError("unimplemented", `runtime "${runtime.kind}" starts seats outside this host, so this Manager lists no saved sessions (harness-sessions)`, undefined, "not-executed");
  }

  /** Serve one `harness-sessions` request. */
  async list(args: Record<string, unknown>, caller: EpCaller): Promise<HarnessSessionsOutput> {
    this.admit(caller);
    this.sweep();
    if (args.cursor !== undefined) return this.nextPage(String(args.cursor), args, caller);
    const { cwd } = this.host.resolveSpawnCwd(args.cwd);
    let connector: Connector;
    try {
      connector = await this.parts.harnessResolution.resolveConnector(String(args.agent));
    } catch (e) {
      throw new EpEnvelopeError("not-found", rejectionText(e), undefined, "not-executed");
    }
    const agent = connector.name;
    await this.parts.connectorInventory.refreshConnectors(agent, true);
    const harness = this.parts.harnessResolution.launchHarness(connector);
    if ("refusal" in harness) throw new EpEnvelopeError("failed-precondition", harness.refusal, undefined, "not-executed");
    const modes = this.launchModes(connector, harness.binaries);
    const limit = typeof args.limit === "number" ? args.limit : SESSION_LIST_DEFAULT;
    if (!connector.sessions || !connector.supportsResume)
      return { ...modes, sessions: { supported: false, reason: `${agent} seats do not fork a saved session` } };
    let envAllow: ReturnType<typeof spawnEnvAllow>;
    try { envAllow = spawnEnvAllow(loadCotalConfig(this.host.workspaceRoot(), isTrustedProject)); }
    catch (e) {
      if (!(e instanceof ProjectConfigTrustError) && !isCommandFailure(e)) throw e;
      throw new EpEnvelopeError("failed-precondition", e.message, undefined, "not-executed");
    }
    let listed;
    try {
      listed = await connector.sessions.list({ cwd, resolvedBinaries: harness.binaries, ...(envAllow ? { envAllow } : {}) });
    } catch (e) {
      throw new EpEnvelopeError("unavailable", `${agent} did not list its saved sessions: ${rejectionText(e)}`, undefined, "not-executed");
    }
    if (!listed.supported) return { ...modes, sessions: { supported: false, reason: displayTitle(listed.reason) ?? `${agent} keeps no saved sessions here` } };
    const rows = this.fit(agent, listed.sessions);
    return { ...modes, ...this.page({ caller, connector: agent, cwd, rest: rows, limit, expiresAt: 0 }) };
  }

  /** The seat modes this launch catalog offers, or nothing for a connector without a selector. A
   *  runtime that does not run seats as local children offers only the default. */
  private launchModes(connector: Connector, binaries: Readonly<Record<string, string>> | undefined): Pick<HarnessSessionsOutput, "modes"> {
    const modes = connectorSeatModes(connector, binaries);
    if (!modes) return {};
    const runtime = this.host.runtime();
    return { modes: runtime.kind === "pty" && !runtime.spawnDelegated ? modes : modes.slice(0, 1) };
  }

  /** The connector's rows, checked: a row with no usable id, title or state is the connector's
   *  fault. A title is cut to 120 characters; a time that is not RFC 3339 UTC is left out. */
  private fit(agent: string, sessions: unknown): SavedSessionInfo[] {
    if (!Array.isArray(sessions)) throw new EpEnvelopeError("internal", `${agent} listed saved sessions that are not an array`, undefined, "not-executed");
    return sessions.map((s: Partial<SavedSessionInfo>) => {
      const title = displayTitle(s?.title);
      if (typeof s?.id !== "string" || s.id === "" || title === undefined || !SESSION_STATES.has(String(s.state)))
        throw new EpEnvelopeError("internal", `${agent} listed a saved session without an id, a title or a known state`, undefined, "not-executed");
      return { id: s.id, title, state: s.state!, ...(typeof s.updatedAt === "string" && RFC3339_UTC_MS.test(s.updatedAt) ? { updatedAt: s.updatedAt } : {}) };
    });
  }

  /** One page of `listing`, issuing a handle per row, and the cursor to the rest when any is left. */
  private page(listing: Page): Pick<HarnessSessionsOutput, "sessions" | "nextCursor"> {
    const expiresAt = this.now() + SESSION_HANDLE_TTL_MS;
    const shown = listing.rest.slice(0, listing.limit);
    const rest = listing.rest.slice(listing.limit);
    const items = shown.map((s) => {
      const handle = `${SESSION_HANDLE_PREFIX}${token(24)}`;
      this.handles.set(handle, { caller: listing.caller, connector: listing.connector, cwd: listing.cwd, sessionId: s.id, snapshot: s.updatedAt ?? "", expiresAt });
      return { handle, title: s.title, state: s.state, ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}) };
    });
    while (this.handles.size > HANDLE_TABLE_MAX) this.handles.delete(this.handles.keys().next().value!);
    if (rest.length === 0) return { sessions: { supported: true, items } };
    const cursor = token(24);
    this.pages.set(cursor, { ...listing, rest, expiresAt });
    while (this.pages.size > HANDLE_TABLE_MAX) this.pages.delete(this.pages.keys().next().value!);
    return { sessions: { supported: true, items }, nextCursor: cursor };
  }

  private nextPage(cursor: string, args: Record<string, unknown>, caller: EpCaller): Pick<HarnessSessionsOutput, "sessions" | "nextCursor"> {
    const kept = CURSOR.test(cursor) ? this.pages.get(cursor) : undefined;
    const { cwd } = this.host.resolveSpawnCwd(args.cwd);
    if (!kept || !sameCaller(kept.caller, caller) || kept.connector !== String(args.agent) || kept.cwd !== cwd)
      throw new EpEnvelopeError("not-found", "the cursor has expired or names another listing; list again without a cursor (harness-sessions)", undefined, "not-executed");
    this.pages.delete(cursor);
    const limit = typeof args.limit === "number" ? args.limit : kept.limit;
    return this.page({ ...kept, limit });
  }

  /** Resolve a spawn's handle to the session id it stands for, before anything is provisioned. The
   *  handle must have been issued by this Manager process to this exact caller for this connector and
   *  directory, within the last 120 seconds, and the session must still be listed unchanged. The
   *  request id binds it: a retry of the same request resolves it again, and any other request is
   *  refused. A refusal never falls back to reading the value as a session id. */
  async resolve(handle: string, opts: { caller: EpCaller | undefined; connector: Connector; cwd: string; requestId: string | undefined; resolvedBinaries?: Readonly<Record<string, string>>; envAllow?: readonly string[] }): Promise<{ sessionId: string } | { refusal: string }> {
    this.sweep();
    const bound = this.handles.get(handle);
    const stale = "resume: the saved-session handle has expired or was not issued by this Manager; list the saved sessions again (harness-sessions)";
    if (!bound) return { refusal: stale };
    if (opts.caller === undefined || !sameCaller(bound.caller, opts.caller))
      return { refusal: "resume: the saved-session handle was issued to another caller (harness-sessions)" };
    if (bound.connector !== opts.connector.name)
      return { refusal: `resume: the saved-session handle names a ${bound.connector} session, and this launch resolves agent "${opts.connector.name}"` };
    if (bound.cwd !== opts.cwd)
      return { refusal: "resume: the saved-session handle was listed for another directory than this launch's cwd" };
    if (opts.requestId === undefined || (bound.boundTo !== undefined && bound.boundTo !== opts.requestId))
      return { refusal: "resume: the saved-session handle was already taken by another launch; list the saved sessions again (harness-sessions)" };
    // Revalidate against the native record now, so a session removed or written since it was listed
    // is refused rather than forked as it is today.
    let current;
    try {
      current = await opts.connector.sessions!.list({ cwd: opts.cwd, ...(opts.resolvedBinaries ? { resolvedBinaries: opts.resolvedBinaries } : {}), ...(opts.envAllow ? { envAllow: opts.envAllow } : {}) });
    } catch (e) {
      return { refusal: `resume: ${opts.connector.name} did not list its saved sessions to check the handle: ${rejectionText(e)}` };
    }
    const row = current.supported ? current.sessions.find((s) => s.id === bound.sessionId) : undefined;
    if (!row || ((typeof row.updatedAt === "string" && RFC3339_UTC_MS.test(row.updatedAt)) ? row.updatedAt : "") !== bound.snapshot)
      return { refusal: "resume: the saved session changed or is gone since it was listed; list the saved sessions again (harness-sessions)" };
    bound.boundTo = opts.requestId;
    return { sessionId: bound.sessionId };
  }
}
