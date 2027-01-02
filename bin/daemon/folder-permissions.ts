import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, statfsSync, unlinkSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { globalConfigDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { CommandFailure, directoryWriteRepair, isCommandFailure, protectedLocalDirectory, protectedResolvedDirectory, readLocalRecordSource, shellPath, windowsFolderPermissions, windowsFolderReviewFile } from "@cotal-ai/workspace";
import { withPrivateRepairLock } from "./agent-app-admission.js";
import { openConnectorFolder } from "./connector-folder.js";
import { checkDir, daemonUserServiceEnv, linuxDaemonRuntimeChoice } from "./endpoint.js";
import { assertSystemdSourceDirectory, systemdUserUnitDirectory } from "./install-cli-helpers.js";

const STEP = "folder-permissions";
const CONSENT = "fix-file-access";
const REVIEW_MS = 10 * 60_000;
const OPEN_PHYSICAL_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const LOCAL_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]); // ext, XFS, Btrfs, tmpfs
/** Which folder this is, and who may do what in it. Not when it last changed: a browser that makes its own folder in `~/.config` while
 *  the question is open changes nothing the person was asked about. */
function directoryIdentity(st: BigIntStats) {
  return [st.dev, st.ino, st.uid, st.gid, st.mode, st.birthtimeNs].map(String);
}
const mount = (fd: number) => /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stale = () => new CommandFailure("refused", "CONFLICT", "Something changed since this check, or it's more than 10 minutes old. Check again. Nothing was changed.", { native: { code: "PLAN_CHANGED" } });

function supported(): boolean {
  if (process.platform !== "linux" || !process.geteuid?.() || process.geteuid() !== process.getuid?.()) return false;
  if (process.env.SNAP || process.env.SNAP_NAME || process.env.FLATPAK_ID || process.env.APPIMAGE || lstatSync("/.flatpak-info", { throwIfNoEntry: false })) return false;
  return /^\s*0\s+0\s+4294967295\s*$/.test(readFileSync("/proc/self/uid_map", "utf8"));
}

function reviewFile(): string {
  if (process.platform === "win32") return windowsFolderReviewFile();
  const runtime = linuxDaemonRuntimeChoice(process.env).dir;
  if (resolve(runtime) !== runtime) throw stale();
  protectedLocalDirectory(runtime);
  checkDir(runtime);
  return join(runtime, "cotal-folder-permissions.json");
}

/** The folders that others must not be able to change: the one with Cotal's settings, for agent apps, and the one systemd reads the
 *  background service from. */
interface Folders { readonly config: string; readonly unit?: string }
function foldersInUse(): Folders {
  const config = globalConfigDir();
  try { return { config, unit: systemdUserUnitDirectory(daemonUserServiceEnv()) }; }
  catch { return { config }; } // The user manager doesn't answer, and its folder isn't guessed.
}

/** What can't start, in the words of a sentence. */
const blocked = (service: boolean, apps: boolean) => service && apps ? "its background service or agent apps" : service ? "its background service" : "agent apps";

function checkedFolder({ config, unit }: Folders) {
  const home = homedir();
  const usable = (end: string) => {
    const rel = relative(home, end);
    return resolve(end) === end && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel) && end.length <= 4096 && !/[\p{C}\uFFFD]/u.test(end);
  };
  if (!isAbsolute(home) || resolve(home) !== home || !usable(config)) return;
  // systemd's folder may lie outside the home folder. Then the button covers only Cotal's settings.
  const service = unit !== undefined && usable(unit) ? unit : undefined, ends = service === undefined ? [config] : [config, service];
  const descriptors = new Map<string, number>();
  const close = () => { for (const fd of [...descriptors.values()].reverse()) closeSync(fd); };
  /** Open every folder on the way to `end`, up to the last one that exists. */
  const open = (end: string): string => {
    let current = "/";
    for (const part of end.slice(1).split("/")) {
      const next = join(current, part);
      if (!descriptors.has(next)) {
        try { descriptors.set(next, openSync(`/proc/self/fd/${descriptors.get(current)!}/${part}`, OPEN_PHYSICAL_DIRECTORY)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; throw error; }
      }
      current = next;
    }
    return current;
  };
  try {
    descriptors.set("/", openSync("/", OPEN_PHYSICAL_DIRECTORY));
    const found = ends.map(open);
    const gap = directoryWriteRepair(found, descriptors);
    if (!gap || (gap.path !== home && !gap.path.startsWith(`${home}/`))) { close(); return; }
    const target = descriptors.get(gap.path)!;
    const homeMount = mount(descriptors.get(home)!);
    for (const [path, fd] of descriptors) {
      if ((path === home || path.startsWith(`${home}/`)) && (!homeMount || mount(fd) !== homeMount || !LOCAL_FILESYSTEMS.has(statfsSync(`/proc/self/fd/${fd}`).type >>> 0))) { close(); return; }
    }
    const chain = [...descriptors].map(([path, fd]) => ({ path, identity: directoryIdentity(fstatSync(fd, { bigint: true })).slice(0, path === gap.path ? 6 : 5), mount: mount(fd) }));
    const mode = fstatSync(target).mode & 0o7777;
    const key = hash([chain, gap, mode]);
    const holds = (end?: string) => end === gap.path || end?.startsWith(`${gap.path}/`) === true;
    return { ...gap, config, found, service: holds(service), apps: holds(config), target, mode, key, chain, close };
  } catch { close(); return; }
}

function sameFolderChain(checked: NonNullable<ReturnType<typeof checkedFolder>>): boolean {
  try {
    return checked.chain.every(({ path, identity }) => {
      const st = lstatSync(path, { bigint: true });
      return st.isDirectory() && identity.every((value, index) => value === directoryIdentity(st)[index]);
    });
  } catch { return false; }
}

function oldReview(file: string): { digest: string; key: string; until: number } | undefined {
  try {
    const row = JSON.parse(readLocalRecordSource(file, 1024, true)?.toString() ?? "null");
    if (row && typeof row.digest === "string" && /^[0-9a-f]{64}$/.test(row.digest) && typeof row.key === "string" && row.until > Date.now()) return row;
  } catch { /* No locally issued review is available. */ }
}

/** Without a button: what stands in the way of a start, named by the checks that refuse it, with the command where one puts it right. */
function refusedFolders({ config, unit }: Folders) {
  const refused = (check: () => unknown): string[] => {
    try { check(); return []; }
    catch (error) {
      if (!isCommandFailure(error) || error.code !== "PERMISSION_DENIED") return [];
      const { path, paths } = (error.target ?? {}) as { path?: string; paths?: string[] };
      return paths ?? (path === undefined ? [] : [path]);
    }
  };
  const service = unit === undefined ? [] : refused(() => assertSystemdSourceDirectory(unit));
  const apps = refused(() => protectedResolvedDirectory(config, "the connector config folder"));
  const mine: string[] = [];
  const said = [...new Set([...service, ...apps])].map(path => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return `${path} is a link, and Cotal needs a real folder there.`;
    if (!stat.isDirectory()) return `${path} is a file, and Cotal needs a folder there.`;
    const own = stat.uid === process.getuid!();
    if ((stat.mode & 0o022) === 0) return own ? `Cotal can't use ${path}.` : `${path} belongs to another account.`;
    if (own) mine.push(path);
    return `${path} gives ${stat.mode & 0o002 ? "everybody on this computer" : "the people in its group"} write access.`;
  });
  if (!said.length) return;
  const command = mine.length === said.length ? ` Run in a terminal:\nchmod go-w ${mine.map(shellPath).join(" ")}` : "";
  const step = { step: "cotal-home", outcome: "needs-you", found: `${said.join(" ")} Cotal can't start ${blocked(service.length > 0, apps.length > 0)} until that is changed.${command}` };
  return { steps: [step], alone: alone(service.length > 0, step) } as const;
}

/** While others can change the folder of the service's file, Cotal changes nothing about the service. So that comes first, in a plan
 *  of its own, whose digest this is. */
const alone = (service: boolean, step: unknown) => service ? hash(step) : undefined;

/** On Windows Cotal can only name a folder outside its home. Changing who may use that is the person's own step. */
function namedConnectorFolder() {
  const open = openConnectorFolder();
  return open === undefined ? undefined : { steps: [{ step: "cotal-home", outcome: "needs-you", found: `${open} Cotal can't set up your agent apps until that is changed.` }], alone: undefined } as const;
}

type FolderRequest = { op: "repair-plan" | "repair-apply"; digest?: string; consent?: readonly string[]; space?: string; handover?: unknown };

/** Only the local desktop bridge can issue or consume this review. */
export async function desktopFolderPermissions(req: FolderRequest, signal: AbortSignal) {
  const apply = req.op === "repair-apply";
  const windows = process.platform === "win32";
  const folders = process.platform === "linux" ? foldersInUse() : undefined;
  const named = () => apply || req.space || req.handover ? undefined : windows ? namedConnectorFolder() : folders && refusedFolders(folders);
  let file: string;
  try {
    if (!windows && !supported()) return named();
    file = reviewFile();
  } catch { return named(); }
  if (apply && oldReview(file)?.digest !== req.digest) return;
  if (req.space || req.handover) { if (apply) throw stale(); return; }
  if (!apply && !(windows ? windowsFolderPermissions() : hasFolderGap(folders!))) return named();
  return withPrivateRepairLock(`${file}.lock`, async () => {
    if (reviewFile() !== file) throw stale();
    const issued = oldReview(file);
    if (apply && (!issued || issued.digest !== req.digest)) throw stale();
    if (apply && (req.consent?.length !== 1 || req.consent[0] !== CONSENT))
      throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${windows ? "Limiting access" : "Removing write access"} needs your approval. Nothing was changed.`, { native: { code: "CONSENT_REQUIRED" } });
    if (windows) {
      const checked = windowsFolderPermissions();
      if (!checked) { if (apply) throw stale(); return; }
      const { found, change, key } = checked;
      const step = { step: STEP, outcome: "fix", consent: CONSENT, found, change };
      if (!apply) return { ...issueReview(file, issued, key, step), alone: undefined };
      if (key !== issued!.key) throw stale();
      return checked.finish(file, step, stale, signal);
    }
    const checked = checkedFolder(folders!);
    if (!checked) { if (apply) throw stale(); return named(); }
    try {
      const who = checked.group ? `people in the group ${checked.group}` : "everybody on this computer";
      const found = `${checked.path} gives ${who} write access. ${checked.path === checked.config ? "This is Cotal's configuration folder." : "That isn't a Cotal folder."} Cotal can't start ${blocked(checked.service, checked.apps)} while others can change it.`;
      const step = { step: STEP, outcome: "fix", consent: CONSENT, found, change: `${found} Remove their write access?` };
      if (!apply) return { ...issueReview(file, issued, checked.key, step), alone: alone(checked.service, step) };
      if (checked.key !== issued!.key) throw stale();
      return finishFolder(checked, folders!, file, step);
    } finally { checked.close(); }
  }, signal);
}

function issueReview<T>(file: string, issued: ReturnType<typeof oldReview>, key: string, step: T) {
  const digest = issued?.key === key ? issued.digest : hash([key, randomBytes(32).toString("hex")]);
  writeSecretFileAtomic(file, JSON.stringify({ digest, key, until: Date.now() + REVIEW_MS }));
  return { digest, steps: [step] } as const;
}

function hasFolderGap(folders: Folders): boolean {
  const folder = checkedFolder(folders);
  folder?.close();
  return folder !== undefined;
}

function finishFolder(checked: NonNullable<ReturnType<typeof checkedFolder>>, folders: Folders, review: string, step: { step: string; outcome: string; found: string }) {
  const fresh = checkedFolder(folders);
  if (!fresh) throw stale();
  try {
    if (fresh.key !== checked.key || !sameFolderChain(fresh)) throw stale();
    unlinkSync(review);
    const mode = checked.mode & ~checked.remove;
    const changed = `Removed write access from ${checked.path}. To put it back, run chmod ${checked.mode.toString(8).padStart(4, "0")} ${shellPath(checked.path)}.`;
    try { fchmodSync(fresh.target, mode); }
    catch { throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "Cotal couldn't remove write access. Check the folder and try again."); }
    try {
      const target = fresh.chain.find(entry => entry.path === checked.path)!;
      target.identity[4] = String((parseInt(target.identity[4]!, 10) & ~0o7777) | mode);
      target.identity.length = 5;
      if (!sameFolderChain(fresh)) throw new Error();
      for (const folder of checked.found) protectedLocalDirectory(folder);
      if (!sameFolderChain(fresh)) throw new Error();
      return { steps: [{ ...step, changed }], repaired: true };
    } catch {
      return { steps: [{ ...step, changed, failed: "Cotal couldn't confirm the folder's permissions. Check again." }], repaired: false };
    }
  } finally { fresh.close(); }
}
