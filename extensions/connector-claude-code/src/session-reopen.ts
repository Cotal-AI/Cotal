/** Reopen one managed seat's own Claude Code conversation after sleep, or continue it after a crash.
 *  The launch resumes the transcript by its absolute path, without `--fork-session`, so the session
 *  keeps its id. Anything that does not pin that one file in this seat's project folder refuses the
 *  launch by name: neither path starts an empty conversation in its place, because a missing file does
 *  not prove the seat never wrote one.
 *
 *  The checks are made once, before Claude starts, by the OS account that runs the seat. Every process
 *  of that account is trusted, as it is for every connector's session files: the checks do not isolate
 *  seats sharing an account, and do not fix which bytes Claude later reads. */
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { macAccessListGap, type FolderWriterCheck, type LaunchOpts } from "@cotal-ai/core";
import { assertRetainedForkKept } from "./retained-picker-fork.js";
import { checkClaudeProject, claudeProjectStore, exactClaudeTranscriptLines, isClaudeSessionId, launchFolderRule } from "./saved-session-record.js";
import { ClaudeTranscriptSizeError, claudeTranscriptLines } from "./transcript-file.js";
import { runClaudeTranscriptChild } from "./saved-copy-child.js";

/** The argv that reopens `opts.reopenSession` or continues `opts.continueSession`, or nothing when
 *  the launch does neither. It writes nothing, so a validate-only launch runs it too: a batch is
 *  then refused before any of its seats starts. A session that is a retained fork of this seat is
 *  first held to its retained copy. With `writersChecked` the caller looks at the access lists itself. */
export function reopenArgs(opts: LaunchOpts, env: NodeJS.ProcessEnv, writersChecked = false): string[] {
  return prepareReopen(opts, env, false, writersChecked);
}

export async function managedReopenArgs(opts: LaunchOpts, env: NodeJS.ProcessEnv): Promise<string[]> {
  return prepareReopen(opts, env, true);
}

function prepareReopen(opts: LaunchOpts, env: NodeJS.ProcessEnv, inChild: false, writersChecked: boolean): string[];
function prepareReopen(opts: LaunchOpts, env: NodeJS.ProcessEnv, inChild: true): string[] | Promise<string[]>;
function prepareReopen(opts: LaunchOpts, env: NodeJS.ProcessEnv, inChild: boolean, writersChecked = false): string[] | Promise<string[]> {
  const continuing = opts.continueSession !== undefined;
  const id = opts.reopenSession ?? opts.continueSession;
  if (id === undefined) return [];
  const refuse = (why: string): never => {
    throw new Error(`claude connector: cannot ${continuing ? "continue" : "reopen"} session ${JSON.stringify(id)}: ${why}; refusing rather than start an empty conversation`);
  };
  if (opts.resume !== undefined || opts.carried || (continuing && opts.reopenSession !== undefined))
    return refuse("the launch neither forks, carries nor names a second session");
  if (opts.prompt !== undefined || opts.firstCommand !== undefined) return refuse("the session already ran its first turn, so the launch carries no initial prompt");
  if (!isClaudeSessionId(id)) return refuse("it is not a Claude session id");
  const cwd = opts.cwd;
  if (!cwd) return refuse("the launch names no working folder");
  const store = claudeProjectStore(cwd, env);
  if (!store?.initialized) return refuse(`Claude Code keeps no project folder for ${cwd} that this connector can pin`);
  const path = join(store.project, `${id}.jsonl`);
  const failure = (e: unknown): never => {
    if ((e as Error).message.startsWith("claude connector:")) throw e;
    if (e instanceof ClaudeTranscriptSizeError) return refuse(e.message);
    return refuse(`${path} cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
  };
  const assertProject = () => assertOwnProject(store.project, cwd, path, launchFolderRule(opts.folderWriterGap), refuse);
  try { assertProject(); } catch (error) { return failure(error); }
  assertRetainedForkKept(opts, env, id);
  const args = ["--resume", path];
  try {
    const checked = assertOwnTranscript(path, cwd, id, refuse, inChild, writersChecked);
    return checked instanceof Promise ? checked.then(() => {
      assertProject();
      assertRetainedForkKept(opts, env, id);
      return args;
    }).catch(failure) : args;
  } catch (error) { return failure(error); }
}

/** The folder of the transcript to resume, checked under the account's trust as the module comment says. */
function assertOwnProject(project: string, cwd: string, path: string, folderWriterGap: FolderWriterCheck | undefined, refuse: (why: string) => never): void {
  if (realpathSync(cwd) !== cwd) return refuse(`${cwd} is not a canonical folder`);
  if (!lstatSync(project, { throwIfNoEntry: false })) return refuse(`no transcript at ${path}`);
  if (realpathSync(project) !== project) return refuse(`${project} is not the seat's own project folder`);
  const { gap } = checkClaudeProject(project, folderWriterGap);
  if (gap === undefined) return;
  // The Manager cuts a long refusal. Where one command is the way out it comes first, otherwise the reason does, because a path alone can fill it.
  if (/^is (?:group-writable|writable by its group)\b/.test(gap))
    return refuse(`run \`chmod g-w ${shellPath(project)}\` and try again: the project folder ${gap}, and only this user may write it`);
  return refuse(`the project folder ${gap}, and only this user may write it: ${project}`);
}

const shellPath = (path: string): string => /^[A-Za-z0-9_./+-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;

/** The transcript itself, checked the same way. */
function assertOwnTranscript(path: string, cwd: string, id: string, refuse: (why: string) => never, inChild: boolean, writersChecked: boolean): void | Promise<void> {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry) return refuse(`no transcript at ${path}`);
  if (!entry.isFile() || entry.nlink !== 1n) return refuse(`${path} is not a plain file`);
  if (entry.size === 0n) return refuse(`${path} is empty`);
  // Looked at before the read and again after it, as the file itself is.
  const assertNoAccessList = () => {
    const listed = writersChecked ? undefined : macAccessListGap([dirname(path), path]);
    if (listed) refuse(`the ${listed.path === path ? "conversation file" : "project folder"} ${listed.reason}, and only this user may write it: ${listed.path}`);
  };
  assertNoAccessList();
  const valid = exactFile(path, entry, cwd, id, inChild);
  const assertValid = (ok: boolean) => {
    if (!ok) refuse(`${path} is not a conversation of this session in ${cwd}`);
    assertNoAccessList();
  };
  return valid instanceof Promise ? valid.then(assertValid) : assertValid(valid);
}

/** The whole file through one descriptor that refuses a link swapped in after the check, read only
 *  when the opened object is a regular file with one link, owned by this user and not writable by its
 *  group or others. */
function exactFile(path: string, entry: BigIntStats, cwd: string, id: string, inChild: boolean): boolean | Promise<boolean> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let pending = false;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n) throw new Error("the transcript is not a plain file");
    if (process.getuid && opened.uid !== BigInt(process.getuid())) throw new Error("the transcript is not this user's");
    if ((opened.mode & 0o022n) !== 0n) throw new Error("the transcript is writable by others");
    if (!sameFile(entry, opened)) throw new Error("the transcript changed while it was read");
    const finish = (valid: boolean) => {
      if (!sameFile(opened, fstatSync(fd, { bigint: true })) || !sameFile(opened, lstatSync(path, { bigint: true })))
        throw new Error("the transcript changed while it was read");
      return valid;
    };
    if (inChild) {
      const read = runClaudeTranscriptChild(fd, opened.size, cwd, id);
      pending = true;
      return read.then(() => finish(true)).finally(() => closeSync(fd));
    }
    let valid: boolean;
    try { valid = exactClaudeTranscriptLines(claudeTranscriptLines(fd, opened.size, undefined, null), cwd, id); }
    catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
    return finish(valid);
  } finally {
    if (!pending) closeSync(fd);
  }
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}
