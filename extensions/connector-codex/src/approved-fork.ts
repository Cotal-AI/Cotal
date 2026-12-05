import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, sep } from "node:path";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES as MAX_BYTES, type LaunchOpts } from "@cotal-ai/core";
import { askAppServer } from "./app-server-once.js";
import { findRollout } from "./agui-rollout.js";
import { FORK_FILE_ENV, FORK_FILE_NAME, FORK_REVISION_ENV, parseForkBundle, type ForkBundle } from "./fork-bundle.js";
import { approvedCodexSavedSession } from "./saved-sessions.js";

const INVALID = "codex connector: approved fork source does not match this launch";
/** The Manager's store name for a live seat's source, and the store a saved listing names. */
const LIVE_STORE = /^live:[\x21-\x7e]{1,200}$/;
const SAVED_STORE = /^[a-f0-9]{64}$/;

/** A raw native ID never authorizes a fork. Only a Manager approval stages one: a live seat's, which
 *  carries the snapshot it captured, or a saved conversation's, whose snapshot is read again from
 *  the operator's Codex home at the store and revision it was listed at (saved-sessions.ts). Returns
 *  the bytes to hand the host, or nothing for a launch that forks nothing. */
export function approvedCodexForkLaunch(opts: LaunchOpts): { text: string; revision: string } | undefined {
  const source = opts.resumeSource;
  if (opts.resume === undefined && source?.snapshot === undefined) return undefined;
  if (process.platform !== "linux" || !opts.resumeFromHandle || (!opts.validateOnly && !opts.lifecycleUid) || !opts.workspaceRoot ||
    opts.continueSession !== undefined || opts.reopenSession !== undefined || !opts.resume ||
    !opts.cwd || !isAbsolute(opts.cwd) || source?.cwd !== opts.cwd ||
    !(source.snapshot instanceof Uint8Array ? LIVE_STORE : SAVED_STORE).test(source.store)) throw new Error(INVALID);
  let snapshot: Uint8Array;
  let bundle: ForkBundle;
  try {
    snapshot = source.snapshot ?? approvedCodexSavedSession(opts.resume, source);
    bundle = parseForkBundle(snapshot, source.revision, opts.cwd);
  } catch {
    throw new Error(INVALID);
  }
  if (bundle.sourceId !== opts.resume) throw new Error(INVALID);
  return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(snapshot), revision: source.revision };
}

/** Read and consume the one-shot private artifact in the seat's host. The expected digest rides
 *  separately, and the snapshot is checked against this process's own working directory. */
export function takeApprovedCodexFork(): ForkBundle | undefined {
  const path = process.env[FORK_FILE_ENV];
  const revision = process.env[FORK_REVISION_ENV];
  delete process.env[FORK_FILE_ENV];
  delete process.env[FORK_REVISION_ENV];
  if (path === undefined && revision === undefined) return undefined;
  if (!path || !isAbsolute(path) || basename(path) !== FORK_FILE_NAME || !revision || process.platform !== "linux") throw new Error(INVALID);
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== process.getuid!() || (st.mode & 0o777) !== 0o600 || st.nlink !== 1 ||
        st.size < 1 || st.size > MAX_BYTES) throw new Error();
      const bytes = Buffer.alloc(st.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (n === 0) break;
        offset += n;
      }
      if (offset !== st.size) throw new Error();
      const bundle = parseForkBundle(bytes.subarray(0, offset), revision, realpathSync(process.cwd()));
      unlinkSync(path);
      return bundle;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error(INVALID);
  }
}

/** Place the snapshot's rollouts in the seat's own new home, fork the source thread there, and
 *  return the fork's id. Codex keeps the placed rollouts: the fork reads its history from them. A
 *  home that already holds any of these threads is refused, and a failed fork removes what it
 *  placed. */
export async function forkApprovedCodexBundle(o: {
  codexHome: string;
  bundle: ForkBundle;
  bin: string;
  cwd: string;
  configOverrides: readonly (readonly [string, string])[];
}): Promise<string> {
  const placed: string[] = [];
  try {
    if (lstatSync(o.codexHome).isSymbolicLink()) throw new Error();
    for (const file of o.bundle.files) {
      const id = basename(file.path).slice(-"00000000-0000-0000-0000-000000000000.jsonl".length, -".jsonl".length);
      const parts = file.path.split("/");
      const target = join(o.codexHome, ...parts);
      if (!target.startsWith(join(o.codexHome, "sessions") + sep) || findRollout(o.codexHome, id)) throw new Error();
      // Down from the home one folder at a time, creating what is missing and following no link.
      let dir = o.codexHome;
      for (const part of parts.slice(0, -1)) {
        dir = join(dir, part);
        try {
          if (!lstatSync(dir).isDirectory()) throw new Error();
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          mkdirSync(dir, { mode: 0o700 });
        }
      }
      writeFileSync(target, file.text, { flag: "wx", mode: 0o600 });
      placed.push(target);
    }
    // The same isolated environment the seat's app-server gets: its own CODEX_HOME, no Cotal material.
    const env: NodeJS.ProcessEnv = { CODEX_HOME: o.codexHome };
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("COTAL_") && k !== "CODEX_HOME") env[k] = v;
    const result = await askAppServer({
      bin: o.bin, env, cwd: o.cwd, configOverrides: o.configOverrides, boundMs: 30_000,
      method: "thread/fork", params: { threadId: o.bundle.sourceId, cwd: o.cwd, excludeTurns: true },
    }) as { thread?: { id?: unknown; path?: unknown } } | undefined;
    const fork = result?.thread;
    if (typeof fork?.id !== "string" || fork.id === o.bundle.sourceId || o.bundle.files.some((f) => f.path.endsWith(`-${fork.id}.jsonl`)) ||
      typeof fork.path !== "string" || !fork.path.startsWith(join(o.codexHome, "sessions") + sep)) throw new Error();
    return fork.id;
  } catch {
    for (const path of placed) rmSync(path, { force: true });
    throw new Error("codex connector: the approved source could not be forked in the destination store");
  }
}
