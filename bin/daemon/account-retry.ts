/** How often a refused account read is asked again, and when a refusal is final. */

import type { AuthSpaceCatalogAccount } from "@cotal-ai/core";
import { fetchIdpJwt, IdpSessionRejectedError, IdpUnreachableError, loadIdpSession, requestAccountMachine } from "@cotal-ai/auth";
import { validateCatalogSnapshot, type SpaceCatalogSnapshot } from "@cotal-ai/cli/space-catalog";
import { isCotalCloudIdp } from "@cotal-ai/workspace";
import type { AccountAgents, AgentHeartbeat, KeyUse } from "./account-agents.js";
import { accountHost } from "./account-host.js";
import { accountRecordDir } from "./account-identity.js";
import { AGENT_STOP_CAPABILITY, askedNow } from "./agent-stops.js";
import type { AccountComputerStatus } from "./account-state.js";
import type { createAccountReconciler } from "./account-reconcile.js";
import { REPAIR_CAPABILITY, type CloudRepair } from "./cloud-repair.js";
import { changedSince } from "./space-switch.js";

const ACCOUNT_RETRY_EARLY_WINDOW_MS = 600_000;
const ACCOUNT_RETRY_CEILING_MS = 300_000;
/** A Cloud problem stays quiet for the first minute, then names itself. */
export const ACCOUNT_CLOUD_QUIET_MS = 60_000;

export type AccountCloudReason = "refused" | "unreachable" | "rate-limited";

export interface AccountCloud {
  state: "retrying";
  since?: string;
  reason?: AccountCloudReason;
  /** The one sentence window, pill and tray show while this retry is due. Absent during the quiet minute. */
  notice?: string;
}

/** The request a retry follows: the route's template, never the host, query or this computer's id, and the status, or the error's class name when the host did not answer. */
export type AccountReadFailure = { method: "PUT" | "GET"; status: number } | { method: "PUT" | "GET"; error: string };

/** The last request of a poll: its method, and its status once the host answered. */
export interface AccountRead { method: "PUT" | "GET"; status?: number }

const ACCOUNT_ROUTES = { PUT: "/api/cli/machines/<machine>", GET: "/api/cli/machines/<machine>/spaces" } as const;

/** What a poll that threw says about its request. A local failure, or an answer that was not a refusal, names none. */
export function accountReadFailure(read: AccountRead | undefined, error: unknown): AccountReadFailure | undefined {
  if (!read) return undefined;
  if (error instanceof IdpUnreachableError) return { method: read.method, error: error.constructor.name };
  return read.status !== undefined && read.status >= 300 && read.status !== 304 ? { method: read.method, status: read.status } : undefined;
}

type AccountReadOutcome =
  | { kind: "answered" }
  | { kind: "transient"; reason: AccountCloudReason; retryAfterMs?: number }
  | { kind: "sign-in"; reason?: "computer-removed" };

/** A route refusal during an outage is transient. A removed computer, or a session the provider rejected, is not. */
function classifyAccountRead(status: number, body: unknown, sessionRejected: boolean, retryAfterMs?: number): AccountReadOutcome {
  if (accountRemoval(body)) return { kind: "sign-in", reason: "computer-removed" };
  if (sessionRejected) return { kind: "sign-in" };
  if (status === 429) return { kind: "transient", reason: "rate-limited", ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (status === 401 || status === 403 || status === 408 || status >= 500) return { kind: "transient", reason: "refused" };
  return { kind: "answered" };
}

function accountRemoval(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const code = (body as { code?: unknown; error?: unknown }).code ?? (body as { error?: unknown }).error;
  return code === "computer-removed";
}

/** The first retry waits up to 5 seconds. The next three waits are 5, 10 and 20 seconds, each plus or minus half. Later waits are 15 to 45 seconds for the first ten minutes and 150 to 450 seconds after that. A rate limit uses the host's wait plus a random share of the base, capped at 45 or 450 seconds in the same windows. */
export function accountRetryDelayMs(failures: number, retryAfterMs?: number, elapsedMs = 0): number {
  const early = elapsedMs < ACCOUNT_RETRY_EARLY_WINDOW_MS;
  const base = failures <= 1 ? 5_000 : failures === 2 ? 5_000 : failures === 3 ? 10_000 : failures === 4 ? 20_000 : early ? 30_000 : ACCOUNT_RETRY_CEILING_MS;
  const ceiling = early ? 45_000 : ACCOUNT_RETRY_CEILING_MS * 1.5;
  if (retryAfterMs !== undefined) return Math.max(1, Math.min(retryAfterMs + Math.floor(Math.random() * base), ceiling));
  if (failures <= 1) return Math.max(1, Math.floor(Math.random() * base));
  return base + Math.floor((Math.random() - 0.5) * base);
}

/** The account a retry is for: its sign-in address, and whether agents can be running in its spaces on this computer. */
export interface RetriedAccount { idpUrl?: string; agentsRunning: boolean }

const serverName = (idpUrl: string | undefined): string => !idpUrl || isCotalCloudIdp(idpUrl) ? "Cotal Cloud" : new URL(idpUrl).host;

/** The one sentence for this retry, once the quiet minute has passed. Absent before that. */
export function accountCloudNotice(cloud: AccountCloud | undefined, now: number, { idpUrl, agentsRunning }: RetriedAccount): string | undefined {
  if (cloud?.state !== "retrying" || !cloud.since) return undefined;
  const since = Date.parse(cloud.since);
  if (!Number.isFinite(since) || now - since < ACCOUNT_CLOUD_QUIET_MS) return undefined;
  const server = serverName(idpUrl);
  const reach = cloud.reason === "unreachable" ? `Can't reach ${server}.` : cloud.reason === "rate-limited" ? `${server} asked this computer to wait.` : `${server} answered with an error.`;
  const running = agentsRunning ? " Running agents keep running." : "";
  return `${reach}${running} Cotal asks again by itself.`;
}

/** Remember that a read is being asked again. The first failure waits a random time up to 5 seconds. */
export function noteAccountRetry(cloud: AccountCloud | undefined, failures: number, now: number, reason: AccountCloudReason, account: RetriedAccount, retryAfterMs?: number, failure?: AccountReadFailure): { cloud: AccountCloud; failures: number; retryAt: number; logged: string } {
  const since = cloud?.state === "retrying" && cloud.since ? cloud.since : new Date(now).toISOString();
  const count = failures + 1;
  const next: AccountCloud = { state: "retrying", since, reason };
  next.notice = accountCloudNotice(next, now, account);
  const elapsed = Math.max(0, now - Date.parse(since));
  return { cloud: next, failures: count, retryAt: now + accountRetryDelayMs(count, retryAfterMs, elapsed), logged: `read is retrying (${reason})${failure ? ` ${failure.method} ${ACCOUNT_ROUTES[failure.method]} ${"status" in failure ? failure.status : failure.error}` : ""}` };
}

/** A successful read drops the retry. The caller logs only when one was running. */
export function clearAccountRetry(cloud: AccountCloud | undefined): { failures: number; retryAt: number; logged?: string } {
  return { failures: 0, retryAt: 0, ...(cloud?.state === "retrying" ? { logged: "read is reachable" } : {}) };
}

/** A real sign-out. A removed computer names itself. Anything else asks to sign in again. */
export function accountSignInRequired(reason?: "computer-removed"): { mode: "sign-in-required"; message: string; reason?: "computer-removed"; logged: string } {
  return reason === "computer-removed"
    ? { mode: "sign-in-required", message: "This computer was removed from your account. Sign in to add it back.", reason, logged: "was removed from the account" }
    : { mode: "sign-in-required", message: "sign in again", logged: "needs a sign-in" };
}

interface AccountPollContext {
  state: AccountComputerStatus;
  keyUse: KeyUse;
  etag?: string;
  intentGeneration?: number;
  lastHeartbeat: number;
  sentName?: string;
  sentHosting?: string;
  sentAck?: string;
  snapshot?: SpaceCatalogSnapshot;
  revision?: number;
  bindingRevisions?: Record<string, number>;
  abort: AbortController;
  cloud?: AccountCloud;
  failures: number;
  retryAt: number;
  reading?: AccountRead;
  /** The host has the question who is looking at this computer's vitals. */
  watch?: boolean;
}

interface AccountPollHooks {
  beginRetry: (context: AccountPollContext, reason: AccountCloudReason, retryAfterMs?: number, failure?: AccountReadFailure) => void;
  finishRetry: (context: AccountPollContext) => void;
  requireSignIn: (context: AccountPollContext, reason?: "computer-removed") => void;
  log: (line: string) => void;
}

/** Ask the token route whether this cached session still stands. The call carries a cancel signal, so the answer is not a JWT held from an earlier call. A rejection is final. A transport problem is not. */
async function accountSessionRejected(home: string, idpUrl: string, signal: AbortSignal): Promise<boolean> {
  const session = loadIdpSession(home, idpUrl);
  if (!session?.token) return true;
  try {
    await fetchIdpJwt(idpUrl, session.token, signal, true);
    return false;
  } catch (error) {
    if (error instanceof IdpSessionRejectedError) return true;
    return false;
  }
}

/** What the account can ask of this computer, and the answers: the latest to a repair, and those to its Stop orders. */
function answerMetadata(repair: CloudRepair | undefined, ack: ReturnType<CloudRepair["ack"]>, stopAcks: AgentHeartbeat["stopAcks"]) {
  const capabilities = [...(repair ? [REPAIR_CAPABILITY] : []), ...(stopAcks ? [AGENT_STOP_CAPABILITY] : [])];
  return { ...(capabilities.length ? { capabilities } : {}), ...(ack ? { repair: ack } : {}), ...(stopAcks?.length ? { stopAcks } : {}) };
}

/** One registration and one desired-spaces read. A refusal retries or asks for a sign-in, and never empties the desired set. */
export async function pollAccountComputer(home: string, account: AuthSpaceCatalogAccount, machineId: string, name: string, version: string, vitals: { sampledAt: string } | undefined, vitalsError: string | undefined, reconciler: ReturnType<typeof createAccountReconciler>, context: AccountPollContext, signal: AbortSignal, hooks: AccountPollHooks, repair?: CloudRepair, agents?: AccountAgents): Promise<{ transient: boolean }> {
  const state = context.state;
  context.reading = undefined;
  // The host can name a Manager after this computer only when the computer says which ones it hosts.
  const spaces = context.snapshot?.spaces ?? [];
  const managers = reconciler.hostedManagers(spaces);
  const managerStartFailures = reconciler.managerStartFailures(account, spaces, name);
  const hosting = { managers, managerStartFailures };
  const hostedKey = JSON.stringify(hosting);
  const repairAccount = { key: account.ownerKey, dir: accountRecordDir(home, account) }, ack = repair?.ack(repairAccount), ackKey = JSON.stringify(ack ?? null);
  const sampled = vitals, host = accountHost(account);
  // While this poll runs, a change of one space can learn that this computer must sign in again. An older answer then says nothing any more.
  const overtaken = () => state.mode === "sign-in-required";
  const call = async (method: "PUT" | "GET", own?: AgentHeartbeat) => {
    const reading: AccountRead = { method };
    context.reading = reading;
    const asked = askedNow();
    const result = await requestAccountMachine({ dir: home, idpUrl: account.idpUrl, machineId, method, signal: AbortSignal.any([signal, context.abort.signal]),
      ...(method === "GET" ? { etag: context.etag, proof: agents?.reading(context.keyUse) } : { proof: own?.proof, metadata: { name, platform: process.platform as "linux" | "darwin" | "win32", daemonVersion: version, ...hosting, ...(sampled && !vitalsError ? { vitals: sampled as never } : {}), ...answerMetadata(repair, ack, own?.stopAcks), ...(own?.processes ? { processes: own.processes } : {}), ...(host ? { host } : {}) } }) });
    reading.status = result.status;
    return { ...result, asked };
  };
  const settle = async (method: "PUT" | "GET", result: { status: number; body?: unknown; retryAfterMs?: number }): Promise<AccountReadOutcome> => {
    const bareRefusal = (result.status === 401 || result.status === 403) && !accountRemoval(result.body);
    const rejected = bareRefusal && await accountSessionRejected(home, account.idpUrl, AbortSignal.any([signal, context.abort.signal]));
    if (overtaken()) return { kind: "sign-in" };
    const outcome = classifyAccountRead(result.status, result.body, rejected, result.retryAfterMs);
    if (outcome.kind === "sign-in") { hooks.requireSignIn(context, outcome.reason); return outcome; }
    if (outcome.kind === "transient") hooks.beginRetry(context, outcome.reason, outcome.retryAfterMs, { method, status: result.status });
    return outcome;
  };
  // A new repair ack goes out on this poll, not at the next minute's heartbeat.
  if (Date.now() - context.lastHeartbeat >= 60_000 || name !== context.sentName || hostedKey !== context.sentHosting || (repair && ackKey !== context.sentAck) || agents?.due(account, context.keyUse)) {
    const own = await agents?.heartbeat(account, context.keyUse);
    context.abort.signal.throwIfAborted();
    const result = await call("PUT", own);
    const outcome = await settle("PUT", result);
    if (outcome.kind !== "answered") return { transient: outcome.kind === "transient" };
    if (result.status === 404) { state.mode = "per-space"; state.hostSupport = "unsupported"; state.message = "account computers unsupported; existing per-space connections remain local"; hooks.finishRetry(context); return { transient: false }; }
    if (result.status !== 200 && result.status !== 201) throw new Error("computer registration unavailable");
    const body = result.body as { v?: unknown; machine?: { id?: unknown; lastSeenAt?: unknown } } | undefined;
    if (body?.v !== 1 || body.machine?.id !== machineId || typeof body.machine.lastSeenAt !== "string" || !Number.isFinite(Date.parse(body.machine.lastSeenAt))) throw new Error("invalid computer registration response");
    if (result.repairOmitted && ackKey !== context.sentAck) hooks.log(`daemon: the answer to Repair request ${ack!.revision} does not fit in this computer's report to the account, so the account cannot show it`);
    if (agents && own) { agents.answered(account, context.keyUse, own, result); agents.offer(account, context.keyUse, result.body, result.asked); }
    context.lastHeartbeat = Date.now(); context.sentName = name; context.sentHosting = hostedKey; context.sentAck = ackKey; state.lastRegistration = body.machine.lastSeenAt; state.hostSupport = "supported";
  }
  context.abort.signal.throwIfAborted();
  const generation = context.intentGeneration;
  const current = () => context.intentGeneration === generation;
  const result = await call("GET");
  context.abort.signal.throwIfAborted();
  if (!current() || overtaken()) return { transient: false };
  if (result.status === 304) {
    repair?.offer(repairAccount, undefined, false);
    if (context.snapshot && context.revision !== undefined) await withSession(home, () => reconciler.apply(account, context.snapshot!, context.revision!, context.bindingRevisions!, false, context.abort.signal, current));
    if (!current() || overtaken()) return { transient: false };
    // The host answered with the same snapshot, so this read is finished and its notice is cleared.
    hooks.finishRetry(context);
    delete state.message;
    return { transient: false };
  }
  const outcome = await settle("GET", result);
  if (outcome.kind !== "answered") return { transient: outcome.kind === "transient" };
  if (result.status !== 200) throw new Error("computer desired spaces unavailable");
  const snapshot = bodyOf(result.body);
  validateCatalogSnapshot(snapshot, account);
  acceptDesiredSpaces(snapshot, machineId);
  agents?.offer(account, context.keyUse, snapshot, result.asked);
  context.bindingRevisions = snapshot.bindingRevisions;
  context.watch = snapshot.watch === true;
  hooks.finishRetry(context);
  state.mode = "account"; delete state.message; state.desiredRevision = Number(snapshot.revision);
  // The earlier list's tag goes with it. The new list gets its own only once it is applied.
  delete context.etag;
  context.snapshot = snapshot as unknown as SpaceCatalogSnapshot;
  context.revision = Number(snapshot.revision);
  await withSession(home, () => reconciler.apply(account, context.snapshot!, context.revision!, context.bindingRevisions!, true, context.abort.signal, current));
  if (!current()) return { transient: false };
  context.etag = result.etag;
  repair?.offer(repairAccount, snapshot.repair, true);
  return { transient: false };
}

function bodyOf(body: unknown): Record<string, unknown> | undefined {
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
}

/** The desired-spaces body must name this computer, and every space must carry a binding revision inside the computer revision. */
function acceptDesiredSpaces(body: Record<string, unknown> | undefined, machineId: string): asserts body is Record<string, unknown> & { bindingRevisions: Record<string, number>; revision: number } {
  if (!body || body.machineId !== machineId || !Number.isSafeInteger(body.revision) || Number(body.revision) < 0) throw new Error("invalid computer desired spaces response");
  const bindings = body.bindingRevisions;
  const rows = (body as unknown as SpaceCatalogSnapshot).spaces;
  if (!Array.isArray(rows)) throw new Error("invalid computer desired spaces response");
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)
    || Object.keys(bindings).length !== rows.length
    || rows.some(row => !row || typeof row !== "object" || !Object.hasOwn(bindings, (row as { id?: unknown }).id as string) || !Number.isSafeInteger((bindings as Record<string, unknown>)[(row as { id: string }).id]) || Number((bindings as Record<string, unknown>)[(row as { id: string }).id]) <= 0 || Number((bindings as Record<string, unknown>)[(row as { id: string }).id]) > Number(body.revision)))
    throw new Error("invalid computer binding revisions");
}

async function withSession<T>(home: string, run: () => Promise<T>): Promise<T> {
  const { withIdpSessionDir } = await import("@cotal-ai/auth");
  return withIdpSessionDir(home, run);
}

/** What the account says about this computer's spaces now, checked. */
async function readAccountSpaces(home: string, account: AuthSpaceCatalogAccount, machineId: string, context: AccountPollContext, stop: AbortSignal, hooks: Pick<AccountPollHooks, "requireSignIn">): Promise<{ revision: number; bindingRevisions: Record<string, number> }> {
  const fresh = await requestAccountMachine({ dir: home, idpUrl: account.idpUrl, machineId, method: "GET", signal: stop });
  const freshOutcome = classifyAccountRead(fresh.status, fresh.body, false);
  if (freshOutcome.kind === "sign-in") { hooks.requireSignIn(context, freshOutcome.reason); throw new Error("Sign in again before changing this computer's spaces."); }
  if (fresh.status === 401 || fresh.status === 403) throw new Error("The account host could not read this computer's spaces. Try again.");
  const body = bodyOf(fresh.body);
  if (fresh.status !== 200 || !body || body.machineId !== machineId || !Number.isSafeInteger(body.revision) || Number(body.revision) < 0) throw new Error("The account host could not read this computer's spaces. Try again.");
  validateCatalogSnapshot(body, account);
  try { acceptDesiredSpaces(body, machineId); }
  catch (error) { if (error instanceof Error && error.message === "invalid computer binding revisions") throw new Error("The account host returned invalid space revisions. Refresh your spaces and try again."); throw error; }
  return body;
}

/** Whether the account still has this space on by that very switch: turned off, or off and on again, it has not. */
export async function accountSpaceUnchanged(home: string, account: AuthSpaceCatalogAccount, machineId: string, spaceId: string, revision: number, context: AccountPollContext, signal: AbortSignal, hooks: Pick<AccountPollHooks, "requireSignIn">): Promise<boolean> {
  const { bindingRevisions } = await readAccountSpaces(home, account, machineId, context, AbortSignal.any([signal, context.abort.signal]), hooks);
  return bindingOf(bindingRevisions, spaceId) === revision;
}
const bindingOf = (revisions: Record<string, number>, spaceId: string): number | undefined => Object.hasOwn(revisions, spaceId) ? revisions[spaceId] : undefined;

/** Write one space on or off. A conflict reads again once. A removed computer stops and asks for a sign-in. `asking` runs right before each
 *  write and can still refuse it. With `only` the space is turned off as long as its binding has that revision, and a conflict ends it. One that
 *  is off by then needs no write, but `asking` still runs. Answers the space's binding from before, and the new one where this write turned the space on. */
export async function writeAccountSpaceIntent(home: string, account: AuthSpaceCatalogAccount, machineId: string, spaceId: string, enabled: boolean, context: AccountPollContext, signal: AbortSignal,
  hooks: Pick<AccountPollHooks, "requireSignIn"> & { asking?: () => void; only?: number }): Promise<{ before?: number; turnedOn?: number }> {
  const stop = AbortSignal.any([signal, context.abort.signal]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { revision, bindingRevisions } = await readAccountSpaces(home, account, machineId, context, stop, hooks), before = bindingOf(bindingRevisions, spaceId);
    if (hooks.only !== undefined && before !== undefined && before !== hooks.only) throw changedSince();
    hooks.asking?.();
    if (hooks.only !== undefined && before === undefined) return {};
    const written = await requestAccountMachine({ dir: home, idpUrl: account.idpUrl, machineId, method: "PUT", signal: stop, intent: { spaceId, enabled, expectedRevision: revision } });
    if (written.status === 409 && hooks.only !== undefined) throw changedSince();
    if (written.status === 409 && attempt === 0) continue;
    const writtenOutcome = classifyAccountRead(written.status, written.body, false);
    if (writtenOutcome.kind === "sign-in") { hooks.requireSignIn(context, writtenOutcome.reason); throw new Error("Sign in again or ask the space owner to allow this computer, then try again."); }
    if (written.status === 401 || written.status === 403) throw new Error("The account host refused this space change. Refresh your spaces and try again.");
    const result = bodyOf(written.body);
    if (written.status !== 200 || result?.v !== 1 || result.machineId !== machineId || !Number.isSafeInteger(result.revision)) throw new Error("The account host refused this space change. Refresh your spaces and try again.");
    return { before, turnedOn: enabled && before === undefined && result.revision === revision + 1 ? revision + 1 : undefined };
  }
  throw new Error("This computer's spaces changed again. Refresh your spaces and try again.");
}
