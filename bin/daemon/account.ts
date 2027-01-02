import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { measureComputerVitals, type ComputerVitals } from "@cotal-ai/manager/vitals";
import { defaultComputerName, readComputerName, saveComputerName } from "./computer-name.js";
import { codeSpan, findMesh, isCommandFailure, isMeshRegistryError, oneLine } from "@cotal-ai/workspace";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { daemonCommandCopy } from "./guidance.js";
import { ACCOUNT_CLOUD_QUIET_MS, accountCloudNotice, accountReadFailure, accountSignInRequired, clearAccountRetry, noteAccountRetry, pollAccountComputer, accountSpaceUnchanged, writeAccountSpaceIntent, type AccountCloud, type AccountCloudReason, type AccountRead, type AccountReadFailure } from "./account-retry.js";
import { IdpSessionRejectedError, IdpUnreachableError, loadIdpSession, normalizeIdpUrl, SavedAccountsUnreadableError, signedInMachineAccounts, withIdpSessionDir } from "@cotal-ai/auth";
import type { SpaceCatalogSnapshot } from "@cotal-ai/cli/space-catalog";
import type { AccountAgents, KeyUse } from "./account-agents.js";
import { accountComputerId, accountRecordDir } from "./account-identity.js";
import type { AccountComputerStatus } from "./account-state.js";
import { computerRecordProblem, setComputerRecordAside } from "./computer-record.js";
import type { createAccountReconciler } from "./account-reconcile.js";
import { createAccountWatches } from "./account-watch.js";
import { writeDirectory, type ObserveWrite } from "./write-observation.js";
import type { AccountScope, CloudRepair } from "./cloud-repair.js";
import { askAccount, changedSince, SwitchKept, type SwitchOn } from "./space-switch.js";

const ACCOUNT_POLL_MS = 5_000;
type AccountContext = { state: AccountComputerStatus; recordError?: string; keyUse: KeyUse; etag?: string; intentGeneration?: number; lastHeartbeat: number; sentName?: string; sentHosting?: string; sentAck?: string; snapshot?: SpaceCatalogSnapshot; revision?: number; bindingRevisions?: Record<string, number>; abort: AbortController; work?: Promise<void>; failures: number; retryAt: number; pollAt?: number; logged?: string; cloud?: AccountCloud; reading?: AccountRead; watch?: boolean; signIn?: string };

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
/** Also where a server didn't answer the sign-out: it isn't offered for the next sign-in then. With an address, only that one is forgotten,
 *  and another one that is kept here is the answer. */
export function clearSignedOutIdp(home: string, idpUrl?: string): string | undefined {
  const kept = idpUrl === undefined ? undefined : readSignedOutIdp(home);
  if (kept !== undefined && kept !== normalizeIdpUrl(idpUrl!)) return kept;
  rmSync(join(home, "daemon", "signed-out-account.json"), { force: true });
  return undefined;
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
  made: SwitchOn | undefined,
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
  if (context?.recordError) throw new Error(computerRecordProblem(home, account).message);
  if (!context || context.abort.signal.aborted) throw new Error("Sign in again and refresh your spaces before changing this computer's connection.");
  if (context.state.mode === "per-space") return false;
  if (!entry.catalogId || !entry.catalogOwner) throw new Error("Refresh your account's spaces before connecting this computer.");
  if (context.state.mode === "sign-in-required") throw new Error("Sign in again before changing this computer's spaces.");
  if (context.state.hostSupport !== "supported") throw new Error("The account host is unavailable. Check your connection and try again.");
  const spaceId = entry.catalogId;
  const changed = () => { context.intentGeneration = (context.intentGeneration ?? 0) + 1; delete context.etag; };
  await reconciler.serial(async () => {
    if (made?.signal.aborted) askAccount(made);
    if (context.abort.signal.aborted) throw new Error("This computer's account changed. Refresh your spaces and try again.");
    let machineId: string;
    try { machineId = observedComputerId(home, account, observe); }
    catch { throw new Error(computerRecordProblem(home, account).message); }
    if (machineId !== context.state.machineId) throw new Error("This computer's account changed. Refresh your spaces and try again.");
    const here = reconciler.held(space);
    const { before, turnedOn } = await writeAccountSpaceIntent(home, account, machineId, spaceId, enabled, context, abortSignal, { requireSignIn, asking: () => askAccount(made) });
    changed();
    if (enabled) reconciler.localAddition(space, account.ownerKey);
    if (!made || (turnedOn === undefined && before === undefined)) return;
    // Where the account had the very same space on all along, only its removal on this computer ended.
    const hereOnly = here?.removed === true && here.owner === account.ownerKey && here.id === spaceId && here.revision === before;
    made.takeBack = async (still, limit) => {
      // Another account holds it here, or it was removed here since.
      const held = reconciler.held(space);
      if (held && (held.owner !== account.ownerKey || held.removed)) throw changedSince();
      if (turnedOn === undefined && !hereOnly) throw new SwitchKept("The space was on before this request, so it stays on.");
      const unchanged = () => { if (context.abort.signal.aborted || observedComputerId(home, account, observe) !== machineId || !still()) throw changedSince(); };
      try {
        unchanged();
        if (turnedOn !== undefined) {
          await writeAccountSpaceIntent(home, account, machineId, spaceId, false, context, AbortSignal.any([abortSignal, limit]), { requireSignIn, only: turnedOn, asking: unchanged });
          // Behind the limit the queue has gone on, and the account's next list says how the space stands.
          if (!limit.aborted) reconciler.localRemoval(space, account.ownerKey);
          return;
        }
        if (!await accountSpaceUnchanged(home, account, machineId, spaceId, before!, context, AbortSignal.any([abortSignal, limit]), { requireSignIn })) throw changedSince();
        unchanged();
        const now = reconciler.held(space);
        if (now?.owner !== account.ownerKey || now.removed || now.id !== spaceId || now.revision !== before) throw changedSince();
        reconciler.localRemoval(space);
      } finally { changed(); void settlePoll(account.ownerKey).catch(() => {}); }
    };
  });
  // The write was answered, so a wait left by an earlier refused read ends here and the closing settle reads at once. A poll that began
  // during the write can still fail and set a new wait, so the wait is ended after that poll has, and after any poll it starts in turn.
  while (context.work) await context.work;
  context.retryAt = 0;
  await settlePoll(account.ownerKey);
  await reconciler.queue.begun(space);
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

/** A bad local identity fences only its own context, including a poll still in flight. `problem` says what the person sees about it. */
function accountContext(context: AccountContext | undefined, read: () => string, problem: () => ReturnType<typeof computerRecordProblem>, log: (line: string) => void): AccountContext {
  let machineId: string | undefined, recordError: string | undefined, shown: ReturnType<typeof computerRecordProblem> | undefined;
  try { machineId = read(); }
  catch (error) { recordError = oneLine(String(error instanceof Error ? error.message : error)); shown = problem(); }
  if (context && context.recordError === recordError && context.state.machineId === machineId && (!shown || context.state.reason === shown.reason)) return context;
  context?.abort.abort();
  if (recordError !== undefined) log(`daemon: account computer record unavailable: ${recordError}`);
  return freshAccountContext({ mode: "account", hostSupport: "unknown", spaces: [],
    ...(machineId !== undefined ? { machineId } : shown) }, recordError);
}

function freshAccountContext(state: AccountComputerStatus, recordError?: string): AccountContext {
  return { state, recordError, keyUse: {}, lastHeartbeat: 0, abort: new AbortController(), failures: 0, retryAt: 0 };
}

function accountPollCopy(reconciler: ReturnType<typeof createAccountReconciler>, contexts: ReadonlyMap<string, AccountContext>, log: (line: string) => void, agents?: AccountAgents) {
  const noteCloud = (context: AccountContext, next: string) => {
    if (context.logged === next) return;
    context.logged = next;
    log(`daemon: account computer ${next}`);
  };
  const retried = (context: AccountContext) => ({ idpUrl: context.state.idpUrl, agentsRunning: agentsRunHere(reconciler, [...contexts].find(([, item]) => item === context)?.[0]) });
  const beginRetry = (context: AccountContext, reason: AccountCloudReason, retryAfterMs?: number, failure?: AccountReadFailure) => {
    const next = noteAccountRetry(context.cloud, context.failures, Date.now(), reason, retried(context), retryAfterMs, failure);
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
    const { logged, ...shown } = accountSignInRequired(reason);
    if (reason === "computer-removed") agents?.forget(context.keyUse);
    delete context.state.reason;
    delete context.state.cloud;
    Object.assign(context.state, shown);
    context.cloud = undefined;
    context.failures = 0;
    context.retryAt = 0;
    noteCloud(context, logged);
  };
  return { noteCloud, retried, beginRetry, finishRetry, requireSignIn };
}

/** Refresh account display without issuing network requests, changing space custody or writing computer records. */
function showSavedAccounts(home: string, name: string, saved: ReturnType<typeof savedAccounts>, paused: ReadonlySet<string>, contexts: Map<string, AccountContext>): boolean {
  try {
    const accounts = saved.read(paused).map(account => ({ account, session: loadIdpSession(home, account.idpUrl) }));
    for (const [key, context] of contexts) {
      if (accounts.some(({ account }) => account.ownerKey === key)) continue;
      context.abort.abort();
      contexts.delete(key);
    }
    for (const { account, session } of accounts) {
      const context = contexts.get(account.ownerKey) ?? freshAccountContext({ mode: "account", hostSupport: "unknown", spaces: [] });
      Object.assign(context.state, { idpUrl: account.idpUrl, sub: account.sub, label: session?.label, computer: name });
      contexts.set(account.ownerKey, context);
    }
    return true;
  } catch (error) { saved.threw(error); return false; }
}

/** Close admission while older polls settle, then refresh display before the caller answers. */
async function settleSignInFileChange<T>(change: () => Promise<T>, pending: Promise<void> | undefined, tasks: ReadonlySet<Promise<void>>, refresh: () => void, release: () => void): Promise<T> {
  try {
    await pending;
    await Promise.all([...tasks]);
    const result = await change();
    refresh();
    return result;
  } finally { release(); }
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

/** The accounts saved on this computer, and why the last read of them failed. The service log says it once. */
function savedAccounts(home: string, log: (line: string) => void) {
  let unread: string | undefined;
  const thrown = new WeakSet<object>();
  const note = (file: string | undefined) => {
    const words = file ? `Cotal couldn't read ${file}, so it can't check the accounts saved on this computer.` : "Cotal couldn't read the accounts saved on this computer.";
    if (words !== unread) log(`daemon: ${words}`);
    unread = words;
  };
  return {
    read(paused: ReadonlySet<string>) {
      try {
        const accounts = signedInMachineAccounts(home).filter(account => !paused.has(normalizeIdpUrl(account.idpUrl)));
        unread = undefined;
        return accounts;
      } catch (error) {
        note(error instanceof SavedAccountsUnreadableError ? error.path : isCommandFailure(error) ? (error.target as { path?: string } | undefined)?.path : undefined);
        thrown.add(error as object);
        throw error;
      }
    },
    /** Whether this error came from reading a saved file, so no host gave it. One from inside a poll is noted here. */
    threw(error: unknown) {
      if (error instanceof SavedAccountsUnreadableError) note(error.path);
      return error instanceof SavedAccountsUnreadableError || thrown.has(error as object);
    },
    unread: () => unread,
  };
}

/** Every followed account with this computer's spaces. While the saved accounts can't be read, each account keeps what
 *  it last showed, and with none followed yet the computer is `unavailable` instead of signed out. */
function computerStatus(state: AccountComputerStatus, contexts: ReadonlyMap<string, AccountContext>, reconciler: ReturnType<typeof createAccountReconciler>, unread: string | undefined): AccountComputerStatus {
  const ordered = [...contexts.values()].sort((a, b) => Number(b.state.hostSupport === "supported") - Number(a.state.hostSupport === "supported") || (a.state.idpUrl ?? "").localeCompare(b.state.idpUrl ?? "") || (a.state.sub ?? "").localeCompare(b.state.sub ?? ""));
  return { ...(ordered[0]?.state ?? (unread ? { mode: "unavailable", hostSupport: "unknown", message: unread } : state)), ...(unread ? { unread } : {}), accounts: distinctComputers(ordered).map(context => ({ ...context.state, spaces: reconciler.view().filter(row => context.snapshot?.spaces.some(space => space.slug === row.space) || !row.desired) })), sessions: ordered.map(context => ({ idpUrl: context.state.idpUrl, sub: context.state.sub, mode: context.state.mode, cloud: context.state.cloud, reason: context.state.reason })), spaces: reconciler.view() };
}

/** For the notice beside an account's retry, which says nothing about agents while the list of spaces can't be read. */
function agentsRunHere(reconciler: ReturnType<typeof createAccountReconciler>, owner: string | undefined): boolean {
  if (owner === undefined) return false;
  try { const held = reconciler.custody(owner); return reconciler.view().some(row => row.observed === "connected" && held.has(row.space)); } catch { return false; }
}

/** What is kept of a saved sign-in to tell a later one from it. Never the sign-in itself. */
function signInMark(session: ReturnType<typeof loadIdpSession>): string | undefined {
  return session?.token ? createHash("sha256").update(session.token).digest("hex") : undefined;
}

/** Whether the same person has signed in again since the host refused the sign-in this account was last asked with. `cotal login` only
 *  saves the new one and tells the service nothing. A computer that was removed from the account waits for a sign-in made through the service. */
function signedInSince(context: AccountContext | undefined, account: { sub: string }, session: ReturnType<typeof loadIdpSession>): boolean {
  if (context?.state.mode !== "sign-in-required" || context.state.reason === "computer-removed" || context.work || context.signIn === undefined) return false;
  const mark = signInMark(session);
  return mark !== undefined && mark !== context.signIn && session!.sub === account.sub;
}

/** An answer from the host counts for the account's health, and what fails here after it is logged again. */
function pollEnded(context: AccountContext, reconciler: ReturnType<typeof createAccountReconciler>, owner: string, transient: boolean): void {
  const answered = !transient && context.state.mode !== "sign-in-required";
  if (answered) context.logged = undefined;
  reconciler.accountHealth(owner, answered);
}

/** Poll account intent without interpreting transport failure as an empty desired set. `repair`
 *  answers Cloud's repair requests from each account's spaces document, in that account's heartbeat. `agents` is what the
 *  account sees of this computer's agents. */
export function createAccountComputer(home: string, version: string, reconciler: ReturnType<typeof createAccountReconciler>, onChange?: () => void, repair?: CloudRepair, observe?: ObserveWrite, log: (line: string) => void = () => {}, agents?: AccountAgents) {
  const notify = () => { try { onChange?.(); } catch {} };
  let vitals: ComputerVitals | undefined;
  let vitalsError: string | undefined;
  let sampling: Promise<void> | undefined;
  const sample = () => sampling ??= measureComputerVitals().then(value => { vitals = value; vitalsError = undefined; }).catch(() => { vitalsError = "Computer vitals could not be measured; no new sample was sent."; }).finally(() => { sampling = undefined; });
  const watches = createAccountWatches(home, () => vitals, log);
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
  const saved = savedAccounts(home, log);
  const tasks = new Set<Promise<void>>();
  let stopped = false;
  let paused = false;
  let signInFileChanges = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let work: Promise<void> | undefined;
  const abort = new AbortController();
  const { noteCloud, retried, beginRetry, finishRetry, requireSignIn } = accountPollCopy(reconciler, contexts, log, agents);
  const tick = async (scheduled = false) => {
    if (paused || stopped || signInFileChanges) return;
    void sample();
    const accounts = saved.read(pausedLogoutIdps);
    reconciler.retainAccounts(accounts.map(account => account.ownerKey));
    if (!accounts.length) { state = signedOutState(); for (const context of contexts.values()) context.abort.abort(); contexts.clear(); return; }
    if (signedOutIdp) { signedOutIdp = undefined; clearSignedOutIdp(home); }
    for (const key of contexts.keys()) if (!accounts.some(account => account.ownerKey === key)) { contexts.get(key)!.abort.abort(); contexts.delete(key); }
    accounts.forEach((account) => {
      const session = loadIdpSession(home, account.idpUrl);
      if (signedInSince(contexts.get(account.ownerKey), account, session)) {
        log("daemon: account computer has a new sign-in");
        contexts.get(account.ownerKey)!.abort.abort(); contexts.delete(account.ownerKey);
      }
      const context = accountContext(contexts.get(account.ownerKey), () => observedComputerId(home, account, observe), () => computerRecordProblem(home, account), log);
      const { machineId } = context.state;
      Object.assign(context.state, { idpUrl: account.idpUrl, sub: account.sub, label: session?.label, computer: name });
      if (context.cloud?.state === "retrying") {
        context.cloud.notice = accountCloudNotice(context.cloud, Date.now(), retried(context));
        context.state.cloud = context.cloud;
        if (context.cloud.notice) context.state.message = context.cloud.notice;
      }
      contexts.set(account.ownerKey, context);
      state = context.state;
      if (machineId === undefined || context.work || context.state.mode === "per-space" || context.state.mode === "sign-in-required") return;
      const now = Date.now();
      if (context.retryAt > now || (scheduled && !context.retryAt && (context.pollAt ?? 0) > now)) return;
      const hooks = { beginRetry, finishRetry, requireSignIn, log };
      context.signIn = signInMark(session);
      context.work = pollAccountComputer(home, account, machineId, name, version, vitals, vitalsError, reconciler, context, abort.signal, hooks, repair, agents).then((polled) => { pollEnded(context, reconciler, account.ownerKey, polled.transient); if (!polled.transient && !paused && !stopped) watches.follow(context); }).catch((error: unknown) => {
        if (context.abort.signal.aborted || abort.signal.aborted || saved.threw(error)) return;
        // An unreadable list of spaces is not the host's refusal: its answer stands. So does a sign-in the host asked for meanwhile.
        if (isMeshRegistryError(error)) { if (context.reading?.status !== undefined && context.state.mode !== "sign-in-required") { finishRetry(context); delete context.state.message; reconciler.accountHealth(account.ownerKey, true); } context.retryAt = 0; noteCloud(context, `can't apply its spaces: ${oneLine(error.message)}`); return; }
        reconciler.accountHealth(account.ownerKey, false);
        if (context.state.mode === "sign-in-required") return;
        if (error instanceof IdpSessionRejectedError) { requireSignIn(context); return; }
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
  const tickFailed = (error: unknown) => { if (!stopped && !saved.threw(error)) for (const context of contexts.values()) if (!context.recordError && context.state.mode === "account") beginRetry(context, "unreachable"); };
  function arm() {
    if (stopped || paused || signInFileChanges) return;
    if (timer) clearTimeout(timer);
    const now = Date.now();
    const waits = saved.unread() ? [] : [...contexts.values()].flatMap(context => {
      if (context.state.machineId === undefined || context.work || context.state.mode !== "account" || context.abort.signal.aborted) return [];
      const due = [(context.retryAt || context.pollAt || now + ACCOUNT_POLL_MS) - now];
      const since = context.cloud?.state === "retrying" && context.cloud.since ? Date.parse(context.cloud.since) : NaN;
      if (Number.isFinite(since) && since + ACCOUNT_CLOUD_QUIET_MS > now && !accountCloudNotice(context.cloud, now, retried(context))) due.push(since + ACCOUNT_CLOUD_QUIET_MS - now);
      return due;
    });
    timer = setTimeout(run, Math.max(1, Math.min(ACCOUNT_POLL_MS, ...waits)));
    timer.unref();
  }
  function run() {
    if (stopped || paused || signInFileChanges || work) return;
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
  /** Return false only when this space's authenticated host explicitly lacks account computers. `request` turns the space on, and can be cancelled. */
  const intent = (space: string, enabled: boolean, request?: string): Promise<boolean> => reconciler.switches.run(space, request, made =>
    runAccountSpaceIntent(home, reconciler, contexts, settlePoll, abort.signal, requireSignIn, space, enabled, made, observe));
  return {
    /** Start polling and settle every account's initial attempt before saved hosting resumes. */
    async start() { run(); await work; await Promise.all([...tasks]); await reconciler.settled(); if (!vitals && !vitalsError) void sample(); }, intent,
    async pause() { paused = true; agents?.pause(); clearTimeout(timer); await watches.stop(); await work; await Promise.all([...tasks]); await reconciler.settled(); },
    retainStopBusy: () => work !== undefined || tasks.size !== 0 || reconciler.queue.busy(),
    resume() { paused = false; agents?.resume(); run(); },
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
    /** Settle account polls before changing the sign-in file, then publish its saved accounts without polling their hosts. */
    refreshAfterSignInFileChange<T>(change: () => Promise<T>): Promise<T> {
      signInFileChanges++;
      clearTimeout(timer);
      return settleSignInFileChange(change, work, tasks, () => {
        if (showSavedAccounts(home, name, saved, pausedLogoutIdps, contexts)) state = signedOutState();
      }, () => {
        signInFileChanges--;
        arm();
      });
    },
    /** After a whole sign-out: move the account's damaged computer record away. Whether it did. */
    setRecordAside: (account: Parameters<typeof setComputerRecordAside>[1]) => setComputerRecordAside(home, account, repair),
    signedIn(idpUrl?: string, forget = false) {
      if (idpUrl) {
        signedOutIdp = forget ? clearSignedOutIdp(home, idpUrl) : saveSignedOutIdp(home, idpUrl);
        for (const [key, context] of contexts) {
          if (context.state.idpUrl !== normalizeIdpUrl(idpUrl)) continue;
          context.abort.abort(); contexts.delete(key);
        }
      } else {
        for (const context of contexts.values()) context.abort.abort();
        contexts.clear();
      }
      if (timer) clearTimeout(timer); state = signedOutState(); notify(); run();
    },
    status: () => computerStatus(state, contexts, reconciler, saved.unread()),
    async close() { stopped = true; agents?.pause(); if (timer) clearTimeout(timer); await watches.stop(); await repair?.close(); abort.abort(); await work; await Promise.all([...tasks]); await reconciler.settled(); },
  };
}
