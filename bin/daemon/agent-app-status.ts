/** What a connector's fixed status command says about the account, read on its own pipes. A signed-out reading is positive, never an exit
 *  code alone: any other exit 1 is a command that could not read, so it is unknown. Nothing the command prints is kept past the call. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import { win32 } from "node:path";
import { cmdSpawnSpec, resolveOnPath } from "@cotal-ai/workspace";
import { providerKeysFor } from "./agent-app-provider-keys.js";
import type { AppUse } from "./remote-agent-app-account-contract.js";

type Reading = "in" | "out" | "unknown";
/** The reading, for a signed-in Codex that names it an account or a key, and for a signed-in Claude Code with a usable config folder, a digest
 *  of the method and that folder. No other key. */
export interface AccountReading {
  readonly reading: Reading;
  readonly use?: AppUse;
  readonly accountDigest?: string;
}
const DIGEST_METHODS: ReadonlySet<string> = new Set(["claude.ai", "oauth_token", "api_key", "api_key_helper", "third_party"]);
const DIGEST_FOLDER_MAX = 4096;
const ABSOLUTE_FOLDER = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;
const STATUS_TIMEOUT_MS = 15_000;
const STATUS_OUTPUT_GRACE_MS = 1_000;
const STDOUT_MAX = 8192;
const STDERR_MAX = 18;
const NO_LOGIN_TEXT = /^Not logged in(?:\r?\n)?$/;
/** Codex names a key by its first and last characters. Its line is cut before those. */
const USE_TEXT_BYTES = "API key configured".length;
const USES: readonly (readonly [string, AppUse])[] = [["Logged in using Ch", "account"], ["Logged in using an", "key"], ["API key configured", "key"]];

interface StatusRun {
  readonly code: number | null;
  readonly out: Buffer;
  readonly outBytes: number;
  readonly err: Buffer;
  readonly errBytes: number;
}

/** Keeps the first `limit` bytes of a stream and counts all of them, so a byte past the cap is seen and never matched after being cut. */
function sink(limit: number) {
  const chunks: Buffer[] = [];
  let kept = 0, total = 0;
  return {
    take(chunk: Buffer): void {
      total += chunk.length;
      if (kept >= limit) return;
      const part = chunk.subarray(0, limit - kept);
      chunks.push(part);
      kept += part.length;
    },
    bytes: () => total,
    buffer: () => Buffer.concat(chunks),
  };
}

export function stopTree(pid: number | undefined): void {
  if (pid === undefined) return;
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  try {
    if (process.platform !== "win32") process.kill(-pid, "SIGKILL");
    else if (root && win32.isAbsolute(root)) spawn(win32.join(root, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
  } catch { /* already ended */ }
}

/** The process environment without the names `remove` lists (compared upper-cased on Windows, where names ignore case), then PATH. */
function childEnv(path: string, remove: readonly string[]): NodeJS.ProcessEnv {
  const windows = process.platform === "win32";
  const dropped = new Set(windows ? remove.map(name => name.toUpperCase()) : remove);
  const kept = Object.entries(process.env).filter(([name]) => !dropped.has(windows ? name.toUpperCase() : name));
  return { ...Object.fromEntries(kept), PATH: path };
}

/** Run the command once. A failed spawn rejects with "the status command did not run" without reading streams or starting a timer.
 *  If the limit does not fire, wait for the output to close. Once the limit has fired and the command has exited, in either
 *  order, settle when the output closes or one second later, whichever is first. The grace timer settles through
 *  setImmediate so the event loop can poll for output once more. If the limit fires before the exit is seen, report no code.
 *  Otherwise report the command's own exit code, or null if a signal ended it, with the output read so far. */
function statusRun(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<StatusRun> {
  return new Promise((resolve, reject) => {
    const spec = cmdSpawnSpec(process.platform === "win32" ? command : resolveOnPath(command, env) ?? command, args, env);
    const child = spawn(spec.file, spec.args, { env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments });
    child.once("error", () => {
      if (child.pid !== undefined) { clearTimers(); child.off("close", settle); }
      reject(new Error("the status command did not run"));
    });
    if (child.pid === undefined) return;
    const out = sink(STDOUT_MAX), err = sink(STDERR_MAX);
    let timedOut = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let immediate: ReturnType<typeof setImmediate> | undefined;
    const armGrace = () => {
      grace = setTimeout(() => {
        immediate = setImmediate(() => {
          child.stdout.off("data", out.take);
          child.stderr.off("data", err.take);
          for (const stream of [child.stdout, child.stderr] as Socket[]) { stream.resume(); stream.unref(); }
          settle(child.exitCode);
        });
      }, STATUS_OUTPUT_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = child.exitCode === null && child.signalCode === null;
      stopTree(child.pid);
      if (!timedOut) armGrace();
    }, STATUS_TIMEOUT_MS);
    const clearTimers = () => { clearTimeout(timer); clearTimeout(grace); clearImmediate(immediate); };
    const settle = (code: number | null) => {
      clearTimers();
      child.off("close", settle);
      resolve({ code: timedOut ? null : code, out: out.buffer(), outBytes: out.bytes(), err: err.buffer(), errBytes: err.bytes() });
    };
    child.stdout.on("data", out.take);
    child.stderr.on("data", err.take);
    child.once("exit", () => { if (timedOut) armGrace(); });
    child.once("close", settle);
  });
}

/** A version must be the command's own answer, not a number in a warning or path. */
export async function installedVersion(name: string, executable: string, path: string): Promise<string | undefined> {
  const { HOME, USERPROFILE, LOCALAPPDATA, APPDATA, SystemRoot, PATHEXT, TMPDIR, TEMP } = process.env;
  const run = await statusRun(executable, ["--version"], {
    HOME, USERPROFILE, LOCALAPPDATA, APPDATA, SystemRoot, PATHEXT, TMPDIR, TEMP, PATH: path,
    JCODE_NO_AUTO_UPDATE: "1", DISABLE_AUTOUPDATER: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
  }).catch(() => undefined);
  if (!run || run.code !== 0 || run.outBytes > STDOUT_MAX) return undefined;
  const line = run.out.toString("utf8").trim();
  const match = /^(?:(codex-cli|jcode|opencode|pi) )?v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)(?: \((Claude Code|[0-9a-f]+)\))?$/.exec(line);
  if (!match || match[2]!.length > 80 || (match[1] && match[1] !== (name === "codex" ? "codex-cli" : name))) return undefined;
  if (match[3] && name !== (match[3] === "Claude Code" ? "claude" : "jcode")) return undefined;
  return match[2];
}

function codexStatus(run: StatusRun): AccountReading {
  if (run.code === 0) {
    const said = (run.errBytes ? run.err : run.out).subarray(0, USE_TEXT_BYTES).toString("latin1"), use = USES.find(([text]) => text === said)?.[1];
    return use ? { reading: "in", use } : { reading: "in" };
  }
  const positive = run.code === 1 && run.outBytes === 0 && run.errBytes === run.err.length && NO_LOGIN_TEXT.test(run.err.toString("utf8"));
  return { reading: positive ? "out" : "unknown" };
}

/** A name for a signed-in Claude Code state: the method and the config folder, hashed so neither value leaves this module. */
function accountDigest(authMethod: unknown, configDirectory: unknown): string | undefined {
  if (typeof authMethod !== "string" || !DIGEST_METHODS.has(authMethod)) return undefined;
  if (typeof configDirectory !== "string" || configDirectory.length === 0 || configDirectory.length > DIGEST_FOLDER_MAX || !ABSOLUTE_FOLDER.test(configDirectory)) return undefined;
  return createHash("sha256").update(JSON.stringify(["claude-status/1", authMethod, configDirectory]), "utf8").digest("hex");
}

/** Reads three fields by name from one JSON object on stdout; the rest of the object is dropped unread. */
function claudeStatus(run: StatusRun): AccountReading {
  if (run.outBytes === 0 || run.outBytes > STDOUT_MAX) return { reading: "unknown" };
  let status: unknown;
  try { status = JSON.parse(run.out.toString("utf8")); } catch { return { reading: "unknown" }; }
  if (typeof status !== "object" || status === null || Array.isArray(status)) return { reading: "unknown" };
  const { loggedIn, authMethod, configDirectory } = status as { loggedIn?: unknown; authMethod?: unknown; configDirectory?: unknown };
  if (run.code === 0 && loggedIn === true) {
    const digest = accountDigest(authMethod, configDirectory);
    return digest === undefined ? { reading: "in" } : { reading: "in", accountDigest: digest };
  }
  return { reading: run.code === 1 && loggedIn === false && authMethod === "none" && run.errBytes === 0 ? "out" : "unknown" };
}

/** Keyed by the declared status argv. A connector with no entry has no approved signed-out reading, so only exit 0 reads signed in. */
const READINGS: Readonly<Record<string, (run: StatusRun) => AccountReading>> = {
  "codex login status": codexStatus,
  "claude auth status": claudeStatus,
};

/** A connector whose status command must not inherit provider names reads unknown, with nothing started, when its list cannot be trusted. */
export async function statusReading(declared: readonly string[], command: string, path: string, codexHome?: string): Promise<AccountReading> {
  let remove: readonly string[];
  try { remove = providerKeysFor(declared); } catch { return { reading: "unknown" }; }
  const env = childEnv(path, remove);
  if (codexHome !== undefined) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === "CODEX_HOME") delete env[key];
    env.CODEX_HOME = codexHome;
  }
  const run = await statusRun(command, declared.slice(1), env);
  if (run.code === null) return { reading: "unknown" };
  return (READINGS[declared.join(" ")] ?? ((plain: StatusRun): AccountReading => ({ reading: plain.code === 0 ? "in" : "unknown" })))(run);
}
