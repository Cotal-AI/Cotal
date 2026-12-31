/**
 * The client side of the local daemon endpoint, used by `cotal daemon status` and the other verbs.
 *
 * On Linux and macOS it refuses before connecting unless the directory and socket pass the same
 * ownership and mode checks the server applies. On every platform it refuses after connecting,
 * before writing a single byte, unless the kernel reports the answering process as this same user
 * and as the live holder of the daemon's lifetime lock. On Windows the native pipe open reads that
 * process's identity before Node sees the connection. So a squatter under another user, a process
 * that is not this daemon, or a socket in a loosened directory never receives a request.
 */
import { closeSync, lstatSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { validAccountComputerStatus } from "./account-state.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { connectPipe, windowsUserSid, type PipePeer } from "@cotal-ai/seat";
import { DAEMON_PROTOCOL_VERSION, MAX_LINE_BYTES, EndpointRefusal, adoptPipe, assertSupportedPlatform, checkDir, checkSocket, defaultPeerPid, defaultPeerUid, type DaemonPaths, type PeerPid, type PeerUid } from "./endpoint.js";
import { DAEMON_MANAGER_START_READ_TIMEOUT_MS, encode, type ConnectCheckResult, type HostingCheckResult, type DaemonRequest, type DaemonResponse, type DaemonStatus, type HostedManager, type LoginPrompt, type LoginResult, type LogoutChange, type LogoutResult, type LogoutReview, type LogoutRunningAgent, type RegisterResult, type ReviewedLogout, type ServiceConnectionResult } from "./protocol.js";
import { observeLifetimeRecord, processBirth, readLifetimeRecord } from "./lifetime.js";
import { runningTimer } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";
import type { FileAccessResult, FileAccessTarget } from "./logout-entry-permissions.js";
import { DISCONNECT_REVIEW_UNREADABLE, readServiceDisconnectReview, type ReviewedServiceDisconnect, type ServiceDisconnectReview } from "./protocol.js";
import { isAppAccountAnswer, type AppAccountAnswer, type AppAccountRequest, type AppAccountView, type HostedAccountRequest } from "./remote-agent-app-account-contract.js";
import { isAppManagementAnswer, type AppManagementAnswer, type AppManagementRequest, type AppManagementView, type HostedAppRequest } from "./remote-agent-app-contract.js";
import type { AppOperationCaller } from "./remote-agent-app-journal.js";

export type LogoutDaemonReply<Result = LogoutResult> =
  | { readonly ok: true; readonly result: Result }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly remedy?: string;
      readonly outcome?: "failed" | "refused" | "unknown" | "partial";
      readonly changed?: readonly LogoutChange[];
      readonly agents?: readonly LogoutRunningAgent[];
      readonly review?: LogoutReview;
      readonly repair?: { readonly targets: readonly FileAccessTarget[] };
      readonly detail?: Record<string, unknown>;
    };

/** Ask the daemon to disconnect this account's spaces and sign out its session. */
export async function logoutViaDaemon(
  opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid"> & {
    readonly idp: string;
    readonly local?: boolean;
    readonly stopAgents?: boolean;
    readonly fixPermissions?: boolean;
    readonly reviewed?: ReviewedLogout;
  },
): Promise<LogoutDaemonReply> {
  const { idp, local, stopAgents, fixPermissions, reviewed } = opts;
  const reply = await exchangeLogout(opts, { op: "logout", idp, local, ...(stopAgents ? { stopAgents } : {}), fixPermissions, reviewed });
  if (!reply.ok) return reply;
  if (!("kind" in reply.result) || reply.result.kind !== "logout") throw new Error("the daemon answered logout with something else");
  return { ok: true, result: reply.result };
}

export async function logoutReviewViaDaemon(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid"> & {
  readonly idp: string;
  readonly local?: boolean;
  readonly localOnly?: boolean;
}): Promise<LogoutDaemonReply<LogoutReview>> {
  const { idp, local, localOnly } = opts;
  const reply = await exchangeLogout(opts, { op: "logout-review", idp, local, localOnly });
  if (!reply.ok) return reply;
  if (!("kind" in reply.result) || reply.result.kind !== "logout-review") throw new Error("the daemon answered logout-review with something else");
  return { ok: true, result: reply.result };
}

export async function logoutRepairViaDaemon(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid"> & { idp: string; targets: readonly FileAccessTarget[] }): Promise<LogoutDaemonReply<FileAccessResult>> {
  const reply = await exchangeLogout(opts, { op: "logout-repair", idp: opts.idp, targets: opts.targets });
  if (!reply.ok) return reply;
  if (!("kind" in reply.result) || reply.result.kind !== "logout-repair") throw new Error("the daemon answered logout-repair with something else");
  return { ok: true, result: reply.result };
}

type LogoutRequestFields = Omit<Extract<DaemonRequest, { op: "logout" }>, "v" | "id"> | Omit<Extract<DaemonRequest, { op: "logout-review" }>, "v" | "id"> | Omit<Extract<DaemonRequest, { op: "logout-repair" }>, "v" | "id">;

async function exchangeLogout(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid">, request: LogoutRequestFields): Promise<LogoutDaemonReply<Extract<DaemonResponse, { result: unknown }>["result"]>> {
  const sock = await openVerified({ ...opts, timeoutMs: 5000 });
  try {
    const id = randomUUID().replaceAll("-", "");
    sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, ...request }));
    const line = await readLine(sock, 160_000);
    const reply = JSON.parse(line) as DaemonResponse;
    if (reply.id !== id || reply.v !== DAEMON_PROTOCOL_VERSION || "event" in reply) throw new Error("the daemon answered logout with an unexpected frame");
    if ((request.op !== "logout" || (!reply.ok && reply.error.review)) && Buffer.byteLength(line, "utf8") + 1 > MAX_LINE_BYTES) throw new Error("daemon reply exceeds the line limit");
    if (!reply.ok) {
      const { review, ...error } = reply.error;
      return { ok: false, ...error, ...(review?.kind === "logout-review" ? { review } : {}) };
    }
    return { ok: true, result: reply.result };
  } finally {
    sock.destroy();
  }
}

/** Read or change shared update preferences, or run the existing cached check without installing. */
export async function updateViaDaemon(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid">, request: { op: "update-settings"; auto?: boolean; notify?: boolean } | { op: "update-check" }): Promise<DaemonStatus> {
  const sock = await openVerified(opts);
  try {
    const id = randomUUID().replaceAll("-", "");
    sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, ...request }));
    const reply = JSON.parse(await readLine(sock, 15_000)) as DaemonResponse;
    if (reply.id !== id || "event" in reply) throw new Error("Invalid update control response.");
    if (!reply.ok) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", reply.error.message, { native: { code: reply.error.code } });
    if (!("state" in reply.result) || !("version" in reply.result)) throw new Error("Invalid update status response.");
    return reply.result as DaemonStatus;
  } finally { sock.destroy(); }
}

export type SpaceQuery = Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid"> & { readonly space: string };
export type CheckReply<T> = { readonly ok: true; readonly result: T } | { readonly ok: false; readonly code: string; readonly message: string };

/** Ask the daemon whether it could register with `space`. Nothing is registered either way. */
export const connectCheckViaDaemon = (opts: SpaceQuery): Promise<CheckReply<ConnectCheckResult>> => askCheck(opts, {}) as Promise<CheckReply<ConnectCheckResult>>;

/** Ask the daemon whether an agent host for `space` may run here. One that started before this question existed refuses it, also when
 *  its worker is newer, and answers the question about its own connection. That compares the same pinned account. */
export async function hostingCheckViaDaemon(opts: SpaceQuery): Promise<CheckReply<ConnectCheckResult | HostingCheckResult>> {
  const reply = await askCheck(opts, { hosting: true });
  return !reply.ok && reply.code === "UNKNOWN_FIELD" ? connectCheckViaDaemon(opts) : reply;
}

async function askCheck(opts: SpaceQuery, more: { hosting?: true }): Promise<CheckReply<ConnectCheckResult | HostingCheckResult>> {
  const sock = await openVerified({ ...opts, timeoutMs: 5000 });
  try {
    sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id: randomUUID().replaceAll("-", ""), op: "connect-check", space: opts.space, ...more }));
    // A cold readiness check exchanges the IdP token, then reads authority metadata (30 s each).
    const reply = JSON.parse(await readLine(sock, 65_000)) as DaemonResponse;
    if (!reply.ok) return { ok: false, code: reply.error.code, message: reply.error.message };
    if ("event" in reply || !("outcome" in reply.result) || !("space" in reply.result)) return { ok: false, code: "BAD_REPLY", message: "the daemon answered the connect check with something else" };
    return { ok: true, result: reply.result as ConnectCheckResult | HostingCheckResult };
  } finally {
    sock.destroy();
  }
}

/** Ask the daemon to submit its own service registration for `space` and report the space's answer. */
export async function registerViaDaemon(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid"> & { readonly space: string; readonly repair?: true }): Promise<
  { readonly ok: true; readonly result: RegisterResult } | { readonly ok: false; readonly code: string; readonly message: string }> {
  const sock = await openVerified({ ...opts, timeoutMs: 5000 });
  try {
    sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id: randomUUID().replaceAll("-", ""), op: "register", space: opts.space, ...(opts.repair ? { repair: true } : {}) }));
    // Cold readiness has two reads, followed by the stock register call (30 s each).
    const reply = JSON.parse(await readLine(sock, opts.repair ? 195_000 : 95_000)) as DaemonResponse;
    if (!reply.ok) return { ok: false, code: reply.error.code, message: reply.error.message };
    if ("event" in reply || !("outcome" in reply.result) || !("space" in reply.result)) return { ok: false, code: "BAD_REPLY", message: "the daemon answered the registration with something else" };
    return { ok: true, result: reply.result as RegisterResult };
  } finally {
    sock.destroy();
  }
}

export interface ClientCounters {
  bytesWritten: number;
}

/** Send a bounded machine-control request after authenticating the daemon's live process. `id` gives a start the name of the request that turned
 *  the space on, so that request's Cancel stops it too. */
export async function managerViaDaemon(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "timeoutMs"> & { readonly id?: string }, request: { op: "manager-start"; space: string } | { op: "register"; space: string; repair: true } | { op: "manager-status"; space: string; afterRemoval?: true } | { op: "manager-repair-cleanup"; space: string; withdrawnOnly?: true } | { op: "managers-stop" | "managers-abort-restart" } | { op: "managers-prepare-restart"; checkWorkflowsOnly?: true; holdWorkflowsOnly?: true; checkHostedHandoff?: true } | { op: "connectors-repair"; spaces?: readonly string[] }): Promise<HostedManager | DaemonStatus> {
  const sock = await openVerified(opts);
  try {
    const id = opts.id ?? randomUUID().replaceAll("-", "");
    sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, ...request } as DaemonRequest));
    // A start or a connector repair may reconcile connectors for up to ten minutes.
    const reply = JSON.parse(await readLine(sock, opts.timeoutMs ?? (request.op === "manager-start" ? DAEMON_MANAGER_START_READ_TIMEOUT_MS :
      request.op === "manager-repair-cleanup" || request.op === "connectors-repair" ? 730_000 : 130_000))) as DaemonResponse;
    if (!reply.ok) {
      if (request.op === "manager-start" && reply.id === id && reply.error.code === "MANAGER_START_NOT_ADMITTED")
        throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", reply.error.message, { native: { code: reply.error.code } });
      const cleanup = request.op === "manager-repair-cleanup";
      throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", cleanup ? `the old registration was not removed: ${reply.error.code} ${reply.error.message}` : `the daemon refused ${request.op}: ${reply.error.code} ${reply.error.message}`, { native: { code: reply.error.code }, remedy: reply.error.remedy ?? (reply.error.code === "OPERATION_FAILED" ? undefined : reply.error.code === "UNKNOWN_OP" ? "restart the recorded Cotal daemon user service with this platform's service manager, then retry" : cleanup ? "run `cotal daemon repair` to check this computer again" : "inspect the daemon's hosting records and retry the operation") });
    }
    if (reply.id !== id || "event" in reply || !("state" in reply.result)) throw new Error("invalid Manager response");
    return reply.result as HostedManager | DaemonStatus;
  } finally { sock.destroy(); }
}

/** The hosted Manager sends its own coordinates over the verified service socket. */
export async function agentAppVersionsViaDaemon(paths: DaemonPaths, space: string, instanceId: string) {
  const socket = await openVerified({ paths });
  try {
    const id = randomUUID();
    socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "agent-app-versions", space, instanceId, pid: process.pid }));
    const reply = JSON.parse(await readLine(socket, 90_000)) as DaemonResponse;
    if (reply.v !== DAEMON_PROTOCOL_VERSION || reply.id !== id || !reply.ok || "event" in reply || !("apps" in reply.result))
      throw new Error("The background service did not return application versions.");
    return reply.result;
  } finally { socket.destroy(); }
}

/** How long a change is waited for before its caller hears that it goes on. */
const APP_CHANGE_ANSWER_MS = 4_000;

/** Ask the service for one app change, or read one. When everything is ready and nothing is changed yet, the service asks back, and
 *  `mayStill` answers for the caller. A change that takes longer goes on without the answer, and a read tells how it ended. A rejection
 *  that is a refused {@link CommandFailure} started nothing. */
export const manageAgentAppViaDaemon = (paths: DaemonPaths, caller: AppOperationCaller, request: AppManagementRequest, mayStill: () => Promise<boolean>): Promise<AppManagementView> =>
  askForApp(paths, "agent-app-manage", caller, request, mayStill) as Promise<AppManagementView>;
/** The same for a sign-in or a sign-out. The answer can carry a sign-in code, so nothing of it ever stands in an error. */
export const agentAppAccountViaDaemon = (paths: DaemonPaths, caller: AppOperationCaller, request: AppAccountRequest, mayStill: () => Promise<boolean>): Promise<AppAccountView> =>
  askForApp(paths, "agent-app-account", caller, request, mayStill) as Promise<AppAccountView>;

async function askForApp(paths: DaemonPaths, op: "agent-app-manage" | "agent-app-account", caller: AppOperationCaller, request: AppManagementRequest | AppAccountRequest, mayStill: () => Promise<boolean>): Promise<AppManagementView | AppAccountView> {
  const { operationId } = request, isAnswer: (value: unknown, id: string) => value is AppManagementAnswer | AppAccountAnswer = op === "agent-app-manage" ? isAppManagementAnswer : isAppAccountAnswer;
  const send = async (message: HostedAppRequest | HostedAccountRequest): Promise<AppManagementAnswer | AppAccountAnswer> => {
    const socket = await openVerified({ paths }).catch((cause: unknown) => { throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "The background service can't be reached.", { cause }); });
    try {
      const id = randomUUID();
      socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op, caller, request: message } as DaemonRequest));
      const line = await readLine(socket, 100_000);
      let reply: DaemonResponse;
      try { reply = JSON.parse(line) as DaemonResponse; } catch { throw new Error("The background service's answer could not be read."); }
      // The service is being changed itself, and says so before it looks at the request.
      if (request.op !== "read" && reply.id === id && !reply.ok && ["HANDOFF_BUSY", "DEPENDENCY_UNAVAILABLE"].includes(reply.error.code)) return { view: { operationId, phase: "refused", reason: "busy" } };
      // A service that doesn't know the request has done nothing with it.
      if (reply.id === id && !reply.ok && ["UNKNOWN_OP", "BAD_FIELD"].includes(reply.error.code)) throw new CommandFailure("refused", "UNSUPPORTED", reply.error.message);
      if (reply.v !== DAEMON_PROTOCOL_VERSION || reply.id !== id || !reply.ok || "event" in reply || !isAnswer(reply.result, operationId))
        throw new Error("The background service did not answer for this app.");
      return reply.result;
    } finally { socket.destroy(); }
  };
  const run = async (): Promise<AppManagementView | AppAccountView> => {
    const { view, ask } = await send(request);
    if (ask === undefined) return view;
    const may = await mayStill().catch(() => undefined);
    if (!may) return { operationId, phase: "refused", reason: may === false ? "not-authorized" : "interrupted" };
    return (await send({ op: "go", operationId, ask })).view;
  };
  return request.op === "read" ? run() : Promise.race([run(), delay(APP_CHANGE_ANSWER_MS, { operationId, phase: "pending" } as const, { ref: false })]);
}

/** Read the live workflow gate, or hold it for this updater while it stops consented seats. */
export async function pendingHostedWorkflow(paths: DaemonPaths, hold = false): Promise<string | undefined> {
  const field = hold ? "holdWorkflowsOnly" : "checkWorkflowsOnly";
  try { await managerViaDaemon({ paths, ...(hold ? {} : { timeoutMs: 12_000 }) }, { op: "managers-prepare-restart", [field]: true }); }
  catch (error) {
    if (!(error instanceof CommandFailure)) throw error;
    if (error.native?.code === "GENERATION_PENDING") return error.remedy ?? error.message;
    // Older daemons reject the extra field before taking any action.
    if (error.native?.code !== "UNKNOWN_FIELD" || !error.message.includes(field)) throw error;
    if (hold) return await pendingHostedWorkflow(paths) ?? "The running daemon cannot hold workflow admission while stopping agents. Stop the agents when their work is finished, then run `cotal update --self` to activate.";
  }
  return undefined;
}

/** Ask the daemon to connect, disconnect or report its own service connection to `space`. */
type ServiceEndpoint = Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid">;
type ServiceReply<Result> = { readonly ok: true; readonly result: Result } | { readonly ok: false; readonly code: string; readonly message: string; readonly outcome?: string; readonly review?: ServiceDisconnectReview };

export function serviceViaDaemon(opts: ServiceEndpoint & { readonly space: string; readonly op: "service-disconnect-review" }): Promise<ServiceReply<ServiceDisconnectReview>>;
export function serviceViaDaemon(opts: ServiceEndpoint & { readonly space: string; readonly op: "service-connect" | "service-disconnect" | "service-status"; readonly reviewed?: ReviewedServiceDisconnect }): Promise<ServiceReply<ServiceConnectionResult>>;
export async function serviceViaDaemon(opts: ServiceEndpoint & { readonly space: string; readonly op: "service-connect" | "service-disconnect" | "service-status" | "service-disconnect-review"; readonly reviewed?: ReviewedServiceDisconnect }): Promise<ServiceReply<ServiceConnectionResult | ServiceDisconnectReview>> {
  const sock = await openVerified({ ...opts, timeoutMs: 5000 });
  try {
    const id = randomUUID().replaceAll("-", "");
    const request = { v: DAEMON_PROTOCOL_VERSION, id, op: opts.op, space: opts.space } as const;
    sock.write(encode(opts.op === "service-disconnect" ? { ...request, op: opts.op, reviewed: opts.reviewed } : request));
    // A connect adds cold readiness's token exchange to the register replay, first renewal,
    // broker connection and `ready` (30 s each); allow for all of them.
    const reply = JSON.parse(await readLine(sock, 160_000)) as DaemonResponse;
    if (reply.v !== DAEMON_PROTOCOL_VERSION || reply.id !== id || "event" in reply) return { ok: false, code: "BAD_REPLY", message: "the daemon answered the service request with something else" };
    if (!reply.ok) {
      const { code, message, outcome } = reply.error, review = readServiceDisconnectReview(reply.error.review, opts.space);
      return { ok: false, code, message, ...(outcome ? { outcome } : {}), ...(review ? { review } : {}) };
    }
    if (opts.op === "service-disconnect-review") {
      const result = readServiceDisconnectReview(reply.result, opts.space);
      return result ? { ok: true, result } : { ok: false, code: "BAD_REPLY", message: DISCONNECT_REVIEW_UNREADABLE };
    }
    if (!("state" in reply.result) || !("space" in reply.result)) return { ok: false, code: "BAD_REPLY", message: "the daemon answered the service request with something else" };
    return { ok: true, result: reply.result as ServiceConnectionResult };
  } finally {
    sock.destroy();
  }
}

export interface QueryOptions {
  readonly paths: DaemonPaths;
  /** Test hook (Linux, macOS): read the peer's kernel uid. Defaults to the native reader. Windows
   *  reads the peer inside the native pipe open and does not consult it. */
  readonly peerUid?: PeerUid;
  /** Test hook (Linux, macOS): read the peer's kernel pid, which must be the live owner of the
   *  daemon's lifetime lock. Defaults to the native reader; not consulted on Windows. */
  readonly peerPid?: PeerPid;
  readonly uid?: number;
  readonly timeoutMs?: number;
  /** Test hook: observe what the client wrote, including that it wrote nothing. */
  readonly counters?: ClientCounters;
  /** Test/contract hook: send this exact line instead of a well-formed status request. */
  readonly rawLine?: string;
}

/** Match a busy connect to this exact socket, not an EAGAIN from another operation. */
export function isDaemonConnectBusy(error: unknown, path: string): boolean {
  const native = error as (NodeJS.ErrnoException & { address?: string }) | null | undefined;
  return native?.code === "EAGAIN" && native.syscall === "connect" && native.address === path;
}

function connectTimeout(path: string): Error {
  return Object.assign(new Error(`timed out connecting to ${path}`), { code: "ETIMEDOUT" });
}

/** The endpoint closed or stayed busy while it was tried. A service that is ending does both, so a wait for its end looks again. */
export function isEndpointUnsettled(error: unknown): boolean {
  return ["ECONNRESET", "ETIMEDOUT"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function connectTo(path: string, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = netConnect(path);
    const t = runningTimer(timeoutMs, () => {
      s.destroy();
      reject(connectTimeout(path));
    });
    s.once("connect", () => {
      t.clear();
      resolve(s);
    });
    s.once("error", (e: NodeJS.ErrnoException) => {
      t.clear();
      if (e.code === "ENOENT" || e.code === "ECONNREFUSED") reject(new EndpointRefusal("NOT_RUNNING", `no daemon answers at ${path}`));
      else reject(e);
    });
  });
}

/** Read one newline-terminated reply, refusing one longer than the line limit. */
export function readLine(sock: Socket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const t = runningTimer(timeoutMs, () => finish(new Error("timed out waiting for the daemon's reply")));
    const finish = (err?: Error, line?: string) => {
      t.clear();
      sock.removeAllListeners("data");
      sock.removeAllListeners("end");
      sock.removeAllListeners("error");
      if (err) reject(err);
      else resolve(line!);
    };
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl !== -1) finish(undefined, buf.slice(0, nl));
      else if (Buffer.byteLength(buf, "utf8") > MAX_LINE_BYTES) finish(new Error("daemon reply exceeds the line limit"));
    });
    sock.once("end", () => finish(new Error(DAEMON_CLOSED)));
    sock.once("error", (e) => finish(e));
  });
}

const DAEMON_CLOSED = "daemon closed the connection without a reply";
const DAEMON_CLOSED_SIGN_IN = "the daemon closed the connection before the sign-in finished";
/** The daemon's end of a verified connection went away before it answered: it stopped or was killed. */
export function daemonConnectionLost(error: unknown): boolean {
  return error instanceof Error && !(error instanceof EndpointRefusal) && (
    error.message === DAEMON_CLOSED || error.message === DAEMON_CLOSED_SIGN_IN || ["ECONNRESET", "EPIPE"].includes((error as NodeJS.ErrnoException).code ?? ""));
}

/** The only replies `queryDaemon` sees: it sends status (or a raw contract probe), never login-start,
 *  so no sign-in event can arrive on its connection. */
type QueryReply = Extract<DaemonResponse, { ok: false }> | { readonly v: DaemonResponse["v"]; readonly id: string | null; readonly ok: true; readonly result: DaemonStatus };

/**
 * The first `status-watch` frame. The server builds it from the hosted Managers it already holds
 * (`snapshotStatus(true)`), so this read does not ask a Manager to refresh. The socket closes after
 * that frame. A missing daemon, a peer that does not hold this installation's lifetime lock, or a
 * reply that is not that frame yields nothing. It never sends `status`, which does refresh.
 */
export async function cachedDaemonStatus(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid">): Promise<DaemonStatus | undefined> {
  try {
    const reply = await firstWatchFrame(opts, 1000, 1000);
    if (!reply.ok || !("event" in reply) || reply.event !== "status") return undefined;
    if (reply.result.account !== undefined && !validAccountComputerStatus(reply.result.account)) return undefined;
    return reply.result;
  } catch { return undefined; }
}

/** Whether the service still answers, asked as cheaply as `cachedDaemonStatus` asks. A refusal is an answer. Rejects when none comes. */
export async function daemonAnswers(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid">, replyMs: number): Promise<void> {
  await firstWatchFrame(opts, 5000, replyMs);
}

async function firstWatchFrame(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid">, connectMs: number, replyMs: number): Promise<DaemonResponse> {
  const sock = await openVerified({ ...opts, timeoutMs: connectMs });
  try {
    const id = randomUUID().replaceAll("-", "");
    sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "status-watch" }));
    const reply = JSON.parse(await readLine(sock, replyMs)) as DaemonResponse;
    if (reply?.v !== DAEMON_PROTOCOL_VERSION || reply.id !== id) throw new Error("mismatched daemon reply");
    // Only a status or a refusal says how the service is. Anything else with the right envelope is no answer.
    const says = reply.ok === true ? "event" in reply && reply.event === "status" && typeof reply.result === "object" && reply.result !== null : reply.ok === false && typeof reply.error?.code === "string";
    if (!says) throw new Error("the daemon answered with neither its status nor a refusal");
    return reply;
  } finally { sock.destroy(); }
}

/** Send one request and return the daemon's parsed reply. */
export async function queryDaemon(opts: QueryOptions): Promise<QueryReply> {
  const sock = await openVerified(opts);
  try {
    const line = opts.rawLine !== undefined ? `${opts.rawLine}\n` : encode({ v: DAEMON_PROTOCOL_VERSION, id: randomUUID().replaceAll("-", ""), op: "status" });
    (opts.counters ?? { bytesWritten: 0 }).bytesWritten += Buffer.byteLength(line, "utf8");
    sock.write(line);
    // Keep the read budget compatible with daemons that probe the space before replying.
    const reply = await readLine(sock, opts.timeoutMs ?? 20_000);
    const parsed = JSON.parse(reply) as QueryReply;
    if (parsed.ok && parsed.result.account !== undefined && !validAccountComputerStatus(parsed.result.account))
      throw new Error("the daemon returned malformed account computer status");
    return parsed;
  } finally {
    sock.destroy();
  }
}

/** Connect only after the directory and socket checks pass, and keep the connection only when the
 *  kernel reports the listener as this same uid and as the holder of the daemon's lifetime lock.
 *  Nothing is written before all of them. */
export async function openVerified(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid" | "timeoutMs">): Promise<Socket> {
  assertSupportedPlatform();
  if (process.platform === "win32") return openPipe(opts.paths, opts.timeoutMs ?? 5000);
  return openUnixPeer(opts);
}

/** Recovery can ask only the kernel-verified systemd MainPID to restore its own missing lock. */
export async function recoverServiceLifetime(paths: DaemonPaths, pid: number, birth: string, verifyNativeLifetime: () => void): Promise<void> {
  if (process.platform !== "linux") throw new Error("unsupported lifetime recovery");
  if (lstatSync(paths.lock, { throwIfNoEntry: false })) throw new Error("the lifetime lock path is already occupied");
  const socket = await openUnixPeer({ paths }, { pid, birth });
  try {
    verifyNativeLifetime();
    const id = randomUUID();
    socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "restore-lifetime" }));
    const reply = JSON.parse(await readLine(socket, 5000)) as DaemonResponse;
    if (reply.v !== DAEMON_PROTOCOL_VERSION || reply.id !== id || !reply.ok || !("result" in reply) || !isLockOwner(paths.lock, pid, birth) || processBirth(pid) !== birth) throw new Error("the incumbent did not restore its lifetime lock");
  } finally { socket.destroy(); }
}

async function openUnixPeer(opts: Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid" | "timeoutMs">, recovery?: { pid: number; birth: string }): Promise<Socket> {
  const uid = opts.uid ?? process.geteuid!();
  const { paths } = opts;
  try {
    if (paths.parent !== undefined) checkDir(paths.parent, uid);
    checkDir(paths.dir!, uid);
    checkSocket(paths.socket, uid);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new EndpointRefusal("NOT_RUNNING", `no daemon endpoint at ${paths.socket}`);
    throw e;
  }
  const sock = await connectTo(paths.socket, opts.timeoutMs ?? 5000);
  let peer: number;
  try {
    peer = (opts.peerUid ?? defaultPeerUid)(sock);
  } catch (e) {
    sock.destroy();
    if (process.platform === "darwin" && (e as NodeJS.ErrnoException).code === "ENOTCONN")
      throw new ClosedPeerRefusal("PEER_UID_MISMATCH", `could not read the daemon's peer credentials: ${(e as Error).message}`);
    throw new EndpointRefusal("PEER_UID_MISMATCH", `could not read the daemon's peer credentials: ${(e as Error).message}`);
  }
  if (peer !== uid) {
    sock.destroy();
    throw new EndpointRefusal("PEER_UID_MISMATCH", `the process answering at ${paths.socket} runs as uid ${peer}, not ${uid}; nothing was sent`);
  }
  // Same uid is not enough: the answering process must be the one holding this daemon's lifetime
  // lock, the same process (pid and process-start token) that lock's record names. The record is
  // read, never the lock itself, because taking the lock to test it would refuse a legitimate
  // start. The record is written only under the lock and cleared on a clean release.
  let pid: number | undefined;
  try { pid = (opts.peerPid ?? defaultPeerPid)(sock); }
  catch (e) {
    if (process.platform === "darwin" && (e as NodeJS.ErrnoException).code === "ENOTCONN") {
      sock.destroy();
      throw new ClosedPeerRefusal("PEER_NOT_LOCK_OWNER", `could not read the daemon's peer credentials: ${(e as Error).message}`);
    }
    pid = undefined;
  }
  if (pid === undefined || (recovery ? pid !== recovery.pid || processBirth(pid) !== recovery.birth : !isLockOwner(paths.lock, pid, processBirth(pid)))) {
    sock.destroy();
    throw new EndpointRefusal("PEER_NOT_LOCK_OWNER", `the process answering at ${paths.socket} is not the daemon holding ${paths.lock}; nothing was sent`);
  }
  return sock;
}

/** Whether the lifetime lock at `lock` names process `pid` born at `birth`. */
export function isLockOwner(lock: string, pid: number, birth: string | undefined): boolean {
  const owner = readLifetimeRecord(lock);
  return owner !== undefined && owner.pid === pid && owner.start !== undefined && birth === owner.start;
}

/** The pipe-open steps that read the server's identity. A failure in one means that identity could
 *  not be established, so nothing may be sent. */
const IDENTITY_STEPS = new Set(["GetNamedPipeServerProcessId", "OpenProcess", "GetProcessTimes", "OpenProcessToken", "GetTokenInformation", "ConvertSidToStringSidW"]);

/** A Darwin peer closed before kernel identity could be read. No request was sent and it is not absence. */
export class ClosedPeerRefusal extends EndpointRefusal {
  constructor(code: "PEER_UID_MISMATCH" | "PEER_NOT_LOCK_OWNER", message: string) { super(code, message); }
}

/** A refused Windows pipe whose original lifetime read contained zero bytes. It is never writable. */
export class EmptyLifetimeRefusal extends EndpointRefusal {
  constructor(message: string, readonly pid: number, readonly birth: string) {
    super("PEER_NOT_LOCK_OWNER", message);
  }
}

/** Shutdown waits may reobserve only the exact previously pinned lifetime, never treat it as absent. */
export function isStoppingLifetime(error: unknown, owner: { readonly pid: number; readonly start?: string } | undefined): boolean {
  return error instanceof EmptyLifetimeRefusal && owner?.start !== undefined && owner.start.length > 0
    && error.pid === owner.pid && error.birth === owner.start;
}

/** Windows: open the daemon's pipe, which the native side authenticates, and keep it only when its
 *  server is this user and the holder of the lifetime lock. Nothing is written before both. */
async function openPipe(paths: DaemonPaths, timeoutMs: number): Promise<Socket> {
  let peer: PipePeer;
  try {
    peer = await connectPipe(paths.socket, timeoutMs);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT") throw new EndpointRefusal("NOT_RUNNING", `no daemon answers at ${paths.socket}`);
    if (err.code === "ETIMEDOUT") throw connectTimeout(paths.socket);
    // The pipe exists but its DACL does not admit this user: another account's process serves it.
    if (err.code === "EACCES" && err.syscall === "CreateFileW") throw new EndpointRefusal("PEER_UID_MISMATCH", `${paths.socket} is served by a process that does not admit this user; nothing was sent`);
    if (err.syscall !== undefined && IDENTITY_STEPS.has(err.syscall)) throw new EndpointRefusal("PEER_UID_MISMATCH", `could not read the daemon's peer identity: ${err.message}`);
    if (err.syscall === undefined) throw new EndpointRefusal("UNSUPPORTED_PLATFORM", `the daemon pipe needs this platform's native daemon helper: ${err.message}`);
    throw e;
  }
  const refuse = (code: "PEER_UID_MISMATCH" | "PEER_NOT_LOCK_OWNER", message: string): never => {
    closeSync(peer.fd);
    throw new EndpointRefusal(code, message);
  };
  const own = windowsUserSid();
  if (peer.user !== own) refuse("PEER_UID_MISMATCH", `the process answering at ${paths.socket} runs as ${peer.user}, not ${own}; nothing was sent`);
  const observation = observeLifetimeRecord(paths.lock);
  const owner = observation.record;
  if (!owner || owner.pid !== peer.pid || owner.start === undefined || peer.birth !== owner.start) {
    const message = `the process answering at ${paths.socket} is not the daemon holding ${paths.lock}; nothing was sent`;
    closeSync(peer.fd);
    if (observation.empty) throw new EmptyLifetimeRefusal(message, peer.pid, peer.birth);
    throw new EndpointRefusal("PEER_NOT_LOCK_OWNER", message);
  }
  return adoptPipe(peer.fd);
}

export interface LoginOptions extends Pick<QueryOptions, "paths" | "peerUid" | "peerPid" | "uid"> {
  readonly idp: string;
  readonly clientId?: string;
  readonly discoveryPins?: { url: string; issuer: string; audience: string };
  readonly onPrompt: (prompt: LoginPrompt) => void;
  /** Aborting sends login-cancel for this attempt and waits for the daemon's answer. */
  readonly signal?: AbortSignal;
}

export type LoginReply =
  | { readonly ok: true; readonly attempt: string; readonly result: LoginResult }
  | { readonly ok: false; readonly code: string; readonly message: string }
  /** Aborted before the daemon named an attempt. The connection was closed, which makes the daemon
   *  cancel whatever it had started; no daemon outcome was received. */
  | { readonly ok: false; readonly code: "ABANDONED"; readonly message: string };

/** Ask the daemon to sign in, show its prompt, and return its single result. */
export async function loginViaDaemon(opts: LoginOptions): Promise<LoginReply> {
  const sock = await openVerified(opts);
  try {
    const id = randomUUID().replaceAll("-", "");
    return await new Promise<LoginReply>((resolve, reject) => {
      let buf = "";
      let attempt: string | undefined;
      const cleanup = () => { sock.removeAllListeners("data"); sock.removeAllListeners("end"); sock.removeAllListeners("error"); opts.signal?.removeEventListener("abort", onAbort); };
      const finish = (r: LoginReply | Error) => { cleanup(); if (r instanceof Error) reject(r); else resolve(r); };
      const abandoned = { ok: false as const, code: "ABANDONED" as const, message: "stopped before the daemon showed a prompt; the connection was closed, which cancels the sign-in on the daemon" };
      const onAbort = () => {
        if (!attempt) return finish(abandoned);
        sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id: `${id}c`.slice(0, 64), op: "login-cancel", attempt }));
      };
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        buf += chunk;
        if (Buffer.byteLength(buf, "utf8") > MAX_LINE_BYTES && !buf.includes("\n")) return finish(new Error("daemon reply exceeds the line limit"));
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const msg = JSON.parse(buf.slice(0, nl)) as DaemonResponse;
          buf = buf.slice(nl + 1);
          if (msg.id !== id) continue;
          if (!msg.ok) return finish({ ok: false, code: msg.error.code, message: msg.error.message });
          if ("event" in msg && msg.event === "login-prompt") { attempt = msg.attempt; opts.onPrompt(msg.prompt); }
          else if ("event" in msg && msg.event === "login-result") return finish({ ok: true, attempt: msg.attempt, result: msg.result });
        }
      });
      sock.once("end", () => finish(new Error(DAEMON_CLOSED_SIGN_IN)));
      sock.once("error", (e) => finish(e));
      if (opts.signal?.aborted) return finish(abandoned);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "login-start", idp: opts.idp, ...(opts.discoveryPins !== undefined ? { discoveryPins: opts.discoveryPins } : {}), ...(opts.clientId !== undefined ? { clientId: opts.clientId } : {}) }));
    });
  } finally {
    sock.destroy();
  }
}
