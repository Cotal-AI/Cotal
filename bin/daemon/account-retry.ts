/** How often a refused account read is asked again, and when a refusal is final. */

import type { AuthSpaceCatalogAccount } from "@cotal-ai/core";
import { fetchIdpJwt, IdpSessionRejectedError, loadIdpSession, requestAccountMachine } from "@cotal-ai/auth";
import { validateCatalogSnapshot, type SpaceCatalogSnapshot } from "@cotal-ai/cli/space-catalog";
import { accountRecordDir } from "./account-identity.js";
import type { AccountComputerStatus } from "./account-state.js";
import type { createAccountReconciler } from "./account-reconcile.js";
import { REPAIR_CAPABILITY, type CloudRepair } from "./cloud-repair.js";
import { ComputerDeviceKeyError, machineAssertionHeartbeat } from "./machine-assertion.js";
import type { WorkerHeartbeat } from "./worker-heartbeat.js";

const ACCOUNT_RETRY_EARLY_WINDOW_MS = 600_000;
const ACCOUNT_RETRY_CEILING_MS = 300_000;
/** A Cloud problem stays quiet for the first minute, then names itself. */
export const ACCOUNT_CLOUD_QUIET_MS = 60_000;
const ASSERTION_REFRESH_MS = 5000;
const ASSERTION_MISS_RETRY_MS = 30_000;

export type AccountCloudReason = "refused" | "unreachable" | "rate-limited";

export interface AccountCloud {
  state: "retrying";
  since?: string;
  reason?: AccountCloudReason;
  /** The one sentence window, pill and tray show while this retry is due. Absent during the quiet minute. */
  notice?: string;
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

/** The one sentence for this retry, once the quiet minute has passed. Absent before that. */
export function accountCloudNotice(cloud: AccountCloud | undefined, now: number, agentsRunning: boolean): string | undefined {
  if (cloud?.state !== "retrying" || !cloud.since) return undefined;
  const since = Date.parse(cloud.since);
  if (!Number.isFinite(since) || now - since < ACCOUNT_CLOUD_QUIET_MS) return undefined;
  const reach = cloud.reason === "unreachable" ? "Can't reach Cotal Cloud." : cloud.reason === "rate-limited" ? "Cotal Cloud asked this computer to wait." : "Cotal Cloud refused this computer.";
  const running = agentsRunning ? " Running agents keep running." : "";
  return `${reach}${running} Cotal asks again by itself.`;
}

/** Remember that a read is being asked again. The first failure waits a random time up to 5 seconds. */
export function noteAccountRetry(cloud: AccountCloud | undefined, failures: number, now: number, reason: AccountCloudReason, agentsRunning: boolean, retryAfterMs?: number): { cloud: AccountCloud; failures: number; retryAt: number; logged: string } {
  const since = cloud?.state === "retrying" && cloud.since ? cloud.since : new Date(now).toISOString();
  const count = failures + 1;
  const next: AccountCloud = { state: "retrying", since, reason };
  next.notice = accountCloudNotice(next, now, agentsRunning);
  const elapsed = Math.max(0, now - Date.parse(since));
  return { cloud: next, failures: count, retryAt: now + accountRetryDelayMs(count, retryAfterMs, elapsed), logged: `read is retrying (${reason})` };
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

export interface AccountPollContext {
  state: AccountComputerStatus;
  etag?: string;
  intentGeneration?: number;
  lastHeartbeat: number;
  assertionSupport?: boolean;
  assertionRetryAt?: number;
  assertionKeyWarning?: string;
  sentHosting?: string;
  sentAck?: string;
  snapshot?: SpaceCatalogSnapshot;
  revision?: number;
  bindingRevisions?: Record<string, number>;
  abort: AbortController;
  cloud?: AccountCloud;
  failures: number;
  retryAt: number;
}

interface AccountPollHooks {
  beginRetry: (context: AccountPollContext, reason: AccountCloudReason, retryAfterMs?: number) => void;
  finishRetry: (context: AccountPollContext) => void;
  requireSignIn: (context: AccountPollContext, reason?: "computer-removed") => void;
}

function prepareAssertion(assertion: ReturnType<typeof machineAssertionHeartbeat>, context: AccountPollContext) {
  try {
    const prepared = assertion?.prepare();
    if (prepared) delete context.assertionKeyWarning;
    return prepared;
  } catch (error) {
    if (!(error instanceof ComputerDeviceKeyError)) throw error;
    context.assertionKeyWarning = error.message;
    return undefined;
  }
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

/** The heartbeat's repair fields: the capability, and the latest ack once there is one. */
function repairMetadata(repair: CloudRepair | undefined, ack: ReturnType<CloudRepair["ack"]>) {
  return repair ? { capabilities: [REPAIR_CAPABILITY], ...(ack ? { repair: ack } : {}) } : {};
}

/** One registration and one desired-spaces read. A refusal retries or asks for a sign-in, and never empties the desired set. */
export async function pollAccountComputer(home: string, account: AuthSpaceCatalogAccount, machineId: string, name: string, version: string, vitals: { sampledAt: string } | undefined, vitalsError: string | undefined, reconciler: ReturnType<typeof createAccountReconciler>, context: AccountPollContext, signal: AbortSignal, hooks: AccountPollHooks, repair?: CloudRepair, nativeHeartbeat?: WorkerHeartbeat): Promise<{ transient: boolean }> {
  const state = context.state;
  // The host can name a Manager after this computer only when the computer says which ones it hosts.
  const spaces = context.snapshot?.spaces ?? [];
  const managers = reconciler.hostedManagers(spaces);
  const managerStartFailures = reconciler.managerStartFailures(account, spaces, name);
  const hosting = { managers, managerStartFailures };
  const hostedKey = JSON.stringify(hosting);
  const repairAccount = { key: account.ownerKey, dir: accountRecordDir(home, account) }, ack = repair?.ack(repairAccount), ackKey = JSON.stringify(ack ?? null);
  const sampled = vitals;
  const metadata = { name, platform: process.platform as "linux" | "darwin" | "win32", daemonVersion: version, ...hosting, ...(sampled && !vitalsError ? { vitals: sampled as never } : {}), ...repairMetadata(repair, ack) };
  const call = (method: "PUT" | "GET", computerAssertion?: Parameters<typeof requestAccountMachine>[0]["computerAssertion"]) => requestAccountMachine({ dir: home, idpUrl: account.idpUrl, machineId, method, signal: AbortSignal.any([signal, context.abort.signal]),
    ...(method === "GET" ? { etag: context.etag } : { computerAssertion, metadata }) });
  const settle = async (result: { status: number; body?: unknown; retryAfterMs?: number }): Promise<AccountReadOutcome> => {
    const bareRefusal = result.status === 401 || result.status === 403;
    const rejected = bareRefusal && await accountSessionRejected(home, account.idpUrl, AbortSignal.any([signal, context.abort.signal]));
    const outcome = classifyAccountRead(result.status, result.body, rejected, result.retryAfterMs);
    if (outcome.kind === "sign-in") { hooks.requireSignIn(context, outcome.reason); return outcome; }
    if (outcome.kind === "transient") hooks.beginRetry(context, outcome.reason, outcome.retryAfterMs);
    return outcome;
  };
  // A new repair ack goes out on this poll, not at the next minute's heartbeat.
  const slugs = spaces.map(row => row.slug);
  const ordinaryDue = Date.now() - context.lastHeartbeat >= 60_000 || hostedKey !== context.sentHosting || Boolean(repair && ackKey !== context.sentAck);
  const refreshDue = Date.now() >= (context.assertionRetryAt ?? 0);
  const assertion = nativeHeartbeat === undefined ? machineAssertionHeartbeat(home, account, machineId, slugs, context.assertionSupport === true) : undefined;
  if (nativeHeartbeat || ordinaryDue || (assertion?.refresh && refreshDue)) {
    context.abort.signal.throwIfAborted();
    const sentName = name;
    const prepared = prepareAssertion(assertion, context);
    const remote = nativeHeartbeat ? await nativeHeartbeat({ owner: account.ownerKey, machineId, slugs, metadata, ordinaryDue, refreshDue }) : undefined;
    const result = remote?.kind === "answered" ? { status: remote.status, retryAfterMs: remote.retryAfterMs,
      body: remote.removed ? { code: "computer-removed" } : remote.lastSeenAt ? { v: 1, machine: { id: machineId, lastSeenAt: remote.lastSeenAt } } : undefined }
      : !remote ? await call("PUT", prepared?.request ?? (nativeHeartbeat === false ? undefined : "probe"))
      : remote.kind === "not-started" && ordinaryDue ? await call("PUT") : undefined;
    if (remote?.kind === "idle" || remote?.kind === "answered") reconciler.noteHeartbeatSlots(account.ownerKey, remote.slots);
    if (remote?.kind === "answered") {
      if (remote.keyWarning) context.assertionKeyWarning = remote.keyWarning;
      else if (remote.refreshed !== undefined) delete context.assertionKeyWarning;
      if (remote.refreshed !== undefined) context.assertionRetryAt = Date.now() + (remote.refreshed ? ASSERTION_REFRESH_MS : ASSERTION_MISS_RETRY_MS);
    }
    if (result) {
      const outcome = await settle(result);
      if (outcome.kind !== "answered") return { transient: outcome.kind === "transient" };
      if (result.status === 404) { state.mode = "per-space"; state.hostSupport = "unsupported"; state.message = "account computers unsupported; existing per-space connections remain local"; hooks.finishRetry(context); return { transient: false }; }
      if (result.status !== 200 && result.status !== 201) throw new Error("computer registration unavailable");
      const body = result.body as { v?: unknown; machine?: { id?: unknown; lastSeenAt?: unknown } } | undefined;
      if (body?.v !== 1 || body.machine?.id !== machineId || typeof body.machine.lastSeenAt !== "string" || !Number.isFinite(Date.parse(body.machine.lastSeenAt))) throw new Error("invalid computer registration response");
      if ("computerAssertion" in result) context.assertionSupport = result.computerAssertion === "v1";
      context.abort.signal.throwIfAborted();
      if (assertion?.requested) {
        const refreshed = context.assertionSupport && assertion.accept(body, prepared?.key);
        context.assertionRetryAt = Date.now() + (refreshed ? ASSERTION_REFRESH_MS : ASSERTION_MISS_RETRY_MS);
      }
      context.lastHeartbeat = sentName === name ? Date.now() : 0; context.sentHosting = hostedKey; context.sentAck = ackKey; state.lastRegistration = body.machine.lastSeenAt; state.hostSupport = "supported";
    }
  }
  context.abort.signal.throwIfAborted();
  const generation = context.intentGeneration;
  const current = () => context.intentGeneration === generation;
  const result = await call("GET");
  context.abort.signal.throwIfAborted();
  if (!current()) return { transient: false };
  if (result.status === 304) {
    repair?.offer(repairAccount, undefined, false);
    if (context.snapshot && context.revision !== undefined) await withSession(home, () => reconciler.apply(account, context.snapshot!, context.revision!, context.bindingRevisions!, false, context.abort.signal, current));
    if (!current()) return { transient: false };
    // The host answered with the same snapshot, so this read is finished and its notice is cleared.
    hooks.finishRetry(context);
    delete state.message;
    return { transient: false };
  }
  const outcome = await settle(result);
  if (outcome.kind !== "answered") return { transient: outcome.kind === "transient" };
  if (result.status !== 200) throw new Error("computer desired spaces unavailable");
  const snapshot = bodyOf(result.body);
  validateCatalogSnapshot(snapshot, account);
  acceptDesiredSpaces(snapshot, machineId);
  context.bindingRevisions = snapshot.bindingRevisions;
  hooks.finishRetry(context);
  state.mode = "account"; delete state.message; state.desiredRevision = Number(snapshot.revision);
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

/** Write one space on or off. A conflict reads again once. A removed computer stops and asks for a sign-in. */
export async function writeAccountSpaceIntent(home: string, account: AuthSpaceCatalogAccount, machineId: string, spaceId: string, enabled: boolean, context: AccountPollContext, signal: AbortSignal, hooks: Pick<AccountPollHooks, "requireSignIn">): Promise<void> {
  const stop = AbortSignal.any([signal, context.abort.signal]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const fresh = await requestAccountMachine({ dir: home, idpUrl: account.idpUrl, machineId, method: "GET", signal: stop });
    const freshOutcome = classifyAccountRead(fresh.status, fresh.body, false);
    if (freshOutcome.kind === "sign-in") { hooks.requireSignIn(context, freshOutcome.reason); throw new Error("Sign in again before changing this computer's spaces."); }
    if (fresh.status === 401 || fresh.status === 403) throw new Error("The account host could not read this computer's spaces. Try again.");
    const body = bodyOf(fresh.body);
    if (fresh.status !== 200 || !body || body.machineId !== machineId || !Number.isSafeInteger(body.revision) || Number(body.revision) < 0) throw new Error("The account host could not read this computer's spaces. Try again.");
    validateCatalogSnapshot(body, account);
    try { acceptDesiredSpaces(body, machineId); }
    catch (error) { if (error instanceof Error && error.message === "invalid computer binding revisions") throw new Error("The account host returned invalid space revisions. Refresh your spaces and try again."); throw error; }
    const written = await requestAccountMachine({ dir: home, idpUrl: account.idpUrl, machineId, method: "PUT", signal: stop, intent: { spaceId, enabled, expectedRevision: Number(body.revision) } });
    if (written.status === 409 && attempt === 0) continue;
    const writtenOutcome = classifyAccountRead(written.status, written.body, false);
    if (writtenOutcome.kind === "sign-in") { hooks.requireSignIn(context, writtenOutcome.reason); throw new Error("Sign in again or ask the space owner to allow this computer, then try again."); }
    if (written.status === 401 || written.status === 403) throw new Error("The account host refused this space change. Refresh your spaces and try again.");
    const result = bodyOf(written.body);
    if (written.status !== 200 || result?.v !== 1 || result.machineId !== machineId || !Number.isSafeInteger(result.revision)) throw new Error("The account host refused this space change. Refresh your spaces and try again.");
    return;
  }
  throw new Error("This computer's spaces changed again. Refresh your spaces and try again.");
}
