/**
 * Keeping a conversation held when an app runs Claude Code for the person. Such a host, T3 Code and
 * Orca among them, stops an idle session's Claude Code process unless the session has open
 * background work. That ends this plugin's server, the conversation's Cotal connection or its
 * pending request, and its native reader, so a later message or the person's decision wakes
 * nothing. So while this server follows a conversation's pending request or holds its connection,
 * the plugin's hooks module keeps a silent hold (`monitor.cjs --hold <session>`) running for it as
 * a background command.
 *
 * Claude Code stops a background command at its `timeout`, 2 hours at most, and a command that ends
 * by itself or at that limit starts a model turn with a task notice. The hooks module starts each
 * hold with that limit and ends every hold itself with TaskStop, which shows the model nothing: a
 * renewal starts the next hold before the limit and then stops the one it replaces, and a
 * disconnect, the session's end, or a check that no live server marks the conversation any more
 * stops the running one. The server marks each session it follows or holds a connection for, and a
 * mark names the pid that keeps it, so a mark whose server ended counts as gone.
 */
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A Claude Code session id as a mark's file name may carry it. */
export const HOLD_SESSION = /^[A-Za-z0-9_-]{1,128}$/;

/** How often a hold looks for the shell the session started it in. */
export const HOLD_CHECK_MS = 5_000;

/** Whether an app runs this session, and so may stop it while it is idle. Only Claude Code's own
 *  terminal is known to keep an idle session's process, so every other host counts, with no list of
 *  names: a host chooses the entrypoint it reports (`sdk-ts`, `t3-code`, `orca`), and the Agent SDK
 *  exports its version to every session it starts whichever name that is. */
export function hosted(env: NodeJS.ProcessEnv): boolean {
  if (env.CLAUDE_AGENT_SDK_VERSION) return true;
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT ?? "";
  return entrypoint !== "" && entrypoint !== "cli";
}

/** This user's private directory of marks. Windows' temporary directory is already per user. */
function markDir(): string {
  if (process.platform === "win32") {
    const dir = join(tmpdir(), "cotal-claude-hold");
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const uid = process.getuid!();
  const dir = join(tmpdir(), `cotal-claude-hold-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) throw new Error(`${dir} is not a private directory of this user's`);
  return dir;
}

const markPath = (session: string) => {
  if (!HOLD_SESSION.test(session)) throw new Error("invalid session id for a hold mark");
  return join(markDir(), `${session}.need`);
};

/** Whether `pid` runs: only ESRCH proves it does not, and EPERM proves it does. Any other answer,
 *  an out-of-range pid's included, says nothing and throws. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    if (code === "ESRCH") return false;
    throw e;
  }
}

/** Whether a live server follows a request or holds a connection for `session`. Throws when the
 *  marks cannot be read or a mark is not a pid, which says nothing either way. */
export function needed(session: string): boolean {
  let text: string;
  try { text = readFileSync(markPath(session), "utf8"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  if (!/^[1-9]\d{0,9}$/.test(text) || Number(text) > 0x7fffffff) throw new Error("malformed hold mark");
  return alive(Number(text));
}

/** Why this process has a session marked: a request the person has yet to decide, a connection. */
const needs = new Map<string, Set<"request" | "connection">>();

/** Mark `session` as one this process follows a pending request or holds a Cotal connection for,
 *  or clear that reason. The mark stays while either reason does. */
export function markNeeded(session: string, why: "request" | "connection", on: boolean): void {
  const reasons = needs.get(session) ?? new Set();
  if (on) reasons.add(why);
  else reasons.delete(why);
  if (reasons.size > 0) {
    needs.set(session, reasons);
    writeFileSync(markPath(session), String(process.pid), { mode: 0o600 });
  } else {
    needs.delete(session);
    rmSync(markPath(session), { force: true });
  }
}

/** The marks of a server's gateway. A host stops following a session's request as the connect it
 *  became succeeds, before the connection is known; while any connect runs, a request that ends
 *  keeps its mark until that connect has marked its connection, so nothing reads the conversation
 *  as unneeded in between. */
export function connectNeeds() {
  let opening = 0;
  const ended = new Set<string>();
  return {
    following(session: string, on: boolean): void {
      if (on) { ended.delete(session); markNeeded(session, "request", true); }
      else if (opening > 0) ended.add(session);
      else markNeeded(session, "request", false);
    },
    async open<T>(connect: () => Promise<T>, sessionOf: (connection: T) => string | undefined): Promise<T> {
      opening++;
      try {
        const connection = await connect();
        const session = sessionOf(connection);
        if (session) markNeeded(session, "connection", true);
        return connection;
      } finally {
        if (--opening === 0) {
          for (const session of ended) markNeeded(session, "request", false);
          ended.clear();
        }
      }
    },
  };
}
