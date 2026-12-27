import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSecretFileCreateOnly, type LaunchOpts } from "@cotal-ai/core";
import { claudeLocalStore, claudeProjectGap, ClaudeProjectRefused, isClaudeSessionId, launchFolderRule, MAX_CLAUDE_FORK_BYTES, openClaudeProject } from "./saved-session-record.js";
import { hasSessionPackage, NO_SESSION_PACKAGE } from "./session-package.js";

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
  run: (project: string, pinned: string, store: string, assertCurrent: () => void) => T): T {
  const cwd = opts.cwd;
  if (!cwd || realpathSync(cwd) !== cwd) throw new Error("noncanonical directory");
  const store = claudeLocalStore(cwd, env);
  if (!store?.initialized) throw new Error("missing Claude project store");
  const fd = openClaudeProject(store.project);
  try {
    const gap = claudeProjectGap(fd, launchFolderRule(opts.folderWriterGap));
    if (gap !== undefined) throw new ClaudeProjectRefused(gap);
    const pinned = `/proc/self/fd/${fd}`;
    const assertCurrent = () => {
      if (realpathSync(pinned) !== store.project || realpathSync(cwd) !== cwd || claudeLocalStore(cwd, env)?.identity !== store.identity)
        throw new Error("Claude project changed");
    };
    assertCurrent();
    return run(store.project, pinned, store.identity, assertCurrent);
  } finally { closeSync(fd); }
}

/** Ask the pinned Agent SDK to mint the native fork on disk without a turn. The helper sees one
 * transcript in a temporary profile, with no operator settings or credentials. */
function materializeInIsolation(reader: string, cwd: string, source: string, snapshot: string): { id: string; bytes: Buffer } {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "cotal-claude-fork-"));
  try {
    const env = { HOME: home, CLAUDE_CONFIG_DIR: home, TMPDIR: home, DO_NOT_TRACK: "1" };
    const project = claudeLocalStore(cwd, env)?.project;
    if (!project) throw new Error("cannot resolve isolated project");
    mkdirSync(project, { recursive: true, mode: 0o700 });
    writeFileSync(join(project, `${source}.jsonl`), snapshot, { mode: 0o600, flag: "wx" });
    const id = execFileSync(process.execPath, [reader, "fork", cwd, source], { cwd, env, encoding: "utf8", timeout: 10_000,
      maxBuffer: MAX_RECORD_BYTES, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
    if (!isClaudeSessionId(id) || id.toLowerCase() === source.toLowerCase()) throw new Error("invalid fork destination");
    return { id, bytes: readSmallFile(join(project, `${id}.jsonl`), 2 * MAX_CLAUDE_FORK_BYTES, false) };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export function retainClaudePickerFork(opts: LaunchOpts, env: NodeJS.ProcessEnv, reader: string, snapshot: string): { path: string; ref: string } {
  if (!hasSessionPackage(reader)) throw new Error(`A fork of a Claude session needs ${NO_SESSION_PACKAGE}`);
  try {
    if (!opts.cwd || !isClaudeSessionId(opts.resume)) throw new Error("missing Claude source");
    const seat = seatPin(opts);
    const { id, bytes } = materializeInIsolation(reader, opts.cwd, opts.resume, snapshot);
    return withProject(opts, env, (project, pinned, store, assertCurrent) => {
      // A live seat's snapshot came from that seat; a saved session must still be in the store it was listed from.
      if (opts.resumeSource?.snapshot === undefined && store !== opts.resumeSource?.store) throw new Error("source store changed");
      const ref = `cfr1_${randomBytes(18).toString("base64url")}`;
      const name = `${id}.jsonl`, destination = join(pinned, name), record = join(pinned, markerName(ref));
      writeSecretFileCreateOnly(destination, bytes);
      const pin = copyPin(lstatSync(destination, { bigint: true }));
      let published = false;
      try {
        writeSecretFileCreateOnly(record, JSON.stringify({ seat, store, id, pin }));
        published = true;
        assertCurrent();
        return { path: join(project, name), ref };
      } catch (error) {
        if (published) unlinkSync(record);
        if (copyPin(lstatSync(destination, { bigint: true })) === pin) unlinkSync(destination);
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof ClaudeProjectRefused) throw error;
    throw new Error("Claude could not retain the approved saved-session fork; list the saved sessions again.");
  }
}

/** Resolve only the retained destination. Missing custody, a different file or a different
 * lifecycle must fail without falling through to a native ID lookup or a new fork. */
export function reopenClaudePickerFork(opts: LaunchOpts, env: NodeJS.ProcessEnv): string | undefined {
  const ref = opts.resume;
  if (!isClaudePickerForkRef(ref)) return undefined;
  try {
    const seat = seatPin(opts);
    return withProject(opts, env, (project, pinned, store, assertCurrent) => {
      const row = JSON.parse(readSmallFile(join(pinned, markerName(ref)), MAX_RECORD_BYTES, true).toString("utf8"));
      if (row.seat !== seat || row.store !== store || !isClaudeSessionId(row.id)) throw new Error("wrong retained fork");
      const name = `${row.id}.jsonl`;
      const info = lstatSync(join(pinned, name), { bigint: true });
      if (!privateFile(info) || copyPin(info) !== row.pin) throw new Error("fork destination changed");
      assertCurrent();
      return join(project, name);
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
 * is left to the continue check. */
export function assertRetainedForkKept(opts: LaunchOpts, env: NodeJS.ProcessEnv, sessionId: string): void {
  let seat: string;
  try {
    seat = seatPin(opts);
  } catch {
    return; // no lifecycle or folder: no record can be this seat's
  }
  let inProject = false, retained = false;
  try {
    withProject(opts, env, (_project, pinned, store, assertCurrent) => {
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
        if (row.store !== store || !privateFile(info) || copyPin(info) !== row.pin) throw new Error("fork destination changed");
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
