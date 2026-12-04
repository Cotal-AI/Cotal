/**
 * The endpoint's durable record of every run start it may still be responsible for, so a restart
 * keeps what the last process held. An entry is written, marked pending, before Browser Use is asked
 * to start a run, and is removed only once Browser Use refuses that start or confirms every run of
 * its session ended and its browsers stopped. On restart a settled entry's session is torn down. An
 * entry still pending (its start's answer never arrived) holds a session slot and its domain policy
 * until an operator positively confirms in Browser Use that its runs ended and its browsers stopped,
 * or that the start was never accepted, and restarts serve with
 * `--release-start <id>`.
 *
 * `openCustody` is the file store `serve` uses: one writer per endpoint per space, the record in the
 * space's protected state folder behind an advisory lock, which `serve` holds for its whole life. The
 * lock coordinates only holders of this local record, never a server elsewhere that uses the same
 * Browser Use key. An embedder may give each pool its own store instead, such as rows in its
 * database, provided a save is durable once it settles.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, contractDigest, mkSecretDir, writeSecretFileAtomic, type HeldLock } from "@cotal-ai/core";
import { CommandFailure, protectedLocalDirectory } from "@cotal-ai/workspace";
import { browserUseId, type PolicyId, type RunId, type SessionId } from "./api.js";
import type { Caller } from "./sessions.js";

export interface CustodyEntry {
  /** Names the start for the operator. */
  readonly id: string;
  readonly askedAt: string;
  /** The caller that asked for the start. */
  readonly caller: Caller;
  /** The embedder's name for the key that started it, when the pool was given one. */
  readonly keyRef?: string;
  readonly policyId: PolicyId | null;
  /** Set once Browser Use answered the first start; null while that answer is unknown. */
  readonly sessionId: SessionId | null;
  /** The session's latest answered run. A run listing that does not show it is not proof of anything. */
  readonly runId: RunId | null;
  /** A start for this entry was sent and no definite answer is recorded for it. */
  readonly pending: boolean;
}

/** The durable record behind one pool. `entries` is the record as it stood when the store opened.
 *  `save` replaces the whole record; the pool waits for it to settle before it asks Browser Use to
 *  start anything or answers a caller, and never runs two saves at once. */
export interface CustodyStore {
  readonly entries: readonly CustodyEntry[];
  save(entries: readonly CustodyEntry[]): void | Promise<void>;
}

export interface HeldCustody extends CustodyStore {
  save(entries: readonly CustodyEntry[]): void;
  release(): void;
}

const parseEntry = (value: unknown): CustodyEntry => {
  const e = value as Record<string, unknown> | null;
  const caller = e?.caller as Record<string, unknown> | null | undefined;
  if (!e || typeof e.id !== "string" || typeof e.askedAt !== "string" || Number.isNaN(Date.parse(e.askedAt)) || typeof e.pending !== "boolean"
    || typeof caller?.owner !== "string" || typeof caller.actor !== "string" || (e.keyRef !== undefined && typeof e.keyRef !== "string")) throw new Error("an entry is malformed");
  return {
    id: e.id, askedAt: e.askedAt, caller: { owner: caller.owner, actor: caller.actor },
    ...(e.keyRef !== undefined ? { keyRef: e.keyRef as string } : {}),
    policyId: e.policyId === null ? null : browserUseId<PolicyId>(e.policyId, "a policy id"),
    sessionId: e.sessionId === null ? null : browserUseId<SessionId>(e.sessionId, "a session id"),
    runId: e.runId === null ? null : browserUseId<RunId>(e.runId, "a run id"),
    pending: e.pending,
  };
};

/** Take the endpoint's custody lock in `dir` and read its record. Refuses while another process
 *  holds it, and refuses an unreadable record rather than starting without it. */
export function openCustody(dir: string, endpoint: string): HeldCustody {
  mkSecretDir(dir);
  protectedLocalDirectory(dir, "the Browser Use custody folder");
  const name = `browser-use-${contractDigest({ endpoint }).slice("sha256:".length)}.custody`;
  let lock: HeldLock;
  try { lock = acquireLock(join(dir, `${name}.lock`), { label: `the Browser Use custody of ${endpoint}`, waitMs: 0 }); }
  catch (e) { throw new CommandFailure("refused", "CONFLICT", `another process holds the Browser Use custody of ${endpoint} in this space: ${(e as Error).message}`); }
  const path = join(dir, `${name}.json`);
  let entries: CustodyEntry[] = [];
  try {
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, "utf8")) as { recordVersion?: unknown; entries?: unknown };
      if (raw.recordVersion !== 1 || !Array.isArray(raw.entries)) throw new Error("it is not a version 1 record");
      entries = raw.entries.map(parseEntry);
    }
  } catch (e) {
    lock.release();
    throw new CommandFailure("refused", "SCHEMA_INVALID", `the Browser Use custody record ${path} could not be read (${(e as Error).message}); it was left as it is and nothing was served`, { target: { path } });
  }
  return {
    get entries() { return entries; },
    save(next) { writeSecretFileAtomic(path, JSON.stringify({ recordVersion: 1, entries: next })); entries = [...next]; },
    release: () => lock.release(),
  };
}
