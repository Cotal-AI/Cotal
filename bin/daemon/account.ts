import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { measureComputerVitals, type ComputerVitals } from "@cotal-ai/manager";
import { defaultComputerName, readComputerName, saveComputerName } from "./computer-name.js";
import { codeSpan, findMesh } from "@cotal-ai/workspace";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { daemonCommandCopy } from "./guidance.js";
import { ACCOUNT_CLOUD_QUIET_MS, accountCloudNotice, accountSignInRequired, clearAccountRetry, noteAccountRetry, pollAccountComputer, writeAccountSpaceIntent, type AccountCloud, type AccountCloudReason } from "./account-retry.js";
import { IdpSessionRejectedError, IdpUnreachableError, loadIdpSession, normalizeIdpUrl, signedInMachineAccounts, withIdpSessionDir } from "@cotal-ai/auth";
import type { SpaceCatalogSnapshot } from "@cotal-ai/cli";
import { accountComputerId, accountRecordDir } from "./account-identity.js";
import type { AccountComputerStatus } from "./account-state.js";
import type { createAccountReconciler } from "./account-reconcile.js";
import { writeDirectory, type ObserveWrite } from "./write-observation.js";
import type { AccountScope, CloudRepair } from "./cloud-repair.js";
import { latchRejected, provesSameAccount, replacementFor, sessionHandle, type SignInLatch } from "./sign-in-latch.js";

const ACCOUNT_POLL_MS = 5_000;
type AccountContext = { state: AccountComputerStatus; etag?: string; lastHeartbeat: number; sentHosting?: string; sentAck?: string; snapshot?: SpaceCatalogSnapshot; revision?: number; bindingRevisions?: Record<string, number>; abort: AbortController; work?: Promise<void>; failures: number; retryAt: number; pollAt?: number; logged?: string; cloud?: AccountCloud; latch?: SignInLatch };

/** Prove a new handle for a latched account, then poll it again at once. The spaces it runs keep running. */
function proveSignIn(home: string, context: AccountContext, signal: AbortSignal, tasks: Set<Promise<void>>, settled: () => void): void {
  const session = context.work ? undefined : replacementFor(home, context.latch);
  if (!session || !context.latch) return;
  const latch = context.latch;
  // The proof runs as the context's work, so no poll overlaps it.
  context.work = provesSameAccount(latch, session, AbortSignal.any([signal, context.abort.signal])).then((proved) => {
    if (!proved || context.latch !== latch || context.state.mode !== "sign-in-required") return;
    context.latch = undefined;
    context.state.mode = "account";
    delete context.state.message; delete context.state.reason;
    context.retryAt = 0;
  }).finally(() => { tasks.delete(context.work!); context.work = undefined; settled(); });
  tasks.add(context.work);
}

/** Stop and forget the contexts of one provider, or of every provider. A later tick starts them afresh. */
function forgetContexts(contexts: Map<string, AccountContext>, idpUrl?: string): void {
  for (const [key, context] of contexts) {
    if (idpUrl !== undefined && normalizeIdpUrl(context.state.idpUrl ?? "") !== idpUrl) continue;
    context.abort.abort(); contexts.delete(key);
  }
}

function readSignedOutIdp(home: string): string | undefined {
  const file = join(home, "daemon", "signed-out-account.json");
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; idpUrl?: unknown };
    return raw?.v === 1 && typeof raw.idpUrl === "string" ? normalizeIdpUrl(raw.idpUrl) : undefined;
  } catch { return undefined; }
}
export function saveSignedOutIdp(home: string, idpUrl: string): string {
  const normalized = normalizeIdpUrl(idpUrl);
  const file = join(home, "daemon", "signed-out-account.json");
  mkSecretDir(join(file, ".."));
  writeSecretFileAtomic(file, JSON.stringify({ v: 1, idpUrl: normalized }));
  return normalized;
}
function clearSignedOutIdp(home: string): void {
  rmSync(join(home, "daemon", "signed-out-account.json"), { force: true });
}

async function pauseAccountLogout(
  idpUrl: string,
  pausedLogoutIdps: Set<string>,
  contexts: Map<string, AccountContext>,
  waitIdle: () => Promise<void>,
  resumeRun: () => void,
): Promise<() => void> {
  const normalized = normalizeIdpUrl(idpUrl);
  pausedLogoutIdps.add(normalized);
  for (const context of contexts.values()) {
    if (context.state.idpUrl && normalizeIdpUrl(context.state.idpUrl) === normalized) context.abort.abort();
  }
  await waitIdle();
  return () => {
    pausedLogoutIdps.delete(normalized);
    for (const [key, context] of contexts) if (context.abort.signal.aborted) contexts.delete(key);
    resumeRun();
  };
}

async function runAccountSpaceIntent(
  home: string,
  reconciler: ReturnType<typeof createAccountReconciler>,
  contexts: Map<string, AccountContext>,
  settlePoll: (owner: string) => Promise<void>,
  abortSignal: AbortSignal,
  requireSignIn: (context: AccountContext, reason?: "computer-removed", handle?: string) => void,
  space: string,
  enabled: boolean,
  observe?: ObserveWrite,
): Promise<boolean> {
  const entry = findMesh(space);
  if (!entry) throw new Error("Refresh your spaces before changing this computer's connection.");
  if (entry.mode !== "user") return false;
  // Manual service registrations use their own prerequisite and renewal flow.
  // Only catalog-owned spaces change an account computer's desired spaces.
  if (!entry.catalogOwner && !entry.catalogId) return false;
  const candidates = signedInMachineAccounts(home).filter(item => entry.catalogOwner ? item.ownerKey === entry.catalogOwner : item.idpUrl === entry.userAuth?.idp.url);
  const account = candidates.length === 1 ? candidates[0] : undefined;
  if (!account) throw new Error("Sign in again and refresh your spaces before changing this computer's connection.");
  if (contexts.get(account.ownerKey)?.state.mode === "per-space") return false;
  await settlePoll(account.ownerKey);
  const context = contexts.get(account.ownerKey)!;
  if (context.state.mode === "per-space") return false;
  if (!entry.catalogId || !entry.catalogOwner) throw new Error("Refresh your account's spaces before connecting this computer.");
  if (context.state.mode === "sign-in-required") throw new Error("Sign in again before changing this computer's spaces.");
  if (context.state.hostSupport !== "supported") throw new Error("The account host is unavailable. Check your connection and try again.");
  const machineId = observedComputerId(home, account, observe);
  await writeAccountSpaceIntent(home, account, machineId, entry.catalogId, enabled, context, abortSignal, { requireSignIn });
  if (enabled) reconciler.localAddition(space);
  delete context.etag;
  await settlePoll(account.ownerKey);
  return true;
}

async function recoverAccountSpace(home: string, reconciler: ReturnType<typeof createAccountReconciler>, contexts: Map<string, AccountContext>, tick: () => Promise<void>, space: string, candidate: string, holder: string) {
  await tick();
  await Promise.all([...contexts.values()].map(item => item.work));
  const account = signedInMachineAccounts(home).find(item => item.ownerKey === candidate);
  if (!account) throw new Error("Sign in again before moving this connection.");
  const context = contexts.get(candidate);
  const previous = context?.snapshot;
  if (context) { delete context.etag; await tick(); await context.work; }
  const snapshot = context?.snapshot;
  const row = snapshot?.spaces.find(item => item.slug === space);
  if (!context || context.abort.signal.aborted || !snapshot || snapshot === previous || !row || "unavailable" in row || context.state.message || context.state.mode !== "account")
    throw new Error("Refresh this account's spaces before moving the connection.");
  await reconciler.transfer(space, account, holder, context.abort.signal);
  await withIdpSessionDir(home, () => reconciler.apply(account, snapshot, context.revision!, context.bindingRevisions!, true, context.abort.signal));
}

function observedComputerId(home: string, account: { issuer: string; sub: string }, observe?: ObserveWrite): string {
  try { return accountComputerId(home, account); }
  catch (error) { observe?.(error, writeDirectory(error, accountRecordDir(home, account))); throw error; }
}

/** What one account's repair request may act on: the spaces this computer holds for it, by its own
 *  custody records, with the catalog ids recorded here. The account's document never widens it. */
function accountScope(contexts: ReadonlyMap<string, AccountContext>, reconciler: ReturnType<typeof createAccountReconciler>, key: string): AccountScope {
  const held = reconciler.custody(key);
  const idpUrl = contexts.get(key)?.state.idpUrl;
  return { spaces: new Set(held.keys()), ...(idpUrl ? { idpUrl } : {}), spaceId: slug => held.get(slug) };
}

/** Poll account intent without interpreting transport failure as an empty desired set. `repair`
 *  answers Cloud's repair requests from each account's spaces document, in that account's heartbeat. */
export function createAccountComputer(home: string, version: string, reconciler: ReturnType<typeof createAccountReconciler>, onChange?: () => void, repair?: CloudRepair, observe?: ObserveWrite, log: (line: string) => void = () => {}) {
  const notify = () => { try { onChange?.(); } catch {} };
  let vitals: ComputerVitals | undefined;
  let vitalsError: string | undefined;
  let sampling: Promise<void> | undefined;
  const sample = () => sampling ??= measureComputerVitals().then(value => { vitals = value; vitalsError = undefined; }).catch(() => { vitalsError = "Computer vitals could not be measured; no new sample was sent."; }).finally(() => { sampling = undefined; });
  let name: string;
  let nameWarning: string | undefined;
  try { name = readComputerName(home, observe); }
  catch {
    name = defaultComputerName();
    nameWarning = `Computer name record is unreadable. Replace it with ${codeSpan(`${daemonCommandCopy("name", home)} "<name>"`)}.`;
  }
  const pendingNames = new Set<string>();
  const pausedLogoutIdps = new Set<string>();
  let signedOutIdp = readSignedOutIdp(home);
  const signedOutState = (): AccountComputerStatus => ({ mode: "signed-out", hostSupport: "unknown", ...(signedOutIdp ? { idpUrl: signedOutIdp } : {}), spaces: [] });
  let state: AccountComputerStatus = signedOutState();
  const contexts = new Map<string, AccountContext>();
  const tasks = new Set<Promise<void>>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let work: Promise<void> | undefined;
  const abort = new AbortController();
  const noteCloud = (context: AccountContext, next: string) => {
    if (context.logged === next) return;
    context.logged = next;
    log(`daemon: account computer ${next}`);
  };
  const runningAgents = () => reconciler.view().some(row => row.observed === "connected");
  const beginRetry = (context: AccountContext, reason: AccountCloudReason, retryAfterMs?: number) => {
    const next = noteAccountRetry(context.cloud, context.failures, Date.now(), reason, runningAgents(), retryAfterMs);
    context.cloud = next.cloud;
    context.state.cloud = next.cloud;
    context.failures = next.failures;
    context.retryAt = next.retryAt;
    if (next.cloud.notice) context.state.message = next.cloud.notice;
    delete context.state.reason;
    noteCloud(context, next.logged);
  };
  const finishRetry = (context: AccountContext) => {
    const next = clearAccountRetry(context.cloud);
    context.failures = next.failures;
    context.retryAt = next.retryAt;
    context.cloud = undefined;
    delete context.state.cloud;
    delete context.state.reason;
    if (next.logged) noteCloud(context, next.logged);
  };
  const requireSignIn = (context: AccountContext, reason?: "computer-removed", handle?: string) => {
    const next = accountSignInRequired(reason);
    context.latch = latchRejected(context.state.idpUrl, context.state.sub, handle);
    context.state.mode = next.mode;
    context.state.message = next.message;
    if (next.reason) context.state.reason = next.reason;
    else delete context.state.reason;
    context.cloud = undefined;
    context.failures = 0;
    context.retryAt = 0;
    noteCloud(context, next.logged);
  };
  const tick = async (scheduled = false) => {
    void sample();
    const accounts = signedInMachineAccounts(home).filter(account => !pausedLogoutIdps.has(normalizeIdpUrl(account.idpUrl)));
    reconciler.retainAccounts(accounts.map(account => account.ownerKey));
    if (!accounts.length) { state = signedOutState(); for (const context of contexts.values()) context.abort.abort(); contexts.clear(); return; }
    if (signedOutIdp) { signedOutIdp = undefined; clearSignedOutIdp(home); }
    for (const key of contexts.keys()) if (!accounts.some(account => account.ownerKey === key)) { contexts.get(key)!.abort.abort(); contexts.delete(key); }
    accounts.forEach((account) => {
      const machineId = observedComputerId(home, account, observe);
      const context: NonNullable<ReturnType<typeof contexts.get>> = contexts.get(account.ownerKey) ?? { state: { machineId, mode: "account", hostSupport: "unknown", spaces: [] } as AccountComputerStatus, lastHeartbeat: 0, abort: new AbortController(), failures: 0, retryAt: 0 };
      const session = loadIdpSession(home, account.idpUrl);
      Object.assign(context.state, { idpUrl: account.idpUrl, sub: account.sub, label: session?.label, computer: name });
      if (context.cloud?.state === "retrying") {
        context.cloud.notice = accountCloudNotice(context.cloud, Date.now(), runningAgents());
        context.state.cloud = context.cloud;
        if (context.cloud.notice) context.state.message = context.cloud.notice;
      }
      contexts.set(account.ownerKey, context);
      state = context.state;
      if (context.state.mode === "sign-in-required") proveSignIn(home, context, abort.signal, tasks, () => { notify(); if (!stopped) void tick().catch(() => {}); });
      if (context.work || context.state.mode === "per-space" || context.state.mode === "sign-in-required") return;
      const now = Date.now();
      if (context.retryAt > now || (scheduled && !context.retryAt && (context.pollAt ?? 0) > now)) return;
      const hooks = { beginRetry, finishRetry, requireSignIn }, handle = sessionHandle(home, account.idpUrl);
      context.work = pollAccountComputer(home, account, machineId, name, version, vitals, vitalsError, reconciler, context, abort.signal, hooks, repair).then((polled) => { reconciler.accountHealth(account.ownerKey, !polled.transient && context.state.mode !== "sign-in-required"); }).catch((error: unknown) => {
        if (context.abort.signal.aborted || abort.signal.aborted) return;
        if (error instanceof IdpSessionRejectedError) { requireSignIn(context, undefined, handle); reconciler.accountHealth(account.ownerKey, false); return; }
        reconciler.accountHealth(account.ownerKey, false);
        if (error instanceof Error && error.message.startsWith("invalid computer")) {
          finishRetry(context);
          context.retryAt = Date.now() + ACCOUNT_POLL_MS;
          context.state.message = error.message; return;
        }
        const reason: AccountCloudReason = error instanceof IdpUnreachableError ? "unreachable" : "refused";
        beginRetry(context, reason);
      }).finally(() => { tasks.delete(context.work!); context.work = undefined; context.pollAt = Date.now() + ACCOUNT_POLL_MS; notify(); if (!stopped && pendingNames.delete(account.ownerKey)) void tick().catch(() => {}); arm(); });
      tasks.add(context.work);
    });
  };
  function arm() {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    const now = Date.now();
    const waits = [...contexts.values()].flatMap(context => {
      if (context.work || context.state.mode !== "account" || context.abort.signal.aborted) return [];
      const due = [(context.retryAt || context.pollAt || now + ACCOUNT_POLL_MS) - now];
      const since = context.cloud?.state === "retrying" && context.cloud.since ? Date.parse(context.cloud.since) : NaN;
      if (Number.isFinite(since) && since + ACCOUNT_CLOUD_QUIET_MS > now && !accountCloudNotice(context.cloud, now, runningAgents())) due.push(since + ACCOUNT_CLOUD_QUIET_MS - now);
      return due;
    });
    timer = setTimeout(run, Math.max(1, Math.min(ACCOUNT_POLL_MS, ...waits)));
    timer.unref();
  }
  function run() {
    if (stopped || work) return;
    work = tick(true).catch(() => { if (!stopped) { for (const context of contexts.values()) if (context.state.mode === "account") beginRetry(context, "unreachable"); } }).finally(() => {
      work = undefined;
      notify();
      arm();
    });
  }
  const settlePoll = async (owner: string) => {
    await tick();
    await contexts.get(owner)?.work;
  };
  /** Return false only when this space's authenticated host explicitly lacks account computers. */
  const intent = (space: string, enabled: boolean): Promise<boolean> =>
    runAccountSpaceIntent(home, reconciler, contexts, settlePoll, abort.signal, requireSignIn, space, enabled, observe);
  return {
    /** Start polling and settle every account's initial attempt before saved hosting resumes. */
    async start() { run(); await work; await Promise.all([...tasks]); if (!vitals && !vitalsError) void sample(); }, intent,
    recover: (space: string, candidate: string, holder: string) => recoverAccountSpace(home, reconciler, contexts, tick, space, candidate, holder).then(notify),
    vitals: () => vitals,
    repairScope: (key: string) => accountScope(contexts, reconciler, key),
    vitalsError: () => vitalsError,
    name: () => name,
    nameWarning: () => nameWarning,
    rename(value: string) {
      name = saveComputerName(home, value);
      nameWarning = undefined;
      for (const [owner, context] of contexts) {
        if (context.work) pendingNames.add(owner);
        context.lastHeartbeat = 0; context.state.computer = name;
      }
      // Polling owns network work. Saving a local preference never waits for a host.
      notify();
      void tick().catch(() => { for (const context of contexts.values()) if (context.state.mode === "account") beginRetry(context, "unreachable"); });
      return name;
    },
    beginLogout: (idpUrl: string) => pauseAccountLogout(idpUrl, pausedLogoutIdps, contexts, async () => { await work; await Promise.all([...tasks]); await reconciler.settled(); }, run),
    signedIn(idpUrl?: string) {
      if (idpUrl) signedOutIdp = saveSignedOutIdp(home, idpUrl);
      forgetContexts(contexts, signedOutIdp && idpUrl ? signedOutIdp : undefined);
      if (timer) clearTimeout(timer); state = signedOutState(); notify(); run();
    },
    /** The daemon's own sign-in proved this provider: only its accounts start afresh. */
    loggedIn(idpUrl: string) { forgetContexts(contexts, normalizeIdpUrl(idpUrl)); if (!contexts.size) state = signedOutState(); if (timer) clearTimeout(timer); notify(); run(); },
    status: (): AccountComputerStatus => {
      const ordered = [...contexts.values()].sort((a, b) => Number(b.state.hostSupport === "supported") - Number(a.state.hostSupport === "supported") || (a.state.idpUrl ?? "").localeCompare(b.state.idpUrl ?? "") || (a.state.sub ?? "").localeCompare(b.state.sub ?? ""));
      const computers = new Map<string | undefined, typeof ordered[number]>();
      for (const context of ordered) if (!computers.has(context.state.machineId)) computers.set(context.state.machineId, context);
      return { ...(ordered[0]?.state ?? state), accounts: [...computers.values()].map(context => ({ ...context.state, spaces: reconciler.view().filter(row => context.snapshot?.spaces.some(space => space.slug === row.space) || !row.desired) })), sessions: ordered.map(context => ({ idpUrl: context.state.idpUrl, sub: context.state.sub, mode: context.state.mode, cloud: context.state.cloud, reason: context.state.reason })), spaces: reconciler.view() };
    },
    async close() { stopped = true; if (timer) clearTimeout(timer); await repair?.close(); abort.abort(); await work; await Promise.all([...tasks]); await reconciler.settled(); },
  };
}
