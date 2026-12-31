import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, statfsSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSecretFileCreateOnly, type LaunchOpts } from "@cotal-ai/core";
import { claudeLocalStore, claudeProjectGap, ClaudeProjectRefused, isClaudeSessionId, launchFolderRule, openClaudeProject, withClaudeForkRecord, type ClaudeLocalStore } from "./saved-session-record.js";
import type { ApprovedFile } from "./saved-session-fork.js";
import { copyClaudeSavedTranscript } from "./saved-transcript-copy.js";
import { runClaudeTranscriptChild } from "./saved-copy-child.js";
import { newClaudeCopyTemp, reapClaudeCopyTemps } from "./saved-copy-temps.js";
import { ClaudeTranscriptSizeError, writeTranscriptBytes } from "./transcript-file.js";

const RETAINED_REF = /^cfr1_[A-Za-z0-9_-]{24}$/;
const MARKER_FILE = /^\.cotal-cfr1_[A-Za-z0-9_-]{24}\.json$/;
const RETAINED_CHANGED = "The retained Claude fork is missing or changed; its original session will not be forked again.";
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_RECORD_BYTES = 4096;
const copyPin = (stat: BigIntStats): string => [stat.dev, stat.ino, stat.birthtimeNs].join(":");
const privateFile = (stat: BigIntStats): boolean => stat.isFile() && stat.nlink === 1n &&
  Number(stat.uid) === process.getuid?.() && (stat.mode & 0o077n) === 0n && stat.size > 0n;

export function isClaudePickerForkRef(value: unknown): value is string {
  return typeof value === "string" && RETAINED_REF.test(value);
}

function markerName(ref: string): string {
  return `.cotal-${ref}.json`;
}

/** A raw retained reference is not sufficient to resume a seat. It is bound to the existing
 * Manager lifecycle; a normal spawn always receives a different lifecycle. */
function seatPin(opts: LaunchOpts): string {
  if (!opts.lifecycleUid || !opts.cwd) throw new Error("missing local lifecycle");
  return createHash("sha256").update(JSON.stringify([opts.space, opts.name, opts.lifecycleUid, opts.cwd])).digest("hex");
}

function readSmallFile(path: string, limit: number, requirePrivate: boolean): Buffer {
  const fd = openSync(path, READ_FLAGS);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.size <= 0n || info.size > BigInt(limit) || (requirePrivate && !privateFile(info)))
      throw new Error("invalid local file");
    const bytes = Buffer.allocUnsafe(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error("short local read");
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== info.size || after.ctimeNs !== info.ctimeNs || after.mtimeNs !== info.mtimeNs)
      throw new Error("local file changed during read");
    return bytes;
  } finally { closeSync(fd); }
}

/** Keep publication and marker reads inside the pinned, owner-controlled project directory even
 * if its path moves during a local launch. The child sees only the canonical path. */
function withProject<T>(opts: LaunchOpts, env: NodeJS.ProcessEnv,
  run: (local: ClaudeLocalStore, pinned: string, assertCurrent: () => void) => T): T {
  const cwd = opts.cwd;
  if (!cwd || realpathSync(cwd) !== cwd) throw new Error("noncanonical directory");
  const store = claudeLocalStore(cwd, env);
  if (!store?.initialized) throw new Error("missing Claude project store");
  const fd = openClaudeProject(store.project);
  let pending = false;
  try {
    const gap = claudeProjectGap(fd, launchFolderRule(opts.folderWriterGap));
    if (gap !== undefined) throw new ClaudeProjectRefused(gap);
    const pinned = `/proc/self/fd/${fd}`;
    const assertCurrent = () => {
      const current = lstatSync(store.project, { bigint: true });
      if (!current.isDirectory() || copyPin(current) !== copyPin(fstatSync(fd, { bigint: true })) ||
        realpathSync(pinned) !== store.project || realpathSync(cwd) !== cwd || claudeLocalStore(cwd, env)?.identity !== store.identity)
        throw new Error("Claude project changed");
    };
    assertCurrent();
    const result = run(store, pinned, assertCurrent);
    if (result instanceof Promise) {
      pending = true;
      return result.finally(() => closeSync(fd)) as T;
    }
    return result;
  } finally { if (!pending) closeSync(fd); }
}

/** Ask the pinned Agent SDK to mint the native fork on disk without a turn. The helper sees one
 * transcript in a temporary profile, with no operator settings or credentials. */
function materializeInIsolation<T>(reader: string, cwd: string, source: string, snapshot: string,
  use: (id: string, write: (fd: number) => void) => T): T {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "cotal-claude-fork-"));
  try {
    const env = { HOME: home, CLAUDE_CONFIG_DIR: home, TMPDIR: home, DO_NOT_TRACK: "1" };
    const project = claudeLocalStore(cwd, env)?.project;
    if (!project) throw new Error("cannot resolve isolated project");
    mkdirSync(project, { recursive: true, mode: 0o700 });
    const snapshotPath = join(project, `${source}.jsonl`);
    writeFileSync(snapshotPath, snapshot, { mode: 0o600, flag: "wx" });
    const id = execFileSync(process.execPath, [reader, "fork", cwd, source], { cwd, env, encoding: "utf8", timeout: 10_000,
      maxBuffer: MAX_RECORD_BYTES, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
    if (!isClaudeSessionId(id) || id.toLowerCase() === source.toLowerCase()) throw new Error("invalid fork destination");
    return use(id, (output) => copyIsolatedFork(join(project, `${id}.jsonl`), output));
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export function retainClaudePickerFork(opts: LaunchOpts, env: NodeJS.ProcessEnv, reader: string,
  snapshot?: string | ApprovedFile): { path: string; ref: string } {
  try {
    if (!opts.cwd || !isClaudeSessionId(opts.resume)) throw new Error("missing Claude source");
    const cwd = opts.cwd, source = opts.resume;
    const seat = seatPin(opts);
    if (typeof snapshot === "string") return materializeInIsolation(reader, cwd, source, snapshot, (id, write) =>
      withProject(opts, env, (store, pinned, assertCurrent) => publishFork(store, pinned, seat, id, write, assertCurrent)));
    if (snapshot !== undefined) return withProject(opts, env, (store, pinned, assertCurrent) => {
      const id = randomUUID(), bytes = BigInt(snapshot.size);
      try {
        assertRoom(pinned, bytes);
        return publishFork(store, pinned, seat, id, (output) =>
          copyClaudeSavedTranscript(snapshot.fd, bytes, output, cwd, source, id, snapshot.revision, undefined, snapshot.recordedCwd), assertCurrent);
      } catch (error) { throw outOfRoom(error) ? noRoom(bytes) : error; }
    });
    return withProject(opts, env, (store, pinned, assertCurrent) => retainLocalFork({ store, pinned, seat, cwd, source, assertCurrent }, opts.resumeSource,
      (input, size, output, id) => copyClaudeSavedTranscript(input, size, output, cwd, source, id, undefined, {})));
  } catch (error) {
    throw forkRefusal(error);
  }
}

/** Fork in a child process, which has no time limit and leaves the Manager free: a saved session of this computer, or
 *  the one `received` from another computer. */
export async function retainClaudeLocalForkInChild(opts: LaunchOpts, env: NodeJS.ProcessEnv, received?: ApprovedFile): Promise<{ path: string; ref: string }> {
  try {
    if (!opts.cwd || !isClaudeSessionId(opts.resume)) throw new Error("missing Claude source");
    const cwd = opts.cwd, source = opts.resume, seat = seatPin(opts);
    if (received) return await withProject(opts, env, async (store, pinned, assertCurrent) => {
      const { fd, revision, recordedCwd } = received, id = randomUUID(), bytes = BigInt(received.size);
      try {
        reapClaudeCopyTemps(pinned);
        assertRoom(pinned, bytes);
        return await publishFork(store, pinned, seat, id, (output) =>
          runClaudeTranscriptChild(fd, bytes, cwd, source, { output, destination: id, revision, recordedCwd }), assertCurrent);
      } catch (error) { throw outOfRoom(error) ? noRoom(bytes) : error; }
    });
    return await withProject(opts, env, (store, pinned, assertCurrent) =>
      retainLocalFork({ store, pinned, seat, cwd, source, assertCurrent }, opts.resumeSource,
        (input, size, output, destination) => runClaudeTranscriptChild(input, size, cwd, source, { output, destination })));
  } catch (error) { throw forkRefusal(error, received !== undefined); }
}

function forkRefusal(error: unknown, received = false): Error {
  if (error instanceof ClaudeProjectRefused || error instanceof ClaudeTranscriptSizeError) return error;
  if (received) return new Error("Claude could not start from the received session; move the session again.");
  return new Error("Claude could not retain the approved saved-session fork; list the saved sessions again.");
}

type RetainedFork = { path: string; ref: string };
type FileWork = void | Promise<void>;

function retainLocalFork(context: { store: ClaudeLocalStore; pinned: string; seat: string; cwd: string; source: string; assertCurrent: () => void },
  approved: LaunchOpts["resumeSource"], copy: (input: number, size: bigint, output: number, id: string) => Promise<void>): Promise<RetainedFork>;
function retainLocalFork(context: { store: ClaudeLocalStore; pinned: string; seat: string; cwd: string; source: string; assertCurrent: () => void },
  approved: LaunchOpts["resumeSource"], copy: (input: number, size: bigint, output: number, id: string) => void): RetainedFork;
function retainLocalFork(context: { store: ClaudeLocalStore; pinned: string; seat: string; cwd: string; source: string; assertCurrent: () => void },
  approved: LaunchOpts["resumeSource"], copy: (input: number, size: bigint, output: number, id: string) => FileWork): RetainedFork | Promise<RetainedFork> {
  const { store, pinned, seat, cwd, source, assertCurrent } = context;
  if (!approved || approved.store !== store.identity || approved.cwd !== cwd) throw new Error("source store changed");
  const id = randomUUID();
  reapClaudeCopyTemps(pinned);
  let bytes = 0n;
  const refuse = (error: unknown): never => {
    if (outOfRoom(error)) {
      if (bytes === 0n) bytes = lstatSync(join(pinned, `${source}.jsonl`), { bigint: true }).size;
      throw noRoom(bytes);
    }
    throw error;
  };
  try {
    const result = publishFork(store, pinned, seat, id, (output) =>
      withClaudeForkRecord(store, pinned, cwd, source, approved.revision, (input, entry) => {
        bytes = entry.size;
        assertRoom(pinned, bytes);
        return copy(input, bytes, output, id);
      }), assertCurrent);
    return result instanceof Promise ? result.catch(refuse) : result;
  } catch (error) { return refuse(error); }
}

const outOfRoom = (error: unknown): boolean => ["ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException)?.code ?? "");

function assertRoom(folder: string, bytes: bigint): void {
  const disk = statfsSync(folder, { bigint: true });
  if (disk.bavail * disk.bsize < bytes) throw noRoom(bytes);
}

function noRoom(bytes: bigint): ClaudeTranscriptSizeError {
  return new ClaudeTranscriptSizeError(`There is not enough space to copy the ${bytes}-byte Claude transcript. Free space on the Claude project drive, then try again.`);
}

/** Publish only a complete private file, and never replace another launch's destination. */
function publishFork(store: ClaudeLocalStore, pinned: string, seat: string, id: string, write: (fd: number) => void,
  assertCurrent: () => void): RetainedFork;
function publishFork(store: ClaudeLocalStore, pinned: string, seat: string, id: string, write: (fd: number) => FileWork,
  assertCurrent: () => void): RetainedFork | Promise<RetainedFork>;
function publishFork(store: ClaudeLocalStore, pinned: string, seat: string, id: string, write: (fd: number) => FileWork,
  assertCurrent: () => void): RetainedFork | Promise<RetainedFork> {
  const ref = `cfr1_${randomBytes(18).toString("base64url")}`;
  const name = `${id}.jsonl`, destination = join(pinned, name), record = join(pinned, markerName(ref));
  const temp = join(pinned, newClaudeCopyTemp(ref));
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  let linked = false, marked = false;
  let pin: string | undefined;
  const publish = () => {
    assertCurrent();
    if (copyPin(lstatSync(temp, { bigint: true })) !== pin) throw new Error("the staged Claude fork changed");
    linkSync(temp, destination);
    linked = true;
    unlinkSync(temp);
    writeSecretFileCreateOnly(record, JSON.stringify({ seat, store: store.identity, id, pin }));
    marked = true;
    assertCurrent();
    return { path: join(store.project, name), ref };
  };
  const refuse = (error: unknown): never => {
    try { if (marked) unlinkSync(record); }
    finally {
      const current = linked ? lstatSync(destination, { bigint: true, throwIfNoEntry: false }) : undefined;
      if (current && copyPin(current) === pin) unlinkSync(destination);
    }
    throw error;
  };
  const cleanup = () => {
    try { closeSync(fd); }
    finally { rmSync(temp, { force: true }); }
  };
  let pending = false;
  try {
    pin = copyPin(fstatSync(fd, { bigint: true }));
    const written = write(fd);
    if (written instanceof Promise) {
      pending = true;
      return written.then(publish).catch(refuse).finally(cleanup);
    }
    fsyncSync(fd);
    return publish();
  } catch (error) { return refuse(error); }
  finally {
    if (!pending) cleanup();
  }
}

function copyIsolatedFork(path: string, output: number): void {
  const fd = openSync(path, READ_FLAGS);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n) throw new Error("invalid native fork destination");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (let offset = 0n; offset < before.size;) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size - offset)), offset);
      if (!count) throw new Error("short native fork read");
      writeTranscriptBytes(output, buffer.subarray(0, count));
      offset += BigInt(count);
    }
    const after = fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs)
      throw new Error("native fork changed during read");
  } finally { closeSync(fd); }
}

/** Resolve only the retained destination. Missing custody, a different file or a different
 * lifecycle must fail without falling through to a native ID lookup or a new fork. */
export function reopenClaudePickerFork(opts: LaunchOpts, env: NodeJS.ProcessEnv): string | undefined {
  const ref = opts.resume;
  if (!isClaudePickerForkRef(ref)) return undefined;
  try {
    const seat = seatPin(opts);
    return withProject(opts, env, (store, pinned, assertCurrent) => {
      const row = JSON.parse(readSmallFile(join(pinned, markerName(ref)), MAX_RECORD_BYTES, true).toString("utf8"));
      if (row.seat !== seat || row.store !== store.identity || !isClaudeSessionId(row.id)) throw new Error("wrong retained fork");
      const name = `${row.id}.jsonl`;
      const info = lstatSync(join(pinned, name), { bigint: true });
      if (!privateFile(info) || copyPin(info) !== row.pin) throw new Error("fork destination changed");
      assertCurrent();
      return join(store.project, name);
    });
  } catch (error) {
    if (error instanceof ClaudeProjectRefused) throw error;
    throw new Error(RETAINED_CHANGED);
  }
}

/** A seat that continues or reopens its session names the session id, not the reference its fork was
 * retained under. When that session is a fork this connector retained for this seat, the copy on
 * disk must still be the retained one, as it must when the launch carries the reference. The record
 * is found by seat and session id among the project's retained records. A seat with no such record
 * is left to the continue check. Forks are retained on Linux only. */
export function assertRetainedForkKept(opts: LaunchOpts, env: NodeJS.ProcessEnv, sessionId: string): void {
  if (process.platform !== "linux") return;
  let seat: string;
  try {
    seat = seatPin(opts);
  } catch {
    return; // no lifecycle or folder: no record can be this seat's
  }
  let inProject = false, retained = false;
  try {
    withProject(opts, env, (store, pinned, assertCurrent) => {
      inProject = true;
      for (const name of readdirSync(pinned)) {
        if (!MARKER_FILE.test(name)) continue;
        let row: { seat?: unknown; store?: unknown; id?: unknown; pin?: unknown };
        try {
          row = JSON.parse(readSmallFile(join(pinned, name), MAX_RECORD_BYTES, true).toString("utf8"));
        } catch {
          continue; // not a record this connector can read, so not one it could have reopened by reference either
        }
        if (row?.seat !== seat || row.id !== sessionId) continue;
        retained = true;
        const info = lstatSync(join(pinned, `${sessionId}.jsonl`), { bigint: true });
        if (row.store !== store.identity || !privateFile(info) || copyPin(info) !== row.pin) throw new Error("fork destination changed");
      }
      assertCurrent();
    });
  } catch (error) {
    if (error instanceof ClaudeProjectRefused) throw error;
    // The continue check took this folder a moment ago, so one that cannot be pinned now has changed since.
    // Two go on, as their records cannot be found by name: a folder this account may search but not list,
    // and a system without /proc.
    if (!inProject && ["EACCES", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    if (retained) throw new Error(RETAINED_CHANGED);
    throw new Error(`Claude could not read the retained fork records of this folder: ${(error as Error).message}`);
  }
}
