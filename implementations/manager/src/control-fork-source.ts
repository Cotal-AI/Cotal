import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, statfsSync, unlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { controlCall, LOCAL_FORK_FILE_DIR, LOCAL_FORK_FILE_MAX_BYTES, LOCAL_FORK_FILE_TOKEN, LOCAL_FORK_ROW_MAX_BYTES, LOCAL_FORK_SNAPSHOT_MAX_BYTES, type ControlEndpoint, type LocalForkSnapshotFile } from "@cotal-ai/core";

const MAX_WIRE_BYTES = Math.ceil(LOCAL_FORK_SNAPSHOT_MAX_BYTES / 3) * 4 + 2048;
const FILE_CAPTURE_MS = 30_000;
const STALE_STAGE_MS = 120_000;
const MAX_ACTIVE_STAGES = 4;
let liveSnapshots = 0;
const FILE_UNAVAILABLE = "The live session is not ready to copy. Open the source conversation again and retry.";

export type LiveForkPin = { actor: string; uid: string; runtimeId: string };

type LiveForkReply = { sessionId: string; revision: string; snapshot?: Buffer; snapshotFile?: LocalForkSnapshotFile; fileBytes?: number } | { refusal: string };

/** Probe file capability first. An older seat can still answer the original inline request. */
export async function listLocalForkSource(endpoint: ControlEndpoint, directory: string, runtimeId: string, fileCapable: boolean): Promise<LiveForkReply> {
  if (fileCapable) {
    const file = await readLocalForkSource(endpoint, directory, runtimeId, undefined, true);
    if (file) return file;
  }
  return await readLocalForkSource(endpoint, directory, runtimeId, undefined, undefined, fileCapable) || { refusal: fileCapable ?
      "The selected live session is not available for a fork. Update the source seat if it does not support copying conversations above 2 MiB." :
      "the selected live session is not available for a fork" };
}

function parseReply(text: string, runtimeId: string, ceiling: number, inlineFallback = false): { refusal: string } |
  { sessionId: string; revision: string; snapshot?: unknown; fileBytes?: unknown } | undefined {
  const reply = JSON.parse(text) as { ok?: unknown; runtimeId?: unknown; sessionId?: unknown; revision?: unknown; snapshot?: unknown; fileBytes?: unknown; tooLarge?: unknown; rowTooLarge?: unknown; fileUnavailable?: unknown };
  if (reply.runtimeId !== runtimeId) return undefined;
  if (reply.ok === false && reply.fileUnavailable === true) return { refusal: FILE_UNAVAILABLE };
  if (reply.ok === false && typeof reply.rowTooLarge === "number" && Number.isSafeInteger(reply.rowTooLarge) && reply.rowTooLarge > LOCAL_FORK_ROW_MAX_BYTES)
    return { refusal: `The live transcript has a record of at least ${reply.rowTooLarge} bytes; the validation limit is ${LOCAL_FORK_ROW_MAX_BYTES} bytes per record.` };
  if (reply.ok === false && typeof reply.tooLarge === "number" && Number.isSafeInteger(reply.tooLarge) && reply.tooLarge > ceiling)
    // Older seats only returned ok:false. This size reply proves the file-capable seat was unavailable.
    return { refusal: inlineFallback ? FILE_UNAVAILABLE : `The live transcript is ${reply.tooLarge} bytes; the local copy limit is ${ceiling} bytes.` };
  if (reply.ok !== true || typeof reply.sessionId !== "string" || !reply.sessionId.length || reply.sessionId.length > 512 ||
    typeof reply.revision !== "string" || !/^[a-f0-9]{64}$/.test(reply.revision)) return undefined;
  return { ...reply, sessionId: reply.sessionId, revision: reply.revision };
}

/** The private folder of this account that copies of sessions pass through. */
export function stageRoot(): string {
  const home = realpathSync(userInfo().homedir);
  const owner = process.getuid!();
  const info = lstatSync(home);
  if (!info.isDirectory() || info.uid !== owner || (info.mode & 0o022) !== 0) throw new Error("The local account's home directory is not owner-controlled.");
  const root = join(home, LOCAL_FORK_FILE_DIR);
  try { mkdirSync(root, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const st = lstatSync(root);
  if (!st.isDirectory() || st.uid !== owner || (st.mode & 0o777) !== 0o700) throw new Error("The local fork directory is not private to this account.");
  return root;
}

/** Recover abandoned private stages after a Manager crash. Current stages remain bounded. */
function canStage(root: string): boolean {
  let active = 0;
  const staleBefore = Date.now() - STALE_STAGE_MS;
  for (const name of readdirSync(root)) {
    if (!LOCAL_FORK_FILE_TOKEN.test(name)) continue;
    const path = join(root, name);
    try {
      const st = lstatSync(path);
      if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o777) !== 0o700) continue;
      if (st.mtimeMs < staleBefore) rmSync(path, { recursive: true, force: true });
      else active++;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return active < MAX_ACTIVE_STAGES;
}

function openVerifiedSnapshot(path: string, size: number, revision: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || before.nlink !== 1n ||
        (before.mode & 0o777n) !== 0o600n || before.size !== BigInt(size)) throw new Error("The staged transcript is not a private complete file.");
    // Unlink while the Manager owns the only open descriptor; no later path lookup can substitute bytes.
    unlinkSync(path);
    const unlinked = fstatSync(fd, { bigint: true });
    const hash = createHash("sha256"), bytes = Buffer.allocUnsafe(128 * 1024);
    let last: number | undefined;
    for (let at = 0; at < size;) {
      const count = readSync(fd, bytes, 0, Math.min(bytes.length, size - at), at);
      if (!count) throw new Error("The staged transcript ended early.");
      hash.update(bytes.subarray(0, count));
      last = bytes[count - 1];
      at += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (unlinked.nlink !== 0n || after.nlink !== 0n || after.size !== before.size || after.ctimeNs !== unlinked.ctimeNs ||
        last !== 10 || hash.digest("hex") !== revision)
      throw new Error("The staged transcript does not match the approved complete revision.");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

async function captureFile(endpoint: ControlEndpoint, directory: string, runtimeId: string, revision: string, size: number): Promise<LiveForkReply | undefined> {
  const root = stageRoot();
  if (liveSnapshots >= MAX_ACTIVE_STAGES || !canStage(root)) return { refusal: "This computer is already copying several live conversations. Try again after those copies finish." };
  const disk = statfsSync(root, { bigint: true });
  // The handoff descriptor and independent fork can coexist on this disk.
  if (disk.bavail * disk.bsize < BigInt(size) * 2n) return { refusal: `The live transcript is ${size} bytes, and this computer has too little free space to copy it.` };
  const token = `fork-${randomBytes(16).toString("hex")}`;
  const staging = join(root, token);
  mkdirSync(staging, { mode: 0o700 });
  liveSnapshots++;
  let opened: number | undefined;
  try {
    const text = await controlCall(endpoint, { op: "fork-source", directory, revision, file: token }, { timeoutMs: FILE_CAPTURE_MS, maxReplyBytes: 2048 });
    const reply = parseReply(text, runtimeId, LOCAL_FORK_FILE_MAX_BYTES);
    if (!reply || "refusal" in reply) return reply;
    if (reply.revision !== revision || reply.fileBytes !== size || reply.snapshot !== undefined) return undefined;
    opened = openVerifiedSnapshot(join(staging, "snapshot"), size, revision);
    const fd = opened;
    let closed = false;
    return { sessionId: reply.sessionId, revision, snapshotFile: { fd, size, close() {
      if (closed) return;
      closed = true;
      liveSnapshots--;
      closeSync(fd);
    } } };
  } finally {
    if (opened === undefined) liveSnapshots--;
    try { rmSync(staging, { recursive: true, force: true }); }
    catch (error) { if (opened !== undefined) { liveSnapshots--; closeSync(opened); } throw error; }
  }
}

/** Read only through the seat's per-launch local exchange. The signed Manager caller never sees
 * this reply. Require the connector process's own runtime ID, independent of roster freshness. */
export async function readLocalForkSource(endpoint: ControlEndpoint, directory: string, runtimeId: string, revision?: string, file?: true | number, inlineFallback = false): Promise<LiveForkReply | undefined> {
  if ((typeof file === "number" && revision === undefined) || (file === true && revision !== undefined)) return undefined;
  try {
    if (typeof file === "number" && revision !== undefined) {
      if (!Number.isSafeInteger(file) || file < 1 || file > LOCAL_FORK_FILE_MAX_BYTES) return undefined;
      return await captureFile(endpoint, directory, runtimeId, revision, file);
    }
    const text = await controlCall(endpoint, { op: "fork-source", directory, ...(revision !== undefined && { revision }), ...(file === true && { file: true }) },
      { timeoutMs: file === true ? FILE_CAPTURE_MS : 8_000, maxReplyBytes: revision === undefined ? 2048 : MAX_WIRE_BYTES });
    const reply = parseReply(text, runtimeId, file === true ? LOCAL_FORK_FILE_MAX_BYTES : LOCAL_FORK_SNAPSHOT_MAX_BYTES, inlineFallback);
    if (!reply || "refusal" in reply) return reply;
    if (revision === undefined) {
      if (reply.snapshot !== undefined) return undefined;
      const fileBytes = reply.fileBytes;
      if (file === true && typeof fileBytes === "number" && Number.isSafeInteger(fileBytes) && fileBytes > 0 && fileBytes <= LOCAL_FORK_FILE_MAX_BYTES)
        return { sessionId: reply.sessionId, revision: reply.revision, fileBytes };
      return file === true || fileBytes !== undefined ? undefined : { sessionId: reply.sessionId, revision: reply.revision };
    }
    if (reply.revision !== revision || typeof reply.snapshot !== "string") return undefined;
    const snapshot = Buffer.from(reply.snapshot, "base64");
    if (!snapshot.length || snapshot.length > LOCAL_FORK_SNAPSHOT_MAX_BYTES || snapshot.toString("base64") !== reply.snapshot ||
      createHash("sha256").update(snapshot).digest("hex") !== revision) return undefined;
    return { sessionId: reply.sessionId, revision, snapshot };
  } catch {
    return typeof file === "number" ? { refusal: "The private live transcript copy could not be completed or verified. Open the source conversation again and retry." } : undefined;
  }
}
