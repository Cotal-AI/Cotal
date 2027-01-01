import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, statSync, unlinkSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { acquireLock, ensureDirNoSymlink, hardenPrivate, mkSecretDir, realDirNoSymlink, writeSecretFileAtomic } from "@cotal-ai/core";
import { assertWindowsHomeWriters, keepPrivateDir } from "./private-dir.js";
import { CommandFailure, isCommandFailure } from "./output.js";
import type { ProtectedLinkChecks } from "./protected-link-write.js";
import { homeCotalDir } from "./cotal-home.js";
import { spaceKey } from "./auth-paths.js";

import { LOCAL_INPUT_LIMIT, localRecordAccess, readLocalRecordSource, requireLocalRecordAccess, unsearchableFolder, shellPath, type LocalRecordAccess } from "./local-record-source.js";
export { LOCAL_INPUT_LIMIT, localRecordAccess, readLocalRecordSource, unsearchableFolder, shellPath, type LocalRecordAccess } from "./local-record-source.js";
const RECORD_LIMIT = LOCAL_INPUT_LIMIT + 8192;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface SavedLocalRecord<T> { recordVersion: 1; revision: string; value: T }
export interface LocalRecordSnapshot<T> { name: string; path: string; record: SavedLocalRecord<T>; hash: string }

export function localRecordName(name: string): string {
  if (!NAME.test(name)) throw new CommandFailure("refused", "USAGE_INVALID", "local record names are case-sensitive segments of 1 to 64 letters, digits, underscores or dashes, beginning with a letter or digit");
  return name;
}

/** Whether this platform has a protection model for local records. */
export function protectedFileAccessAvailable(): boolean {
  return localRecordAccess() !== undefined;
}

export function assertProtectedFileAccess(): void {
  requireLocalRecordAccess();
}

function privateDirectory(path: string, access: LocalRecordAccess): void {
  if (access === "windows-acl") {
    if (!statSync(path).isDirectory()) throw new CommandFailure("refused", "PERMISSION_DENIED", "the local-record store must use directories", { target: { path } });
    return;
  }
  const gap = privateDirectoryGap(path, lstatSync(path));
  if (gap) throw new CommandFailure("refused", "PERMISSION_DENIED", `the local-record store must use owned private directories without symlinks: ${path} ${gap.reason}`, { remedy: gap.remedy, target: { path } });
}

/** Why a POSIX directory is not owned, private and free of a link, and the change that fixes it, or
 *  undefined when it is: the rule for the Cotal home and the record store under it. */
function privateDirectoryGap(path: string, stat: Stats): { reason: string; remedy: string } | undefined {
  if (stat.isSymbolicLink()) return { reason: "is a symbolic link", remedy: "use a physical path owned by you, without symlinks" };
  if (!stat.isDirectory()) return { reason: "is not a folder", remedy: `move ${shellPath(path)} aside` };
  if (stat.uid !== process.getuid!()) return { reason: "is owned by another account", remedy: "use a folder you own" };
  if ((stat.mode & 0o077) !== 0) return { reason: `is not private to you (mode ${(stat.mode & 0o777).toString(8).padStart(4, "0")})`, remedy: `chmod go-rwx ${shellPath(path)}` };
  return undefined;
}

/** Make the Cotal home ready for a write. While another local account could replace or write the
 *  home or a folder above it (the rule of {@link protectedLocalEntry}), the write is refused, naming
 *  each path with the chmod that fixes it, and nothing is written. Otherwise the home is created, or an
 *  owned home others can only read is tightened, to the private folder the record store requires.
 *  On Windows the existing home is checked through its access list. */
export function prepareCotalHomeForWrite(): void {
  const home = assertCotalHomeWriteProtection();
  keepPrivateDir(home);
}

/** Verify the Cotal home path for a write without creating or tightening any directory. */
export function assertCotalHomeWriteProtection(): string {
  const home = homeCotalDir();
  if (localRecordAccess() === "windows-acl") assertWindowsHomeWriters(home);
  if (localRecordAccess() === "posix") {
    let dir = home;
    while (!lstatSync(dir, { throwIfNoEntry: false }) && dirname(dir) !== dir) dir = dirname(dir);
    try {
      if (dir === home) protectedLocalEntry(join(protectedResolvedDirectory(dirname(home), "the Cotal home"), basename(home)), "the Cotal home");
      else protectedResolvedDirectory(dir, "the Cotal home");
    } catch (e) {
      if (!isCommandFailure(e) || e.code !== "PERMISSION_DENIED") throw e;
      throw new CommandFailure(e.outcome, e.code, `${e.message}; nothing was written`, { remedy: e.remedy, target: e.target });
    }
  }
  return home;
}

/** A permission error reading the record store at `path`, as the refusal that names the folder
 *  withholding it, the first one above `path` this account may not search or else `path` itself, with
 *  the chmod that gives it back. Only EACCES and EPERM; any other error is returned as it is. */
function storeFolderDenied(error: unknown, path: string): unknown {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== "EACCES" && code !== "EPERM") return error;
  const folder = unsearchableFolder(path) ?? path;
  return new CommandFailure("refused", "PERMISSION_DENIED", `${folder} cannot be read by this account (${code}), so the saved local records under it were not read`, { target: { path: folder }, remedy: `make it readable by you, for example with chmod u+rwx ${shellPath(folder)}` });
}

/** The writer lock at `path` in a record store folder. When this account may not write there, as after
 *  a read refusal's `chmod u+rx` leaves the folder readable only, the refusal names the folder and the
 *  owner bits the write lacks. Only EACCES and EPERM that a missing bit explains; any other error is
 *  thrown as it is. */
function storeLock(path: string, label: string) {
  try { return acquireLock(path, { label, onTimeout: () => new CommandFailure("refused", "CONFLICT", "another writer holds the selected local record") }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw error;
    const folder = dirname(path);
    const lacks = (mode: number) => { try { accessSync(folder, mode); return false; } catch { return true; } };
    const bits = `${lacks(constants.W_OK) ? "w" : ""}${lacks(constants.X_OK) ? "x" : ""}`;
    if (!bits) throw error;
    throw new CommandFailure("refused", "PERMISSION_DENIED", `${folder} cannot be written by this account (${code}), so no saved local record in it was locked or written`, { target: { path: folder }, remedy: `make it writable by you, for example with chmod u+${bits} ${shellPath(folder)}` });
  }
}

export function localRecordObject(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((field) => !fields.includes(field))) throw new CommandFailure("refused", "SCHEMA_INVALID", "local record input has an invalid object shape or unknown field; document values are not echoed");
  return value as Record<string, unknown>;
}

export function localRecordText(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value || value.length > limit) throw new CommandFailure("refused", "SCHEMA_INVALID", "local record input has an invalid string field");
  return value;
}

/** The account-database reads behind the private-group proof, as raw text. Each one throws with
 *  its reason when the read is unavailable. */
export interface AccountDatabase {
  /** `/etc/nsswitch.conf`, which names the sources behind the lookups below */
  readonly nameServices: () => string;
  /** `getent passwd <uid>` */
  readonly user: (uid: number) => string;
  /** `getent group <gid>` */
  readonly group: (gid: number) => string;
  /** `getent passwd`: every account the name service enumerates */
  readonly users: () => string;
}

/** Who may write a protected path besides its owner: only a group proven to be the caller's
 *  user private group, on an entry with no extended ACL. */
export interface ProtectedPathPolicy {
  readonly uid: number;
  /** Why `gid` is not proven to be the caller's user private group, or undefined when it is. */
  readonly privateGroupGap: (gid: number) => string | undefined;
  /** `getfacl --skip-base --absolute-names -- <path>` output, empty when the path has only base
   *  ACL entries. Throws with its reason when the read is unavailable. */
  readonly extendedAcl: (path: string) => string;
}

const ACCOUNT_ID = /^(0|[1-9][0-9]{0,9})$/;
const accountLines = (text: string) => text.split("\n").filter((line) => line !== "");

function passwdRows(text: string): { name: string; uid: number; gid: number }[] {
  return accountLines(text).map((line) => {
    const [name, , uid, gid, ...rest] = line.split(":");
    if (!name || rest.length !== 3 || !ACCOUNT_ID.test(uid ?? "") || !ACCOUNT_ID.test(gid ?? "")) throw new Error("getent passwd output cannot be parsed");
    return { name, uid: Number(uid), gid: Number(gid) };
  });
}

function groupMembers(text: string, gid: number): string[] {
  const rows = accountLines(text);
  const [name, , id, members, ...rest] = rows.length === 1 ? rows[0]!.split(":") : [];
  if (!name || rest.length || members === undefined || id !== String(gid)) throw new Error("getent group output cannot be parsed");
  return members ? members.split(",") : [];
}

const LOCAL_SOURCES = new Set(["files", "systemd"]);

/** A clean `getent passwd` exit proves a complete account list only when every passwd and group
 *  source is local. A directory source such as LDAP or SSSD can enumerate part of its accounts and
 *  still exit 0, so any other source, a missing line or a line that cannot be parsed throws.
 *  Bracketed action items are ignored. */
function assertLocalNameServices(text: string): void {
  const unparsable = () => new Error("/etc/nsswitch.conf has a line that cannot be parsed");
  const sources = new Map<string, string[]>();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const match = /^([A-Za-z0-9_]+)\s*:(.*)$/.exec(line);
    if (!match) throw unparsable();
    const database = match[1]!.toLowerCase();
    if (database !== "passwd" && database !== "group") continue;
    const services = match[2]!.replace(/\[[^[\]]*\]/g, " ");
    if (/[[\]]/.test(services) || sources.has(database)) throw unparsable();
    sources.set(database, services.split(/\s+/).filter(Boolean));
  }
  for (const database of ["passwd", "group"]) {
    const named = sources.get(database) ?? [];
    if (!named.length) throw new Error(`/etc/nsswitch.conf names no source for ${database}`);
    const other = named.find((source) => !LOCAL_SOURCES.has(source));
    if (other) throw new Error(`/etc/nsswitch.conf names ${other} for ${database}, which may list only part of its accounts`);
  }
}

const PROOF_UNAVAILABLE = "the private-group proof is unavailable";

/** Debian OpenSSH's user-private-group rule (user-group-modes.patch): the group is the caller's
 *  primary group, it lists no other member, and no other account has it as its primary group.
 *  The account list counts only when /etc/nsswitch.conf names local sources alone.
 *  Returns why that is not proven, or undefined when it is. */
export function privateGroupGap(accounts: AccountDatabase, uid: number, gid: number): string | undefined {
  try {
    assertLocalNameServices(accounts.nameServices());
    const self = passwdRows(accounts.user(uid));
    if (self.length !== 1 || self[0]!.uid !== uid) throw new Error("getent passwd did not return your account");
    const { name, gid: primary } = self[0]!;
    if (primary !== gid) return "its group is not your primary group";
    if (groupMembers(accounts.group(gid), gid).some((member) => member !== name)) return "its group has other members";
    const all = passwdRows(accounts.users());
    if (!all.some((row) => row.uid === uid && row.name === name)) throw new Error("getent passwd does not enumerate your account, so its account list may be partial");
    if (all.some((row) => row.gid === gid && row.uid !== uid)) return "another account has its group as its primary group";
    return undefined;
  } catch (error) {
    return `${PROOF_UNAVAILABLE}: ${(error as Error).message}`;
  }
}

/** A proven private group holds for the life of the policy, which for the system policy is the
 *  process. Every other verdict is read again on the next check, so a transient lookup failure
 *  does not stick in a long-lived service. */
export function protectedPathPolicy(accounts: AccountDatabase, extendedAcl: (path: string) => string, uid: number): ProtectedPathPolicy {
  const proven = new Set<number>();
  return {
    uid,
    privateGroupGap: (gid) => {
      if (proven.has(gid)) return undefined;
      const gap = privateGroupGap(accounts, uid, gid);
      if (gap === undefined) proven.add(gid);
      return gap;
    },
    extendedAcl,
  };
}

/** Runs a system read from PATH with a 2 second limit and a 4 MiB output limit. Proving a group
 *  takes up to three `getent` reads, and each group-writable path a `getfacl` read or, when
 *  getfacl is absent, a Python extended-attribute read. */
function boundedRead(label: string, command: "getent" | "getfacl" | "python3", args: readonly string[], inherited?: number): string {
  if (process.platform !== "linux") throw new Error("it is checked only on Linux");
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 2000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore", ...(inherited === undefined ? [] : [inherited])] });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") throw Object.assign(new Error(`${command} is not installed`), { code });
  if (code === "ETIMEDOUT") throw new Error(`${label} timed out`);
  if (result.error || result.signal || result.status !== 0 || typeof result.stdout !== "string") throw new Error(`${label} failed or exceeded its output limit`);
  return result.stdout;
}

const NSSWITCH = "/etc/nsswitch.conf";

/** Reads /etc/nsswitch.conf bounded to 64 KiB. It follows a symlink, as glibc does, because only
 *  root can place one in /etc. */
function readNameServices(): string {
  if (process.platform !== "linux") throw new Error("it is checked only on Linux");
  let fd: number;
  try { fd = openSync(NSSWITCH, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) { throw new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? `${NSSWITCH} is missing` : `${NSSWITCH} cannot be read`); }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${NSSWITCH} is not a regular file`);
    const limit = 64 * 1024;
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) { const count = readSync(fd, bytes, length, bytes.length - length, null); if (!count) break; length += count; }
    if (length > limit) throw new Error(`${NSSWITCH} exceeds its size limit`);
    return bytes.subarray(0, length).toString("utf8");
  } finally { closeSync(fd); }
}

const systemAccounts: AccountDatabase = {
  nameServices: readNameServices,
  user: (uid) => boundedRead("getent passwd", "getent", ["passwd", String(uid)]),
  group: (gid) => boundedRead("getent group", "getent", ["group", String(gid)]),
  users: () => boundedRead("getent passwd", "getent", ["passwd"]),
};
/** The access list of a path, or of an open folder, which the reading child holds as its descriptor 3
 *  (`stdio` numbers its entries from 0). Python reads it only where getfacl is absent, under the same bounds. */
const systemAcl = (entry: string | { fd: number }): string => {
  const [path, inherited] = typeof entry === "string" ? [entry, undefined] : ["/proc/self/fd/3", entry.fd];
  try { return boundedRead("getfacl", "getfacl", ["--skip-base", "--absolute-names", "--", path], inherited); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const attrs = inherited === undefined ? "os.listxattr(sys.argv[1], follow_symlinks=False)" : "os.listxattr(3)";
    return boundedRead("python3 ACL read", "python3", ["-I", "-c", `import os,sys; attrs=${attrs}; sys.stdout.write('extended ACL' if any(a in attrs for a in ('system.posix_acl_access', 'system.posix_acl_default')) else '')`, path], inherited);
  }
};

let processPolicy: ProtectedPathPolicy | undefined;
const systemPolicy = (): ProtectedPathPolicy => processPolicy ??= protectedPathPolicy(systemAccounts, systemAcl, process.getuid!());

type EntryStat = Pick<Stats, "uid" | "gid" | "mode" | "isDirectory" | "isSymbolicLink">;

/** One entry another local account could replace or write, and the kind of change that fixes it. */
type ProtectionGap = { path: string; reason: string; fix: "physical" | "o-w" | "g-w" | "go-w" | "g-w-or-acl"; owned: boolean };

/** Why an existing entry is not protected against other local writers, or nothing when it is. Root
 *  or the caller must own it. Group write needs the caller's proven user private group and no
 *  extended ACL, unless the directory is below an ancestor other accounts cannot search. World
 *  write is never accepted. An `ancestor` walk also accepts a root-owned sticky directory such as /tmp. */
function protectionGap(path: string, stat: EntryStat, options: { ancestor?: boolean; policy?: ProtectedPathPolicy; privateAncestor?: boolean }): ProtectionGap | undefined {
  const gap = (reason: string, fix: ProtectionGap["fix"]): ProtectionGap => ({ path, reason, fix, owned: stat.uid === (options.policy?.uid ?? process.getuid?.()) });
  if (stat.isSymbolicLink()) return gap("is a symbolic link", "physical");
  if (stat.uid !== 0 && stat.uid !== (options.policy?.uid ?? process.getuid!())) return gap("is owned by another account", "physical");
  if (options.ancestor && stat.isDirectory() && stat.uid === 0 && (stat.mode & 0o1000) !== 0) return undefined;
  // An entry its group can write too would be refused again for that after `chmod o-w`, so its one
  // step removes both.
  if ((stat.mode & 0o002) !== 0) return gap("is writable by every local account", (stat.mode & 0o020) !== 0 ? "go-w" : "o-w");
  if ((stat.mode & 0o020) === 0) return undefined;
  if (options.privateAncestor && stat.isDirectory()) return undefined;
  const policy = options.policy ?? systemPolicy();
  const group = stat.uid === policy.uid ? policy.privateGroupGap(stat.gid) : "it is not owned by you";
  if (group) return gap(`is group-writable and ${group}`, "g-w");
  let acl: string;
  try { acl = policy.extendedAcl(path); }
  catch (error) { return gap(`is group-writable and ${PROOF_UNAVAILABLE}: ${(error as Error).message}`, "g-w-or-acl"); }
  return acl === "" ? undefined : gap("is group-writable and has an extended ACL", "g-w");
}

type CheckedPath = string | { parentOf: string };
const checkedPath = (path: CheckedPath): string => typeof path === "string" ? path : dirname(resolve(path.parentOf));

/** One refusal naming every gap, so a single change fixes them all. Paths that share a reason are
 *  listed together, and each kind of fix is one command over its paths. When links are the only
 *  gaps a physical path fixes, the remedy names the `checked` path with its links resolved. */
function protectionRefusal(what: string, gaps: readonly ProtectionGap[], checked?: CheckedPath, config = false): CommandFailure {
  const reasons = [...new Set(gaps.map((gap) => gap.reason))].map((reason) => {
    const paths = gaps.filter((gap) => gap.reason === reason).map((gap) => gap.path);
    return paths.length === 1 ? `${paths[0]} ${reason}` : `${paths.slice(0, -1).join(", ")} and ${paths.at(-1)} ${reason.replace(/^is /, "are ")}`;
  });
  // Once one entry needs `chmod go-w`, the other group and world gaps join that command, so the
  // refusal names one chmod.
  const repairable = config ? gaps.filter((gap) => gap.owned || gap.reason === "is a symbolic link") : gaps;
  const fixOf = (gap: ProtectionGap): ProtectionGap["fix"] => repairable.some((other) => other.fix === "go-w") && (gap.fix === "o-w" || gap.fix === "g-w") ? "go-w" : gap.fix;
  const remedies = [...new Set(repairable.map(fixOf))].map((fix) => {
    const paths = repairable.filter((gap) => fixOf(gap) === fix).map((gap) => shellPath(gap.path)).join(" ");
    return fix === "physical" ? physicalRemedy(gaps, checked) : fix === "g-w-or-acl" ? `chmod g-w ${paths}, or install acl` : `chmod ${fix} ${paths}`;
  });
  if (repairable.length !== gaps.length) remedies.push("use a folder you own, or ask its owner to protect it");
  const path = gaps[0]!.path;
  return new CommandFailure("refused", "PERMISSION_DENIED", `${what} is not protected against other local writers: ${reasons.join("; ")}`, { remedy: remedies.join("; "), target: gaps.length === 1 ? { path } : { path, paths: gaps.map((gap) => gap.path) } });
}

function physicalRemedy(gaps: readonly ProtectionGap[], checked: CheckedPath | undefined): string {
  let physical: string | undefined;
  if (checked !== undefined && gaps.every((gap) => gap.fix !== "physical" || gap.reason === "is a symbolic link")) {
    try {
      const resolved = realpathSync.native(checkedPath(checked));
      physical = typeof checked === "string" ? resolved : join(resolved, basename(checked.parentOf));
    } catch { physical = undefined; }
  }
  return physical === undefined ? "use a physical path owned by you or root, without symlinks" : `use the physical path ${shellPath(physical)}`;
}

/** Why another local account could replace or write an existing entry, and the chmod mode that
 *  fixes it when one does. The rule is {@link protectionGap}: a group-writable entry is accepted
 *  when its group is the caller's proven user private group and it has no extended ACL. A symlink,
 *  a foreign owner and world write are never accepted. A root-owned sticky directory is accepted
 *  only as an ancestor. The Windows model has no POSIX owner or mode, so it reports nothing. */
export function localWriterGap(path: string, stat: EntryStat, ancestor = false): { reason: string; chmod?: string } | undefined {
  if (localRecordAccess() === "windows-acl") return undefined;
  const gap = protectionGap(path, stat, { ancestor });
  if (!gap) return undefined;
  const chmod = gap.fix === "physical" ? undefined : gap.fix === "g-w-or-acl" ? "g-w" : gap.fix;
  return { reason: gap.reason, ...(chmod ? { chmod } : {}) };
}

/** Whether a folder above the one open as `fd` keeps every other account out: it belongs to `uid` or root, others may not write it, and
 *  neither its group nor others may search it. Each step opens the parent of the folder opened before it, so the answer is about where the
 *  folder is now and not about a path. A step that fails finds no such folder. Linux only, where an access list grants nothing that the
 *  group bits leave out. */
function belowPrivateFolder(fd: number, uid: number): boolean {
  if (process.platform !== "linux") return false;
  let current = fd;
  try {
    for (let below = fstatSync(fd);;) {
      const parent = openSync(`/proc/self/fd/${current}/..`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK);
      if (current !== fd) closeSync(current);
      current = parent;
      const stat = fstatSync(parent);
      if (stat.dev === below.dev && stat.ino === below.ino) return false;
      if ((stat.uid === uid || stat.uid === 0) && (stat.mode & 0o013) === 0) return true;
      below = stat;
    }
  } catch { return false; }
  finally { if (current !== fd) closeSync(current); }
}

/** Why another local account could write the folder open as `fd`, or nothing when none can: the rule of
 *  {@link protectionGap}, with nothing kept from an earlier check. The group's members are read now, and
 *  the owner, the mode, the access list and the folders above come from the descriptor, so they describe one
 *  folder. Throws when that evidence could not be read, which says nothing about the folder. */
export function openFolderWriterGap(fd: number, accounts = systemAccounts): string | undefined {
  if (localRecordAccess() !== "posix") throw new Error("is a folder whose writers this system cannot name");
  const stat = fstatSync(fd), uid = process.getuid!();
  if (!stat.isDirectory()) return "is not a folder";
  const reason = protectionGap("", stat, {
    policy: { uid, privateGroupGap: (gid) => privateGroupGap(accounts, uid, gid), extendedAcl: () => systemAcl({ fd }) },
    privateAncestor: (stat.mode & 0o020) !== 0 && belowPrivateFolder(fd, uid),
  })?.reason;
  if (reason?.includes(PROOF_UNAVAILABLE)) throw new Error(reason);
  return reason;
}

/** Refuse an existing entry that another local account could replace or write; see
 *  {@link protectionGap} for the rule. `what` names the path the caller checks, for the refusal.
 *  These are POSIX owner, mode and link checks, so the Windows model skips them. */
export function assertProtectedEntry(what: string, path: string, stat: EntryStat, options: { ancestor?: boolean; policy?: ProtectedPathPolicy } = {}): void {
  if (localRecordAccess() === "windows-acl") return;
  const gap = protectionGap(path, stat, options);
  if (gap) throw protectionRefusal(what, [gap]);
}

/** Verify an existing physical directory chain before using a protected private output path. The
 *  whole chain is read, and one refusal names every entry in it that is not protected. `what` names
 *  the path for the refusal, such as "the project root". With `parentOf`, check the directory chain
 *  but keep the filename in the physical-path remedy. Returns whether an ancestor bars other local accounts. */
export function protectedLocalDirectory(path: CheckedPath, what = "the path", policy?: ProtectedPathPolicy): boolean {
  return checkLocalDirectory(path, what, false, policy);
}

function checkLocalDirectory(path: CheckedPath, what: string, config: boolean, policy?: ProtectedPathPolicy): boolean {
  const { gaps, privateAncestor } = directoryChainGaps(checkedPath(path), what, policy);
  if (gaps.length) throw protectionRefusal(what, gaps, path, config);
  return privateAncestor;
}

/** Resolve an existing directory only after checking each link's physical parent chain. The
 *  target and every path in its resolution chain must be protected against other local writers. */
export function protectedResolvedDirectory(path: string, what = "the path"): string {
  return resolveProtectedDirectory(path, what, false);
}

function resolveProtectedDirectory(path: string, what: string, config: boolean, leaf?: string): string {
  if (requireLocalRecordAccess() !== "posix") return realpathSync(path);
  let pending = resolve(path), links = 0, link: string | undefined;
  for (;;) {
    let parent = resolve(sep);
    const segments = pending.slice(parent.length).split(sep).filter(Boolean);
    let followed = false;
    for (let index = 0; index < segments.length; index++) {
      if (segments[index] === ".") continue;
      if (segments[index] === "..") {
        if (config) checkLocalDirectory(parent, what, true);
        parent = dirname(parent);
        continue;
      }
      const entry = join(parent, segments[index]!);
      let stat: Stats;
      try { stat = lstatSync(entry); }
      catch (error) {
        if (!config || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const remedy = lstatSync(parent).uid !== process.getuid!() ? "use a path that exists inside a folder you own" : `create ${shellPath(entry)}, or use a path that exists`;
        const detail = link === undefined ? `${entry} does not exist` : `${link} is a symbolic link to ${entry}, which does not exist`;
        throw new CommandFailure("refused", "PERMISSION_DENIED", `${what} is not protected against other local writers: ${detail}`, { target: { path: entry }, remedy });
      }
      if (stat.isSymbolicLink()) {
        if (config) checkConfigLink(entry, stat, parent, what);
        else protectedLocalEntry(parent, what);
        if (++links > 40) throw new CommandFailure("refused", "PERMISSION_DENIED", `${what} has too many symbolic links`, { target: { path } });
        link = entry;
        const target = readlinkSync(entry);
        const joined = isAbsolute(target) ? target : `${parent}${sep}${target}`;
        pending = `${joined}${sep}${segments.slice(index + 1).join(sep)}`;
        followed = true;
        break;
      }
      parent = entry;
    }
    if (followed) continue;
    // Check the final directory chain as a unit, including any leaf we must not follow.
    const directory = leaf === undefined ? parent : join(parent, leaf);
    checkLocalDirectory(directory, what, config);
    return directory;
  }
}

/** The owner check makes the sticky-ancestor allowance safe for a config link. */
function checkConfigLink(entry: string, stat: Stats, parent: string, what: string): void {
  if (stat.uid !== 0 && stat.uid !== process.getuid!()) throw new CommandFailure("refused", "PERMISSION_DENIED", `${what} is not protected against other local writers: ${entry} is a symbolic link owned by another account`, { target: { path: entry }, remedy: "use a path whose links you or root own" });
  const parentStat = lstatSync(parent);
  if (parentStat.isDirectory() && parentStat.uid === 0 && (parentStat.mode & 0o1000) !== 0) checkLocalDirectory(parent, what, true);
  else checkLocalEntry(parent, what, true);
}

/** Link traversal and ownership-sensitive remedies for preferences and trust files only. */
export const configLinkChecks: ProtectedLinkChecks = {
  resolved: (path, what, leaf) => resolveProtectedDirectory(path, what, true, leaf),
  spelled: (path, what) => checkLocalDirectory(path, what, true),
};

/** {@link protectedLocalDirectory} for an existing file or directory and every directory above it,
 *  read together so one refusal names each gap in both. The entry itself is not accepted for being
 *  a root-owned sticky directory, as an ancestor is. */
export function protectedLocalEntry(path: string, what = "the path", policy?: ProtectedPathPolicy): void {
  checkLocalEntry(path, what, false, policy);
}

function checkLocalEntry(path: string, what: string, config: boolean, policy?: ProtectedPathPolicy): void {
  const entry = lstatSync(path);
  const { gaps, privateSubtree } = directoryChainGaps(dirname(path), what, policy);
  const gap = requireLocalRecordAccess() === "posix" ? protectionGap(path, entry, { policy, privateAncestor: privateSubtree && resolve(path) === path }) : undefined;
  if (gap) gaps.unshift(gap);
  if (gaps.length) throw protectionRefusal(what, gaps, path, config);
}

/** {@link protectedLocalEntry} for a directory together with the named entries in it, read together
 *  so one refusal names each gap in the directory, its entries and the directories above it. */
export function protectedLocalEntries(directory: string, names: readonly string[], what = "the path", policy?: ProtectedPathPolicy): void {
  const posix = requireLocalRecordAccess() === "posix";
  const { gaps, privateSubtree } = directoryChainGaps(dirname(directory), what, policy);
  if (posix) gaps.unshift(...[directory, ...names.map((name) => join(directory, name))].flatMap((path, index) => protectionGap(path, lstatSync(path), { policy, privateAncestor: index === 0 && privateSubtree && resolve(directory) === directory }) ?? []));
  if (gaps.length) throw protectionRefusal(what, gaps);
}

/** Every gap on `path` and the directories above it, deepest first. */
function directoryChainGaps(path: string, what: string, policy?: ProtectedPathPolicy, descriptors?: ReadonlyMap<string, number>): { gaps: ProtectionGap[]; privateAncestor: boolean; privateSubtree: boolean } {
  const posix = requireLocalRecordAccess() === "posix";
  const gaps: ProtectionGap[] = [];
  const parents = [path];
  for (let parent = path; dirname(parent) !== parent;) {
    parent = dirname(parent);
    parents.push(parent);
  }
  let privateAncestor = false, privateSubtree = false;
  // On Linux, an extended access ACL's mask occupies the group mode bits. If neither group nor
  // other has search permission, an ACL cannot give it to a named user either.
  const checkSearch = posix && process.platform === "linux" && resolve(path) === path;
  for (const parent of parents.reverse()) {
    const directory = descriptors ? fstatSync(descriptors.get(parent)!) : lstatSync(parent);
    if (!directory.isDirectory() && !directory.isSymbolicLink()) throw new CommandFailure("refused", "PERMISSION_DENIED", `${what} is not protected against other local writers: ${parent} is not a directory`, { target: { path: parent } });
    privateAncestor = privateSubtree;
    const gap = posix ? protectionGap(parent, directory, { ancestor: true, policy, privateAncestor }) : undefined;
    if (gap) gaps.push(gap);
    if (checkSearch && !gap && directory.isDirectory() && (directory.mode & 0o011) === 0) privateSubtree = true;
  }
  return { gaps: gaps.reverse(), privateAncestor, privateSubtree };
}

/** The one folder on the way to `paths` whose write access for others can be taken away so that all of them pass, or nothing when
 *  more than one folder stands in the way or one needs another change. `descriptors` holds every folder of each path, opened. */
export function directoryWriteRepair(paths: readonly string[], descriptors: ReadonlyMap<string, number>): { path: string; remove: number; group?: string } | undefined {
  const uid = process.geteuid?.();
  if (process.platform !== "linux" || !uid || uid !== process.getuid?.()) return;
  const policy: ProtectedPathPolicy = {
    uid,
    privateGroupGap: gid => privateGroupGap(systemAccounts, uid, gid),
    extendedAcl: entry => systemAcl({ fd: descriptors.get(entry)! }),
  };
  const gaps = new Map(paths.flatMap(path => directoryChainGaps(path, "the folder", policy, descriptors).gaps).map(gap => [gap.path, gap]));
  const [gap] = gaps.values();
  if (!gap || gaps.size !== 1) return;
  const fd = descriptors.get(gap.path)!;
  if (!gap.owned || gap.reason.includes(PROOF_UNAVAILABLE) || !["o-w", "g-w", "go-w"].includes(gap.fix) || systemAcl({ fd }) !== "") return;
  const { gid, mode } = fstatSync(fd);
  if (mode & 0o5000 || ((mode & 0o2000) && gid !== process.getegid?.() && !process.getgroups?.().includes(gid))) return;
  if (gap.fix !== "g-w") return { path: gap.path, remove: gap.fix === "go-w" ? 0o022 : 0o002 };
  const row = systemAccounts.group(gid);
  groupMembers(row, gid); // Require exactly one entry that names the checked gid.
  const group = row.split(":", 1)[0]!;
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(group)) return;
  return { path: gap.path, remove: 0o020, group };
}

export function protectedCredentialReference(path: string): void {
  const access = requireLocalRecordAccess();
  try {
    if (access === "windows-acl") {
      if (!statSync(path).isFile()) throw new CommandFailure("refused", "PERMISSION_DENIED", `the referenced credential ${path} must be a regular file; its bytes were not read`, { target: { path } });
    } else {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) {
        const exposure = stat.isFile() ? credentialFileExposure(path, stat) : undefined;
        throw new CommandFailure("refused", "PERMISSION_DENIED", `the referenced credential ${path} must be an owned private regular file; its bytes were not read`, { target: { path }, ...(exposure ? { remedy: exposure.remedy } : {}) });
      }
    }
    protectedLocalDirectory(dirname(path), "the credential reference");
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new CommandFailure("refused", "TARGET_NOT_FOUND", `the referenced credential ${path} does not exist`, { target: { path } });
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the referenced credential ${path} could not be checked (${code ?? "unreadable"}); its bytes were not read`, { target: { path } });
  }
}

/** Why a credential file is not private to this user, and the command that makes it private, or
 *  undefined when it is. The rule is {@link protectedCredentialReference}'s: an owned file with no
 *  group or other access. The Windows model has no POSIX owner or mode, so it reports nothing. */
export function credentialFileExposure(path: string, stat: Pick<Stats, "uid" | "mode">): { reason: string; remedy: string } | undefined {
  if (localRecordAccess() !== "posix") return undefined;
  if (stat.uid !== process.getuid!()) return { reason: "is owned by another account", remedy: `copy it to a file you own and run chmod 600 on the copy` };
  if ((stat.mode & 0o077) !== 0) return { reason: `is not private to you (mode ${(stat.mode & 0o777).toString(8).padStart(4, "0")})`, remedy: `chmod 600 ${shellPath(path)}` };
  return undefined;
}

/** Explicit exports stay outside managed state; canonical credentials use their declared store kind. */
export function assertExternalCredentialExport(path: string, roots: readonly string[]): void {
  const output = resolve(path);
  if (output.split(sep).some((part) => part.toLowerCase() === ".cotal")) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "explicit credential exports cannot create or replace managed .cotal files; choose a separate private output path");
  for (const managed of [homeCotalDir(), ...roots.map((root) => join(root, ".cotal"))]) {
    const child = relative(resolve(managed), output);
    if (child === "" || child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "explicit credential exports cannot write inside managed workstation state; choose a separate private output path");
  }
}

export function decodeLocalJson(bytes: Buffer): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new CommandFailure("refused", "SCHEMA_INVALID", "local record input is not valid UTF-8 JSON; document contents are not echoed"); }
}

/** A saved record's bytes as JSON. A record that does not parse, as an interrupted write or a full disk
 *  can leave it, is never reset. When `step` names a way out, the refusal names the record's path and
 *  that step: a service instance record's is the move that sets it aside, and a store can pass its own.
 *  Every other record keeps the plain refusal and no step: an intent, a unit action or a supervisor
 *  receipt can be what holds a native step back, so nothing here says to move it. */
function decodeSavedRecord(bytes: Buffer, path: string, step: () => string | undefined): unknown {
  try { return decodeLocalJson(bytes); }
  catch (error) {
    const remedy = step();
    if (remedy === undefined) throw error;
    throw new CommandFailure("refused", "SCHEMA_INVALID", `the saved local record ${path} is not valid JSON, as an interrupted write or a full disk can leave it; nothing was inferred from it and it was left as it is`, { target: { path }, remedy });
  }
}

/** Workstation records only. Providers are never imported and revisions confer no native authority. */
export class ProtectedRecordStore<T> {
  constructor(
    readonly namespace: "endpoints" | "services" | "credentials",
    readonly space: string,
    readonly validate: (value: unknown, checkReferences: boolean) => T,
    readonly family?: "definitions" | "instances" | "supervisors" | "install-intents" | "uninstall-intents" | "unit-actions" | "exports",
    /** The way out for a record of this store that does not parse, named with its path; undefined keeps the plain refusal. */
    readonly unreadable?: (name: string, path: string) => string | undefined,
  ) {}

  directory(create = false): string | undefined {
    return this.directoryAt(homeCotalDir(), create);
  }

  readDirectoryAt(home: string): string | undefined {
    return this.directoryAt(home, false);
  }

  private directoryAt(home: string, create: boolean): string | undefined {
    const access = requireLocalRecordAccess();
    if (create) prepareCotalHomeForWrite();
    try { privateDirectory(home, access); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!create) return undefined;
      mkSecretDir(home); privateDirectory(home, access);
    }
    home = protectedResolvedDirectory(home, "the Cotal home");
    const segments = [this.namespace, spaceKey(this.space), ...(this.family ? [this.family] : [])];
    const paths = segments.map((_, index) => join(home, ...segments.slice(0, index + 1)));
    // Windows has no create mode, so each store directory made here gets the private access list.
    const created = create && access === "windows-acl" ? paths.filter((path) => !existsSync(path)) : [];
    let found: string | null;
    // A read names a folder it may not enter, where it would otherwise fail with the raw error.
    try { found = create ? ensureDirNoSymlink(home, ...segments) : realDirNoSymlink(home, ...segments); }
    catch (error) { throw create ? error : storeFolderDenied(error, paths.at(-1)!); }
    if (!found) return undefined;
    for (const path of created) hardenPrivate(path, "dir");
    for (const path of paths) privateDirectory(path, access);
    return found;
  }

  read(name: string, home?: string): LocalRecordSnapshot<T> | undefined {
    localRecordName(name);
    const dir = home === undefined ? this.directory() : this.readDirectoryAt(home);
    if (!dir) return undefined;
    const path = join(dir, `${spaceKey(name)}.json`);
    const bytes = readLocalRecordSource(path, RECORD_LIMIT, true);
    if (!bytes) return undefined;
    const wrapper = localRecordObject(decodeSavedRecord(bytes, path, () => this.family === "instances"
      ? `move it aside, as mv ${shellPath(path)} ${shellPath(`${path}.old`)} does; Cotal then no longer tracks the process it recorded, so stop that process yourself if it still runs`
      : this.unreadable?.(name, path)), ["recordVersion", "revision", "value"]);
    if (wrapper.recordVersion !== 1) throw new CommandFailure("refused", "SCHEMA_INVALID", "saved local record version is unsupported; it was not reset");
    const revision = localRecordText(wrapper.revision, 200);
    const value = this.validate(wrapper.value, false);
    return { name, path, record: { recordVersion: 1, revision, value }, hash: createHash("sha256").update(bytes).digest("hex") };
  }

  list(): LocalRecordSnapshot<T>[] {
    const dir = this.directory();
    if (!dir) return [];
    const result: LocalRecordSnapshot<T>[] = [];
    let files: string[];
    try { files = readdirSync(dir); } catch (error) { throw storeFolderDenied(error, dir); }
    for (const file of files.sort()) {
      if (file.startsWith(".") || !file.endsWith(".json")) continue;
      const key = file.slice(0, -5);
      const name = Buffer.from(key, "hex").toString("utf8");
      if (!NAME.test(name) || spaceKey(name) !== key) throw new CommandFailure("refused", "SCHEMA_INVALID", "the local-record directory contains an invalid record name; it was not silently omitted");
      const row = this.read(name);
      if (!row) throw new CommandFailure("refused", "CONFLICT", "a local record disappeared during enumeration; a complete empty inventory was not inferred");
      result.push(row);
    }
    return result;
  }

  /** Hold the cooperative writer lock while a native action uses this exact local revision. */
  pin(expected: LocalRecordSnapshot<T>): { check(): void; release(): void } {
    const dir = this.directory();
    if (!dir) throw new CommandFailure("refused", "CONFLICT", "the selected local-record store disappeared");
    const lock = storeLock(join(dir, `.${spaceKey(expected.name)}.lock`), "pinned local record");
    const check = () => {
      const current = this.read(expected.name);
      if (!current || current.record.revision !== expected.record.revision || current.hash !== expected.hash) throw new CommandFailure("refused", "CONFLICT", "the selected local record changed; no new native request was submitted");
    };
    try { check(); } catch (error) { lock.release(); throw error; }
    return { check, release: () => lock.release() };
  }

  /** Cooperative CLI writers compare revision and exact bytes under the private per-name lock. */
  commit(name: string, expected: LocalRecordSnapshot<T> | undefined, value: T | undefined, beforeCommit?: () => void): SavedLocalRecord<T> | undefined {
    localRecordName(name);
    if (value !== undefined) this.validate(value, true);
    const dir = this.directory(value !== undefined);
    if (!dir) throw new CommandFailure("refused", "CONFLICT", "the local-record store disappeared before commit");
    const path = join(dir, `${spaceKey(name)}.json`);
    const lock = storeLock(join(dir, `.${spaceKey(name)}.lock`), "local record write");
    try {
      const current = this.read(name);
      if (expected ? !current || expected.record.revision !== current.record.revision || expected.hash !== current.hash : current !== undefined) throw new CommandFailure("refused", "CONFLICT", "the local record changed; nothing was replaced or removed");
      beforeCommit?.();
      if (value === undefined) { if (!current) throw new CommandFailure("refused", "CONFLICT", "the local record no longer exists"); unlinkSync(path); return undefined; }
      const record: SavedLocalRecord<T> = { recordVersion: 1, revision: randomUUID(), value };
      writeSecretFileAtomic(path, JSON.stringify(record, null, 2) + "\n");
      return record;
    } finally { lock.release(); }
  }
}
