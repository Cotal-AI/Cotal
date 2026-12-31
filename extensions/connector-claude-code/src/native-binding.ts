/** Personal lifecycle capture uses ordinary command hooks. The native security guard intentionally
 * keeps classic.* out of user modules; it still permits these unchanged command-hook events. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { CONTROL_PROTOCOL_VERSION } from "@cotal-ai/core/control-exchange";
import { mkSecretDir, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core/secret-fs";
import { callFacts } from "./permission-wire.js";
import { nativeSocketPath, WAKE_ID, wakeSockets } from "./wake-feed.js";

/** The file this session's prompt control material is named by, beside its lifecycle record. */
const PROMPT_MATERIAL = "prompts.json";
/** A control key as the exchange spells one: 32 random bytes, base64url without padding. */
const CONTROL_KEY = /^[A-Za-z0-9_-]{43}$/;

/** This user's folder of personal session state. Naming a path in it makes nothing. */
function statePath(session: string, kind: string): string {
  if (!WAKE_ID.test(session)) throw new Error("invalid native session identity");
  return join(tmpdir(), `cotal-claude-native-${process.getuid?.() ?? "local"}`, `${session}.${kind}`);
}

function stateFile(session: string, kind = "json"): string {
  const path = statePath(session, kind);
  const root = dirname(path);
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (st && (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())))
    throw new Error("native session state is not this user's private directory");
  mkSecretDir(root);
  return path;
}

function readRecord(file: string): Record<string, unknown> | undefined {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (!st.isFile() || st.size > 16_384 || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)))
    throw new Error("native session state is not an owner-private bounded regular file");
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid native session state");
  return value as Record<string, unknown>;
}

function transcriptMatches(session: string, path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path) && basename(path) === `${session}.jsonl`;
}

export function readPersonalBinding(session: string): Record<string, unknown> {
  const event = readRecord(stateFile(session));
  if (!event || event.session_id !== session || !transcriptMatches(session, event.transcript_path))
    throw new Error("no native command-hook transcript binding for this session");
  return event;
}

/**
 * Where one linked conversation's hook holds a tool permission, and the key both ends of that
 * exchange prove they hold. The host writes it while the session's connection serves a prompt desk,
 * and drops it when the connection closes or the session ends. A record is bound to the exact
 * session and transcript it was written for, so a file an earlier session left matches nothing.
 */
export interface PromptMaterial {
  session: string;
  transcript: string;
  socket: string;
  key: string;
  version: number;
}

/** Write `material` for its session, replacing whatever a host that did not close left behind. The
 *  key file is created exclusively at mode 0600 inside the folder above, which only this user may
 *  enter, and a name that is a symlink or another user's file is refused rather than written through. */
export function writePromptMaterial(material: PromptMaterial): void {
  const file = stateFile(material.session, PROMPT_MATERIAL);
  rmSync(file, { force: true });
  writeSecretFileCreateOnly(file, JSON.stringify(material));
}

/** Drop a session's prompt control material. A key no file carries matches nothing. It names the
 *  path without making the folder, so a close never has to create what it is clearing. */
export function removePromptMaterial(session: string): void {
  rmSync(statePath(session, PROMPT_MATERIAL), { force: true });
}

/** This session's prompt control material, checked against the event about to be relayed on it.
 *  Throws when the session has no command-hook binding, when it has no material, and when either
 *  names another session or another transcript. */
export function readPromptMaterial(session: string, transcript: string): PromptMaterial {
  const binding = readPersonalBinding(session);
  if (binding.transcript_path !== transcript) throw new Error("the native binding names another transcript");
  const record = readRecord(stateFile(session, PROMPT_MATERIAL));
  if (!record) throw new Error("no prompt control material for this session");
  const { socket, key, version } = record as Partial<PromptMaterial>;
  if (record.session !== session || record.transcript !== transcript || typeof socket !== "string" || !isAbsolute(socket) ||
      typeof key !== "string" || !CONTROL_KEY.test(key) || typeof version !== "number" || version !== CONTROL_PROTOCOL_VERSION)
    throw new Error("the prompt control material does not name this session");
  return { session, transcript, socket, key, version };
}

async function forward(event: Record<string, unknown>, hostPid: number): Promise<void> {
  const paths = wakeSockets(hostPid);
  if (!paths.length) throw new Error("no local native lifecycle server");
  await Promise.all(paths.map((path) => new Promise<void>((resolve, reject) => {
    const socket = createConnection(nativeSocketPath(path));
    let reply = "";
    socket.setEncoding("utf8");
    socket.setTimeout(2_000, () => socket.destroy(new Error("native lifecycle relay timed out")));
    socket.on("connect", () => socket.write(`${JSON.stringify({ op: "native", event })}\n`));
    socket.on("data", (data: string) => { reply += data; if (reply.length > 128) socket.destroy(); });
    socket.on("error", reject);
    socket.on("close", () => {
      try { if (JSON.parse(reply).ok === true) resolve(); else reject(new Error("native lifecycle binding refused")); }
      catch { reject(new Error("native lifecycle binding was not confirmed")); }
    });
  })));
}

/** The native module supplies its host pid. Keep it separate so simultaneous command hooks cannot
 * overwrite the route while saving newer metadata. No identity is inferred from a lone server. */
export async function bindPersonalSession(event: Record<string, unknown>, hostPid: number): Promise<void> {
  const session = event.session_id;
  if (typeof session !== "string" || !Number.isInteger(hostPid) || hostPid <= 0)
    throw new Error("invalid native lifecycle binding");
  const previous = readPersonalBinding(session);
  if (previous.transcript_path !== event.transcript_path)
    throw new Error("native lifecycle binding does not match the command hook");
  writeSecretFileAtomic(`${stateFile(session)}.host`, JSON.stringify({ hostPid }));
  await forward(event, hostPid);
}

/** What a turn's end tells the host about its final answer: the prompt's id and a SHA-256 of the
 *  trimmed answer. The host reads the transcript and uses them to tell when that answer is in it.
 *  The answer does not cross, and neither value is kept in the state file. */
function turnEnd(event: Record<string, unknown>): Record<string, string> {
  if (event.hook_event_name !== "Stop" || typeof event.prompt_id !== "string" || !WAKE_ID.test(event.prompt_id)) return {};
  const said = typeof event.last_assistant_message === "string" ? event.last_assistant_message.trim() : "";
  if (!said) return {};
  return { prompt_id: event.prompt_id, last_assistant_sha256: createHash("sha256").update(said).digest("hex") };
}

/** Only bounded metadata crosses this pipe. Prompts, arguments, results and error details do not. A tool
 *  call crosses as its id and the digest of its name and input, which its permission is matched by. */
export async function observePersonalHook(value: unknown): Promise<void> {
  if (!value || typeof value !== "object") return;
  const event = value as Record<string, unknown>;
  if (event.agent_id !== undefined || typeof event.session_id !== "string" || !WAKE_ID.test(event.session_id) ||
      !transcriptMatches(event.session_id, event.transcript_path) || typeof event.hook_event_name !== "string") return;
  if (!["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolBatch", "Notification", "Stop", "StopFailure", "SessionEnd"].includes(event.hook_event_name)) return;
  const file = stateFile(event.session_id);
  const previous = readRecord(file);
  if (previous && previous.transcript_path !== event.transcript_path)
    throw new Error("native command hook changed its session transcript");
  const safe: Record<string, string> = {};
  for (const key of ["hook_event_name", "session_id", "transcript_path", "cwd", "source", "notification_type", "error", "model"])
    if (typeof event[key] === "string" && event[key].length <= 4_096) safe[key] = event[key];
  if (JSON.stringify(safe).length > 8_192) throw new Error("native command-hook metadata is too large");
  writeSecretFileAtomic(file, JSON.stringify(safe));
  const target = readRecord(`${file}.host`);
  if (target) {
    if (!Number.isInteger(target.hostPid) || (target.hostPid as number) <= 0) throw new Error("invalid native lifecycle host");
    const calls = callFacts(event);
    await forward({ ...safe, ...turnEnd(event), ...(calls.begun || calls.finished ? { calls } : {}) }, target.hostPid as number);
  }
  if (event.hook_event_name === "SessionEnd") {
    unlinkSync(file);
    if (target) unlinkSync(`${file}.host`);
    removePromptMaterial(event.session_id);
  }
}
