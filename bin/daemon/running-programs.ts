/** What the running programs of this account name, for the removal of old private copies of Cotal (./old-runtimes.ts). A command line and an environment
 *  can hold secrets, so they are only compared, and nothing of them reaches a log or an error. */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { uptime } from "node:os";
import { basename, join } from "node:path";
import { system32 } from "./install-win32.js";
import { windowsPowerShellModules } from "./windows-powershell-modules.js";

/** Why a pass removes nothing. */
export class Stopped extends Error {}

export interface Programs {
  /** The keys that a program of this account names, out of those asked for. */
  readonly used: ReadonlySet<string>;
  /** When each open chat was started. */
  readonly chats: readonly number[];
  /** Windows only, where no program can read the environment of another one: when each sign-in to the computer began that has a program of this
   *  account, of Cotal or of a chat app. */
  readonly signIns?: readonly number[];
  /** A program that can't be looked at and that may be Cotal's. */
  readonly unread?: string;
}

/** The names that a program started from a copy can have: Node's own, those of Node's main thread, the broker, and Cotal's scripts. */
const OURS = /^(?:cotal|node|MainThread|nats-server)/;
/** The chat apps whose hooks name a copy by its path. */
const CHATS = new Set(["claude", "codex"]);
/** macOS names a program after its file, and Claude Code's own installer names that file after the version. */
const MAC_CHAT = /^(?:claude|codex|\d+\.\d+\.\d+)(?= )/;
const WINDOWS_OURS = /^(?:cotal|node|nats-server|claude|codex)/i;

/** A path names a copy by its key, in whatever way the folders above it are written. */
export function namedKeys(text: string, keys: readonly string[], into: Set<string>): void {
  const lower = text.toLowerCase();
  for (const key of keys) if (lower.includes(key)) into.add(key);
}

const ended = (error: unknown): boolean => ["ENOENT", "ENOTDIR", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");

/** What the programs name in their files, their folder, their memory map, their command line and their environment. */
export function linuxPrograms(keys: readonly string[], proc = "/proc", uid = process.getuid!()): Programs {
  const used = new Set<string>(), chats: number[] = [];
  let unread: string | undefined;
  const boot = Number(/^btime (\d+)$/m.exec(readFileSync(join(proc, "stat"), "utf8"))![1]);
  for (const pid of readdirSync(proc)) {
    if (!/^\d+$/.test(pid)) continue;
    const at = (file: string) => join(proc, pid, file);
    let comm: string | undefined;
    try {
      if (Number(/^Uid:\s+(\d+)/m.exec(readFileSync(at("status"), "utf8"))?.[1]) !== uid) continue;
      comm = readFileSync(at("comm"), "utf8").trim();
      if (CHATS.has(comm)) {
        const stat = readFileSync(at("stat"), "utf8");
        // The 22nd field, counted behind the program's name, in hundredths of a second since the start of the system.
        chats.push((boot + Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) / 100) * 1000);
      }
      for (const link of ["exe", "cwd"]) namedKeys(readlinkSync(at(link)), keys, used);
      for (const file of ["maps", "cmdline", "environ"]) namedKeys(readFileSync(at(file), "latin1"), keys, used);
    } catch (error) {
      if (ended(error)) continue;
      if (comm === undefined || OURS.test(comm)) unread ??= comm ?? "a program without a readable name";
    }
  }
  return { used, chats, ...(unread === undefined ? {} : { unread }) };
}

type List = (program: string, args: readonly string[]) => string;

/** What a program of the system prints. The error of a call that failed carries what was printed until then, so it goes no further than here. */
export const listed: List = (program, args) => {
  try { return execFileSync(program, args, { encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: { ...process.env, LC_ALL: "C" } }); }
  catch { throw new Stopped(`${basename(program)} could not list the running programs`); }
};

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return !ended(error); }
}

/** What the programs name in their files, their folder, their command line and their environment. */
export function macPrograms(keys: readonly string[], list: List = listed, uid = process.getuid!()): Programs {
  const used = new Set<string>(), chats: number[] = [], now = Date.now();
  const programs = list("/bin/ps", ["-E", "-ww", "-x", "-U", String(uid), "-o", "pid=,stat=,etime=,ucomm=,command="]);
  const files = list("/usr/sbin/lsof", ["-w", "-n", "-P", "-u", String(uid), "-F", "pn"]);
  for (const text of [programs, files]) namedKeys(text, keys, used);
  const withFiles = new Set([...files.matchAll(/^p(\d+)$/gm)].map(([, pid]) => Number(pid)));
  let unread: string | undefined, self = false;
  for (const [, pid, state, days, hours, minutes, seconds, program] of programs.matchAll(/^ *(\d+) +(\S+) +(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+) +(.+)$/gm)) {
    self ||= Number(pid) === process.pid;
    const chat = MAC_CHAT.test(program!);
    if (state!.startsWith("Z") || !chat && !OURS.test(program!)) continue;
    if (chat) chats.push(now - (((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000);
    // macOS leaves the environment of a program out instead of refusing it.
    if (!/ (?:HOME|PATH)=/.test(program!) || !withFiles.has(Number(pid)) && running(Number(pid))) unread ??= program!.split(" ")[0]!;
  }
  if (!self || !withFiles.has(process.pid)) throw new Stopped("macOS did not list all running programs");
  return { used, chats, ...(unread === undefined ? {} : { unread }) };
}

interface WindowsProgram { readonly pid: number; readonly name: string; readonly session: number; readonly since: number | null; readonly program: string | null; readonly command: string | null }

const WINDOWS_LIST = `${windowsPowerShellModules("Utility", "CimCmdlets")}$rows=@(Get-CimInstance Win32_Process -Property ProcessId,Name,SessionId,CreationDate,ExecutablePath,CommandLine|ForEach-Object{@{pid=[long]$_.ProcessId;name=$_.Name;session=[long]$_.SessionId;since=$(if($_.CreationDate){[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds()});program=$_.ExecutablePath;command=$_.CommandLine}})
ConvertTo-Json -Compress -InputObject $rows`;

/** What the programs name as their file and in their command line, and since when somebody is signed in. Windows shows a command line only to those who may
 *  look into the program, so a sign-in with one that can be read is taken as this account's. A program got its environment after its sign-in began. */
export function windowsPrograms(keys: readonly string[], list: List = listed, started = Date.now() - uptime() * 1000): Programs {
  const text = list(system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_LIST, "utf16le").toString("base64")]);
  let rows: readonly WindowsProgram[];
  // The error of a text that is no JSON quotes it.
  try { rows = JSON.parse(text.replace(/^﻿/, "")) as WindowsProgram[]; } catch { rows = []; }
  if (!Array.isArray(rows) || !rows.some(row => row.pid === process.pid)) throw new Stopped("Windows did not list all running programs");
  const used = new Set<string>(), signIns = new Map<number, number>();
  let unread: string | undefined;
  for (const { name, session, program, command } of rows) {
    const ours = WINDOWS_OURS.test(name);
    if (ours && !command) unread ??= name;
    namedKeys(`${program ?? ""}\n${command ?? ""}`, keys, used);
    // Services and programs without a window share the one that began with the computer.
    if (ours || command) signIns.set(session, session === 0 ? started : Math.min(...rows.filter(row => row.session === session).map(row => row.since ?? Number.NaN)));
  }
  if ([...signIns.values()].some(Number.isNaN)) throw new Stopped("Windows did not say since when somebody is signed in");
  return { used, chats: [], signIns: [...signIns.values()], ...(unread === undefined ? {} : { unread }) };
}

export const runningPrograms = process.platform === "win32" ? windowsPrograms : process.platform === "darwin" ? macPrograms : linuxPrograms;
