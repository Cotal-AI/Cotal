import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, statfsSync, unlinkSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { globalConfigDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { CommandFailure, directoryWriteRepair, protectedLocalDirectory, readLocalRecordSource, shellPath, windowsFolderPermissions, windowsFolderReviewFile } from "@cotal-ai/workspace";
import { withPrivateRepairLock } from "./agent-app-admission.js";
import { checkDir, linuxDaemonRuntimeChoice } from "./endpoint.js";

const STEP = "folder-permissions";
const CONSENT = "fix-file-access";
const REVIEW_MS = 10 * 60_000;
const OPEN_PHYSICAL_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const LOCAL_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]); // ext, XFS, Btrfs, tmpfs
function directoryIdentity(st: BigIntStats) {
  return [st.dev, st.ino, st.uid, st.gid, st.mode, st.ctimeNs].map(String);
}
const mount = (fd: number) => /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stale = () => new CommandFailure("refused", "CONFLICT", process.platform === "win32"
  ? "The folder or its permissions changed, the folder is in use, or this question is more than 10 minutes old. Check again. Nothing was changed."
  : "The folder or its permissions changed, or this question is more than 10 minutes old. Check again. Nothing was changed.", { native: { code: "PLAN_CHANGED" } });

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

function checkedFolder() {
  const home = homedir(), config = globalConfigDir();
  const rel = relative(home, config);
  if (!isAbsolute(home) || resolve(home) !== home || resolve(config) !== config || rel === ".." || rel.startsWith("../") || isAbsolute(rel) || config.length > 4096 || /[\p{C}\uFFFD]/u.test(config)) return;
  const descriptors = new Map<string, number>();
  const close = () => { for (const fd of [...descriptors.values()].reverse()) closeSync(fd); };
  try {
    let current = "/", fd = openSync(current, OPEN_PHYSICAL_DIRECTORY);
    descriptors.set(current, fd);
    for (const part of config.slice(1).split("/")) {
      fd = openSync(`/proc/self/fd/${fd}/${part}`, OPEN_PHYSICAL_DIRECTORY);
      current = join(current, part);
      descriptors.set(current, fd);
    }
    const gap = directoryWriteRepair(config, descriptors);
    if (!gap || (gap.path !== home && !gap.path.startsWith(`${home}/`))) { close(); return; }
    const target = descriptors.get(gap.path)!;
    const homeMount = mount(descriptors.get(home)!);
    for (const [path, fd] of descriptors) {
      if ((path === home || path.startsWith(`${home}/`)) && (!homeMount || mount(fd) !== homeMount || !LOCAL_FILESYSTEMS.has(statfsSync(`/proc/self/fd/${fd}`).type >>> 0))) { close(); return; }
    }
    const chain = [...descriptors].map(([path, fd]) => ({ path, identity: directoryIdentity(fstatSync(fd, { bigint: true })).slice(0, path === gap.path ? 6 : 5), mount: mount(fd) }));
    const mode = fstatSync(target).mode & 0o7777;
    const key = hash([chain, gap, mode]);
    return { ...gap, config, target, mode, key, chain, close };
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

type FolderRequest = { op: "repair-plan" | "repair-apply"; digest?: string; consent?: readonly string[]; space?: string; handover?: unknown };

/** Only the local desktop bridge can issue or consume this review. */
export async function desktopFolderPermissions(req: FolderRequest, signal: AbortSignal) {
  const apply = req.op === "repair-apply";
  const windows = process.platform === "win32";
  let file: string;
  try {
    if (!windows && !supported()) return;
    file = reviewFile();
  } catch { return; }
  if (apply && oldReview(file)?.digest !== req.digest) return;
  if (req.space || req.handover) { if (apply) throw stale(); return; }
  if (!apply && !(windows ? windowsFolderPermissions() : hasFolderGap())) return;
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
      if (!apply) return issueReview(file, issued, key, step);
      if (key !== issued!.key) throw stale();
      return checked.finish(file, step, stale, signal);
    }
    const checked = checkedFolder();
    if (!checked) { if (apply) throw stale(); return; }
    try {
      const who = checked.group ? `people in the group ${checked.group}` : "everybody on this computer";
      const found = `${checked.path} gives ${who} write access. ${checked.path === checked.config ? "This is Cotal's configuration folder." : "That isn't a Cotal folder."} Cotal can't start agent apps while others can change it.`;
      const step = { step: STEP, outcome: "fix", consent: CONSENT, found, change: `${found} Remove their write access?` };
      if (!apply) return issueReview(file, issued, checked.key, step);
      if (checked.key !== issued!.key) throw stale();
      return finishFolder(checked, file, step);
    } finally { checked.close(); }
  }, signal);
}

function issueReview<T>(file: string, issued: ReturnType<typeof oldReview>, key: string, step: T) {
  const digest = issued?.key === key ? issued.digest : hash([key, randomBytes(32).toString("hex")]);
  writeSecretFileAtomic(file, JSON.stringify({ digest, key, until: Date.now() + REVIEW_MS }));
  return { digest, steps: [step] } as const;
}

function hasFolderGap(): boolean {
  const folder = checkedFolder();
  folder?.close();
  return folder !== undefined;
}

function finishFolder(checked: NonNullable<ReturnType<typeof checkedFolder>>, review: string, step: { step: string; outcome: string; found: string }) {
  const fresh = checkedFolder();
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
      protectedLocalDirectory(checked.config);
      if (!sameFolderChain(fresh)) throw new Error();
      return { steps: [{ ...step, changed }], repaired: true };
    } catch {
      return { steps: [{ ...step, changed, failed: "Cotal couldn't confirm the folder's permissions. Check again." }], repaired: false };
    }
  } finally { fresh.close(); }
}
