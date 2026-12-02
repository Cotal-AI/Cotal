/**
 * The OpenCode connector's sleep-continuation seam: the per-lifecycle session-state file
 * and the exact-session continuation/reopen resolver, shared by BOTH plugin lines (`plugin.ts` for
 * 1.x, `plugin2.ts` for 2.x) so the two cannot drift on what "reopen the recorded session" means.
 *
 * The session-state file is the connector's half of the manager's supervised-restart proof
 * (`implementations/manager/src/session-recovery.ts` reads this exact shape): `{version: 1,
 * sessionId, status}` written at session ready, `status: "running"` while the seat holds the
 * session and `"quit"` once it has left it cleanly. A crash leaves `"running"`, which is what
 * crash recovery needs: the successor must prove the same id, and a wiped store yields a NEW id
 * that the manager's proof then refuses.
 *
 * OpenCode mints session ids itself (POST /session takes no client id on either line, measured
 * against 1.19.6 and 2.2.5 SDK types), so continuation is a GET-then-adopt: the recorded session
 * exists in the seat's isolated store because the seat created it there, and a store without it
 * cannot be re-pinned to the old id. `reopenSession` fails loud on a missing id
 * (never creates), and `continueSession` falls back to creating a fresh session ONLY because
 * every ready seat wrote its session before readiness: a continue that finds nothing is a seat
 * that never took a turn, whose fresh id the manager's session proof then holds to.
 */
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";

/** The shape the manager's `readSessionStatePath` parses (version 1 only). */
export interface SessionState {
  version: 1;
  sessionId: string;
  status: "running" | "quit";
}

/** Read `COTAL_OPENCODE_SESSION_STATE`; undefined when this launch carries none (no lifecycle uid). */
export function sessionStatePathFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = env.COTAL_OPENCODE_SESSION_STATE?.trim();
  return path || undefined;
}

/** Persist the session state atomically (0600, atomic rename). Throws on a failed write. */
export function persistSessionState(path: string | undefined, sessionId: string, status: SessionState["status"]): void {
  if (!path) return;
  mkSecretDir(dirname(path));
  writeSecretFileAtomic(path, `${JSON.stringify({ version: 1, sessionId, status } as SessionState)}\n`);
}

/** Mint the launch's per-lifecycle session-state path and prepare it:
 *  `<workspaceRoot>/.cotal/opencode-sessions/<name>-<lifecycleUid>.json`. Undefined when the
 *  launch carries no lifecycle uid (a standalone `cotal spawn` has no supervisor to prove anything
 *  to). A stale file from a previous run of this lifecycle is REMOVED here, before the child
 *  starts, so the new process is the only writer and a reader between builds never sees a dead
 *  seat's session as current. `validateOnly` writes nothing and keeps any existing file. Returns
 *  the path for the LaunchSpec; the caller sets the env carrier once it knows the launch runs. */
export function mintSessionStatePath(
  env: Record<string, string>,
  opts: { name: string; workspaceRoot?: string; lifecycleUid?: string; validateOnly?: boolean },
): string | undefined {
  const stateRoot = opts.workspaceRoot ? join(opts.workspaceRoot, ".cotal", "opencode-sessions") : undefined;
  const path = stateRoot && opts.lifecycleUid ? join(stateRoot, `${opts.name}-${opts.lifecycleUid}.json`) : undefined;
  if (!path) return undefined;
  if (opts.validateOnly) return path;
  mkSecretDir(stateRoot!);
  rmSync(path, { force: true });
  env.COTAL_OPENCODE_SESSION_STATE = path;
  return path;
}

/** A failed quit-persist must never break the exit path; it is logged and the stop goes on. */
export function logFailedPersist(log: (line: string) => void, e: unknown, at: string): void {
  log(`session state could not be persisted at ${at}: ${e instanceof Error ? e.message : String(e)}`);
}

/** The launch's continuation target, read once at boot from the env the connector set. */
export function continuationTargetFromEnv(env: NodeJS.ProcessEnv = process.env): { continueSession: string } | { reopenSession: string } | undefined {
  const cont = env.COTAL_OPENCODE_CONTINUE_SESSION?.trim();
  const reopen = env.COTAL_OPENCODE_REOPEN_SESSION?.trim();
  if (cont && reopen) throw new Error("opencode connector: COTAL_OPENCODE_CONTINUE_SESSION and COTAL_OPENCODE_REOPEN_SESSION are both set; one launch continues or reopens one session");
  if (cont) return { continueSession: cont };
  if (reopen) return { reopenSession: reopen };
  return undefined;
}

/** Validate an exact-session id the connector was asked to continue or reopen. Refuses an id a
 *  URL path segment cannot carry honestly: empty, or carrying control characters. */
export function assertSessionIdField(value: string | undefined, field: string): void {
  if (value === undefined) return;
  if (!value.trim()) throw new Error(`opencode connector: ${field} is empty — there is no session to continue`);
  if (/\p{C}/u.test(value)) throw new Error(`opencode connector: ${field} carries control characters, so it cannot name a session`);
}

/** The whole launch-side validation of a continued/reopened launch: one launch, one
 *  session, mutually exclusive with `resume` (a fork of a FOREIGN transcript is a different
 *  operation than continuing THIS seat's own session) and never carrying a boot prompt (the
 *  session already exists and its first turn ran, so re-submitting it would replay the kickoff).
 *  Refused here, before anything is provisioned, so a bad id or a hand-written launch answers
 *  with a sentence instead of a half-built seat. */
export function assertContinuationLaunch(opts: {
  continueSession?: string;
  reopenSession?: string;
  resume?: string;
  prompt?: string;
}): void {
  const kind = opts.continueSession ? "continueSession" : opts.reopenSession ? "reopenSession" : undefined;
  if (!kind) return;
  if (opts.continueSession && opts.reopenSession)
    throw new Error("opencode connector: continueSession and reopenSession are mutually exclusive — one launch continues or reopens one session");
  if (opts.resume)
    throw new Error(`opencode connector: ${kind} and resume are mutually exclusive — continuing this seat's own session is not forking a foreign transcript`);
  assertSessionIdField(opts.continueSession, "continueSession");
  assertSessionIdField(opts.reopenSession, "reopenSession");
  if (opts.prompt !== undefined)
    throw new Error(`opencode connector: a ${opts.continueSession ? "continued" : "reopened"} launch carries no initial prompt — the session already exists and its first turn ran`);
}

/** GET a session by id. Returns `undefined` on 404 (the session is gone). Throws on other failures. */
export async function lookupSession<T>(
  get: (path: string) => Promise<T>,
  sessionPath: (id: string) => string,
  id: string,
): Promise<T | undefined> {
  try {
    return await get(sessionPath(id));
  } catch (e) {
    if (e instanceof Error && "status" in e && (e as { status?: number }).status === 404) return undefined;
    throw e;
  }
}

/** Resolve the session this launch must run: the recorded one when the store still has it, or —
 *  `continueSession` only — a freshly created one when it does not (a seat that never took a turn,
 *  or a store wiped between runs). `reopenSession` never reaches the create call: a missing id is
 *  a refusal the caller reports loud, because a silently fresh session would hijack the exact
 *  continuation the manager asked for. */
export async function resolveContinuation<T>(
  target: { continueSession: string } | { reopenSession: string },
  lookup: (id: string) => Promise<T | undefined>,
  create: () => Promise<T>,
): Promise<T> {
  const id = "continueSession" in target ? target.continueSession : target.reopenSession;
  const found = await lookup(id);
  if (found !== undefined) return found;
  if ("reopenSession" in target) {
    throw new Error(`opencode connector: reopenSession ${JSON.stringify(id)} is not in this seat's OpenCode store — refusing rather than create a session under an id it never had`);
  }
  return create();
}

/** The 1.x plugin's whole session-resolution step: the plain launch creates its session; a
 *  continued/reopened launch resolves through {@link resolveContinuation} over the 1.x routes
 *  (`GET /session/:id`, `POST /session`). `reason` says which arm answered, for the adopt log. */
export async function resolve1xSession(
  api: <T>(path: string, init?: RequestInit, timeoutMs?: number) => Promise<T>,
  title: string,
): Promise<{ id?: string; reason?: "continued launch" }> {
  const target = continuationTargetFromEnv();
  if (!target) return api<{ id?: string }>("/session", {
    method: "POST",
    body: JSON.stringify({ title }),
  }, 10_000);
  const session = await resolveContinuation(
    target,
    (id) => lookupSession(api<{ id?: string }>, (sid) => `/session/${encodeURIComponent(sid)}`, id),
    () => api<{ id?: string }>("/session", {
      method: "POST",
      body: JSON.stringify({ title }),
    }, 10_000),
  );
  return { ...session, reason: "continued launch" };
}

/** The managed-session promise both plugin lines share: await the mesh, resolve the
 *  session (plain create or continuation), let the line adopt it, persist the state file, and
 *  write the `[cotal-session]` handshake line LAST — so the id the shim attaches to and the id
 *  the manager reads are one write. A failure is LOGGED, never thrown: the session that never
 *  readies is the launch failure, and this promise resolves to whatever the line adopted (or
 *  undefined) either way. */
export function resolveManagedSession<S>(opts: {
  meshReady: Promise<unknown>;
  aborted(): boolean;
  resolve(): Promise<S>;
  adopt(session: S): void;
  sessionReady(): string | undefined;
  statePath: string | undefined;
  log(line: string): void;
}): () => Promise<string | undefined> {
  return async () => {
    try {
      await opts.meshReady;
      if (opts.aborted()) return opts.sessionReady();
      const session = await opts.resolve();
      const id = (session as { id?: string }).id;
      if (id) {
        opts.adopt(session);
        persistSessionState(opts.statePath, id, "running");
        process.stderr.write(`[cotal-session] ${id}\n`);
      } else opts.log("session.create returned no id");
    } catch (e) {
      opts.log(`session.create failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return opts.sessionReady();
  };
}
