import { spawn, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";
import { cmdSpawnSpec, CommandFailure, resolveOnPath } from "@cotal-ai/workspace";
import { installedVersion } from "./agent-app-status.js";
import type { SignInAttempt } from "./agent-app-sign-in-attempts.js";
import type { AgentAppApproval } from "./protocol.js";
import type { ChangeWork } from "./remote-agent-app-work.js";
import { AGENT_APP_SIGN_IN_TIMEOUT_MS } from "./worker-protocol.js";

const DEVICE_URL = "https://auth.openai.com/codex/device";
const CANCEL_GRACE_MS = 1_000;
const MAX_RPC_LINE = 64 * 1024;
const OLD_CODEX = "Sign-in on another device requires Codex 0.118.0 or later. Update Codex and try again.";
const FAILED = "Codex could not finish signing in on another device.";

/** What kept the sign-in from finishing, for a caller with its own words for it. */
export type ElsewhereSignInProblem = "old-app" | "disabled" | "bad-approval" | "timed-out" | "failed";
export class ElsewhereSignInFailure extends CommandFailure {
  constructor(outcome: "refused" | "failed", code: "UNSUPPORTED" | "DEPENDENCY_UNAVAILABLE" | "OPERATION_FAILED", message: string, readonly problem: ElsewhereSignInProblem = "failed") { super(outcome, code, message); }
}

export function isCodexDeviceApproval(value: unknown): value is AgentAppApproval {
  if (!value || typeof value !== "object") return false;
  const { kind, url, userCode, ...extra } = value as Record<string, unknown>;
  return kind === "device-code" && url === DEVICE_URL && typeof userCode === "string"
    && /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/.test(userCode) && !Object.keys(extra).length;
}

function hasDeviceLogin(version: string | undefined): boolean {
  if (!version) return false;
  const [release, prerelease] = version.split("+")[0]!.split("-", 2);
  const [major = 0, minor = 0, patch = 0] = release!.split(".").map(Number);
  return major > 0 || minor > 118 || (minor === 118 && (patch > 0 || prerelease === undefined));
}

function stopTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else if (root && win32.isAbsolute(root)) {
      const task = spawn(win32.join(root, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
      task.once("error", () => { child.kill("SIGKILL"); });
    } else child.kill("SIGKILL");
  } catch { /* already stopped */ }
}

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
const loginIdOf = (value: unknown): string | undefined => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : undefined;

/** Read bounded NDJSON from one private pipe. Partial lines are never used as replies. */
function readRpc(read: (message: RecordValue) => void, bad: () => void) {
  let fragments: Buffer[] = [];
  let size = 0;
  return (chunk: Buffer) => {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end === -1 ? chunk.length : end);
      size += part.length;
      if (size > MAX_RPC_LINE) { fragments = []; size = 0; bad(); return; }
      fragments.push(part);
      if (end === -1) return;
      let message: RecordValue | undefined;
      try { message = record(JSON.parse(Buffer.concat(fragments, size).toString("utf8"))); } catch { /* invalid frame */ }
      fragments = []; size = 0;
      if (!message) { bad(); return; }
      read(message);
      start = end + 1;
    }
  };
}

type Result = "signed-in" | "cancelled" | "timed-out" | "unsupported" | "disabled" | "bad-approval" | "failed";

function handleDeviceLogin(child: ReturnType<typeof spawnPrivate>, signal: AbortSignal, approval: (value: AgentAppApproval) => void): Promise<Result> {
  return new Promise(resolve => {
    let result: Result | undefined, loginId: string | undefined;
    let startPending = false, cancelSent = false;
    let earlyCompletion: { id: string; success: boolean } | undefined;
    let grace: NodeJS.Timeout | undefined, drain: NodeJS.Timeout | undefined;
    const send = (method: string, id?: number, params?: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, id, params })}\n`);
    const cancelLogin = () => {
      if (cancelSent) return;
      if (loginId) {
        cancelSent = true;
        send("account/login/cancel", 3, { loginId });
      } else if (!startPending) stopTree(child);
    };
    const stop = (why: Result, cancel: boolean) => {
      if (result !== undefined) return;
      result = why;
      if (!cancel) { stopTree(child); return; }
      grace = setTimeout(() => stopTree(child), CANCEL_GRACE_MS);
      cancelLogin();
    };
    const abort = () => stop("cancelled", true);
    const fail = () => stop("failed", true);
    const completed = (success: boolean) => stop(success ? "signed-in" : "failed", false);
    const started = (message: RecordValue) => {
      if (!startPending) return;
      startPending = false;
      const response = record(message.result);
      loginId = loginIdOf(response?.loginId);
      if (result !== undefined) { cancelLogin(); return; }
      const error = record(message.error);
      if (error?.code === -32601) { stop("unsupported", false); return; }
      if (typeof error?.message === "string" && error.message.startsWith("device code login is not enabled")) { stop("disabled", false); return; }
      if (error || response?.type !== "chatgptDeviceCode" || !loginId) { fail(); return; }
      const value = { kind: "device-code", url: response.verificationUrl, userCode: response.userCode };
      if (!isCodexDeviceApproval(value)) { stop("bad-approval", true); return; }
      approval(value);
      if (earlyCompletion?.id === loginId) completed(earlyCompletion.success);
      earlyCompletion = undefined;
    };
    const onMessage = (message: RecordValue) => {
      if (message.id === 1 && !startPending && !result && !loginId) {
        if (!record(message.result) || message.error !== undefined) { fail(); return; }
        send("initialized");
        startPending = true;
        send("account/login/start", 2, { type: "chatgptDeviceCode" });
      } else if (message.id === 2) started(message);
      else if (message.id === 3 && cancelSent) {
        const status = record(message.result)?.status;
        if (status === "canceled" || status === "notFound") stopTree(child);
      } else if (!result && message.method === "account/login/completed" && message.id === undefined) {
        const params = record(message.params);
        const id = loginIdOf(params?.loginId);
        if (!id || typeof params?.success !== "boolean") return;
        if (id === loginId) completed(params.success);
        else if (startPending) earlyCompletion = { id, success: params.success };
      }
    };
    const timer = setTimeout(() => stop("timed-out", true), AGENT_APP_SIGN_IN_TIMEOUT_MS);
    child.stdout.on("data", readRpc(onMessage, fail));
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.once("error", fail);
    child.once("exit", () => {
      // The final buffered response can still arrive before the pipe closes.
      drain = setTimeout(() => child.stdout.destroy(), CANCEL_GRACE_MS);
    });
    child.once("close", () => {
      clearTimeout(timer); clearTimeout(grace); clearTimeout(drain);
      signal.removeEventListener("abort", abort);
      resolve(result ?? "failed");
    });
    if (signal.aborted) abort();
    else {
      signal.addEventListener("abort", abort, { once: true });
      send("initialize", 1, { clientInfo: { name: "cotal", version: "1" } });
    }
  });
}

function spawnPrivate(executable: string, argv: readonly string[], path: string, work?: ChangeWork) {
  // Use only stdio, even on releases that remember a remote-control preference.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (["PATH", "RUST_LOG", "CODEX_APP_SERVER_LOGIN_ISSUER", "CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED"].includes(key.toUpperCase())) delete env[key];
  }
  Object.assign(env, { PATH: path, RUST_LOG: "off", CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: "1" });
  const spec = cmdSpawnSpec(executable, argv, env);
  work?.starting();
  const child = spawn(spec.file, spec.args, { env, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32",
    windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments });
  if (child.pid !== undefined) work?.started(child.pid);
  return child;
}

export async function signInCodexElsewhere(executable: string, argv: readonly string[], path: string, attempt: SignInAttempt,
  approval: (value: AgentAppApproval) => void, work?: ChangeWork): Promise<boolean> {
  const resolved = resolveOnPath(executable, { ...process.env, PATH: path });
  const version = !resolved || attempt.signal.aborted ? undefined : await installedVersion("codex", resolved, path);
  if (attempt.signal.aborted) return false;
  if (!resolved || !hasDeviceLogin(version)) throw new ElsewhereSignInFailure("refused", "UNSUPPORTED", OLD_CODEX, "old-app");
  const result = await handleDeviceLogin(spawnPrivate(resolved, argv, path, work), attempt.signal, approval);
  switch (result) {
    case "signed-in": return true;
    case "cancelled": return false;
    case "unsupported": throw new ElsewhereSignInFailure("refused", "UNSUPPORTED", OLD_CODEX, "old-app");
    case "disabled": throw new ElsewhereSignInFailure("refused", "UNSUPPORTED", "Allow device sign-in in your ChatGPT security settings, then try again.", "disabled");
    case "timed-out": throw new ElsewhereSignInFailure("failed", "OPERATION_FAILED", "Sign-in did not finish within 10 minutes and was stopped.", "timed-out");
    case "bad-approval": throw new ElsewhereSignInFailure("failed", "OPERATION_FAILED", "Codex returned an invalid sign-in link or code.", "bad-approval");
    case "failed": throw new ElsewhereSignInFailure("failed", "OPERATION_FAILED", FAILED);
  }
}
