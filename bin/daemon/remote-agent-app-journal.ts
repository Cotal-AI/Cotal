/** The computer's record of the app changes, sign-ins and sign-outs that Cotal Cloud asked for. A row is written before anything is changed, so asking again
 *  never starts a change twice, and a change whose end nobody saw keeps the next one of the same app out until its work has ended. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, renameSync } from "node:fs";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CommandFailure } from "@cotal-ai/workspace";
import { appAccountResult, type AppAccountRefusal, type AppAccountResult, type AppAccountStart, type AppAccountView, type AppUse } from "./remote-agent-app-account-contract.js";
import { APP_CONFIRMATION_MS, APP_OPERATION_RETENTION_MS, appOperationIsFresh, appOperationTime, appResult, type AppManagementRefusal, type AppManagementStart, type AppManagementUnknown, type AppManagementView, type AppResult } from "./remote-agent-app-contract.js";
import { ownWork, workEnded, type AppChangeWork } from "./remote-agent-app-work.js";

/** Who asked, as the Manager that serves the space here read it from the broker. */
export interface AppOperationCaller {
  readonly space: string;
  readonly instance: string;
  readonly owner: string;
  readonly actor: string;
  readonly lifecycle: string;
}
/** The one caller and the one computer that an id counts for. The service names its own computer. */
export interface AppOperationBinding extends AppOperationCaller { readonly computer: string }

/** A change of the app itself, or of its sign-in. Each is a right of its own, so an id of one kind says nothing to the other. */
export type AppOperationKind = "manage" | "account";
export type AppOperationStart = AppManagementStart | AppAccountStart;
export const isAccountStart = (start: AppOperationStart): start is AppAccountStart => !("precondition" in start);
export type AppRefusal = AppManagementRefusal | AppAccountRefusal;
export type AppOperationEnd =
  | { readonly phase: "succeeded"; readonly app: AppResult }
  | ({ readonly phase: "succeeded" } & AppAccountResult)
  | { readonly phase: "refused"; readonly reason: AppRefusal }
  | { readonly phase: "unknown"; readonly reason: AppManagementUnknown };

/** What a sign-out would end: these runs, and the account or the key where the app says which it is. */
export interface SignOutCopy { readonly runs: readonly { readonly space: string; readonly lifecycleUid: string }[]; readonly use?: AppUse }
/** Nothing for a question that another version of Cotal kept in a form of its own. */
function signOutCopy(copy: string): SignOutCopy | undefined {
  const kept = JSON.parse(copy) as Partial<SignOutCopy>;
  return Array.isArray(kept.runs) ? kept as SignOutCopy : undefined;
}

export const APP_OPERATION_JOURNAL = "remote-agent-apps.db";
const bindingKey = ({ space, computer, instance, owner, actor, lifecycle }: AppOperationBinding) => JSON.stringify([space, computer, instance, owner, actor, lifecycle]);
const fingerprint = (start: AppOperationStart) => createHash("sha256").update(JSON.stringify([start.name, start.action, "precondition" in start ? start.precondition : null])).digest("hex");
export const oneTime = (): string => randomBytes(16).toString("base64url");

/** `preparing` has changed nothing yet, `waiting` needs its owner's yes, `dispatched` may be changing the app. The others are its end. */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY CHECK(id = 1), expired_before INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS operations (
    binding TEXT NOT NULL, operation_id TEXT NOT NULL, issued_at INTEGER NOT NULL, fingerprint TEXT NOT NULL, request TEXT NOT NULL, app TEXT NOT NULL,
    phase TEXT NOT NULL CHECK(phase IN ('preparing', 'waiting', 'dispatched', 'succeeded', 'refused', 'unknown')),
    reason TEXT, result TEXT, copy TEXT, confirmation TEXT, confirm_until INTEGER,
    boot TEXT, worker_pid INTEGER NOT NULL, worker_birth TEXT,
    child TEXT NOT NULL DEFAULT 'none' CHECK(child IN ('none', 'starting', 'running')), child_pid INTEGER, child_birth TEXT,
    settled_at INTEGER,
    PRIMARY KEY (binding, operation_id)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_dispatch ON operations(app) WHERE phase = 'dispatched';
`;

interface Row {
  readonly binding: string; readonly operation_id: string; readonly fingerprint: string; readonly request: string; readonly app: string; readonly phase: string;
  readonly reason: string | null; readonly result: string | null; readonly copy: string | null; readonly confirmation: string | null; readonly confirm_until: number | null;
  readonly boot: string | null; readonly worker_pid: number; readonly worker_birth: string | null;
  readonly child: AppChangeWork["child"]; readonly child_pid: number | null; readonly child_birth: string | null;
}
const workOf = (row: Row): AppChangeWork => ({ boot: row.boot, workerPid: row.worker_pid, workerBirth: row.worker_birth, child: row.child, childPid: row.child_pid, childBirth: row.child_birth });

/** The operations this process works on right now. */
const live = new Set<string>();
const liveKey = (file: string, binding: string, operationId: string) => JSON.stringify([file, binding, operationId]);
/** This process has finished its work on it. A row that is still open is then ended by the next look at the record. */
export const appOperationDone = (file: string, binding: AppOperationBinding, operationId: string): void => { live.delete(liveKey(file, bindingKey(binding), operationId)); };

export const appOperationJournalExists = (file: string): boolean => lstatSync(file, { throwIfNoEntry: false }) !== undefined;

/** The record is there and can't be used. After a restart of the computer nothing from before can still run, so it is set aside then. */
export class UnreadableAppJournal extends CommandFailure {
  constructor(file: string, options?: ErrorOptions) {
    super("refused", "DEPENDENCY_UNAVAILABLE", "Cotal can't read its own record of the agent app changes that Cotal Cloud asked for, so it can't tell whether one is still running. Restart this computer, then try again.", { target: { path: file }, ...options });
  }
}

const SQLITE_CORRUPT = 11, SQLITE_NOTADB = 26;
const damaged = (error: unknown): boolean => [SQLITE_CORRUPT, SQLITE_NOTADB].includes((error as { errcode?: number }).errcode ?? 0);

function create(file: string): void {
  try { closeSync(openSync(file, "wx", 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  // The new name itself has to survive before the service relies on it.
  if (process.platform === "win32") return;
  const directory = openSync(dirname(file), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

/** Open the record, and make it if it isn't there. `lost` says that this computer had one: then every id made before now may name a change
 *  that ran, and none of them starts one again. */
export async function withAppOperationJournal<T>(file: string, lost: () => boolean, run: (journal: AppOperationJournal) => T | Promise<T>): Promise<T> {
  let had = lost;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  const open = async (): Promise<DatabaseSync> => {
    const now = lstatSync(file);
    if (!now.isFile() || (process.getuid && (now.uid !== process.getuid() || (now.mode & 0o077) !== 0))) throw new UnreadableAppJournal(file);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file);
    try {
      // SQLite's VFS syncs with FlushFileBuffers on Windows and requests F_FULLFSYNC on macOS.
      db.exec("PRAGMA busy_timeout=1000; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON");
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" || db.prepare("PRAGMA synchronous").get()?.synchronous !== 3)
        throw new Error("Application journal durability unavailable");
      new AppOperationJournal(db, file).begin(had);
      return db;
    } catch (error) {
      db.close();
      throw damaged(error) ? new UnreadableAppJournal(file, { cause: error }) : error;
    }
  };
  if (!stat) create(file);
  let db: DatabaseSync;
  try { db = await open(); }
  catch (error) {
    if (!(error instanceof UnreadableAppJournal) || !stat || stat.mtimeMs >= Date.now() - uptime() * 1000) throw error;
    renameSync(file, `${file}.unreadable`);
    had = () => true;
    create(file);
    db = await open();
  }
  try { return await run(new AppOperationJournal(db, file)); } finally { db.close(); }
}

export class AppOperationJournal {
  constructor(private readonly db: DatabaseSync, private readonly file: string) {}

  private write<T>(mutate: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = mutate();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* SQLite can roll back a failed commit itself. */ }
      throw error;
    }
  }

  begin(lost: () => boolean): void {
    if (this.db.prepare("SELECT name FROM sqlite_master WHERE name = 'journal'").get() && this.db.prepare("SELECT id FROM journal").get()) return;
    this.write(() => {
      this.db.exec(SCHEMA);
      this.db.prepare("INSERT OR IGNORE INTO journal VALUES (1, ?)").run(lost() ? Date.now() : 0);
    });
  }

  private find(binding: string, operationId: string): Row | undefined {
    return this.db.prepare("SELECT * FROM operations WHERE binding = ? AND operation_id = ?").get(binding, operationId) as Row | undefined;
  }

  private mine(row: Pick<Row, "binding" | "operation_id">): boolean { return live.has(liveKey(this.file, row.binding, row.operation_id)); }

  /** End every row whose work has ended without saying how. Nothing was changed before `dispatched`. */
  settleEnded(now: number, app?: string): void {
    const open = (this.db.prepare("SELECT * FROM operations WHERE phase IN ('preparing', 'dispatched')").all() as unknown as Row[]).filter(row => app === undefined || row.app === app);
    for (const row of open) {
      if (!workEnded(workOf(row), this.mine(row))) continue;
      this.db.prepare("UPDATE operations SET phase = ?, reason = ?, settled_at = ? WHERE binding = ? AND operation_id = ? AND phase = ?")
        .run(...(row.phase === "dispatched" ? ["unknown", "unconfirmed"] as const : ["refused", "interrupted"] as const), now, row.binding, row.operation_id, row.phase);
    }
  }

  /** The sign-ins that were open when this record was last written, except the ones of this process. */
  leftSignIns(): AppChangeWork[] {
    return (this.db.prepare("SELECT * FROM operations WHERE phase = 'dispatched'").all() as unknown as Row[])
      .filter(row => !this.mine(row) && (JSON.parse(row.request) as AppOperationStart).action === "sign-in").map(workOf);
  }

  /** Whether an earlier change of this app may still be changing it. */
  dispatched(app: string): boolean {
    return this.db.prepare("SELECT 1 FROM operations WHERE app = ? AND phase = 'dispatched'").get(app) !== undefined;
  }

  expire(now: number): void {
    const cutoff = now - APP_OPERATION_RETENTION_MS;
    this.write(() => {
      this.db.prepare("UPDATE journal SET expired_before = max(expired_before, ?) WHERE id = 1").run(cutoff);
      this.db.prepare("UPDATE operations SET phase = 'refused', reason = 'confirmation-expired', settled_at = ? WHERE phase = 'waiting' AND confirm_until <= ?").run(now, now);
      this.db.prepare("DELETE FROM operations WHERE settled_at <= ? AND issued_at <= ?").run(cutoff, cutoff);
    });
  }

  /** The row of one caller's operation, for a request of the same kind. */
  private ofKind(kind: AppOperationKind, binding: AppOperationBinding, operationId: string): Row | undefined {
    const row = this.find(bindingKey(binding), operationId);
    return row && isAccountStart(JSON.parse(row.request) as AppOperationStart) === (kind === "account") ? row : undefined;
  }

  view(kind: AppOperationKind, binding: AppOperationBinding, operationId: string): AppManagementView | AppAccountView {
    const row = this.ofKind(kind, binding, operationId);
    switch (row?.phase) {
      case "preparing": case "dispatched": return { operationId, phase: "pending" };
      case "waiting": {
        const question = { operationId, phase: "needs-user", reason: "confirmation-required", confirmation: row.confirmation! } as const;
        if (kind === "manage") return question;
        const copy = signOutCopy(row.copy!);
        if (!copy) return { operationId, phase: "refused", reason: "confirmation-expired" };
        return { ...question, agents: copy.runs.length, ...(copy.use ? { use: copy.use } : {}) };
      }
      case "refused": return { operationId, phase: "refused", reason: row.reason as AppManagementRefusal };
      case "succeeded": {
        const result = JSON.parse(row.result!) as unknown, app = kind === "manage" ? appResult(result) : undefined, account = kind === "account" ? appAccountResult(result) : undefined;
        if (app) return { operationId, phase: "succeeded", app };
        if (account) return "gaps" in account ? { operationId, phase: "incomplete", reasons: account.gaps } : { operationId, phase: "succeeded", result: account.account };
      }
    }
    return { operationId, phase: "unknown", reason: row?.phase === "unknown" ? row.reason as AppManagementUnknown : "unconfirmed" };
  }

  /** Keep a new operation, before anything is looked at. An id that is there already starts nothing. */
  accept(binding: AppOperationBinding, request: AppOperationStart, allowed: boolean, now: number): "accepted" | "retained" | "conflict" | "stale-id" | "switched-off" {
    const key = bindingKey(binding), issued = appOperationTime(request.operationId);
    const verdict = this.write(() => {
      const current = this.find(key, request.operationId);
      if (current) return current.fingerprint === fingerprint(request) ? "retained" : "conflict";
      if (!allowed) return "switched-off";
      const cutoff = Number(this.db.prepare("SELECT expired_before FROM journal WHERE id = 1").get()!.expired_before);
      if (issued === undefined || issued <= cutoff || !appOperationIsFresh(issued, now)) return "stale-id";
      const { boot, workerPid, workerBirth } = ownWork();
      this.db.prepare("INSERT INTO operations (binding, operation_id, issued_at, fingerprint, request, app, phase, boot, worker_pid, worker_birth) VALUES (?, ?, ?, ?, ?, ?, 'preparing', ?, ?, ?)")
        .run(key, request.operationId, issued, fingerprint(request), JSON.stringify(request), request.name, boot, workerPid, workerBirth);
      return "accepted";
    });
    if (verdict === "accepted") live.add(liveKey(this.file, key, request.operationId));
    return verdict;
  }

  /** The change needs its owner's yes for exactly this copy, or a sign-out for exactly these agents. */
  wait(binding: AppOperationBinding, operationId: string, copy: string, now: number): void {
    this.change(binding, operationId, "preparing", "phase = 'waiting', copy = ?, confirmation = ?, confirm_until = ?", [copy, oneTime(), now + APP_CONFIRMATION_MS]);
    appOperationDone(this.file, binding, operationId);
  }

  /** Any answer uses the confirmation up. The same answer sent again finds the operation as it stands. */
  confirm(kind: AppOperationKind, binding: AppOperationBinding, operationId: string, confirmation: string, now: number): { readonly request: AppOperationStart; readonly copy: string } | undefined {
    const key = bindingKey(binding);
    const confirmed = this.write(() => {
      const row = this.ofKind(kind, binding, operationId);
      if (row?.phase !== "waiting") return undefined;
      const given = Buffer.from(confirmation), made = Buffer.from(row.confirmation!);
      if (given.length !== made.length || !timingSafeEqual(given, made)) {
        this.settle(binding, operationId, { phase: "refused", reason: "confirmation-invalid" }, now);
        return undefined;
      }
      if (kind === "account" && !signOutCopy(row.copy!)) {
        this.settle(binding, operationId, { phase: "refused", reason: "confirmation-expired" }, now);
        return undefined;
      }
      const { boot, workerPid, workerBirth } = ownWork();
      this.change(binding, operationId, "waiting", "phase = 'preparing', boot = ?, worker_pid = ?, worker_birth = ?", [boot, workerPid, workerBirth]);
      return { request: JSON.parse(row.request) as AppOperationStart, copy: row.copy! };
    });
    if (confirmed) live.add(liveKey(this.file, key, operationId));
    return confirmed;
  }

  /** The owner takes a question back. */
  withdraw(kind: AppOperationKind, binding: AppOperationBinding, operationId: string, now: number): void {
    if (this.ofKind(kind, binding, operationId)?.phase === "waiting") this.settle(binding, operationId, { phase: "refused", reason: "cancelled" }, now);
  }

  /** From here on the change may have begun. */
  dispatch(binding: AppOperationBinding, operationId: string): void { this.change(binding, operationId, "preparing", "phase = 'dispatched'", []); }

  childStarting(binding: AppOperationBinding, operationId: string): void {
    this.change(binding, operationId, "dispatched", "child = 'starting', child_pid = NULL, child_birth = NULL", []);
  }

  childStarted(binding: AppOperationBinding, operationId: string, pid: number, birth: string | undefined): void {
    this.change(binding, operationId, "dispatched", "child = 'running', child_pid = ?, child_birth = ?", [pid, birth ?? null]);
  }

  settle(binding: AppOperationBinding, operationId: string, end: AppOperationEnd, now: number): void {
    const { phase, ...said } = end, reason = "reason" in said ? said.reason : null;
    this.db.prepare("UPDATE operations SET phase = ?, reason = ?, result = ?, settled_at = ? WHERE binding = ? AND operation_id = ? AND settled_at IS NULL")
      .run(phase, reason, reason === null ? JSON.stringify("app" in said ? said.app : said) : null, now, bindingKey(binding), operationId);
  }

  private change(binding: AppOperationBinding, operationId: string, from: string, set: string, values: readonly (string | number | null)[]): void {
    const { changes } = this.db.prepare(`UPDATE operations SET ${set} WHERE binding = ? AND operation_id = ? AND phase = ?`).run(...values, bindingKey(binding), operationId, from);
    if (changes !== 1) throw new Error("The application operation moved on");
  }
}

export const appOperationJournalFile = (state: string): string => join(state, APP_OPERATION_JOURNAL);
/** One caller's operation, as a key for this process. */
export const appOperationKey = (binding: AppOperationBinding, operationId: string): string => JSON.stringify([bindingKey(binding), operationId]);
