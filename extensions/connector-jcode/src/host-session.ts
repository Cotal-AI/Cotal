import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { JcodeClient } from "@1jehuang/jcode-sdk";
import { isJcodeSessionId, type JcodeSessionTarget } from "./managed-session.js";
import { chooseSessionToResume, type ResumeCandidate } from "./session-resume.js";
import type { JcodeFork } from "./session-fork.js";
import { JcodeConnectorError, JcodeSessionsEnumerationFailure, JcodeSessionsUnwritableFailure, writeJcodeDiagnostic } from "./startup-diagnostics.js";
import { boundStoredSessionCause, classifyStoredSessionPanic, inspectStoredSessions, isEmptyStoredSessionsDirectory, unwritableStoredSessions } from "./stored-sessions.js";

type Session = Awaited<ReturnType<JcodeClient["attachSession"]>>;
type Stored = ReturnType<typeof inspectStoredSessions>;

export function savedJcodeSession(sessions: string, sessionId: string): boolean {
  if (!isJcodeSessionId(sessionId)) return false;
  try {
    if (!lstatSync(sessions).isDirectory() || !lstatSync(join(sessions, `${sessionId}.json`)).isFile()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    return lstatSync(join(sessions, `${sessionId}.journal.jsonl`)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

async function attachExact(client: JcodeClient, target: JcodeSessionTarget, cwd: string, stored: Stored): Promise<Session> {
  const { mode, sessionId } = target;
  const refusal = (why: string, cause?: unknown) =>
    new JcodeConnectorError("session_refused", `cannot ${mode} Jcode session ${sessionId}: ${why}`, { cause });
  // Codex primes new threads during startup so a seat can resume before its first user turn.
  // Jcode has the mandatory orientation turn for that. If the target was never saved, refuse it.
  if (stored.kind === "empty-directory" || stored.kind === "absent") throw refusal("it is not stored in this seat's home");
  if (stored.kind !== "populated") throw refusal("this seat's stored sessions directory could not be verified");
  let matches: ResumeCandidate[];
  try {
    matches = (await client.listSessions({ includeArchived: true })).filter((candidate) => candidate.session_id === sessionId);
  } catch (error) {
    throw refusal("the private Harness could not list stored sessions", error);
  }
  if (matches.length === 0) throw refusal("it is not stored in this seat's home");
  if (matches.length !== 1) throw refusal("the private Harness reported conflicting session records");
  const candidate = matches[0]!;
  if (candidate.archived === true || candidate.status === "archived") throw refusal("it is archived");
  if (candidate.working_dir !== cwd) throw refusal("it does not belong to this seat's working directory");
  let saved: boolean;
  try {
    saved = savedJcodeSession(stored.path, sessionId);
  } catch (error) {
    throw refusal("the seat's transcript could not be verified", error);
  }
  if (!saved) throw refusal("there is no regular transcript in this seat's home");
  checkWritable(stored);
  let session: Session;
  try {
    session = await client.attachSession(sessionId);
  } catch (error) {
    throw refusal("the private Harness refused to attach it", error);
  }
  if (session.session_id !== sessionId) throw refusal("the private Harness attached a different session");
  const attached: ResumeCandidate = session;
  if (attached.archived === true || attached.status === "archived") throw refusal("it is archived");
  if (session.working_dir !== undefined && session.working_dir !== cwd)
    throw refusal("the attached session does not belong to this seat's working directory");
  writeJcodeDiagnostic(`[cotal-jcode] ${mode === "reopen" ? "reopened" : "continued"} session ${sessionId}\n`);
  return session;
}

function checkWritable(stored: Stored): void {
  const fault = unwritableStoredSessions(stored);
  if (fault) throw new JcodeSessionsUnwritableFailure(fault.path, fault.code);
}

interface OpenSessionOpts {
  client: JcodeClient;
  home: string;
  cwd: string;
  target: JcodeSessionTarget | undefined;
  fork: JcodeFork | undefined;
  resumeSource: string | undefined;
  once: boolean;
  bridgeStderr(): string;
  replaceClient(): Promise<JcodeClient>;
}

export async function openJcodeSession(opts: OpenSessionOpts): Promise<{ session: Session; resumed: boolean }> {
  const { home, cwd, target, fork, resumeSource, once, bridgeStderr, replaceClient } = opts;
  const stored = inspectStoredSessions(home);
  let { client } = opts;
  if (target) return { session: await attachExact(client, target, cwd, stored), resumed: true };

  let prior: ResumeCandidate | undefined;
  let listingFailed = false;
  if (fork) {
    prior = { session_id: fork.forkId };
  } else if (once) {
    writeJcodeDiagnostic(`[cotal-jcode] a once seat starts a fresh session, never an earlier seat's\n`);
  } else if (isEmptyStoredSessionsDirectory(stored)) {
    writeJcodeDiagnostic(`[cotal-jcode] stored sessions directory is empty (${stored.path}); starting fresh without listing\n`);
  } else {
    if (stored.kind === "unreadable")
      writeJcodeDiagnostic(`[cotal-jcode] stored sessions directory could not be read (${stored.path}: ${stored.code}); asking the harness anyway\n`);
    try {
      prior = chooseSessionToResume(await client.listSessions(), cwd);
    } catch (error) {
      listingFailed = true;
      const panic = classifyStoredSessionPanic(bridgeStderr()) ?? classifyStoredSessionPanic(String((error as Error).message ?? ""));
      const cause = boundStoredSessionCause(panic ?? (error as Error).message);
      writeJcodeDiagnostic(`[cotal-jcode] could not list prior sessions at ${stored.path}: ${cause}; starting fresh on a new harness\n`);
      client = await replaceClient();
    }
  }

  checkWritable(stored);
  try {
    if (!prior) {
      const session = await client.createSession(cwd);
      writeJcodeDiagnostic(`[cotal-jcode] started a fresh session (no resumable prior session in this home)\n`);
      return { session, resumed: false };
    }
    const session = await client.attachSession(prior.session_id);
    writeJcodeDiagnostic(fork
      ? `[cotal-jcode] ${fork.created ? "forked" : "continued its fork of"} session ${resumeSource}${fork.title ? ` ${JSON.stringify(fork.title)}` : ""} (transcript sha256:${fork.transcriptSha256}) as ${prior.session_id}\n`
      : `[cotal-jcode] resumed session ${prior.session_id} (${prior.transcript_bytes} bytes of transcript)\n`);
    // A fork carries its source's history but may have failed before it received the seat's briefing.
    return { session, resumed: fork ? fork.briefed : true };
  } catch (error) {
    if (!listingFailed) throw error;
    const stderr = bridgeStderr();
    const panic = classifyStoredSessionPanic(stderr) ?? classifyStoredSessionPanic(String((error as Error).message ?? ""));
    throw new JcodeSessionsEnumerationFailure(stored.path, boundStoredSessionCause(panic ?? `${(error as Error).message ?? ""}\n${stderr}`));
  }
}
