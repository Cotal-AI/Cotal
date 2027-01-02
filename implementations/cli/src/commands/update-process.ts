import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runningTimer, type RunningTimer } from "@cotal-ai/core";
import { cmdSpawnSpec, beginGlobalUpdateChild, defaultStartToken, endWindowsProcessTree, processGroupMembers, processStartToken } from "@cotal-ai/workspace";
import { withInstallUmask } from "../lib/install-umask.js";
import { npmInvocation, npmLifecycleEnvironment, npmUpdateChildEnvironment } from "../lib/npm-invocation.js";
import { compareSemver } from "../seed/reconcile.js";

export interface CommandResult {
  readonly status: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
  readonly errorCode?: string;
  readonly scrub?: (text: string) => string;
  readonly stagingFailure?: Error;
  readonly missingVersion?: string | null;
  /** The caller stopped this call through its abort signal. Its status and signal are the stop's, not npm's own answer. */
  readonly stopped?: true;
  readonly stopUnconfirmed?: true;
}

export class RegistryUnavailable extends Error {}
export class StagingTimeout extends Error {
  constructor(npmOutput: string) {
    super("Package staging reached its time limit");
    stagingDiagnostic.set(this, npmOutput);
  }
}

function stagingNpmFailure(result: CommandResult): Error {
  const text = result.error || result.stderr.trim() || result.stdout.trim() || `npm exited ${result.status}`;
  const error = new Error(`target staging failed: ${result.scrub?.(text) ?? text}`);
  stagingDiagnostic.set(error, `target staging failed: ${text}`);
  return error;
}

const stagingDiagnostic = new WeakMap<Error, string>();
export function rawStagingDiagnostic(error: unknown): string {
  return error instanceof Error ? stagingDiagnostic.get(error) ?? message(error) : message(error);
}

export function parseNpmVersion(output: string): string {
  const parsed: unknown = JSON.parse(output.trim());
  // `npm view cotal-ai@latest version --json` returns a bare string ("0.13.2") only while the
  // registry holds a single published version; once more than one exists npm wraps the field query
  // in a JSON array (["0.13.2"]) even for the @latest tag. Accept both, and take the highest valid
  // semver — the @latest query resolves the array to a single element, and the max is the right
  // answer whether npm hands back one element or the whole version list.
  const candidates = typeof parsed === "string" ? [parsed] : Array.isArray(parsed) ? parsed : [];
  const versions = candidates.filter((v): v is string => typeof v === "string" && STRICT_SEMVER.test(v));
  if (versions.length === 0)
    throw new Error(`npm returned an invalid cotal-ai version: ${JSON.stringify(parsed)}`);
  return versions.reduce((max, v) => (compareSemver(v, max) > 0 ? v : max));
}

const PRE = "(?:0|[1-9]\\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)";
const BUILD = "[0-9A-Za-z-]+";
export const STRICT_SEMVER = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-${PRE}(?:\\.${PRE})*)?(?:\\+${BUILD}(?:\\.${BUILD})*)?$`,
);

/** Bind an npm global installation to its invoked package before replacing it.
 * Local/npx copies and source checkouts retain npm's separate global destination. On Windows an
 * adjacent npm shim must name the entry; on POSIX the bin link must resolve to it. */
export function installedUpdatePrefix(packageRoot: string, entry: string): string | undefined {
  const root = realpathSync(packageRoot);
  const modules = dirname(root);
  if (process.platform === "win32") {
    if (basename(modules).toLowerCase() !== "node_modules" || basename(root).toLowerCase() !== "cotal-ai") return;
    const prefix = dirname(modules);
    const shim = join(prefix, "cotal.cmd");
    if (!existsSync(shim) || existsSync(join(prefix, "package.json"))) return;
    const launcher = readFileSync(shim, "utf8");
    const linked = /"%dp0%[\\/]([^"\r\n]+)"[ \t]+%\*[ \t]*\r?$/im.exec(launcher)?.[1];
    if (!linked || !existsSync(join(prefix, linked)) || realpathSync(join(prefix, linked)) !== realpathSync(entry)) return;
    const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
    return verifyGlobalEntry(modules, version) === realpathSync(entry) ? prefix : undefined;
  }
  if (basename(modules) !== "node_modules" || basename(dirname(modules)) !== "lib")
    return undefined;
  const prefix = dirname(dirname(modules));
  const meta = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
  const linked = realpathSync(join(prefix, "bin", "cotal"));
  if (basename(root) !== "cotal-ai" || !meta.version ||
      verifyGlobalEntry(modules, meta.version) !== realpathSync(entry) ||
      (linked !== realpathSync(entry) && linked !== join(root, "dist", "cotal-npm")))
    throw new Error("the invoked cotal package and its global bin link do not identify the same install");
  return prefix;
}

export function verifyGlobalEntry(root: string, expectedVersion: string): string {
  const packageDir = realpathSync(join(resolve(root), "cotal-ai"));
  const meta = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
    name?: string;
    version?: string;
    bin?: string | Record<string, string>;
  };
  if (meta.name !== "cotal-ai" || meta.version !== expectedVersion)
    throw new Error(`expected cotal-ai@${expectedVersion}, found ${meta.name ?? "unnamed"}@${meta.version ?? "unknown"}`);
  const declared = typeof meta.bin === "string" ? meta.bin : meta.bin?.cotal;
  if (!declared) throw new Error("the installed package declares no cotal executable");
  const entry = realpathSync(resolve(packageDir, declared));
  const rel = relative(packageDir, entry);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error(`the installed cotal executable escapes its package: ${entry}`);
  return entry;
}

const SHELL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const npmChildPermitGate = 'IFS= read -r permit <&3 && [ "$permit" = run ] || exit 1; exec 3<&-; exec "$@"';
const shellPreservesCache = new Map<string, boolean>();
const pinnedPosixGate = new AsyncLocalStorage<{ dir: string; path?: string }>();

function hasNonIdentifierEnv(env: NodeJS.ProcessEnv): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key && !key.includes("=") && !SHELL_IDENTIFIER.test(key)) return true;
  }
  return false;
}

function shellPreservesNonIdentifiers(shell: string): boolean {
  let key = shell;
  try { key = `${shell}\0${realpathSync(shell)}`; } catch { /* keep literal shell path */ }
  const cached = shellPreservesCache.get(key);
  if (cached !== undefined) return cached;
  const probeKey = "cotal_gate_probe:1";
  const probe = spawnSync(
    shell,
    ["-c", 'exec "$@"', "cotal-gate-probe", process.execPath, "-e", `process.stdout.write(process.env[${JSON.stringify(probeKey)}] === "1" ? "1" : "0")`],
    { env: { [probeKey]: "1" }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, killSignal: "SIGKILL", windowsHide: true },
  );
  const preserves = !probe.error && probe.signal === null && probe.stdout === "1";
  shellPreservesCache.set(key, preserves);
  return preserves;
}

/** Keep native progress line-oriented in both the updater and its child processes. */
export async function withPlainUpdateOutput<T>(plain: boolean, env: NodeJS.ProcessEnv, run: () => Promise<T>): Promise<T> {
  if (!plain) return run();
  const output = { FORCE_COLOR: "0", npm_config_color: "false", npm_config_progress: "false" };
  const previous = [...new Set([process.env, env])].map(env => [env, Object.entries(output).map(([key, value]) => {
    const saved = env[key];
    env[key] = value;
    return [key, saved] as const;
  })] as const);
  try { return await run(); }
  finally {
    for (const [env, entries] of previous) for (const [key, value] of entries) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
}

export async function withPosixGateScratch<T>(scratchDir: string | undefined, run: () => Promise<T>): Promise<T> {
  if (pinnedPosixGate.getStore()) return run();
  const ownDir = scratchDir === undefined ? mkdtempSync(join(tmpdir(), "cotal-update-")) : undefined;
  const store: { dir: string; path?: string } = { dir: realpathSync(scratchDir ?? ownDir!) };
  try {
    return await pinnedPosixGate.run(store, run);
  } finally {
    if (store.path) {
      try { unlinkSync(store.path); } catch { /* already removed */ }
    }
    if (ownDir) rmSync(ownDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function pinPosixGateIfNeeded(env: NodeJS.ProcessEnv, shell = "/bin/sh"): void {
  if (process.platform === "win32") return;
  if (hasNonIdentifierEnv(env) && !shellPreservesNonIdentifiers(shell)) posixGateScriptPath();
}

export function posixGateScriptPath(): string {
  const store = pinnedPosixGate.getStore();
  if (store?.path) return store.path;
  const path = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./update-posix-gate.ts" : "./update-posix-gate.js", import.meta.url));
  if (!existsSync(path)) {
    throw new Error(`missing POSIX update gate helper (${path}); reinstall with \`npm install -g cotal-ai@latest\` or run \`pnpm --filter @cotal-ai/cli build\` in a source checkout`);
  }
  if (!store) return path;
  const copy = join(store.dir, path.endsWith(".ts") ? "update-posix-gate.mts" : "update-posix-gate.mjs");
  writeFileSync(copy, readFileSync(path), { mode: 0o600, flag: "wx" });
  store.path = copy;
  return copy;
}

function encodeGateEnv(entries: readonly (readonly [string, string])[]): Buffer {
  const parts: Buffer[] = [];
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(entries.length, 0);
  parts.push(header);
  for (const [key, value] of entries) {
    const keyBytes = Buffer.from(key, "utf8");
    const valueBytes = Buffer.from(value, "utf8");
    const lengths = Buffer.allocUnsafe(8);
    lengths.writeUInt32BE(keyBytes.length, 0);
    lengths.writeUInt32BE(valueBytes.length, 4);
    parts.push(lengths, keyBytes, valueBytes);
  }
  const trailer = Buffer.allocUnsafe(4);
  trailer.writeUInt32BE(0xffffffff, 0);
  parts.push(trailer);
  return Buffer.concat(parts);
}

// The pipe closes without permission if the parent dies before publishing the PID.
// When the gate shell drops non-identifier names, pass them over inherited descriptor 4:
// in-process via --import for our own Node children so parent/published PIDs never change,
// or through the adjacent gate stage for external commands such as npm.
export function npmChildGate(
  label: string,
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  shell = "/bin/sh",
  operation: "npm" | "reconcile" = "npm",
): {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  envPayload?: Buffer;
  groupCleanup?: boolean;
} {
  const extra: [string, string][] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !key || key.includes("=")) continue;
    if (!SHELL_IDENTIFIER.test(key)) extra.push([key, value]);
  }
  if (extra.length === 0 || shellPreservesNonIdentifiers(shell))
    return { file: shell, args: ["-c", npmChildPermitGate, label, file, ...args], env };
  const gateScript = posixGateScriptPath();
  const inProcessPreload = operation === "reconcile" && file === process.execPath;
  const gateEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !SHELL_IDENTIFIER.test(key)) continue;
    if (!inProcessPreload && key === "NODE_OPTIONS") continue;
    gateEnv[key] = value;
  }
  if (!inProcessPreload && env.NODE_OPTIONS !== undefined) extra.push(["NODE_OPTIONS", env.NODE_OPTIONS]);
  const envPayload = encodeGateEnv(extra);
  if (inProcessPreload) {
    const preloadUrl = pathToFileURL(gateScript);
    preloadUrl.searchParams.set("label", label);
    return {
      file: shell,
      args: ["-c", npmChildPermitGate, label, file, "--import", preloadUrl.href, ...args],
      env: gateEnv,
      envPayload,
    };
  }
  return {
    file: shell,
    args: ["-c", npmChildPermitGate, label, process.execPath, gateScript, label, file, ...args],
    env: gateEnv,
    envPayload,
    groupCleanup: true,
  };
}

export function releaseChildGate(
  child: import("node:child_process").ChildProcess,
  permitted: boolean,
  envPayload: Buffer | undefined,
  onPermitError: (cause: Error) => void,
  groupCleanup = false,
  startTokenOf: (pid: number) => string | undefined = processStartToken,
): void {
  const permit = child.stdio[3] as import("node:stream").Writable;
  const envPipe = envPayload ? child.stdio[4] as import("node:stream").Writable : undefined;
  permit.on("error", onPermitError);
  envPipe?.on("error", () => {});
  if (permitted && groupCleanup && child.pid !== undefined && child.pid > 1) {
    const pgid = child.pid;
    const leaderStart = startTokenOf(pgid);
    if (leaderStart !== undefined) {
      child.once("exit", (_code, sig) => {
        if (sig === null) return;
        try {
          // Once the leader is reaped, a recycled PID could lead a new group only after all our
          // members exited; verify no new leader holds pgid and our group still has live members.
          const currentStart = startTokenOf(pgid);
          if (currentStart !== undefined && currentStart !== leaderStart) return;
          if (processGroupMembers(pgid).length === 0) return;
          const groupSig = sig === "SIGPIPE" || sig === "SIGXFSZ" || sig === "SIGUSR1" ? "SIGTERM" : sig;
          process.kill(-pgid, groupSig);
        } catch { /* group already gone */ }
      });
    }
  }
  envPipe?.end(permitted ? envPayload : undefined);
  permit.end(permitted ? "run\n" : undefined);
}

const STOP_GRACE_MS = 2000;
const STOP_REAP_MS = 1000;
export const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const SIGNAL_EXIT_CODE: Record<(typeof FORWARDED_SIGNALS)[number], number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

class ArchiveStopUnconfirmed extends Error {
  constructor() { super("npm process group could not be confirmed stopped"); }
}

interface ArchiveGroupReader {
  members(pgid: number): number[];
  start(pid: number): string | undefined;
}

/** The most times one inspection of an archive group lists it, while a listed member's start token cannot be read. */
const ARCHIVE_GROUP_LISTINGS = 3;

function archiveGroupCustody(child: ChildProcess, pgid: number, reader: ArchiveGroupReader) {
  const known = new Map<number, string>();
  let exited = false;
  child.once("exit", () => { exited = true; known.delete(pgid); });
  const leaderStart = reader.start(pgid);
  if (leaderStart === undefined) throw new ArchiveStopUnconfirmed();
  const inspect = () => {
    let members: number[] = [];
    let owned = false;
    // A member that exits between its listing and its token read leaves nothing to end, so a pid whose token cannot be read makes the group
    // be listed again. Only the latest listing counts: a pid it holds is a member whether or not it was read before, and one that cannot be
    // read adds no ownership, so the stop stays unconfirmed while it is listed.
    for (let listing = 1; listing <= ARCHIVE_GROUP_LISTINGS; listing++) {
      members = reader.members(pgid);
      const leaderOwned = !exited && child.exitCode === null && child.signalCode === null &&
        reader.start(pgid) === leaderStart;
      owned = false;
      let unread = false;
      for (const pid of members) {
        const token = reader.start(pid);
        if (token === undefined) { unread = true; continue; }
        if (leaderOwned) known.set(pid, token);
        if (known.get(pid) === token) owned = true;
      }
      if (!exited && !leaderOwned) throw new ArchiveStopUnconfirmed();
      if (!unread) break;
    }
    return { members, owned };
  };
  inspect();
  return inspect;
}

function stopDetachedGroup(
  child: ChildProcess,
  pgid: number,
  label: string,
  initial: NodeJS.Signals,
  rejectClose: (error: unknown) => void,
  inspect?: ReturnType<typeof archiveGroupCustody>,
): Promise<void> {
  const members = () => {
    if (!inspect) return processGroupMembers(pgid);
    let state: ReturnType<typeof inspect>;
    try { state = inspect(); } catch { throw new ArchiveStopUnconfirmed(); }
    if (state.members.length && !state.owned) throw new ArchiveStopUnconfirmed();
    return state.members;
  };
  const signalGroup = (signal: NodeJS.Signals) => {
    if (inspect && !members().length) return;
    try { process.kill(-pgid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  const stopping = (async () => {
    signalGroup(initial);
    const graceDeadline = performance.now() + STOP_GRACE_MS;
    while (performance.now() < graceDeadline) {
      if (!members().length) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!members().length) return;
    signalGroup("SIGKILL");
    const deadline = performance.now() + STOP_REAP_MS;
    while (members().length) {
      if (performance.now() >= deadline) throw inspect ? new ArchiveStopUnconfirmed() : new Error(`could not stop ${label} npm process group ${pgid}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  })();
  void stopping.catch(error => {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
    rejectClose(error);
  });
  return stopping;
}

/** The only signal names libuv carries out on Windows, each as TerminateProcess with status 1. For any other name uv_kill returns ENOSYS. */
const WINDOWS_TERMINATING_SIGNALS: readonly string[] = ["SIGINT", "SIGTERM", "SIGKILL", "SIGQUIT"];
const WINDOWS_INTERRUPT_EXIT_CODE = 1;

export function finishInterrupt(interrupted: (typeof FORWARDED_SIGNALS)[number], removeSignals?: () => void): Promise<void> | void {
  removeSignals?.();
  // A signal ends the process through process.kill on itself. On Windows that throws ENOSYS for every name outside the list above, such
  // as the SIGHUP of a console close, so the process ends here with the status TerminateProcess gives the others.
  if (process.platform === "win32" && !WINDOWS_TERMINATING_SIGNALS.includes(interrupted)) process.exit(WINDOWS_INTERRUPT_EXIT_CODE);
  if (process.listenerCount(interrupted) === 0) {
    process.kill(process.pid, interrupted);
    setTimeout(() => process.exit(SIGNAL_EXIT_CODE[interrupted]), 100).unref();
    return new Promise(() => {});
  }
  process.kill(process.pid, interrupted);
}

/** Run npm and wait for it. `stop` ends the call from outside: where the call has its own process group (POSIX, with a cache) the whole group
 *  is stopped, SIGTERM then SIGKILL, and the call returns only once the group is gone; on Windows the tree under the cmd.exe child is
 *  ended from cmd.exe's identity, read when the stop comes while this call still holds it; elsewhere only the child process is stopped. A stopped
 *  call returns with `stopped` set, and an aborted signal given up front starts nothing. */
export async function runNpmAsync(args: string[], cache?: string, stopOnSignal = false, stop?: AbortSignal, groupReader: ArchiveGroupReader = { members: processGroupMembers, start: defaultStartToken }): Promise<CommandResult> {
  let interrupted: (typeof FORWARDED_SIGNALS)[number] | undefined;
  let removeSignals: (() => void) | undefined;
  let removeStop: (() => void) | undefined;
  let stoppedByCaller = false;
  let npm: ReturnType<typeof npmInvocation> | undefined;
  try {
    if (stop?.aborted) return { status: null, stdout: "", stderr: "", stopped: true };
    const prefix = args.indexOf("--prefix");
    npm = npmInvocation(process.env, args, args[0] === "install" && prefix >= 0 ? args[prefix + 1] : undefined);
    const { file, args: spawnArgs, windowsVerbatimArguments } = cmdSpawnSpec(npm.file, npm.args, npm.env);
    const gated = cache !== undefined && (process.platform === "linux" || process.platform === "darwin");
    const launch = gated ? npmChildGate("cotal-release-check", file, spawnArgs, npm.env) : undefined;
    const child = spawn(launch ? launch.file : file, launch ? launch.args : spawnArgs, {
      cwd: npm.cwd, env: launch ? launch.env : npm.env, windowsVerbatimArguments, windowsHide: true,
      ...(launch ? { detached: true, stdio: launch.envPayload ? ["ignore", "pipe", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "pipe"] }
        : args[0] === "install" ? { stdio: ["ignore", "pipe", "pipe"] } : {}),
    });
    let stdout = "", stderr = "", error: string | undefined;
    let stopping: Promise<void> | undefined;
    let inspect: ReturnType<typeof archiveGroupCustody> | undefined;
    let rejectClose!: (cause: unknown) => void;
    const close = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolveClose, reject) => {
      rejectClose = reject;
      child.once("close", (status, signal) => resolveClose({ status, signal }));
    });
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", cause => { error = cause.message; });
    if (launch) {
      let permitted = false;
      if (child.pid !== undefined) {
        try {
          writeFileSync(join(cache!, `.worker-${child.pid}`), "", { mode: 0o600, flag: "wx" });
          permitted = true;
          if (stop && child.pid > 1) inspect = archiveGroupCustody(child, child.pid, groupReader);
          if (stopOnSignal) {
            const pgid = child.pid;
            const handlers = FORWARDED_SIGNALS.map(signal => {
              const handler = () => {
                interrupted ??= signal;
                stopping ??= stopDetachedGroup(child, pgid, "dependency-check", signal, rejectClose);
              };
              process.on(signal, handler);
              return [signal, handler] as const;
            });
            removeSignals = () => { for (const [signal, handler] of handlers) process.off(signal, handler); };
          }
        } catch (cause) {
          if (stop) { permitted = false; error = "npm process group identity could not be read"; }
          else error = message(cause);
        }
      }
      releaseChildGate(child, permitted, launch.envPayload, cause => { error = message(cause); }, !stop && launch.groupCleanup);
    }
    if (stop) {
      const stopChild = (): void => {
        stoppedByCaller = true;
        if (child.exitCode !== null || child.signalCode !== null) {
          // cmd.exe is gone and there is no root left to end a tree from; something it started may still hold the pipes.
          if (process.platform === "win32") closeAfterTreeEnd(child, rejectClose);
          return;
        }
        if (launch && child.pid !== undefined && child.pid > 1 && inspect) stopping ??= stopDetachedGroup(child, child.pid, "release-check", "SIGTERM", rejectClose, inspect);
        else if (launch || (process.platform === "win32" && !endWindowsProcessTree(child))) {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          rejectClose(new ArchiveStopUnconfirmed());
        }
        else if (process.platform === "win32") closeAfterTreeEnd(child, rejectClose);
        else child.kill();
      };
      if (stop.aborted) stopChild();
      else {
        stop.addEventListener("abort", stopChild, { once: true });
        removeStop = () => stop.removeEventListener("abort", stopChild);
        child.once("exit", () => {
          // On Windows a stop after cmd.exe's exit still has work to do while the pipes stay open, so it stays armed until the call returns.
          if (process.platform !== "win32") removeStop?.();
          if (!stopping && inspect) {
            try {
              if (inspect().members.length) throw new ArchiveStopUnconfirmed();
            } catch {
              child.stdout?.destroy();
              child.stderr?.destroy();
              rejectClose(new ArchiveStopUnconfirmed());
            }
          }
        });
      }
    }
    const result = await close;
    if (stopping) await stopping;
    if (interrupted) {
      npm.config?.dispose();
      await finishInterrupt(interrupted, removeSignals);
      removeSignals = undefined;
    }
    return {
      ...result, signal: result.signal ?? interrupted ?? null, stdout, stderr,
      ...(error ? { error } : {}), ...(npm.config && { scrub: npm.config.scrub }), ...(stoppedByCaller ? { stopped: true as const } : {}),
    };
  } catch (error) {
    if (interrupted) {
      npm?.config?.dispose();
      await finishInterrupt(interrupted, removeSignals);
      removeSignals = undefined;
    }
    const unconfirmed = stoppedByCaller || error instanceof ArchiveStopUnconfirmed;
    return { status: null, stdout: "", stderr: "", error: unconfirmed ? "npm process group could not be confirmed stopped" : message(error), scrub: npm?.config?.scrub, ...(stoppedByCaller ? { stopped: true as const } : {}), ...(unconfirmed ? { stopUnconfirmed: true as const } : {}) };
  } finally {
    removeStop?.();
    removeSignals?.();
    npm?.config?.dispose();
  }
}

/** How long the pipes of a stopped Windows call may stay open after cmd.exe has exited. */
const WINDOWS_PIPE_GRACE_MS = 1000;

/** A process the stop could not end, such as one whose parent exited earlier or one started after cmd.exe was gone, can still hold the
 *  pipes, and then the call would never close. Once cmd.exe has exited, the pipes get a short grace; still open, the stop is unconfirmed.
 *  Armed only by a stop, never at every exit, so a healthy call whose output is still draining is not refused. */
function closeAfterTreeEnd(child: ChildProcess, rejectClose: (error: unknown) => void): void {
  const unconfirmed = () => {
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
    rejectClose(new ArchiveStopUnconfirmed());
  };
  const afterExit = () => { const timer = setTimeout(unconfirmed, WINDOWS_PIPE_GRACE_MS); child.once("close", () => clearTimeout(timer)); };
  if (child.exitCode !== null || child.signalCode !== null) afterExit();
  else child.once("exit", afterExit);
}

export function runNpm(args: string[], inherit = false): CommandResult {
  let npm: ReturnType<typeof npmInvocation> | undefined;
  try {
    npm = npmInvocation(process.env, args);
    const { file, args: spawnArgs, windowsVerbatimArguments } = cmdSpawnSpec(npm.file, npm.args, npm.env);
    const result = spawnSync(file, spawnArgs, {
      cwd: npm.cwd, env: npm.env, windowsVerbatimArguments,
      ...(inherit && !npm.config ? { stdio: "inherit" as const } : { encoding: "utf8" as const }), windowsHide: true,
    });
    const scrub = npm.config?.scrub;
    const stdout = String(result.stdout ?? ""), stderr = String(result.stderr ?? "");
    if (inherit && scrub) { process.stdout.write(scrub(stdout)); process.stderr.write(scrub(stderr)); }
    return {
      status: result.status,
      signal: result.signal,
      stdout: inherit ? "" : stdout,
      stderr: inherit ? "" : stderr,
      error: result.error?.message,
      errorCode: (result.error as NodeJS.ErrnoException | undefined)?.code,
      ...(scrub && { scrub }),
    };
  } catch (e) {
    return { status: null, stdout: "", stderr: "", error: message(e), errorCode: (e as NodeJS.ErrnoException)?.code, scrub: npm?.config?.scrub };
  } finally { npm?.config?.dispose(); }
}

export function runProcess(file: string, args: string[], env: NodeJS.ProcessEnv, inherit = false): CommandResult {
  env = npmUpdateChildEnvironment(env);
  const result = withInstallUmask(() => spawnSync(file, args, { env, ...(inherit ? { stdio: "inherit" as const } : { encoding: "utf8" as const }), windowsHide: true }));
  return {
    status: result.status,
    stdout: `${result.stdout ?? ""}`,
    stderr: `${result.stderr ?? ""}`,
    error: result.error?.message,
  };
}

export async function runGlobalProcess(
  ...args: Parameters<typeof runGlobalChild>
): Promise<CommandResult> {
  const [root, operation, file, argv, env, inherit = false, verbatim = false, staging] = args;
  if (process.platform === "win32" && operation === "install")
    return runWindowsInstall(root, file, argv, env, inherit, verbatim, staging);
  if (process.platform === "linux") {
    try { pinPosixGateIfNeeded(env); }
    catch (e) { return { status: null, stdout: "", stderr: "", error: message(e) }; }
  }
  return runGlobalChild(...args);
}

async function runGlobalChild(
  root: string,
  operation: "install" | "reconcile",
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  inherit = false,
  windowsVerbatimArguments = false,
  staging?: string,
): Promise<CommandResult> {
  const gated = process.platform === "linux";
  const mutation = beginGlobalUpdateChild(root, operation, gated);
  let cache: string | undefined;
  let lifecycle: ReturnType<typeof npmLifecycleEnvironment>;
  let npm: ReturnType<typeof npmInvocation> | undefined;
  let published = false;
  let preservePending = false;
  const watchers: FSWatcher[] = [];
  let elapsed: RunningTimer | undefined;
  let idle: RunningTimer | undefined;
  let watched = true;
  let limitStaging: (() => void) | undefined;
  let stopping: Promise<void> | undefined;
  try {
    if (operation === "reconcile") env = npmUpdateChildEnvironment(env);
    const reconcileCache = gated && operation === "reconcile";
    cache = mkdtempSync(join(tmpdir(), reconcileCache ? "cotal-update-reconcile-" : "cotal-update-npm-"));
    npm = operation === "install" && file === "npm" ? npmInvocation(env, args, staging ?? cache) : undefined;
    const pipeConsole = process.platform === "win32" && inherit && !npm?.config;
    if (npm) ({ file, args, windowsVerbatimArguments } = cmdSpawnSpec(npm.file, npm.args, npm.env));
    if (npm) lifecycle = npmLifecycleEnvironment(npm, cache);
    const childEnv = { ...(lifecycle?.env ?? npm?.env ?? env), npm_config_cache: cache, npm_config_logs_max: "0", npm_config_update_notifier: "false" };
    const launch = gated ? npmChildGate("cotal-update", file, args, childEnv, "/bin/sh", operation === "reconcile" ? "reconcile" : "npm") : undefined;
    let recordCache = gated && (staging !== undefined || reconcileCache);
    if (recordCache) {
      try {
        const start = processStartToken(process.pid);
        if (!start) throw new Error("cannot identify the staged npm cache owner");
        writeFileSync(join(cache, ".owner"), `${process.pid}\n${start}\n`, { mode: 0o600, flag: "wx" });
      } catch (cause) {
        if (!reconcileCache) throw cause;
        recordCache = false;
      }
    }
    if (staging !== undefined) {
      // npm is quiet during a download. Its private cache receives the archive bytes and
      // the private prefix changes as packages unpack. Neither depends on terminal output.
      for (const path of [cache, staging]) {
        const watcher = watch(path, { recursive: true }, () => idle?.refresh());
        watcher.on("error", () => { watched = false; idle?.clear(); idle = undefined; watcher.close(); limitStaging?.(); });
        watchers.push(watcher);
      }
    }
    const inheritOutput = inherit && !npm?.config;
    const child = withInstallUmask(() => spawn(launch ? launch.file : file, launch ? launch.args : args, {
      // Corepack searches ancestors for a package manager. Keep only npm at the filesystem root.
      ...(operation === "install" ? { cwd: parse(homedir()).root } : {}),
      env: launch ? launch.env : childEnv,
      // A separate process group keeps terminal interrupts out of npm's live replacement.
      // Keep the ChildProcess referenced and await close; this is not a background update.
      detached: true,
      windowsHide: true,
      windowsVerbatimArguments,
      stdio: updateChildStdio(gated, inheritOutput, pipeConsole, launch?.envPayload !== undefined),
    }));
    let error = "";
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { if (pipeConsole) process.stdout.write(chunk); else stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { if (pipeConsole) process.stderr.write(chunk); else stderr += chunk; });
    child.once("error", (e) => { error = e.message; });
    if (child.pid !== undefined) {
      try {
        // Publish cache custody before the gate permits npm to write to it.
        if (recordCache) {
          try { writeFileSync(join(cache, `.worker-${child.pid}`), "", { mode: 0o600, flag: "wx" }); }
          catch (cause) { if (!reconcileCache) throw cause; }
        }
        mutation.markLive(child.pid);
        published = true;
      } catch (e) {
        error = `could not journal ${operation} child ${child.pid}: ${(e as Error).message}`;
        preservePending = true;
      }
    }
    if (launch) releaseChildGate(child, published, launch.envPayload, (e) => { error = e.message; }, launch.groupCleanup);
    let rejectClose: (error: unknown) => void;
    const close = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolveClose, reject) => {
      rejectClose = reject;
      child.once("close", (status, signal) => resolveClose({ status, signal }));
    });
    if (staging !== undefined && child.pid !== undefined) {
      const pgid = child.pid;
      const stop = () => {
        if (stopping) return;
        elapsed?.clear();
        idle?.clear();
        stopping = stopDetachedGroup(child, pgid, "staging", "SIGTERM", rejectClose);
      };
      // Idle time covers three 15-second fetch attempts plus their one- and two-second backoffs. An install that
      // keeps writing has no other limit, because a slow line or disk can need longer than any fixed time. Once a
      // watch fails there is no progress to see, so the install gets five minutes from then, with room for TERM and KILL.
      limitStaging = () => {
        if (watched) idle = runningTimer(50_000, stop);
        else elapsed ??= runningTimer(300_000 - STOP_GRACE_MS - STOP_REAP_MS, stop);
      };
      limitStaging();
    }
    const closed = await close;
    limitStaging = undefined;
    const scrub = npm?.config?.scrub;
    if (inherit && scrub) { process.stdout.write(scrub(stdout)); process.stderr.write(scrub(stderr)); stdout = stderr = ""; }
    elapsed?.clear();
    idle?.clear();
    if (stopping) {
      await stopping;
      if (published) mutation.clear();
      throw new StagingTimeout(`${stderr}\n${stdout}`);
    }
    if (published) mutation.complete(
      closed.status,
      closed.signal,
      closed.signal !== null
        ? `${operation} child terminated by ${closed.signal}`
        : `Windows npm intermediary exited ${closed.status}; descendant completion is unproved`,
    );
    const result = { status: error ? null : closed.status, signal: closed.signal, stdout, stderr, ...(error ? { error } : {}), ...(scrub && { scrub }) };
    return staging && scrub && result.status !== 0 ? { ...result, stagingFailure: stagingNpmFailure(result) } : result;
  } catch (e) {
    if (e instanceof StagingTimeout) throw e;
    return { status: null, stdout: "", stderr: "", error: npm?.config?.scrub(message(e)) ?? message(e) };
  } finally {
    for (const watcher of watchers) watcher.close();
    elapsed?.clear();
    idle?.clear();
    if (!published && !preservePending) mutation.clear();
    lifecycle?.dispose();
    npm?.config?.dispose();
    if (cache) rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
  }
}

function updateChildStdio(gated: boolean, inherit: boolean, pipeConsole: boolean, hasEnvPayload: boolean): import("node:child_process").StdioOptions | undefined {
  if (gated) return [...Array<"inherit" | "pipe">(3).fill(inherit ? "inherit" : "pipe"), "pipe", ...(hasEnvPayload ? ["pipe" as const] : [])];
  return pipeConsole ? ["ignore", "pipe", "pipe"] : inherit ? "inherit" : undefined;
}

async function runWindowsInstall(root: string, file: string, args: string[], env: NodeJS.ProcessEnv, inherit: boolean, verbatim: boolean, staging?: string): Promise<CommandResult> {
  const cache = mkdtempSync(join(tmpdir(), "cotal-update-npm-"));
  let npm: ReturnType<typeof npmInvocation> | undefined;
  try {
    npm = file === "npm" ? npmInvocation(env, args, staging ?? cache) : undefined;
    const target = npm?.config ? args.find(arg => arg.startsWith("cotal-ai@"))?.slice("cotal-ai@".length) : undefined;
    if (npm) ({ file, args, windowsVerbatimArguments: verbatim } = cmdSpawnSpec(npm.file, npm.args, npm.env));
    const mutation = beginGlobalUpdateChild(root, "install");
    let published = false;
    let error: string | undefined;
    let result: CommandResult | undefined;
    try {
      const worker = spawn(process.execPath, [fileURLToPath(new URL("./update-windows-install.js", import.meta.url))], {
        detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: { ...(npm?.env ?? env), npm_config_cache: cache, npm_config_logs_max: "0", npm_config_update_notifier: "false" },
      });
      worker.once("error", cause => { error = cause.message; });
      worker.once("message", (reply: CommandResult) => { result = reply; });
      const closed = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>(done => worker.once("close", (status, signal) => done({ status, signal })));
      if (worker.pid !== undefined) {
        published = true;
        try {
          mutation.markLive(worker.pid);
          worker.send!({ file, args, cwd: parse(homedir()).root, log: join(cache, "install.log"), verbatim, config: npm?.config?.file, target });
        } catch (cause) { error = message(cause); worker.disconnect?.(); }
      }
      const exit = await closed;
      if (!result || exit.status !== 0) {
        if (published) mutation.complete(exit.status === 0 ? null : exit.status, exit.signal, "Windows npm job completion could not be verified");
        return { status: null, stdout: "", stderr: "", error: error ?? result?.error ?? "Windows npm job completion could not be verified" };
      }
      mutation.clear();
      if (inherit && result.stdout) process.stdout.write(result.stdout);
      return inherit ? { ...result, stdout: "" } : result;
    } finally { if (!published) mutation.clear(); }
  } catch (cause) { return { status: null, stdout: "", stderr: "", error: npm?.config?.scrub(message(cause)) ?? message(cause) }; }
  finally { npm?.config?.dispose(); rmSync(cache, { recursive: true, force: true, maxRetries: 3 }); }
}

/** npm --json supplies the code, but its summary is the only field naming the missing spec. */
export function latestNotAvailable(result: CommandResult, version: string): boolean {
  if (result.status === 0 || result.status === null || result.error) return false;
  if (result.missingVersion !== undefined) return result.missingVersion === version;
  try {
    const error = (JSON.parse(result.stdout) as { error?: { code?: unknown; summary?: unknown } }).error;
    return error?.code === "ETARGET" && error.summary === `No matching version found for cotal-ai@${version}.`;
  } catch { return false; }
}

export function failure(result: CommandResult, raw = false): string {
  const text = [result.signal && `process terminated by ${result.signal}`, result.error, result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n") || `process exited ${result.status}`;
  return raw ? text : result.scrub?.(text) ?? text;
}

export function message(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}
