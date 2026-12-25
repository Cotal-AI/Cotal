import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { measureComputerVitals, type ComputerVitals } from "@cotal-ai/manager/vitals";
import { defaultComputerName, readComputerName, saveComputerName } from "./computer-name.js";
import { codeSpan, findMesh, isCommandFailure, oneLine } from "@cotal-ai/workspace";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { daemonCommandCopy } from "./guidance.js";
import { ACCOUNT_CLOUD_QUIET_MS, accountCloudNotice, accountReadFailure, accountSignInRequired, clearAccountRetry, noteAccountRetry, pollAccountComputer, writeAccountSpaceIntent, type AccountCloud, type AccountCloudReason, type AccountRead, type AccountReadFailure } from "./account-retry.js";
import { IdpSessionRejectedError, IdpUnreachableError, loadIdpSession, normalizeIdpUrl, signedInMachineAccounts, withIdpSessionDir } from "@cotal-ai/auth";
import type { SpaceCatalogSnapshot } from "@cotal-ai/cli/space-catalog";
import { accountComputerId, accountRecordDir } from "./account-identity.js";
import type { AccountComputerStatus } from "./account-state.js";
import type { createAccountReconciler } from "./account-reconcile.js";
import { writeDirectory, type ObserveWrite } from "./write-observation.js";
import type { AccountScope, CloudRepair } from "./cloud-repair.js";

const ACCOUNT_POLL_MS = 5_000;
const COMPUTER_RECORD_UNAVAILABLE = "Cotal couldn't read this computer's record for this account, so changes from this account don't reach this computer.";
type AccountContext = { state: AccountComputerStatus; recordError?: string; etag?: string; intentGeneration?: number; lastHeartbeat: number; sentName?: string; sentHosting?: string; sentAck?: string; snapshot?: SpaceCatalogSnapshot; revision?: number; bindingRevisions?: Record<string, number>; abort: AbortController; work?: Promise<void>; failures: number; retryAt: number; pollAt?: number; logged?: string; cloud?: AccountCloud; reading?: AccountRead };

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
  requireSignIn: (context: AccountContext, reason?: "computer-removed") => void,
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
  const context = contexts.get(account.ownerKey);
  if (context?.recordError) throw new Error(COMPUTER_RECORD_UNAVAILABLE);
  if (!context || context.abort.signal.aborted) throw new Error("Sign in again and refresh your spaces before changing this computer's connection.");
  if (context.state.mode === "per-space") return false;
  if (!entry.catalogId || !entry.catalogOwner) throw new Error("Refresh your account's spaces before connecting this computer.");
  if (context.state.mode === "sign-in-required") throw new Error("Sign in again before changing this computer's spaces.");
  if (context.state.hostSupport !== "supported") throw new Error("The account host is unavailable. Check your connection and try again.");
  const spaceId = entry.catalogId;
  await reconciler.serial(async () => {
    if (context.abort.signal.aborted) throw new Error("This computer's account changed. Refresh your spaces and try again.");
    let machineId: string;
    try { machineId = observedComputerId(home, account, observe); }
    catch { throw new Error(COMPUTER_RECORD_UNAVAILABLE); }
    if (machineId !== context.state.machineId) throw new Error("This computer's account changed. Refresh your spaces and try again.");
    await writeAccountSpaceIntent(home, account, machineId, spaceId, enabled, context, abortSignal, { requireSignIn });
    context.intentGeneration = (context.intentGeneration ?? 0) + 1;
    delete context.etag;
    if (enabled) reconciler.localAddition(space, account.ownerKey);
  });
  // The write was answered, so a wait left by an earlier refused read ends here and the closing settle reads at once. A poll that began
  // during the write can still fail and set a new wait, so the wait is ended after that poll has, and after any poll it starts in turn.
  while (context.work) await context.work;
  context.retryAt = 0;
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

/** A bad local identity fences only its own context, including a poll still in flight. */
function accountContext(context: AccountContext | undefined, read: () => string, log: (line: string) => void): AccountContext {
  let machineId: string | undefined, recordError: string | undefined;
  try { machineId = read(); }
  catch (error) { recordError = oneLine(String(error instanceof Error ? error.message : error)); }
  if (context && context.recordError === recordError && context.state.machineId === machineId) return context;
  context?.abort.abort();
  if (recordError !== undefined) log(`daemon: account computer record unavailable: ${recordError}`);
  const state: AccountComputerStatus = { mode: "account", hostSupport: "unknown", spaces: [],
    ...(machineId !== undefined ? { machineId } : { message: COMPUTER_RECORD_UNAVAILABLE }) };
  return { state, recordError, lastHeartbeat: 0, abort: new AbortController(), failures: 0, retryAt: 0 };
}

function distinctComputers(ordered: AccountContext[]): AccountContext[] {
  const seen = new Set<string>();
  return ordered.filter(({ state: { machineId } }) => {
    if (machineId === undefined) return true;
    if (seen.has(machineId)) return false;
    seen.add(machineId);
    return true;
  });
}

/** What one account's repair request may act on: the spaces this computer holds for it, by its own
 *  custody records, with the catalog ids recorded here. The account's document never widens it. */
function accountScope(contexts: ReadonlyMap<string, AccountContext>, reconciler: ReturnType<typeof createAccountReconciler>, key: string): AccountScope {
  const held = reconciler.custody(key);
  const idpUrl = contexts.get(key)?.state.idpUrl;
  return { spaces: new Set(held.keys()), ...(idpUrl ? { idpUrl } : {}), spaceId: slug => held.get(slug) };
}

/** Words the note beside a retry. A list of spaces that cannot be read must not end the retry itself. */
function agentsRunning(reconciler: ReturnType<typeof createAccountReconciler>): boolean {
  try { return reconciler.view().some(row => row.observed === "connected"); }
  catch { return false; }
}

/** Reads the accounts saved on this computer and keeps which file the last read failed on. */
function savedAccountsReader(home: string, log: (line: string) => void) {
  const reader = {
    failure: undefined as string | undefined,
    read() {
      try {
        const accounts = signedInMachineAccounts(home);
        reader.failure = undefined;
        return accounts;
      } catch (error) {
        const target = isCommandFailure(error) ? error.target as { path?: string } | undefined : undefined;
        const failure = oneLine(target?.path ?? (error instanceof Error ? error.message : String(error)));
        if (failure !== reader.failure) log(`daemon: saved accounts unavailable: ${failure}`);
        reader.failure = failure;
        throw error;
      }
    },
    unreadable() {
      try { reader.read(); return false; }
      catch { return true; }
    },
  };
  return reader;
}

/** Every followed account, with the spaces of each. Listing a space needs the saved accounts, so while
 *  they cannot be read this throws. A computer with no space to list gets a status that names the file. */
function accountStatus(contexts: ReadonlyMap<string, AccountContext>, state: AccountComputerStatus, reconciler: ReturnType<typeof createAccountReconciler>, savedAccounts: ReturnType<typeof savedAccountsReader>): AccountComputerStatus {
  const unread = savedAccounts.unreadable() ? { message: `Cotal couldn't read ${savedAccounts.failure}, so changes from the accounts saved on this computer don't reach it.` } : {};
  const ordered = [...contexts.values()].sort((a, b) => Number(b.state.hostSupport === "supported") - Number(a.state.hostSupport === "supported") || (a.state.idpUrl ?? "").localeCompare(b.state.idpUrl ?? "") || (a.state.sub ?? "").localeCompare(b.state.sub ?? ""));
  return { ...(ordered[0]?.state ?? state), ...unread, accounts: distinctComputers(ordered).map(context => ({ ...context.state, ...unread, spaces: reconciler.view().filter(row => context.snapshot?.spaces.some(space => space.slug === row.space) || !row.desired) })), sessions: ordered.map(context => ({ idpUrl: context.state.idpUrl, sub: context.state.sub, mode: context.state.mode, cloud: context.state.cloud, reason: context.state.reason })), spaces: reconciler.view() };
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
  let paused = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let work: Promise<void> | undefined;
  const abort = new AbortController();
  const noteCloud = (context: AccountContext, next: string) => {
    if (context.logged === next) return;
    context.logged = next;
    log(`daemon: account computer ${next}`);
  };
  const savedAccounts = savedAccountsReader(home, log);
  const beginRetry = (context: AccountContext, reason: AccountCloudReason, retryAfterMs?: number, failure?: AccountReadFailure) => {
    const next = noteAccountRetry(context.cloud, context.failures, Date.now(), reason, agentsRunning(reconciler), retryAfterMs, failure);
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
  const requireSignIn = (context: AccountContext, reason?: "computer-removed") => {
    const next = accountSignInRequired(reason);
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
    if (paused || stopped) return;
    void sample();
    const accounts = savedAccounts.read().filter(account => !pausedLogoutIdps.has(normalizeIdpUrl(account.idpUrl)));
    reconciler.retainAccounts(accounts.map(account => account.ownerKey));
    if (!accounts.length) { state = signedOutState(); for (const context of contexts.values()) context.abort.abort(); contexts.clear(); return; }
    if (signedOutIdp) { signedOutIdp = undefined; clearSignedOutIdp(home); }
    for (const key of contexts.keys()) if (!accounts.some(account => account.ownerKey === key)) { contexts.get(key)!.abort.abort(); contexts.delete(key); }
    accounts.forEach((account) => {
      const context = accountContext(contexts.get(account.ownerKey), () => observedComputerId(home, account, observe), log);
      const { machineId } = context.state;
      const session = loadIdpSession(home, account.idpUrl);
      Object.assign(context.state, { idpUrl: account.idpUrl, sub: account.sub, label: session?.label, computer: name });
      if (context.cloud?.state === "retrying") {
        context.cloud.notice = accountCloudNotice(context.cloud, Date.now(), agentsRunning(reconciler));
        context.state.cloud = context.cloud;
        if (context.cloud.notice) context.state.message = context.cloud.notice;
      }
      contexts.set(account.ownerKey, context);
      state = context.state;
      if (machineId === undefined || context.work || context.state.mode === "per-space" || context.state.mode === "sign-in-required") return;
      const now = Date.now();
      if (context.retryAt > now || (scheduled && !context.retryAt && (context.pollAt ?? 0) > now)) return;
      const hooks = { beginRetry, finishRetry, requireSignIn, log };
      context.work = pollAccountComputer(home, account, machineId, name, version, vitals, vitalsError, reconciler, context, abort.signal, hooks, repair).then((polled) => { reconciler.accountHealth(account.ownerKey, !polled.transient && context.state.mode !== "sign-in-required"); }).catch((error: unknown) => {
        if (context.abort.signal.aborted || abort.signal.aborted) return;
        if (error instanceof IdpSessionRejectedError) { requireSignIn(context); reconciler.accountHealth(account.ownerKey, false); return; }
        if (savedAccounts.unreadable()) return; // A check that fails with these files says nothing about Cloud.
        reconciler.accountHealth(account.ownerKey, false);
        if (error instanceof Error && error.message.startsWith("invalid computer")) {
          finishRetry(context);
          context.retryAt = Date.now() + ACCOUNT_POLL_MS;
          context.state.message = error.message; return;
        }
        const reason: AccountCloudReason = error instanceof IdpUnreachableError ? "unreachable" : "refused";
        beginRetry(context, reason, undefined, accountReadFailure(context.reading, error));
      }).finally(() => { tasks.delete(context.work!); context.work = undefined; context.pollAt = Date.now() + ACCOUNT_POLL_MS; notify(); if (!stopped && pendingNames.delete(account.ownerKey)) void tick().catch(() => {}); arm(); });
      tasks.add(context.work);
    });
  };
  function arm() {
    if (stopped || paused) return;
    if (timer) clearTimeout(timer);
    const now = Date.now();
    const waits = savedAccounts.failure ? [] : [...contexts.values()].flatMap(context => {
      if (context.state.machineId === undefined || context.work || context.state.mode !== "account" || context.abort.signal.aborted) return [];
      const due = [(context.retryAt || context.pollAt || now + ACCOUNT_POLL_MS) - now];
      const since = context.cloud?.state === "retrying" && context.cloud.since ? Date.parse(context.cloud.since) : NaN;
      if (Number.isFinite(since) && since + ACCOUNT_CLOUD_QUIET_MS > now && !accountCloudNotice(context.cloud, now, agentsRunning(reconciler))) due.push(since + ACCOUNT_CLOUD_QUIET_MS - now);
      return due;
    });
    timer = setTimeout(run, Math.max(1, Math.min(ACCOUNT_POLL_MS, ...waits)));
    timer.unref();
  }
  const tickFailed = () => {
    if (!stopped && !savedAccounts.failure) for (const context of contexts.values()) if (!context.recordError && context.state.mode === "account") beginRetry(context, "unreachable");
  };
  function run() {
    if (stopped || paused || work) return;
    work = tick(true).catch(tickFailed).finally(() => {
      work = undefined;
      notify();
      arm();
    });
  }
  const settlePoll = async (owner: string) => {
    await contexts.get(owner)?.work;
    await tick();
    await contexts.get(owner)?.work;
  };
  /** Return false only when this space's authenticated host explicitly lacks account computers. */
  const intent = (space: string, enabled: boolean): Promise<boolean> =>
    runAccountSpaceIntent(home, reconciler, contexts, settlePoll, abort.signal, requireSignIn, space, enabled, observe);
  return {
    /** Start polling and settle every account's initial attempt before saved hosting resumes. */
    async start() { run(); await work; await Promise.all([...tasks]); if (!vitals && !vitalsError) void sample(); }, intent,
    async pause() { paused = true; clearTimeout(timer); await work; await Promise.all([...tasks]); await reconciler.settled(); },
    retainStopBusy: () => work !== undefined || tasks.size !== 0,
    resume() { paused = false; run(); },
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
      void tick().catch(tickFailed);
      return name;
    },
    beginLogout: (idpUrl: string) => pauseAccountLogout(idpUrl, pausedLogoutIdps, contexts, async () => { await work; await Promise.all([...tasks]); await reconciler.settled(); }, run),
    signedIn(idpUrl?: string) {
      if (idpUrl) {
        signedOutIdp = saveSignedOutIdp(home, idpUrl);
        for (const [key, context] of contexts) {
          if (context.state.idpUrl !== signedOutIdp) continue;
          context.abort.abort(); contexts.delete(key);
        }
      } else {
        for (const context of contexts.values()) context.abort.abort();
        contexts.clear();
      }
      if (timer) clearTimeout(timer); state = signedOutState(); notify(); run();
    },
    status: (): AccountComputerStatus => accountStatus(contexts, state, reconciler, savedAccounts),
    async close() { stopped = true; if (timer) clearTimeout(timer); await repair?.close(); abort.abort(); await work; await Promise.all([...tasks]); await reconciler.settled(); },
  };
}
