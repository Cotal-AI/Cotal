/**
 * Which Jcode daemon the seat's bridge talks to, for `session-steer`. The bridge connects to the
 * daemon socket in the seat's private runtime directory, so the daemon that counts is the process
 * listening on that exact socket, not what `servers.json` records. On Linux the connector finds it
 * from `/proc/net/unix` and the processes' socket fds. It must carry this launch's identity token,
 * and its own executable must report a served release. That read is cached by pid, start time and
 * the file the process runs.
 *
 * Every check runs before every send and never throws: a failure is a reason, and a reason turns
 * the command off. On a platform where the connector cannot find the process, it is off.
 */
import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { probeJcodeRelease } from "./host-support.js";
import { launchIdentityProof, processRuns, processStat, type ProcessIdentity, type ProcessIdentityProbe } from "./private-lifecycle.js";
import { SESSION_STEER_JCODE_RELEASES } from "./session-steer.js";

/** The process table reads the check makes, injectable for a test. */
export interface DaemonPeerProbe {
  /** The text of `/proc/net/unix`. */
  unixTable(): string;
  /** Every pid in `/proc`. */
  pids(): unknown[];
  /** The link targets of `pid`'s open fds. */
  fds(pid: number): string[];
  realpath(path: string): string;
  /** The start token of `pid`, or undefined when it is gone. */
  start(pid: number): string | undefined;
  /** The file `pid` runs. An exec in place keeps the pid and start token, not this. */
  exe(pid: number): string;
}

const procProbe: DaemonPeerProbe = {
  unixTable: () => readFileSync("/proc/net/unix", "utf8"),
  pids: () => readdirSync("/proc").filter((n) => /^\d+$/u.test(n)).map(Number),
  fds: (pid) => {
    const out: string[] = [];
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        out.push(readlinkSync(`/proc/${pid}/fd/${fd}`));
      } catch {
        /* closed between the list and the read */
      }
    }
    return out;
  },
  realpath: (path) => realpathSync(path),
  start: (pid) => processStat(pid)?.start,
  exe: (pid) => readlinkSync(`/proc/${pid}/exe`),
};

/** A release archive's wrapper sets the payload's library path, so the read reuses the daemon's own. */
function libraryPath(exe: string): NodeJS.ProcessEnv {
  try {
    const entry = readFileSync(exe.replace(/exe$/u, "environ"), "utf8").split("\0").find((e) => e.startsWith("LD_LIBRARY_PATH="));
    return entry ? { LD_LIBRARY_PATH: entry.slice("LD_LIBRARY_PATH=".length) } : {};
  } catch {
    return {};
  }
}

/** `__SO_ACCEPTCON`: the socket listens. */
const ACCEPTING = 0x10000;
/** Every positive pid, 1 included: `/proc` always lists it. */
const isPid = (pid: unknown): pid is number => Number.isSafeInteger(pid) && (pid as number) > 0;

/** The inodes of the sockets listening at `socket`'s path. */
export function listeningInodes(table: string, socket: string, realpath: (p: string) => string): string[] {
  const want = realpath(socket);
  const name = basename(socket);
  const inodes = new Set<string>();
  for (const line of table.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/u);
    if (f.length < 8 || f[7]!.startsWith("@")) continue;
    if ((parseInt(f[3]!, 16) & ACCEPTING) === 0) continue;
    const bound = f.slice(7).join(" ");
    if (basename(bound) !== name) continue;
    let path: string;
    try {
      path = realpath(bound);
    } catch {
      continue;
    }
    if (path === want) inodes.add(f[6]!);
  }
  return [...inodes];
}

export interface JcodeDaemonCheckOptions {
  /** The daemon socket the bridge connects to: `run/jcode.sock` in the private home. */
  socket: string;
  /** The bridge this launch spawned. */
  bridge: ProcessIdentity;
  /** This launch's identity token. */
  identity: string;
  /** Told when a release read finishes, so presence can follow. */
  changed?: () => void;
  readRelease?: (exe: string) => Promise<string | undefined>;
  probe?: DaemonPeerProbe;
  identityProbe?: ProcessIdentityProbe;
  platform?: NodeJS.Platform;
}

export interface JcodeDaemonCheck {
  /** Why the daemon behind the bridge does not serve `session-steer`, or undefined when it does. */
  reason(): string | undefined;
  /** The release the serving daemon's executable reported, once read. */
  release(): string | undefined;
  /** Start the release read for the current daemon and wait for it, at most `ms`. */
  prime(ms: number): Promise<void>;
}

interface Peer {
  inode: string;
  pid: number;
  start: string;
}

/** Whether `pid` holds `target`. A pid whose fds cannot be read is skipped, not a refusal. */
const holds = (probe: DaemonPeerProbe, pid: number, target: string): boolean => {
  try {
    return probe.fds(pid).includes(target);
  } catch {
    return false;
  }
};

/** The one process listening on `socket`, or why there is none. `last` is reused while it holds. */
function socketPeer(probe: DaemonPeerProbe, socket: string, last: Peer | undefined): Peer | string {
  const inodes = listeningInodes(probe.unixTable(), socket, probe.realpath);
  if (inodes.length === 0) return "nothing listens on the Jcode daemon socket the bridge connects to";
  if (inodes.length > 1) return "more than one socket listens at the Jcode daemon's path, so the daemon behind the bridge is unknown";
  const inode = inodes[0]!;
  const target = `socket:[${inode}]`;
  if (last && last.inode === inode && probe.start(last.pid) === last.start && holds(probe, last.pid, target)) return last;
  const holders: number[] = [];
  for (const pid of probe.pids()) {
    if (!isPid(pid)) return `the process table names a malformed pid ${JSON.stringify(pid) ?? String(pid)}`;
    if (holds(probe, pid, target)) holders.push(pid);
  }
  if (holders.length === 0) return "no process the connector can read holds the Jcode daemon socket";
  if (holders.length > 1) return `more than one process holds the Jcode daemon socket (${holders.join(", ")})`;
  const pid = holders[0]!;
  const start = probe.start(pid);
  if (!start) return `the Jcode daemon ${pid} exited while it was checked`;
  return { inode, pid, start };
}

interface ReleaseRead {
  release?: string;
  done: boolean;
  settled: Promise<void>;
}

const RELEASE_READS_MAX = 8;

export function jcodeDaemonCheck(opts: JcodeDaemonCheckOptions): JcodeDaemonCheck {
  const probe = opts.probe ?? procProbe;
  const platform = opts.platform ?? process.platform;
  const readRelease = opts.readRelease ?? ((exe: string) => probeJcodeRelease(exe, undefined, libraryPath(exe)));
  const reads = new Map<string, ReleaseRead>();
  let last: Peer | undefined;
  let current: string | undefined;

  /** The one process listening on the socket, or why there is none. */
  const peer = (): Peer | string => {
    const found = socketPeer(probe, opts.socket, last);
    if (typeof found !== "string") last = found;
    return found;
  };

  const keyOf = (pid: number, start: string): string => {
    let exe = "";
    try {
      exe = probe.exe(pid);
    } catch {
      /* unreadable: the pid and start time still key it */
    }
    return `${pid}:${start}:${exe}`;
  };
  const read = (pid: number, start: string): ReleaseRead => {
    const key = keyOf(pid, start);
    const known = reads.get(key);
    if (known) return known;
    const entry: ReleaseRead = { done: false, settled: Promise.resolve() };
    entry.settled = readRelease(`/proc/${pid}/exe`).then(
      (release) => { entry.release = release; },
      () => {},
    ).finally(() => {
      entry.done = true;
      opts.changed?.();
    });
    if (reads.size >= RELEASE_READS_MAX) reads.delete(reads.keys().next().value!);
    reads.set(key, entry);
    return entry;
  };

  const reason = (): string | undefined => {
    current = undefined;
    try {
      if (platform !== "linux")
        return `the connector can find the Jcode daemon behind the bridge on Linux only, and this seat runs on ${platform}`;
      if (!processRuns(opts.bridge)) return "the Jcode bridge this launch started is gone";
      const p = peer();
      if (typeof p === "string") return p;
      if (launchIdentityProof(p.pid, opts.identity, opts.identityProbe) !== true)
        return `the Jcode daemon ${p.pid} on the bridge's socket was not started by this launch`;
      const r = read(p.pid, p.start);
      if (!r.done) return `the release of the Jcode daemon ${p.pid} is not read yet`;
      if (!r.release || !SESSION_STEER_JCODE_RELEASES.has(r.release))
        return `session-steer serves Jcode releases 1.0.0 to 1.11.8, and the daemon ${p.pid} runs ${r.release ?? "an unknown version"}`;
      current = r.release;
      return undefined;
    } catch (e) {
      return `the Jcode daemon behind the bridge cannot be identified: ${(e as Error)?.message ?? String(e)}`;
    }
  };

  return {
    reason,
    release: () => current,
    async prime(ms) {
      reason();
      const p = last;
      const r = p ? reads.get(keyOf(p.pid, p.start)) : undefined;
      if (!r || r.done) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([r.settled, new Promise<void>((res) => { timer = setTimeout(res, ms); timer.unref?.(); })]);
      clearTimeout(timer);
    },
  };
}
