/**
 * Cloud asks this computer to repair: the service side of the repair door.
 *
 * Cloud writes a request into this computer's spaces document as `repair: {revision, request}`, and
 * the service answers in its heartbeat as `repair: {revision, state, completedAt, ...}`. The service
 * runs the same Repair plan the app and `cotal daemon repair` run, in two phases: `plan` answers the
 * steps and a digest, and `apply` runs that plan only while its digest still matches.
 *
 * - A request acts for the account it came from: the spaces this computer holds for it by its own
 *   custody records, and its own sign-in. What the account's document lists never widens that.
 *   Steps about the background service itself are shared by every account on this computer.
 * - Only the steps in `REMOTE_STEPS` run from the account: starting stopped spaces, removing an old
 *   registration, and setting up the agent app connectors again when one of the account's own spaces stopped
 *   on them (`remoteFix`). Any other step,
 *   including one added to Repair later, is answered
 *   `needs-this-computer` until it is listed here. Moving, setting up, starting or refreshing the
 *   service are not listed: each one stops or replaces the process that runs the request. Reset is
 *   never accepted.
 * - The service takes the account's word for a consent. It does not see a person agree.
 * - Each account keeps the last revision it handled (`repair.json` beside its computer identity).
 *   The run in progress is saved before it starts, and nothing runs when that save fails. With no
 *   readable record, the first `apply` seen does not run: it is answered `interrupted` with a fresh
 *   plan. So a repeated request, a 304, a restart or a lost record never runs a revision twice.
 * - A newer revision replaces an older one that has not started, so a new `plan` withdraws an
 *   `apply` that is waiting. There is no queue and no cancel.
 * - While a local change holds the agent-app gate, an `apply` is answered `waiting` and tried again
 *   on the next poll.
 * - The ack carries fixed sentences, booleans, counts and the requesting account's space ids. Repair's
 *   own words never leave this computer.
 */
import { dirname, join } from "node:path";
import { closeSync, constants, fsyncSync, openSync, readFileSync } from "node:fs";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { REPAIR_CONSENTS, scopePlan, type AppliedStep, type ApprovedRepair, type RepairConsent, type RepairPlan, type RepairResult, type RepairScope, type RepairStep } from "./repair.js";

export const REPAIR_CAPABILITY = "repair-v1";
/** The bounds Cloud reads: at most this many steps, and characters in any string. */
export const ACK_MAX_STEPS = 32;
export const ACK_MAX_CHARS = 300;
/** The ack's share of the heartbeat, whose whole body must stay under 16384 bytes. */
export const ACK_MAX_BYTES = 6144;

/** The steps a request from the account may run. A step is local-only until it is listed here.
 *  `agent-apps` is not listed: its fix is a service refresh that rewrites the unit and restarts the
 *  service, which from inside the service stops the process running the request. `connectors` runs
 *  only under `remoteFix`'s rule: for the account's own stopped space. */
export const REMOTE_STEPS: ReadonlySet<string> = new Set(["spaces", "stale-registration", "connectors"]);

/** A fix the account may run. A connector repair runs from an account when one of its own spaces stopped on
 *  connector setup (`ownFailure`). Running agent hosts never hold it back: the repair writes a new copy beside the
 *  one they run from, and they keep theirs until they restart. */
export function remoteFix(step: RepairStep): boolean {
  if (!REMOTE_STEPS.has(step.step)) return false;
  return step.step !== "connectors" || step.ownFailure === true;
}

export type CloudRepairRequest =
  | { readonly revision: number; readonly request: "plan" }
  | { readonly revision: number; readonly request: "apply"; readonly digest: string; readonly consent: readonly RepairConsent[] }
  | { readonly revision: number; readonly request: "reset" }
  | { readonly revision: number; readonly request: "unsupported" };

export type AckState = "planned" | "applied" | "failed" | "refused" | "waiting" | "interrupted" | "unsupported";

export interface AckStep {
  readonly step: string;
  readonly outcome: string;
  readonly found: string;
  readonly change?: string;
  readonly consent?: string;
  /** The space's catalog id, never its name, and only for the requesting account's spaces. */
  readonly space?: string;
  readonly spaces?: readonly string[];
  /** Present and true when the step ran and finished. */
  readonly changed?: true;
  /** Present and true when the step ran and stopped. The steps after it did not run. */
  readonly failed?: true;
}

export interface RepairAck {
  readonly revision: number;
  readonly state: AckState;
  /** When the service finished answering this revision, as an ISO time. */
  readonly completedAt: string;
  readonly digest?: string;
  /** Applied and failed only: a new check finds nothing left to fix. */
  readonly repaired?: boolean;
  readonly reason?: "plan-changed" | "needs-this-computer" | "needs-consent";
  readonly steps?: readonly AckStep[];
}

/** Read the request Cloud wrote. Undefined when there is none or it has no usable revision. Only the
 *  known consents the request names are kept; none is implied. */
export function parseRepairRequest(raw: unknown): CloudRepairRequest | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 1) return undefined;
  const revision = Number(value.revision);
  if (value.request === "plan") return { revision, request: "plan" };
  if (value.request === "reset") return { revision, request: "reset" };
  if (value.request === "apply" && typeof value.digest === "string" && /^[0-9a-f]{64}$/.test(value.digest)
    && Array.isArray(value.consent) && value.consent.every(item => typeof item === "string"))
    return { revision, request: "apply", digest: value.digest, consent: REPAIR_CONSENTS.filter(item => (value.consent as string[]).includes(item)) };
  return { revision, request: "unsupported" };
}

/** A fix step the account may not run shows as one that needs the person at this computer. */
export function remoteStep(step: RepairStep): RepairStep {
  if (step.outcome !== "fix" || remoteFix(step)) return step;
  const { change: _change, consent: _consent, ...rest } = step;
  return { ...rest, outcome: "needs-you" };
}

/** Why a plan can't run from the account as asked, or undefined when it can. */
export function remoteRefusal(plan: RepairPlan, consent: readonly RepairConsent[]): "needs-this-computer" | "needs-consent" | undefined {
  const fixes = plan.steps.filter(step => step.outcome === "fix");
  if (fixes.some(step => !remoteFix(step))) return "needs-this-computer";
  if (fixes.some(step => step.consent && !consent.includes(step.consent))) return "needs-consent";
  return undefined;
}

const UNCHECKED = "Not checked yet: an earlier step must be fixed first.";
const HERE = "The background service needs a change made on this computer.";
/** The only words an ack carries: one sentence for each step and outcome. */
const FOUND: Record<string, Partial<Record<string, string>> & { readonly other: string }> = {
  "service-owner": { ok: "This copy of Cotal runs the background service.", other: HERE },
  "service-running": { ok: "The background service is running.", other: HERE },
  "agent-apps": { ok: "The background service finds your agent apps.", other: "The background service has not found your agent apps." },
  connectors: { ok: "The agent app connections on this computer are set up.", other: "The agent app connections on this computer need setting up again." },
  spaces: { ok: "Every space on this computer is running.", other: "Some spaces have stopped on this computer." },
  "stale-registration": { other: "An old registration of this computer is still in this space." },
  account: { cannot: HERE, other: "Sign in again on this computer to keep using it from your spaces." },
};
const CHANGE: Record<string, string> = {
  spaces: "Start those spaces again.",
  "stale-registration": "Remove the old registration.",
  connectors: "Set up the agent app connections again.",
};

/** A spaces row that only reports a hosted Manager's state. It carries no space name. */
const STARTING = "Some spaces on this computer are still starting.";

function foundWords(step: RepairStep): string {
  if (step.outcome === "unchecked") return step.step === "spaces" && step.managerState !== undefined ? STARTING : UNCHECKED;
  const words = FOUND[step.step];
  if (!words) return HERE;
  if (step.step === "spaces" && step.outcome === "fix" && step.spaces?.length) return `${step.spaces.length === 1 ? "1 space has" : `${step.spaces.length} spaces have`} stopped on this computer.`;
  return words[step.outcome] ?? words.other;
}

/** One step as the account may store and show it: fixed words, flags and the account's own space ids. */
export function ackStep(step: RepairStep | AppliedStep, spaceId: (slug: string) => string | undefined): AckStep {
  const shown = remoteStep(step);
  const change = shown.outcome === "fix" ? (shown.step === "stale-registration" && shown.disconnected ? "Remove the old registration. This space stays disconnected from this computer." : CHANGE[shown.step]) : undefined;
  const known = (id: string | undefined) => id !== undefined && id.length <= ACK_MAX_CHARS ? id : undefined;
  const space = shown.space === undefined ? undefined : known(spaceId(shown.space));
  const spaces = shown.spaces?.flatMap(slug => { const id = known(spaceId(slug)); return id ? [id] : []; });
  const applied = step as AppliedStep;
  return {
    step: shown.step, outcome: shown.outcome, found: foundWords(shown),
    ...(change ? { change } : {}),
    ...(shown.consent ? { consent: shown.consent } : {}),
    ...(space ? { space } : {}),
    ...(spaces?.length ? { spaces } : {}),
    ...(applied.changed !== undefined ? { changed: true as const } : {}),
    ...(applied.failed !== undefined ? { failed: true as const } : {}),
  };
}

/** The most rows that only report a Manager's state one ack carries, so many starting spaces cannot take its share of steps. */
export const ACK_MAX_STATE_ROWS = 8;

/** The steps with the state rows of all but the first `ACK_MAX_STATE_ROWS` spaces by name left out. */
export function stateRowsCapped<T extends RepairStep>(items: readonly T[]): T[] {
  const kept = new Set(items.flatMap(item => item.managerState !== undefined && item.space !== undefined ? [item.space] : []).sort().slice(0, ACK_MAX_STATE_ROWS));
  return items.filter(item => item.managerState === undefined || (item.space !== undefined && kept.has(item.space)));
}

/** Keep the ack within its share of the heartbeat: at most 32 steps, then no change words, then fewer steps. */
export function boundedAck(ack: RepairAck): RepairAck {
  const size = (value: RepairAck) => Buffer.byteLength(JSON.stringify(value), "utf8");
  let steps = ack.steps?.slice(0, ACK_MAX_STEPS);
  let bounded: RepairAck = steps ? { ...ack, steps } : ack;
  if (steps && size(bounded) > ACK_MAX_BYTES) { steps = steps.map(({ change: _change, ...rest }) => rest); bounded = { ...ack, steps }; }
  while (steps?.length && size(bounded) > ACK_MAX_BYTES) { steps = steps.slice(0, -1); bounded = { ...ack, steps }; }
  return bounded;
}

interface StoredRecord { readonly v: 1; readonly handled: number; readonly inProgress?: number; readonly ack?: RepairAck }

/** The saved record, and whether it was there and readable. Without one, nothing is known to have run. */
function readRecord(file: string): { readonly record: StoredRecord; readonly known: boolean } {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const ack = raw.ack as Record<string, unknown> | undefined;
    if (raw.v === 1 && Number.isSafeInteger(raw.handled) && Number(raw.handled) >= 0
      && (raw.inProgress === undefined || Number.isSafeInteger(raw.inProgress))
      && (ack === undefined || (typeof ack === "object" && ack !== null && Number.isSafeInteger(ack.revision) && typeof ack.state === "string")))
      return { record: raw as unknown as StoredRecord, known: true };
  } catch { /* none yet, or unreadable */ }
  return { record: { v: 1, handled: 0 }, known: false };
}

/** What the repair door runs. The service gives it its own Repair. */
export interface CloudRepairRunner {
  /** Read this whole computer. The door narrows it to each account. With `approved` it is that plan, if it still holds. */
  plan(approved?: ApprovedRepair): Promise<RepairPlan>;
  /** Run the account's plan with this digest. `failure` is why a step stopped, when one did. */
  apply(digest: string, consent: readonly RepairConsent[], scope: RepairScope): Promise<{ readonly result: RepairResult; readonly failure?: unknown }>;
  /** A local change holds the agent-app gate. */
  busy(): boolean;
}

/** One signed-in account: its key and the folder that keeps its records. */
export interface RepairAccount { readonly key: string; readonly dir: string }

/** What one account may act on, and its own spaces' catalog ids. */
export interface AccountScope extends RepairScope { spaceId(slug: string): string | undefined }

type Pending = CloudRepairRequest | { readonly revision: number; readonly request: "interrupted" };
type Outcome = { readonly ack: Omit<RepairAck, "revision" | "completedAt">; readonly keep: boolean };
const applyKey = (request: Extract<CloudRepairRequest, { request: "apply" }>) => `${request.digest}:${[...request.consent].sort().join(",")}`;

/** Flush a written record and its folder, so a power cut can't bring back the record before it.
 *  The file opens read-write: Windows flushes a file only through a handle that can write to it.
 *  A folder can be opened only read-only, and only off Windows, whose rename is written through. */
export function flushRecord(file: string): void {
  const sync = (path: string, flags: number) => { const fd = openSync(path, flags); try { fsyncSync(fd); } finally { closeSync(fd); } };
  sync(file, constants.O_RDWR);
  if (process.platform !== "win32") sync(dirname(file), constants.O_RDONLY);
}

/** Each account's `repair.json`, read once and kept in memory. A run this service started and never
 *  finished (it restarted) is handed to `interrupted` once, to be answered and never run again. */
function repairRecords(log: ((line: string) => void) | undefined, interrupted: (key: string, revision: number) => void) {
  const records = new Map<string, StoredRecord & { readonly file: string; readonly known: boolean }>();
  return {
    get: (key: string) => records.get(key),
    load(account: RepairAccount) {
      let found = records.get(account.key);
      if (!found) {
        const file = join(account.dir, "repair.json");
        const { record, known } = readRecord(file);
        found = { ...record, file, known };
        records.set(account.key, found);
        if (found.inProgress !== undefined && found.inProgress > found.handled) interrupted(account.key, found.inProgress);
      }
      return found;
    },
    /** Save the record, flushed to disk with its folder. False when it could not be written, so the
     *  caller runs nothing. */
    save(key: string, next: Omit<StoredRecord, "v">): boolean {
      const { file } = records.get(key)!;
      const stored: StoredRecord = { v: 1, handled: next.handled, ...(next.inProgress !== undefined ? { inProgress: next.inProgress } : {}), ...(next.ack ? { ack: next.ack } : {}) };
      // The helper flushes too, but ignores a failed folder flush; flushRecord here makes that one fail the save.
      try { mkSecretDir(dirname(file)); writeSecretFileAtomic(file, JSON.stringify(stored)); flushRecord(file); }
      catch { log?.("cloud repair: could not save the handled revision"); records.set(key, { ...records.get(key)!, ...stored }); return false; }
      records.set(key, { ...stored, file, known: true });
      return true;
    },
  };
}

/** Answer Cloud's repair requests for every signed-in account, one run at a time. */
export function createCloudRepair(runner: CloudRepairRunner, opts: {
  readonly log?: (line: string) => void;
  /** What an account may act on: its own spaces, its sign-in and its spaces' catalog ids. */
  readonly scope: (key: string) => AccountScope;
  /** How long a request waits for other accounts' requests from the same poll. */
  readonly settleMs?: number;
}) {
  const pending = new Map<string, Pending>();
  const store = repairRecords(opts.log, (key, revision) => pending.set(key, { revision, request: "interrupted" }));
  const records = { get: store.get };
  const record = store.load, save = store.save;
  const listeners = new Set<(key: string) => void>();
  let work: Promise<void> | undefined;
  let again = false;
  let stopped = false;
  const now = () => new Date().toISOString();

  const answer = (key: string, ack: RepairAck) => {
    const current = records.get(key)!;
    // A waiting apply that is still waiting sends nothing new.
    if (ack.state === "waiting" && current.ack?.state === "waiting" && current.ack.revision === ack.revision) return;
    save(key, { handled: ack.state === "waiting" ? current.handled : Math.max(current.handled, ack.revision), ack: boundedAck(ack) });
    for (const listener of listeners) { try { listener(key); } catch { /* a listener never stops an ack */ } }
  };
  const ackSteps = (key: string, items: readonly (RepairStep | AppliedStep)[]) => {
    const scope = opts.scope(key);
    return stateRowsCapped(items).map(step => ackStep(step, slug => scope.spaces.has(slug) ? scope.spaceId(slug) : undefined));
  };

  async function applyOnce(runs: readonly (readonly [string, number])[], digest: string, consent: readonly RepairConsent[]): Promise<Outcome> {
    const [key, first] = runs[0]!;
    const scope = opts.scope(key);
    let plan: RepairPlan;
    try { plan = scopePlan(await runner.plan({ digest, scope }), scope); } catch { return { ack: { state: "failed", repaired: false }, keep: false }; }
    const refused = (reason: NonNullable<RepairAck["reason"]>): Outcome => ({ ack: { state: "refused", reason, digest: plan.digest, steps: ackSteps(key, plan.steps) }, keep: false });
    if (plan.digest !== digest) return refused("plan-changed");
    const why = remoteRefusal(plan, consent);
    if (why) return refused(why);
    // Recorded before the run for every account it answers, so a restart during it is answered as
    // interrupted and never runs again. A record that can't be saved runs nothing.
    for (const [other, revision] of runs) {
      const current = records.get(other)!;
      if (!save(other, { handled: current.handled, inProgress: revision, ...(current.ack ? { ack: current.ack } : {}) })) return { ack: { state: "failed", repaired: false }, keep: false };
    }
    opts.log?.(`cloud repair: apply revision ${first}`);
    try {
      const { result, failure } = await runner.apply(digest, consent, scope);
      const unchanged = !result.steps.some(step => step.changed !== undefined);
      const code = failure as { code?: unknown; native?: { code?: unknown } } | undefined;
      // Nothing changed, and it clears by itself: the agent-app gate (no native code), or an update in progress
      // (`GENERATION_PENDING`). Still waiting, tried again on the next poll. A step the service refused for any
      // other reason is a failure, answered once, because waiting would run it again on every poll.
      if (unchanged && ((code?.code === "LIFECYCLE_BLOCKED" && code.native?.code === undefined) || code?.native?.code === "GENERATION_PENDING")) return { ack: { state: "waiting" }, keep: true };
      return { ack: { state: failure === undefined ? "applied" : "failed", repaired: result.repaired, steps: ackSteps(key, result.steps) }, keep: false };
    } catch (error) {
      if ((error as { native?: { code?: unknown } } | undefined)?.native?.code !== "PLAN_CHANGED") return { ack: { state: "failed", repaired: false }, keep: false };
      try { plan = scopePlan(await runner.plan(), scope); } catch { return { ack: { state: "refused", reason: "plan-changed" }, keep: false }; }
      return refused("plan-changed");
    }
  }

  /** One pass over every pending request. The computer is read once for all of them, and identical applies share one run. */
  async function pass(): Promise<void> {
    let plan: RepairPlan | undefined;
    let planFailed = false;
    const applies = new Map<string, Outcome>();
    for (const [key, request] of [...pending.entries()]) {
      // A newer request replaced this one; the next pass takes it.
      if (stopped) return;
      if (pending.get(key) !== request) continue;
      const revision = request.revision;
      if (request.request === "reset" || request.request === "unsupported") {
        // Reset removes the sign-in and computer identity this request came through, so it runs only on this computer.
        pending.delete(key);
        opts.log?.(`cloud repair: ${request.request === "reset" ? "reset refused" : "unsupported"} revision ${revision}`);
        answer(key, request.request === "reset" ? { revision, state: "refused", reason: "needs-this-computer", completedAt: now() } : { revision, state: "unsupported", completedAt: now() });
        continue;
      }
      if (request.request === "plan" || request.request === "interrupted") {
        if (!plan && !planFailed) { try { plan = await runner.plan(); } catch { planFailed = true; } }
        if (pending.get(key) !== request) continue;
        pending.delete(key);
        opts.log?.(`cloud repair: ${request.request} revision ${revision}`);
        const own = plan && scopePlan(plan, opts.scope(key));
        answer(key, own
          ? { revision, state: request.request === "plan" ? "planned" : "interrupted", completedAt: now(), digest: own.digest, steps: ackSteps(key, own.steps) }
          : { revision, state: "failed", completedAt: now(), repaired: false });
        continue;
      }
      const same = applyKey(request);
      let outcome = applies.get(same);
      if (!outcome) {
        if (runner.busy()) outcome = { ack: { state: "waiting" }, keep: true };
        else {
          const runs = [...pending.entries()].flatMap(([other, item]) => item.request === "apply" && applyKey(item) === same ? [[other, item.revision] as const] : []);
          outcome = await applyOnce(runs, request.digest, request.consent);
          plan = undefined; planFailed = false;
        }
        applies.set(same, outcome);
      } else if (!outcome.keep) opts.log?.(`cloud repair: apply revision ${revision} shared a run`);
      // A run that started is answered even when a newer request arrived meanwhile; the newer one runs next.
      const replaced = pending.get(key) !== request;
      if (replaced && outcome.keep) continue;
      if (!replaced && !outcome.keep) pending.delete(key);
      answer(key, { revision, ...outcome.ack, completedAt: now() });
    }
  }

  const kick = () => {
    if (stopped) return;
    if (work) { again = true; return; }
    work = (async () => {
      await new Promise(resolve => setTimeout(resolve, opts.settleMs ?? 250));
      await pass();
    })().catch(() => { opts.log?.("cloud repair: a request could not be answered"); }).finally(() => {
      work = undefined;
      // Requests that arrived during the pass run now; a waiting apply waits for the next poll.
      const fresh = [...pending.entries()].some(([key, item]) => !(item.request === "apply" && records.get(key)?.ack?.state === "waiting" && records.get(key)?.ack?.revision === item.revision));
      if (again && fresh && !stopped) { again = false; kick(); } else again = false;
    });
  };

  return {
    /** Take what an account's spaces document asks for. Called on every poll, so a waiting apply is tried again. */
    offer(account: RepairAccount, raw: unknown, read: boolean) {
      if (stopped) return;
      const current = record(account);
      if (read) {
        const request = parseRepairRequest(raw);
        const queued = pending.get(account.key);
        // With no readable record, the first apply seen may have run before: answer it, never run it.
        const admitted = request?.request === "apply" && !current.known ? { revision: request.revision, request: "interrupted" as const } : request;
        if (admitted && admitted.revision > current.handled && (!queued || admitted.revision > queued.revision)) pending.set(account.key, admitted);
      }
      if (pending.size) kick();
    },
    /** The latest ack for this account. Once it has handled any revision, every heartbeat carries it. */
    ack(account: RepairAccount): RepairAck | undefined { return record(account).ack; },
    /** Called with an account's key when it has a new ack to send. */
    onAck(listener: (key: string) => void) { listeners.add(listener); },
    async close() { stopped = true; await work; },
  };
}

export type CloudRepair = ReturnType<typeof createCloudRepair>;
