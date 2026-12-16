import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WIN_PIPES = "\\\\.\\pipe\\";
const WIN_PREFIX = "cotal-claude-wake-";

/** Where this user's sockets live: a private directory, or Windows' pipe namespace. */
export function wakeDir(): string {
  if (process.platform === "win32") return WIN_PIPES;
  const uid = process.getuid!();
  const dir = join(tmpdir(), `cotal-claude-wake-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) throw new Error(`${dir} is not a private directory of this user's`);
  return dir;
}

const entryName = (claudePid: number, serverPid: number) =>
  process.platform === "win32" ? `${WIN_PREFIX}${claudePid}-${serverPid}` : `${claudePid}-${serverPid}.sock`;
export const WAKE_ENTRY = process.platform === "win32" ? new RegExp(`^${WIN_PREFIX}(\\d+)-(\\d+)$`) : /^(\d+)-(\d+)\.sock$/;

export function wakeServerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The socket server `serverPid` opens for the Claude Code process `claudePid`. */
export function wakeSocketPath(claudePid: number, serverPid: number = process.pid): string {
  const dir = wakeDir();
  return process.platform === "win32" ? `${dir}${entryName(claudePid, serverPid)}` : join(dir, entryName(claudePid, serverPid));
}

/** The feed sockets of the Claude Code process `claudePid` whose server is running, one per server. */
export function wakeSockets(claudePid: number, exclude?: ReadonlySet<number>): string[] {
  return readdirSync(wakeDir()).flatMap((name) => {
    const m = WAKE_ENTRY.exec(name);
    const pid = Number(m?.[2]);
    return m?.[1] === String(claudePid) && !exclude?.has(pid) && wakeServerAlive(pid) ? [wakeSocketPath(claudePid, pid)] : [];
  });
}

/** Lifecycle requests use a separate socket so an event relay is never mistaken for a wake reader. */
export function nativeSocketPath(feed: string): string {
  return `${feed}.native`;
}
