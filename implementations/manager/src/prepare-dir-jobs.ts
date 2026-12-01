/**
 * The Manager's `prepare-dir` jobs: a named folder source sets up one folder under a parent, as a
 * job whose record survives a restart. The Manager, never the source, decides which paths are
 * allowed: it checks the target before the source runs and the returned path afterwards, and it
 * removes only a folder the job created. Arguments never reach a log, a record or an error, and
 * neither does a source's error text, which can echo a URL with a token in it.
 */
import { randomBytes } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertIdToken, contractDigest, DIGEST_PREFIX, EpEnvelopeError, FolderSourceRefusal, rejectionText, type EpCaller, type FolderSource, type FolderSourceArgs, type PrepareDirReason } from "@cotal-ai/core";
import type { FolderSourceCatalog } from "./folder-source-catalog.js";
import { canonicalArgsDigest, type PrepareDirCleanup, type PrepareDirJobRecord } from "./prepare-dir-record.js";
import type { PrepareDirStore } from "./prepare-dir-store.js";
import { isFolderName } from "./project-folders.js";
import type { SeatLaunch } from "./seat-launch.js";

/** How long a job may run before it fails as `timed-out`. */
export const PREPARE_DIR_JOB_LIMIT_MS = 30 * 60_000;
/** How long a request waits for its job before it answers `running`. */
const ANSWER_WITHIN_MS = 2_000;

type RunningRecord = Extract<PrepareDirJobRecord, { state: "running" }>;

export interface PrepareDirRequest {
  caller: EpCaller;
  requestKey: string;
  source: string;
  parent: unknown;
  args: unknown;
}

/** A refusal before any job starts, or the state of the request's job. A malformed request, a
 *  parent that does not resolve, and a request key reused for another request throw
 *  {@link EpEnvelopeError} instead. */
export type PrepareDirAnswer =
  | { state: "refused"; reason: PrepareDirReason; detail: string }
  | { state: "running"; jobId: string }
  | { state: "done"; jobId: string; path: string; reused: boolean }
  | { state: "failed"; jobId: string; reason: PrepareDirReason; cleanup: PrepareDirCleanup };

export interface PrepareDirJobsDeps {
  store: PrepareDirStore;
  instanceId: string;
  sources: Pick<FolderSourceCatalog, "find">;
  /** The `make-dir` parent resolution. */
  parents: Pick<SeatLaunch, "resolveSpawnCwd">;
  /** Overrides {@link PREPARE_DIR_JOB_LIMIT_MS}; only a test sets it. */
  limitMs?: number;
}

const badRequest = (message: string): never => {
  throw new EpEnvelopeError("bad-request", message, undefined, "not-executed");
};
const refused = (reason: PrepareDirReason, detail: string): PrepareDirAnswer => ({ state: "refused", reason, detail });
const log = (line: string) => console.error(`! prepare-dir ${line}`);

export class PrepareDirJobs {
  /** The job key that holds each target path while a request for it is in flight or its job runs. */
  readonly #live = new Map<string, { key: string; holders: number }>();
  readonly #limitMs: number;

  private constructor(private readonly deps: PrepareDirJobsDeps) {
    this.#limitMs = deps.limitMs ?? PREPARE_DIR_JOB_LIMIT_MS;
  }

  /** Fails every job this instance left running, then serves requests. */
  static async start(deps: PrepareDirJobsDeps): Promise<PrepareDirJobs> {
    const jobs = new PrepareDirJobs(deps);
    await jobs.#recover();
    return jobs;
  }

  /** Starts the request's job, or answers the job its key already names. */
  async submit(request: PrepareDirRequest): Promise<PrepareDirAnswer> {
    const callerKey = contractDigest([request.caller.owner, request.caller.actor, request.caller.uid]).slice(DIGEST_PREFIX.length);
    const requestKey = idToken(request.requestKey, "requestKey"), sourceName = idToken(request.source, "source");
    const args = argsOf(request.args);
    const { cwd: parent } = this.deps.parents.resolveSpawnCwd(request.parent);
    const argsDigest = canonicalArgsDigest(args);
    const existing = await this.deps.store.read(callerKey, requestKey);
    if (existing) return answerFor(existing.record, { source: sourceName, argsDigest, parent });
    let source: FolderSource | undefined;
    try {
      source = await this.deps.sources.find(sourceName);
    } catch (error) {
      return refused("unavailable", `folder source "${sourceName}" could not be loaded on this computer: ${rejectionText(error)}`);
    }
    if (!source) return refused("unavailable", `folder source "${sourceName}" is not installed on this computer`);
    const availability = await source.availability();
    if (!availability.available)
      return availability.reason === "tool-missing" ? refused("tool-missing", `${availability.tool} is not installed on this computer`) : refused("unavailable", availability.detail);
    const target = targetOf(source, checkArgs(source, args));
    if (target === undefined) return refused("path-not-allowed", `folder source "${sourceName}" named a target that is not one folder name`);
    const path = join(parent, target);
    if (await this.deps.store.isLeft(path) && await exists(path))
      return refused("path-not-allowed", `a failed job left ${JSON.stringify(path)} behind; remove it by hand`);
    const createdAt = Date.now();
    const record: RunningRecord = { v: 1, state: "running", jobId: `job_${randomBytes(12).toString("hex")}`, instanceId: this.deps.instanceId,
      callerKey, requestKey, source: sourceName, argsDigest, parent, target, preExisting: false, createdAt, deadlineAt: createdAt + this.#limitMs };
    return this.#admit(record, source, args);
  }

  /** Holds the target, records the job and runs it if this request's create won. */
  async #admit(draft: RunningRecord, source: FolderSource, args: FolderSourceArgs): Promise<PrepareDirAnswer> {
    const path = join(draft.parent, draft.target), key = `${draft.callerKey}.${draft.requestKey}`;
    const held = this.#live.get(path);
    if (held && held.key !== key) return refused("path-not-allowed", `another job is preparing ${JSON.stringify(path)}`);
    const hold = held ?? { key, holders: 0 };
    hold.holders++;
    this.#live.set(path, hold);
    const release = () => { if (--hold.holders === 0) this.#live.delete(path); };
    let job: Promise<PrepareDirJobRecord> | undefined;
    try {
      const record: RunningRecord = { ...draft, preExisting: await exists(path) };
      const revision = await this.deps.store.create(record);
      if (revision === null) {
        const stored = await this.deps.store.read(draft.callerKey, draft.requestKey);
        if (!stored) throw new EpEnvelopeError("unavailable", "the job record for this request key could not be read back; retry", undefined, "not-executed");
        return answerFor(stored.record, draft);
      }
      job = this.#run(record, revision, source, args).finally(release);
      const quick = await Promise.race([job, delay(ANSWER_WITHIN_MS, undefined, { ref: false })]);
      return answerOf(quick ?? record);
    } finally {
      if (!job) release();
    }
  }

  /** Runs the source to the end, whether or not anyone waits, and records how it ended. */
  async #run(record: RunningRecord, revision: number, source: FolderSource, args: FolderSourceArgs): Promise<PrepareDirJobRecord> {
    try {
      const outcome = await this.#prepare(record, source, args);
      const final: PrepareDirJobRecord = "reason" in outcome
        ? { ...record, state: "failed", reason: outcome.reason, cleanup: await this.#cleanup(record, source) }
        : { ...record, state: "done", path: outcome.path, reused: outcome.reused };
      if (final.state === "failed") log(`job ${record.jobId} from source "${record.source}" failed (${final.reason}); cleanup ${final.cleanup.outcome}`);
      if (await this.deps.store.update(final, revision) === null) log(`job ${record.jobId} record changed under it; its end was not recorded`);
      return final;
    } catch {
      log(`job ${record.jobId} ended without a record of its end; the next Manager start fails it`);
      return record;
    }
  }

  /** The source's run, bounded by the job's deadline, then the Manager's check of the path it returned. */
  async #prepare(record: RunningRecord, source: FolderSource, args: FolderSourceArgs): Promise<{ path: string; reused: boolean } | { reason: PrepareDirReason }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), record.deadlineAt - Date.now());
    timer.unref();
    try {
      const result = await source.prepare({ parent: record.parent, target: record.target, args, signal: controller.signal });
      if (controller.signal.aborted) return { reason: "timed-out" };
      return await isExactTarget(record, result?.path) ? { path: result.path, reused: result.reused === true } : { reason: "path-not-allowed" };
    } catch (error) {
      if (controller.signal.aborted) return { reason: "timed-out" };
      return { reason: error instanceof FolderSourceRefusal ? error.reason : "source-failed" };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Removes a folder the job created, through its source, and proves it gone. A folder that existed
   *  before the job is never touched. Whether the folder is still there decides the outcome, not
   *  whether `abandon` threw. */
  async #cleanup(record: PrepareDirJobRecord, source: FolderSource | undefined): Promise<PrepareDirCleanup> {
    if (record.preExisting) return { outcome: "not-needed" };
    const path = join(record.parent, record.target);
    if (source) await source.abandon({ path, signal: AbortSignal.timeout(this.#limitMs) }).catch(() => undefined);
    if (!await exists(path).catch(() => true)) return { outcome: "removed" };
    await this.deps.store.markLeft(path);
    return { outcome: "left", path };
  }

  /** A job still running when this instance stopped cannot go on, because its source stopped with
   *  the Manager. It fails as `source-failed` and is cleaned up by the usual rule. */
  async #recover(): Promise<void> {
    for (const { record, revision } of await this.deps.store.list()) {
      if (record.state !== "running") continue;
      const cleanup = await this.#cleanup(record, await this.deps.sources.find(record.source).catch(() => undefined));
      if (await this.deps.store.update({ ...record, state: "failed", reason: "source-failed", cleanup }, revision) === null)
        throw new Error(`the record of prepare-dir job ${record.jobId} changed during restart recovery`);
      log(`job ${record.jobId} from source "${record.source}" was running when the Manager restarted; failed (source-failed); cleanup ${cleanup.outcome}`);
    }
  }
}

function idToken(value: unknown, what: string): string {
  if (typeof value !== "string") return badRequest(`${what} is not a string`);
  try {
    return assertIdToken(value, what);
  } catch {
    return badRequest(`${what} is not a valid id token ([A-Za-z0-9_-]{1,64})`);
  }
}

function argsOf(raw: unknown): FolderSourceArgs {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.values(raw).some((value) => typeof value !== "string"))
    return badRequest("args is not an object of strings");
  return raw as FolderSourceArgs;
}

/** Refuses a name the source does not take and a missing required one. Never echoes a value, nor a
 *  name the source does not declare. */
function checkArgs(source: FolderSource, args: FolderSourceArgs): FolderSourceArgs {
  const declared = new Set(source.args.map((arg) => arg.name));
  if (Object.keys(args).some((name) => !declared.has(name))) badRequest(`folder source "${source.name}" got an argument it does not take`);
  const missing = source.args.find((arg) => arg.required && args[arg.name] === undefined);
  if (missing) badRequest(`folder source "${source.name}" needs the argument "${missing.name}"`);
  return args;
}

/** The source's one folder name, or `undefined` when it named something else. A throw means the
 *  arguments do not fit; its text is not passed on, in case it quotes them. */
function targetOf(source: FolderSource, args: FolderSourceArgs): string | undefined {
  let target: unknown;
  try {
    target = source.target(args);
  } catch {
    return badRequest(`the arguments do not fit folder source "${source.name}"`);
  }
  return typeof target === "string" && isFolderName(target) ? target : undefined;
}

/** The stored job's state, when the request matches the one that started it. */
function answerFor(record: PrepareDirJobRecord, request: { source: string; argsDigest: string; parent: string }): PrepareDirAnswer {
  if (record.source !== request.source || record.argsDigest !== request.argsDigest || record.parent !== request.parent)
    throw new EpEnvelopeError("failed-precondition", `request key "${record.requestKey}" was used for a different request; one request key never carries two requests`, undefined, "not-executed");
  return answerOf(record);
}

function answerOf(record: PrepareDirJobRecord): PrepareDirAnswer {
  if (record.state === "running") return { state: "running", jobId: record.jobId };
  if (record.state === "done") return { state: "done", jobId: record.jobId, path: record.path, reused: record.reused };
  return { state: "failed", jobId: record.jobId, reason: record.reason, cleanup: record.cleanup };
}

/** Whether `path` is exactly `parent/target` and resolves to itself, so no link leads out of the parent. */
async function isExactTarget(record: RunningRecord, path: unknown): Promise<boolean> {
  const expected = join(record.parent, record.target);
  if (path !== expected) return false;
  try {
    return await realpath(expected) === expected && (await lstat(expected)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
