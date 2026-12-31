/** One operation that Cotal Cloud asked for, from its request to its end: a change of an agent app, or its sign-in, API key or sign-out. Every
 *  step is in the computer's record before it is taken. */
import { setTimeout as delay } from "node:timers/promises";
import { recordCloudAppChange, type CloudAppChange } from "@cotal-ai/workspace";
import { AppChangeRunning, hadCloudAppChanges } from "./agent-app-admission.js";
import type { AppAccountAnswer, AppAccountRefusal, AppApproval, AppNeed, AppSealKey, HostedAccountRequest } from "./remote-agent-app-account-contract.js";
import type { AppManagementAnswer, HostedAppRequest } from "./remote-agent-app-contract.js";
import { appOperationDone, appOperationJournalExists, appOperationJournalFile, appOperationKey, oneTime, UnreadableAppJournal, withAppOperationJournal, type AppOperationBinding, type AppOperationEnd, type AppOperationJournal, type AppOperationKind, type AppOperationStart, type AppRefusal } from "./remote-agent-app-journal.js";
import { processBirth } from "./lifetime.js";
import { endLeftProgram, type ChangeWork } from "./remote-agent-app-work.js";
import { AGENT_APP_SIGN_IN_TIMEOUT_MS } from "./worker-protocol.js";

/** What the app is like right now. `copy` names what the operation would replace, remove or stop, which needs its owner's yes. */
export type AppLook = { readonly refused: AppRefusal } | { readonly copy?: string };

/** What a sign-in is told and tells while its person approves it, or seals their key for it. */
export interface AppSignInWait {
  /** The person took it back, their right is gone, its time is over, or the service stops. */
  readonly signal: AbortSignal;
  approve(approval: Omit<AppApproval, "expiresAt">): void;
  /** The API key as the person's client sealed it, or nothing where the operation ended first. */
  sealedKey(key: AppSealKey): Promise<string | undefined>;
}

export interface AppManagementService {
  /** The service's private folder. */
  readonly state: string;
  /** This computer's own switch. */
  allowed(): boolean;
  /** Whether the Manager that asks serves this space here for the computer's owner, and this service is the computer's own. */
  current(binding: AppOperationBinding): Promise<boolean>;
  /** `confirmed` is the copy that the owner said yes to. */
  look(request: AppOperationStart, confirmed?: string): Promise<AppLook>;
  /** Runs once, after everything else has been checked. */
  change(request: AppOperationStart, work: ChangeWork, wait: AppSignInWait, confirmed?: string): Promise<AppOperationEnd>;
  /** One change of an app at a time, the person's own in the app included. */
  withAppChange<T>(app: string, run: () => Promise<T>): Promise<T>;
  /** Work that goes on after its answer. */
  background(task: Promise<void>): void;
  now?(): number;
  /** How long a ready change waits for the Manager to confirm its caller. */
  goMs?: number;
  /** How long an answer waits for a change to end. */
  answerMs?: number;
  /** How often an open sign-in looks at the switch, its caller and its time. */
  tickMs?: number;
}

/** An open sign-in ends when the Manager has not vouched for its caller for this long. */
const VOUCHED_MS = 5 * 60_000;

/** An operation that this process works on. */
class Running {
  /** What its person has to do. Only here, only while the sign-in is open, and only for the caller that began it. */
  need: AppNeed | undefined;
  why: AppAccountRefusal | undefined;
  readonly ended: Promise<void>;
  readonly needed: Promise<void>;
  end!: () => void;
  private seen!: () => void;
  private take: ((sealed: string | undefined) => void) | undefined;
  private readonly abort = new AbortController();

  /** `vouched` is when the Manager last asked for this caller. */
  constructor(readonly kind: AppOperationKind, readonly start: AppOperationStart, public vouched: number) {
    this.ended = new Promise(resolve => { this.end = resolve; });
    this.needed = new Promise(resolve => { this.seen = resolve; });
  }

  get signal(): AbortSignal { return this.abort.signal; }

  ask(need: AppNeed): void {
    if (this.signal.aborted) return;
    this.need = need;
    this.seen();
  }

  /** Wait for the one sealed key. */
  sealedKey(key: AppSealKey, expiresAt: number): Promise<string | undefined> {
    if (this.signal.aborted) return Promise.resolve(undefined);
    this.ask({ reason: "key-required", seal: { key, expiresAt } });
    return new Promise(resolve => { this.take = resolve; });
  }

  /** The first one counts. It is opened once, and nothing here keeps it. */
  seal(sealed: string): void {
    if (!this.take) return;
    this.need = undefined;
    this.take(sealed);
    this.take = undefined;
  }

  /** End it before it changes anything, or end its sign-in. The first reason counts. */
  stop(why: AppAccountRefusal): void {
    this.why ??= why;
    this.need = undefined;
    this.take?.(undefined);
    this.take = undefined;
    this.abort.abort();
  }
}

const running = new Map<string, Running>();
/** The operations of this process that wait for a `go`, by their one-time word. */
const asks = new Map<string, { readonly key: string; go(): void }>();
/** These wait for their person, at the provider or in their own client. */
const waitsForPerson = ({ action }: AppOperationStart): boolean => action === "sign-in" || action === "set-key";

/** End every open sign-in, because the service stops. It resolves once they have ended, or after a moment. */
export async function endOpenSignIns(waitMs = 3_000): Promise<void> {
  const open = [...running.values()].filter(({ start }) => waitsForPerson(start));
  for (const operation of open) operation.stop("interrupted");
  if (open.length) await Promise.race([Promise.all(open.map(({ ended }) => ended)), delay(waitMs, undefined, { ref: false })]);
}

/** A service that was ended hard can leave an app's own sign-in program behind, which would still take its person's approval. End it before
 *  anything is answered from the record. */
export async function endLeftSignIns(state: string): Promise<void> {
  const file = appOperationJournalFile(state);
  if (!appOperationJournalExists(file)) return;
  const left = await withAppOperationJournal(file, hadCloudAppChanges, journal => journal.leftSignIns());
  await Promise.all(left.map(work => endLeftProgram(work)));
}

const refusal = (reason: AppRefusal): AppOperationEnd => ({ phase: "refused", reason });

type Answer = AppManagementAnswer | AppAccountAnswer;
type HostedRequest = HostedAppRequest | HostedAccountRequest;
/** One request, with everything that its steps need. */
interface Asked {
  readonly service: AppManagementService;
  readonly kind: AppOperationKind;
  readonly binding: AppOperationBinding;
  readonly operationId: string;
  readonly key: string;
  readonly file: string;
  now(): number;
  open<T>(run: (journal: AppOperationJournal) => T | Promise<T>): Promise<T>;
  answer(): Promise<Answer>;
  /** Wait for the first of these, at most as long as an answer may take. */
  briefly(...waits: Promise<unknown>[]): Promise<unknown>;
}

export function manageAgentApp(service: AppManagementService, kind: "manage", binding: AppOperationBinding, request: HostedAppRequest): Promise<AppManagementAnswer>;
export function manageAgentApp(service: AppManagementService, kind: "account", binding: AppOperationBinding, request: HostedAccountRequest): Promise<AppAccountAnswer>;
export async function manageAgentApp(service: AppManagementService, kind: AppOperationKind, binding: AppOperationBinding, request: HostedRequest): Promise<Answer> {
  const { operationId } = request, key = appOperationKey(binding, operationId), now = () => (service.now ?? Date.now)();
  const file = appOperationJournalFile(service.state);
  const refused = (reason: AppRefusal) => ({ view: { operationId, phase: "refused", reason } }) as Answer;
  if (!await service.current(binding).catch(() => false)) return refused("not-authorized");
  const mine = () => { const operation = running.get(key); return operation?.kind === kind ? operation : undefined; };
  const open: Asked["open"] = run => endLeftSignIns(service.state).then(() => withAppOperationJournal(file, hadCloudAppChanges, journal => {
    journal.expire(now());
    journal.settleEnded(now());
    return run(journal);
  }));
  const answer = async (): Promise<Answer> => {
    const view = await open(journal => journal.view(kind, binding, operationId)), need = view.phase === "pending" ? mine()?.need : undefined;
    return { view: need ? { operationId, phase: "needs-user", ...need } : view } as Answer;
  };
  const asked: Asked = { service, kind, binding, operationId, key, file, now, open, answer,
    briefly: (...waits) => Promise.race([...waits, delay(service.answerMs ?? 3_000, undefined, { ref: false })]) };
  // Without its record nothing was started, and nothing is.
  const unread = (error: unknown): "state-unreadable" => { if (error instanceof UnreadableAppJournal) return "state-unreadable"; throw error; };

  // The Manager checked this caller's right just now. A caller who takes a sign-in back needs no right for that.
  const live = mine();
  if (live && request.op !== "cancel") live.vouched = now();
  if (request.op === "read" || request.op === "cancel" || request.op === "seal") {
    if (request.op === "cancel" && live) { live.stop("cancelled"); await asked.briefly(live.ended); }
    if (request.op === "seal" && live?.start.action === "set-key") { if (service.allowed()) live.seal(request.sealed); else live.stop("switched-off"); await asked.briefly(live.ended); }
    if (!appOperationJournalExists(file)) return { view: { operationId, phase: "unknown", reason: "unconfirmed" } };
    if (request.op === "cancel") await open(journal => journal.withdraw(kind, binding, operationId, now()));
    return answer();
  }
  if (request.op === "go") {
    const waiting = asks.get(request.ask);
    if (live && waiting?.key === key) {
      waiting.go();
      // A removal and a sign-out hold the Manager that waits for this answer.
      if (waitsForPerson(live.start)) await asked.briefly(live.ended, live.needed);
      else if (live.start.action === "install" || live.start.action === "update") await asked.briefly(live.ended);
    }
    return answer();
  }
  if (request.op === "confirm") {
    if (!service.allowed()) return refused("switched-off");
    const confirmed = await open(journal => journal.confirm(kind, binding, operationId, request.confirmation, now())).catch(unread);
    if (confirmed === "state-unreadable") return refused(confirmed);
    return confirmed ? begin(asked, confirmed.request, confirmed.copy) : answer();
  }
  const verdict = await open(journal => journal.accept(binding, request, service.allowed(), now())).catch(unread);
  if (verdict === "retained") return answer();
  return verdict === "accepted" ? begin(asked, request) : refused(verdict);
}

/** Look, ask, change. The first answer is the end, the question to the owner, or that the change is ready. */
function begin(asked: Asked, start: AppOperationStart, confirmed?: string): Promise<Answer> {
  const { service, kind, binding, operationId, key, file, now, open } = asked;
  const operation = new Running(kind, start, now());
  running.set(key, operation);
  let first!: (view: Answer | Promise<Answer>) => void;
  const answered = new Promise<Answer>(resolve => { first = resolve; });
  const ready = async (): Promise<boolean> => {
    const ask = oneTime();
    try {
      return await new Promise<boolean>(resolve => {
        setTimeout(() => resolve(false), service.goMs ?? 10_000).unref();
        operation.signal.addEventListener("abort", () => resolve(false), { once: true });
        if (operation.signal.aborted) { resolve(false); return; }
        asks.set(ask, { key, go: () => resolve(true) });
        first({ view: { operationId, phase: "pending" }, ask });
      });
    } finally { asks.delete(ask); }
  };
  const run = async (): Promise<AppOperationEnd | undefined> => {
    const look = await service.look(start, confirmed);
    if ("refused" in look) return refusal(look.refused);
    if (operation.signal.aborted) return refusal("interrupted");
    if (confirmed === undefined && look.copy !== undefined) { await open(journal => journal.wait(binding, operationId, look.copy!, now())); return undefined; }
    if (look.copy !== confirmed) return refusal("precondition-changed");
    // The person's right is asked for again at the last moment, so one that was taken away since starts nothing.
    if (!await ready()) return refusal("interrupted");
    if (!service.allowed()) return refusal("switched-off");
    if (!await service.current(binding).catch(() => false)) return refusal("not-authorized");
    if (operation.signal.aborted) return refusal("interrupted");
    return change(asked, operation, confirmed);
  };
  service.background((async () => {
    let result = await service.withAppChange(start.name, run).catch((error: unknown) => refusal(error instanceof AppChangeRunning ? "busy" : "state-unreadable"));
    operation.need = undefined;
    // What ended it says more than that it ended.
    if (result?.phase === "refused" && operation.why) result = refusal(operation.why);
    if (result) {
      const end = result;
      try { await open(journal => journal.settle(binding, operationId, end, now())); }
      catch { /* The row stays open. The next look at the record ends it, without saying how the change ended. */ }
      appOperationDone(file, binding, operationId);
    }
    if (running.get(key) === operation) running.delete(key);
    operation.end();
    const last = asked.answer();
    // Without a request that still waits for it, nobody hears that the record can't be read.
    last.catch(() => {});
    first(last);
  })());
  return answered;
}

/** Do it, and keep it in the list that the computer's user reads. */
async function change({ service, binding, operationId, now, open }: Asked, operation: Running, confirmed?: string): Promise<AppOperationEnd> {
  const { start } = operation;
  const record = (result: CloudAppChange["result"], version?: string) =>
    recordCloudAppChange({ id: operationId, at: new Date(now()).toISOString(), app: start.name, action: start.action, result, ...(version ? { version } : {}) });
  record("started");
  let result: AppOperationEnd = refusal("busy");
  const expiresAt = now() + AGENT_APP_SIGN_IN_TIMEOUT_MS;
  const watch = waitsForPerson(start) ? setInterval(() => {
    if (now() >= expiresAt) operation.stop(start.action === "set-key" ? "key-not-received" : "approval-expired");
    else if (!service.allowed()) operation.stop("switched-off");
    else if (now() - operation.vouched > VOUCHED_MS) operation.stop("not-authorized");
  }, service.tickMs ?? 5_000) : undefined;
  try {
    result = await open(async (journal): Promise<AppOperationEnd> => {
      // Another operation of this app may still be changing it.
      try { journal.dispatch(binding, operationId); } catch { return refusal("busy"); }
      try {
        return await service.change(start, {
          starting: () => journal.childStarting(binding, operationId),
          // Once a program runs, its name is only for a crash. Without it the next change waits for a restart of the computer.
          started: pid => { try { journal.childStarted(binding, operationId, pid, processBirth(pid)); } catch { /* it stays `starting` */ } },
        }, { signal: operation.signal, approve: ({ url, userCode }) => operation.ask({ reason: "approval-required", approval: { url, userCode, expiresAt } }),
          sealedKey: key => operation.sealedKey(key, expiresAt) }, confirmed);
      } catch { return { phase: "unknown", reason: "unconfirmed" }; }
    });
    return result;
  } finally {
    clearInterval(watch);
    try { record(...listed(result)); }
    catch { /* it stays `started`, which is true */ }
  }
}

function listed(end: AppOperationEnd): [CloudAppChange["result"], string?] {
  switch (end.phase) {
    case "refused": return ["not-changed"];
    case "unknown": return [end.reason === "change-failed" ? "failed" : "unconfirmed"];
    case "succeeded": return "gaps" in end ? ["incomplete"] : ["done", "app" in end && end.app.state === "installed" ? end.app.version : undefined];
  }
}
