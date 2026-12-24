/**
 * Codex app-server driver — a JSON-RPC 2.0 client that owns a `codex app-server` child and
 * drives one live thread: start a turn (wake), steer a turn already in flight (true mid-turn
 * injection), or interrupt one.
 *
 * The child is run as a **shared server** (`--listen ws://…`), not a private stdio pipe, because
 * that is what lets the operator attach the REAL Codex TUI to the very same thread the mesh
 * drives (`codex resume --remote …`, see tui.ts). A stdio app-server has exactly one client and
 * no way in. Multi-client is a designed app-server capability: `thread/resume` on a *running*
 * thread rejoins it, and the server fans its event stream out to every attached client.
 *
 * The cotal_* tools deliberately do NOT ride this connection. A client-provided `dynamicTools`
 * call is routed to whichever client owns the turn, so it would break the moment a human typed
 * into the attached TUI; they are served over a loopback MCP endpoint instead, where the
 * app-server itself is the client and every turn can reach them (see mcp.ts).
 *
 * The listener is loopback-only AND authenticated: `--ws-auth capability-token` with a 0600
 * token file inside the agent's private CODEX_HOME, minted fresh per incarnation. The listener
 * has no auth of its own, so without this any process on the machine could connect and drive the
 * agent through the app-server's full RPC surface.
 *
 * What that token is, precisely: a boundary against OTHER OS USERS and against anything reaching
 * the port from off-box. It is NOT a boundary between managed agents running as the SAME user —
 * they share a uid, so a sibling that can read this agent's home (or the environment of the
 * attached TUI, which holds the token for the listener's lifetime) can present it. Cotal does not
 * claim mutually-hostile same-uid agent isolation here; that needs OS-level isolation, not a
 * file mode. See docs/connect-codex.mdx#limits.
 *
 * Protocol: app-server **v2** (the API the Codex TUI itself runs on — feature
 * `tui_app_server` is permanently on), verified live against codex-cli 0.145.0.
 * `initialize` declares `capabilities.experimentalApi: true`, which the experimental v2
 * surface requires. Every protocol shape this connector depends on lives in
 * THIS file, so a Codex upgrade has one blast radius; regenerate the reference
 * bindings with `codex app-server generate-ts --experimental` to diff on drift.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { PresenceCondition, TurnImage } from "@cotal-ai/core";
import { codexCondition } from "./agui-map.js";
import { WRITABLE_TUI_SETTINGS } from "./native-rows.js";

/** Non-secret launch attribution variables a seat's shell needs for `cotal stop --self` and
 *  other CLI control commands that need to identify the calling seat. */
export const SEAT_ATTRIBUTION_ENV: ReadonlySet<string> = new Set([
  "COTAL_SPACE",
  "COTAL_MANAGER_INSTANCE",
  "COTAL_NAME",
  "COTAL_ID",
  "COTAL_LIFECYCLE_UID",
  "COTAL_ACCEPTED_TOKEN",
  "COTAL_HOME",
]);

/** A thread item as the notifications carry it — only the fields the host reads. */
export interface ThreadItem {
  type?: string;
  id?: string;
  text?: string;
  /** agentMessage: `commentary` (preamble) or `final_answer`. */
  phase?: string;
  /** commandExecution */
  command?: string;
  exitCode?: number | null;
  /** mcpToolCall */
  tool?: string;
  status?: string;
  arguments?: unknown;
  [k: string]: unknown;
}

/** Terminal turn statuses (`inProgress` is the only non-terminal one). `unknown` is not a status
 *  the wire sends; it is what a missing or unrecognized `turn.status` maps to, kept distinct from
 *  `interrupted` so the host can treat an operator's Escape (a real interrupt) and a protocol
 *  surprise (an unknown outcome) differently at the ack boundary. */
export type TurnStatus = "completed" | "interrupted" | "failed" | "unknown" | "inProgress";

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  method: string;
  timer: ReturnType<typeof setTimeout>;
}

/** Deadline on every JSON-RPC request. Without one, a wedged child leaves `initialize` /
 *  `turn/start` / `turn/steer` pending FOREVER — the steer-settlement barrier then never
 *  resolves and the whole delivery loop buffers behind a turn that cannot end. A timed-out
 *  request rejects (the host's retry rails take over); repeated consecutive timeouts mean the
 *  child is dead-but-breathing, so the driver kills it and the host exits for a clean respawn. */
const REQUEST_TIMEOUT_MS = 60_000;
const FATAL_CONSECUTIVE_TIMEOUTS = 3;
/** How long to wait for the child to print its `listening on: ws://…` banner before giving up. */
const LISTEN_TIMEOUT_MS = 30_000;
/** How long to wait for codex to finish connecting to the cotal MCP server. Generous: it is a
 *  loopback handshake, but it happens while the thread is still coming up. */
const MCP_READY_TIMEOUT_MS = 30_000;
/** How long {@link AppServerDriver.stop} waits for a SIGTERM'd child before SIGKILL. */
const STOP_GRACE_MS = 3_000;
/** ...and how long it then waits for the SIGKILL'd child to actually be reaped before giving up
 *  and letting our own shutdown proceed. */
const STOP_KILL_GRACE_MS = 2_000;
/** The oldest codex-cli this connector is tested against — the first with the app-server listener
 *  (`--listen` / `--ws-auth`). Named in the startup failure, because a bare "it exited" tells an
 *  operator running an older binary nothing about why. */
const MIN_CODEX_VERSION = "0.145.0";
/** How many recently-terminated turn ids to remember, so a `turn/started` that arrives after its
 *  own terminal can be recognized as stale. Generous: the reorder window is milliseconds. */
const MAX_FINISHED_TURNS = 256;
/** Sentinel key in the MCP status map meaning "this incarnation is gone". Not a server name. */
const MCP_DEAD = "\u0000dead";

/** The app-server methods the native controls may send (native.ts): reads only. Each was measured to
 *  change nothing on codex-cli 0.172.0. `account/read` is sent without a token refresh. */
export const NATIVE_READ_METHODS: ReadonlySet<string> = new Set([
  "mcpServerStatus/list", "config/read", "plugin/installed", "skills/list", "thread/read", "thread/list", "thread/loaded/list", "thread/items/list", "thread/turns/list",
  "thread/backgroundTerminals/list", "thread/goal/get", "account/read", "account/rateLimits/read", "hooks/list", "model/list",
]);
/** The app-server methods the native actions may send (native.ts) besides `thread/name/set`. Each
 *  changes one thing the owner chose on a row Codex listed. `thread/archive` and `thread/unarchive`
 *  name another saved thread, never the seat's own: `thread/archive` shuts a loaded thread down
 *  before it archives it (codex-cli 0.173.0). `mcpServer/oauth/login` starts a sign-in to one MCP
 *  server of the seat's own thread. `skills/config/write` turns one listed skill on or off in the
 *  config of the seat's own CODEX_HOME. `config/batchWrite` sets one listed scalar in the seat's
 *  own config.toml, which is the only file Codex writes, and reloads it into the thread.
 *  `thread/backgroundTerminals/terminate` stops one background process of the seat's own thread. */
export const NATIVE_WRITE_METHODS: ReadonlySet<string> = new Set(["thread/archive", "thread/unarchive", "mcpServer/oauth/login", "skills/config/write", "config/batchWrite", "thread/backgroundTerminals/terminate"]);
/** The config keys `config/batchWrite` may set, each one scalar of the seat's own config.toml: the
 *  two served settings, and the `[tui]` keys of the TUI settings (native-rows.ts `TUI_SETTINGS`). */
const WRITABLE_CONFIG_KEYS: ReadonlySet<string> = new Set(["model_verbosity", "check_for_update_on_startup", ...WRITABLE_TUI_SETTINGS.values()]);
const THREAD_WRITES: ReadonlySet<string> = new Set(["thread/archive", "thread/unarchive"]);
/** Codex's own compaction of a thread, the request its `/compact` sends. */
const COMPACT = "thread/compact/start";
/** How long a compaction request waits for Codex to start the compaction's turn. */
export const COMPACT_START_MS = 10_000;

/** A compaction this host asked for, until Codex marks the turn it runs in. */
interface CompactClaim {
  /** The turns that started on the thread after the request was sent. */
  readonly since: Set<string>;
  settle?: { resolve: (turnId: string) => void; reject: (e: Error) => void };
  timer?: ReturnType<typeof setTimeout>;
}

/** Codex was not asked to compact: a turn runs, or a compaction is already on its way. */
export class CompactRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompactRefused";
  }
}
/** How long a native read waits for Codex: the native lane's own bound, so the read is given up
 *  when the lane gives up on it. */
export const NATIVE_READ_TIMEOUT_MS = 10_000;
/** How many native reads one seat has with Codex at once. One owner read sends at most two, and a
 *  panel opens a few kinds together; a read past the cap is refused before it is sent. */
export const NATIVE_READS_IN_FLIGHT = 8;

/** Written into the thread at start so a rollout exists on disk for the TUI to resume. It lands
 *  in model-visible history, so it reads as a plain statement of fact rather than an instruction. */
const PRIMER = "[cotal] This session is a Cotal mesh peer.";

/** Where (and with what credential) the real Codex TUI can attach to this agent's thread. */
export interface RemoteEndpoint {
  /** `ws://127.0.0.1:<port>` — loopback only; the child refuses to bind anything else. */
  url: string;
  /** The capability token the listener requires (also on disk, 0600, inside CODEX_HOME). */
  token: string;
  /** Absolute path of that token file. */
  tokenFile: string;
}

/**
 * Write the capability token fail-closed.
 *
 * A plain write FOLLOWS a symlink. The agent's home sits under agent-writable workspace, so a
 * sibling (or this agent's own workspace-write command) can pre-plant `remote-token` as a link to
 * any path the operator can write: the next launch would then clobber that file AND deposit the
 * live bearer exactly where the planter chose. `prepareCodexHome` already refuses a symlink at
 * every managed DIRECTORY component for this same reason; the credential file needs the same
 * treatment.
 *
 * Unlink first (unlink does not follow), then create with O_EXCL|O_NOFOLLOW so a re-plant racing
 * that window fails the open instead of being followed. Any failure throws — a launch that cannot
 * privately hold its own credential must not start.
 */
function writeTokenFile(path: string, token: string): void {
  rmSync(path, { force: true });
  const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;
  let fd: number;
  try {
    fd = openSync(path, flags, 0o600);
  } catch (e) {
    throw new Error(`refusing to write the app-server token at ${path}: ${(e as Error).message}`);
  }
  try {
    writeSync(fd, token);
  } finally {
    closeSync(fd);
  }
}

/** An error the app-server answered to a request, as distinct from a request it never answered. */
export class AppServerRpcError extends Error {
  constructor(readonly code: number | undefined, message: string) {
    super(message);
    this.name = "AppServerRpcError";
  }
}

/** One skill as `skills/list` reports it (measured on codex-cli 0.170.0). */
export interface CodexSkill {
  name: string;
  description: string;
  path: string;
  enabled: boolean;
}

/** One model as `model/list` reports it, with only the fields the model switch reads. */
export interface CodexModel {
  model?: string;
  supportedReasoningEfforts?: { reasoningEffort?: string }[];
  defaultReasoningEffort?: string;
}

/** The model and reasoning effort a thread runs from its next turn. */
export interface ModelSelection {
  model: string;
  effort: string;
}

/** The collaboration modes Codex lists in `collaborationMode/list` (codex-cli 0.170.0: Plan and
 *  Default). Its protocol accepts more names, which it does not list, so the seat offers these two. */
export const CODEX_COLLABORATION_MODES = ["default", "plan"] as const;
export type CodexCollaborationMode = (typeof CODEX_COLLABORATION_MODES)[number];

/** What the seat reads of a thread's settings. `mode` is a string because a TUI on the same thread
 *  can choose a mode the seat does not offer. */
export interface CodexThreadSettings {
  /** The mode Codex reports for the thread: what its next turn starts with. */
  mode: string;
  /** The mode the thread's last turn started with, or the thread's first mode before any turn: what
   *  is in force now. */
  turnMode: string;
  model?: string;
  effort: string | null;
  /** `untrusted`, `on-request`, `never`, or `granular` for Codex's per-kind policy. */
  approvalPolicy?: string;
  /** The sandbox policy's `type`: `readOnly`, `workspaceWrite`, `dangerFullAccess` or `externalSandbox`. */
  sandbox?: string;
}

/** An approval policy's name: the string, or `granular` for the object form. */
function approvalName(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "granular" in v) return "granular";
  return undefined;
}

/** One decoded line off the app-server: a response, a notification, or a server→client request. */
interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** A request the app-server sent this host, such as an approval. `gen` is the incarnation that
 *  sent it: an answer reaches only that one. */
export interface ServerRequest {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
  gen: number;
}

interface DriverOpts {
  /** The agent's working directory (the thread's cwd). */
  cwd: string;
  /** Per-agent CODEX_HOME (isolation boundary: operator MCP servers / hooks / config never load). */
  codexHome: string;
  /** `-c key=value` config overrides for the child (model, effort, approval/sandbox policy …). */
  configOverrides: readonly (readonly [string, string])[];
  /** Persona → `thread/start.developerInstructions`. */
  developerInstructions?: string;
  /** Settings `thread/start` applies to the thread, such as an asking launch's approval policy. */
  threadSettings?: Readonly<Record<string, unknown>>;
  /** A managed thread must be persisted before the host announces recoverable readiness. */
  requirePrimer?: boolean;
  /** Settings every `turn/start` carries, such as the reasoning summary a reasoningEvents launch
   *  asks for. */
  turnSettings?: Readonly<Record<string, unknown>>;
  /** Extra env for the child, applied AFTER the COTAL_* scrub. The MCP bearer token rides here:
   *  the child genuinely needs that one capability, while everything else COTAL_* stays hidden.
   *  (That token is host-lifetime — the endpoint outlives app-server restarts — unlike the
   *  websocket capability token, which is minted fresh per incarnation.) */
  extraEnv?: Record<string, string>;
  /** Binary override (tests point this at a fake server). */
  bin?: string;
  /** The seat keeps MCP sign-ins in its own home for this lifecycle only (mcp-credentials.ts).
   *  Without it, the native controls offer no MCP sign-in. */
  mcpSignIn?: boolean;
  log?: (m: string) => void;
  /** Takes a server request to answer later with {@link AppServerDriver.respond}, returning true,
   *  or returns false and the driver declines it at once. */
  hold?: (request: ServerRequest) => boolean;
}

/**
 * Emits:
 *  - `"turnStarted"` (turnId, owned)                   — a turn began (→ working)
 *  - `"turnCompleted"` ({turnId, status, owned})       — a turn reached a terminal status.
 *    `owned` is false for a turn the attached TUI started: this host may observe it, but only
 *    a turn it started itself may finalize its own delivery accounting.
 *  - `"itemStarted"` / `"itemCompleted"` (item, turnId) — thread items (feed/presence)
 *  - `"textDelta"` (itemId, text, kind)                — a piece of an agent message (`text`) or of a
 *    reasoning summary (`reasoning`) as it streams
 *  - `"planUpdated"` ({explanation, plan})             — the thread's plan changed (`turn/plan/updated`)
 *  - `"waiting"` (detail)                              — an approval was requested
 *  - `"answered"` (detail)                             — that request's reply is written (→ working)
 *  - `"resolved"` (requestId)                          — the app-server stopped waiting on a request
 *  - `"closed"` (code)                                 — the child exited
 */
export class AppServerDriver extends EventEmitter {
  private child?: ChildProcess;
  private ws?: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private threadId?: string;
  private threadBuild?: string;
  private serverBuild?: string;
  private threadProvider?: string;
  /** Every turn currently running on the thread — OURS and the attached TUI's alike. The
   *  app-server broadcasts turn lifecycle to every client, so with a UI attached this host sees
   *  turns it did not start. A single "the active turn" slot cannot model that: a foreign turn
   *  would overwrite ours, and whichever terminal arrived second would be discarded as stale,
   *  wedging the delivery loop on a boundary that never comes. */
  private readonly liveTurns = new Set<string>();
  /** The subset of {@link liveTurns} this host started, recorded from the `turn/start` RESPONSE
   *  as it is decoded — synchronously, in wire order. It cannot be recorded in the awaited
   *  continuation instead: that runs as a later microtask, so a frame packing
   *  response+started+completed would finalize the turn before we ever claimed it. */
  private readonly ownedTurns = new Set<string>();
  /** Request ids of `turn/start` calls sent and not yet answered. While one is outstanding, a
   *  terminal for a turn we have not claimed is AMBIGUOUS — it may be the turn that request is
   *  about to name, whose notifications overtook its response. JSON-RPC does not order a
   *  notification after the response to a request in flight, so this cannot be assumed away. */
  private readonly pendingStarts = new Set<number>();
  private readonly late = new Map<number, (error: boolean) => void>();
  /** The compaction this host asked for, until its turn is known. Codex runs a compaction as a turn
   *  of its own, but `thread/compact/start` answers `{}` without that turn's id (codex-cli 0.173.0),
   *  so the turn is claimed by what Codex reports in it: its `contextCompaction` item, which names
   *  the turn. `since` holds the turns that started after the request was sent; only one of them
   *  can be the compaction's. */
  private compactClaim?: CompactClaim;
  /** Compaction turns this host claimed that have not ended. Nothing is steered into one. */
  private readonly compactionTurns = new Set<string>();
  /** Terminals held back by that ambiguity, in arrival order, each carrying whether its turn was
   *  ever seen live. Drained the moment no `turn/start` is outstanding, so each one is finally
   *  classified against a settled ownership set by the same rule the live path uses. */
  private buffered: { turnId: string; status: TurnStatus; condition?: PresenceCondition; wasLive: boolean }[] = [];
  /** Turns whose terminal this incarnation has already seen. `turn/started`, `turn/completed`,
   *  and the `turn/start` response are independently ordered, so a start can arrive AFTER its own
   *  terminal — and a turn re-added to {@link liveTurns} then has no terminal left to remove it,
   *  which reads as permanently `busy` and stops delivery for good. Bounded: a late start follows
   *  its terminal by milliseconds, so only a short tail is worth remembering, and the whole set
   *  dies with the thread on finalize. */
  private readonly finishedTurns = new Set<string>();
  /** Per-incarnation record of what codex says about each configured MCP server, from its
   *  `mcpServer/startupStatus/updated` notifications. Kept as state rather than consumed as an
   *  event because the `ready` can land before anyone waits for it. */
  private readonly mcpStatus = new Map<string, { status: string; error?: string }>();
  private readonly mcpWaiters = new Set<() => void>();
  /** The thread's context use, from its last `thread/tokenUsage/updated` that named a window. */
  private context?: { used: number; size: number };
  /** The thread's settings as Codex last reported them: `thread/start`'s answer, then every
   *  `thread/settings/updated`, which Codex sends after each change from any client (measured on
   *  codex-cli 0.170.0). A fresh thread runs Codex's `default` collaboration mode, which
   *  `thread/start` does not report. */
  private settings?: CodexThreadSettings;
  /** The collaboration mode the owner chose, sent again to a restarted thread. */
  private chosenMode?: CodexCollaborationMode;
  /** The approval policy and sandbox the owner chose, by option id, sent again to a restarted thread. */
  private readonly chosenWidening = new Map<string, Record<string, unknown>>();
  /** Why a thread that started on these settings may not run, set by the host from the seat's
   *  launch (fixed-options.ts). Checked on every start, so a restart is held to it too. */
  startGuard?: (settings: CodexThreadSettings) => string | undefined;
  /** Set by {@link stop}: this driver has been torn down ON PURPOSE, so the child's death is
   *  expected and must not be recovered from. */
  private terminal = false;
  /** Which app-server incarnation is current. Stamped by {@link start} before its first await,
   *  so a caller reading {@link gen} on the next line holds ITS OWN incarnation's id — including
   *  on the failure path, where there is no return value to carry one. */
  private generation = 0;
  /** Whether {@link finalizeChild} has already run for the current incarnation. Reset by
   *  {@link start} with the rest of the per-incarnation state, so a restart gets its own. The
   *  reset alone does not make the one-shot per child: a retired child's late event would pass a
   *  flag the next incarnation just cleared, which is why {@link finalizeChild} also checks that
   *  the event came from the current {@link child}. */
  private finalized = false;

  /** Has this driver been deliberately stopped? The host's crash rail asks before restarting. */
  get stopped(): boolean {
    return this.terminal;
  }

  /** The current incarnation's id (see {@link generation}). */
  get gen(): number {
    return this.generation;
  }

  /**
   * Does `gen` still name the LIVE app-server? Every await in the host's launch/restart tails is
   * a point where the child can die and the crash rail can bring up a replacement. A tail that
   * kept going would set the context id, mark the peer ready, replace the TUI and drive over an
   * incarnation it no longer owns — and its failure branch would `die()`/`stop()` the SUCCESSOR's
   * child, turning one crash into a dead agent. Stale tails must return, silently.
   *
   * A DELIBERATE stop invalidates every tail too, and does not bump the generation — the child is
   * not being replaced, it is being retired. Without `!terminal` here, a shutdown landing while a
   * tail awaits startup or readiness leaves that tail authoritative: its failure branch turns a
   * requested clean exit into a fatal one, and its success branch marks the peer ready and drives
   * into a mesh that is already being torn down.
   */
  isCurrent(gen: number): boolean {
    return this.generation === gen && !this.terminal;
  }
  private endpoint?: RemoteEndpoint;
  private readonly opts: DriverOpts;
  private readonly log: (m: string) => void;

  /** Where the TUI attaches. Defined once {@link start} has resolved. */
  get remote(): RemoteEndpoint | undefined {
    return this.endpoint;
  }

  get thread(): string | undefined {
    return this.threadId;
  }

  /** The seat's MCP sign-ins are its own for this lifecycle, so the native controls may start one. */
  get mcpSignIn(): boolean {
    return this.opts.mcpSignIn === true;
  }

  /** The working directory the thread runs in. */
  get cwd(): string {
    return this.opts.cwd;
  }

  /** One read for the native controls, to this seat's own app-server. Only a method in
   *  {@link NATIVE_READ_METHODS} is sent, and `account/read` never refreshes a token. An error answer
   *  throws {@link AppServerRpcError}.
   *
   *  A native read is not evidence about the child's health: Codex can be slow to answer one while it
   *  waits on an MCP startup or the network, in the middle of a turn. So it has its own deadline,
   *  {@link NATIVE_READ_TIMEOUT_MS}, it never counts toward the consecutive timeouts that kill an
   *  unresponsive child, and its pending entry goes at the deadline, so a late answer is ignored. At
   *  most {@link NATIVE_READS_IN_FLIGHT} are with Codex at once. */
  nativeRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!NATIVE_READ_METHODS.has(method)) return Promise.reject(new Error(`${method} is not a native read`));
    if (method === "account/read" && params.refreshToken !== false) return Promise.reject(new Error("account/read is sent without a token refresh"));
    if (this.nativeInFlight >= NATIVE_READS_IN_FLIGHT) return Promise.reject(new Error(`${NATIVE_READS_IN_FLIGHT} native reads are already in flight`));
    this.nativeInFlight++;
    const settle = (): void => { this.nativeInFlight--; };
    return this.request(method, params, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false }).finally(settle);
  }

  /** Native reads sent and not yet answered or given up. */
  private nativeInFlight = 0;

  /** One native action on another saved thread of this seat's app-server: only a method in
   *  {@link NATIVE_WRITE_METHODS} is sent, and never for the seat's own thread. It has the native
   *  deadline and does not count toward the consecutive timeouts. An error answer throws
   *  {@link AppServerRpcError} and Codex changed nothing; a write that timed out may have landed. */
  nativeWrite(method: string, params: { threadId?: string; name?: string; timeoutSecs?: number; path?: string; enabled?: boolean; key?: string; value?: string | boolean; processId?: string }): Promise<unknown> {
    if (!NATIVE_WRITE_METHODS.has(method)) return Promise.reject(new Error(`${method} is not a native action`));
    if (method === "thread/backgroundTerminals/terminate") {
      if (!this.threadId || params.threadId !== this.threadId || typeof params.processId !== "string" || !/^[0-9]{1,10}$/.test(params.processId))
        return Promise.reject(new Error("a terminal stop names one process of the seat's own thread"));
      return this.request(method, { threadId: params.threadId, processId: params.processId }, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false });
    }
    if (method === "config/batchWrite") {
      if (typeof params.key !== "string" || !WRITABLE_CONFIG_KEYS.has(params.key) || (typeof params.value !== "string" && typeof params.value !== "boolean"))
        return Promise.reject(new Error("a setting names one listed config key and a scalar"));
      const edits = [{ keyPath: params.key, value: params.value, mergeStrategy: "replace" }];
      return this.request(method, { edits, reloadUserConfig: true }, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false });
    }
    if (method === "skills/config/write") {
      if (typeof params.path !== "string" || !params.path || typeof params.enabled !== "boolean") return Promise.reject(new Error("a skill setting names one skill path and a state"));
      return this.request(method, { path: params.path, enabled: params.enabled }, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false });
    }
    if (typeof params.threadId !== "string" || !params.threadId) return Promise.reject(new Error(`${method} names no thread`));
    if (THREAD_WRITES.has(method)) {
      if (params.threadId === this.threadId) return Promise.reject(new Error("the seat's own thread is not archived or unarchived"));
      return this.request(method, { threadId: params.threadId }, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false });
    }
    if (params.threadId !== this.threadId || typeof params.name !== "string" || !params.name) return Promise.reject(new Error("a sign-in names an MCP server of the seat's own thread"));
    const timeoutSecs = typeof params.timeoutSecs === "number" && Number.isSafeInteger(params.timeoutSecs) && params.timeoutSecs > 0 ? { timeoutSecs: params.timeoutSecs } : {};
    return this.request(method, { name: params.name, threadId: params.threadId, ...timeoutSecs }, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false });
  }

  /** Compact the seat's idle thread, as Codex's own `/compact` does, and resolve with the turn Codex
   *  ran the compaction in, which this host owns like a turn it started.
   *
   *  `thread/compact/start` answers `{}` with no turn id, and Codex runs the compaction as a turn of
   *  its own (codex-cli 0.173.0: `Op::Compact` spawns a `CompactTask`, which sends `turn/started`).
   *  So the turn is claimed only when Codex marks it as the compaction: an `item/started` whose item
   *  is a `contextCompaction`, or the older `thread/compacted`, each naming the turn, in a turn that
   *  started after this request was sent. A turn that merely starts next is never taken for it. Codex
   *  may send that item only once the summary is back, so the wait has no fixed deadline. It ends
   *  with the marker, with the compaction's turn ending without one, or with the child.
   *
   *  Like `/compact`, which Codex's TUI offers only while no task runs, it is refused with
   *  {@link CompactRefused} while a turn runs, before anything is sent. An error answer throws
   *  {@link AppServerRpcError} and Codex compacted nothing. Any other throw leaves the outcome unknown. */
  async compactThread(): Promise<string> {
    if (!this.threadId) throw new Error("thread not started");
    if (this.compactClaim) throw new CompactRefused("a compaction is already on its way");
    if (this.busy || this.turnRequestPending) throw new CompactRefused("a turn is running on the thread");
    const gen = this.generation;
    const sent = this.request(COMPACT, { threadId: this.threadId });
    const claim = this.compactClaim as CompactClaim | undefined;
    if (!claim) return sent.then(() => { throw new Error("the compaction request was not sent"); });
    const claimed = new Promise<string>((resolve, reject) => { claim.settle = { resolve, reject }; });
    // It can be given up while the request is still on its way, before anything awaits it.
    claimed.catch(() => {});
    this.awaitCompactionTurn(claim);
    try {
      await sent;
    } catch (e) {
      this.endCompactClaim(claim, e as Error);
      await claimed.catch(() => {});
      throw e;
    }
    const turnId = await claimed;
    if (gen !== this.generation) throw new Error("the app-server restarted during the compaction");
    return turnId;
  }

  /** Settle the compaction claim with its turn, or give it up with `error`. */
  private endCompactClaim(claim: CompactClaim, outcome: string | Error): void {
    if (this.compactClaim !== claim) return;
    this.compactClaim = undefined;
    if (claim.timer) clearTimeout(claim.timer);
    if (typeof outcome === "string") claim.settle?.resolve(outcome);
    else claim.settle?.reject(outcome);
  }

  /** Claim `turnId` for the compaction this host asked for, once Codex marks it as one. */
  private claimCompaction(threadId: unknown, turnId: unknown): void {
    const claim = this.compactClaim;
    if (!claim || threadId !== this.threadId || typeof turnId !== "string" || !claim.since.has(turnId) || this.finishedTurns.has(turnId)) return;
    this.ownedTurns.add(turnId);
    this.compactionTurns.add(turnId);
    this.endCompactClaim(claim, turnId);
  }

  /** Codex starts the compaction's turn as it takes the request. With no turn since the request
   *  running {@link COMPACT_START_MS} from now, there is no compaction to wait for. */
  private awaitCompactionTurn(claim: CompactClaim): void {
    if (claim.timer) clearTimeout(claim.timer);
    claim.timer = setTimeout(() => {
      if (![...claim.since].some((id) => this.liveTurns.has(id))) this.endCompactClaim(claim, new Error(`Codex ran no compaction turn within ${COMPACT_START_MS}ms`));
    }, COMPACT_START_MS);
    claim.timer.unref?.();
  }

  /** A turn that started after the compaction request ended without the marker. Codex's compaction
   *  first replaces any task that runs (codex-cli 0.173.0, `compact` aborts every task as
   *  `Replaced`), so such a turn that ended `interrupted` may have made way for it, and the wait for
   *  the compaction's own turn starts again. Any other end, with no other such turn running, means
   *  the compaction did not run as a turn this host can name, and the claim ends unknown. */
  private unmarkedEnd(turnId: string, status: TurnStatus): void {
    const claim = this.compactClaim;
    if (!claim || !claim.since.has(turnId)) return;
    if ([...claim.since].some((id) => id !== turnId && this.liveTurns.has(id))) return;
    if (status === "interrupted") return this.awaitCompactionTurn(claim);
    this.endCompactClaim(claim, new Error(`the turn Codex ran after the compaction request ended ${status} without compacting`));
  }

  /** Name the seat's own running thread with `thread/name/set`, the one native write the native
   *  controls carry out. Any other thread is refused before anything is sent. An error answer throws
   *  {@link AppServerRpcError} and Codex changed nothing (measured on codex-cli 0.172.0: an empty name
   *  and an unknown thread are refused with -32600). Like a native read it has the native deadline
   *  and does not count toward the consecutive timeouts; a rename that timed out may have landed. */
  async nameThread(threadId: string, name: string): Promise<void> {
    if (!this.threadId || threadId !== this.threadId) throw new Error("only the seat's own thread is named");
    await this.request("thread/name/set", { threadId, name }, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false });
  }

  constructor(opts: DriverOpts) {
    super();
    this.opts = opts;
    this.log = opts.log ?? ((m) => process.stderr.write(`[cotal-codex] ${m}\n`));
  }

  get busy(): boolean {
    return this.liveTurns.size > 0;
  }

  /** A turn start can be waiting for its first notification, a compaction for the turn it runs in,
   *  or a steer for its final reply. */
  get turnRequestPending(): boolean {
    return this.pendingStarts.size > 0 || this.compactClaim !== undefined || [...this.pending.values()].some(({ method }) => method === "turn/steer");
  }

  /** After detaching the TUI, ask Codex about a turn whose start notification may still be in flight. */
  async confirmIdle(threadId: string): Promise<boolean> {
    const gen = this.gen;
    const result = await this.request("thread/read", { threadId, includeTurns: false }, { timeoutMs: 1_000, counts: false }) as
      { thread?: { id?: string; status?: { type?: string } } } | undefined;
    return this.isCurrent(gen) && this.thread === threadId && result?.thread?.id === threadId && result.thread.status?.type === "idle";
  }

  /** The app-server running this thread. A resumed thread's cliVersion names its creator. */
  get activeBuild(): string | undefined {
    return this.terminal ? undefined : this.serverBuild;
  }

  /** Only qualified builds supply the turn summaries used by Checkpoints. */
  get supportsCheckpoints(): boolean {
    return !this.terminal && (this.threadBuild === "0.172.0" || this.threadBuild === "0.173.0");
  }

  /** Only qualified builds supply the loaded direct-worker inventory. */
  get supportsSubagentTasks(): boolean {
    return !this.terminal && (this.threadBuild === "0.172.0" || this.threadBuild === "0.173.0");
  }

  /** The current turn: prefer ours, otherwise return an externally started turn. The host's
   *  automatic-batch steering requires an open connector-started turn; observing an external
   *  turn here does not make it eligible to acknowledge the host's batch. */
  get currentTurnId(): string | undefined {
    for (const id of this.liveTurns) if (this.ownedTurns.has(id)) return id;
    for (const id of this.liveTurns) return id;
    return undefined;
  }

  /** Our own live turn, if any — the only one this host may interrupt or finalize. */
  private get ownTurnId(): string | undefined {
    for (const id of this.liveTurns) if (this.ownedTurns.has(id)) return id;
    return undefined;
  }

  lastOutput = "";

  /** Record what `thread/start` reported for thread `id`, then send the model and the collaboration
   *  mode the owner chose again, since a restarted thread starts on Codex's defaults. */
  private async adoptStartedSettings(id: string, started: { model?: string; reasoningEffort?: string | null; approvalPolicy?: unknown; sandbox?: { type?: unknown } }): Promise<void> {
    this.settings = {
      mode: "default",
      turnMode: "default",
      model: started.model,
      effort: started.reasoningEffort ?? null,
      approvalPolicy: approvalName(started.approvalPolicy),
      sandbox: typeof started.sandbox?.type === "string" ? started.sandbox.type : undefined,
    };
    await this.reapplyModel(id);
    await this.reapplyMode(id);
    await this.reapplyWidening(id);
    // A thread outside what its launch allows never runs a turn: the start fails, as a model the
    // thread cannot take again fails it.
    const refused = this.settings && this.startGuard?.(this.settings);
    if (refused) throw new Error(refused);
    // A restarted thread has run no turn, so the mode it was given is the one in force.
    if (this.settings) this.settings = { ...this.settings, turnMode: this.settings.mode };
    this.emit("settingsChanged");
  }

  /** Write one thread permission and keep the owner's choice for a restarted app-server. */
  async writeSettings(fields: Record<string, unknown>, remember?: { id: string; fields: Record<string, unknown> } | readonly { id: string; fields: Record<string, unknown> }[]): Promise<void> {
    if (!this.threadId) throw new Error("thread not started");
    const choices = remember === undefined ? [] : Array.isArray(remember) ? remember : [remember], prior = choices.map(({ id }) => [id, this.chosenWidening.get(id)] as const);
    for (const choice of choices) this.chosenWidening.set(choice.id, choice.fields);
    try { await this.request("thread/settings/update", { threadId: this.threadId, ...fields }, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false, late: error => { if (error) this.restoreWidening(choices, prior); } }); }
    catch (e) { if (e instanceof AppServerRpcError) this.restoreWidening(choices, prior); throw e; }
  }
  private restoreWidening(choices: readonly { id: string; fields: Record<string, unknown> }[], prior: readonly (readonly [string, Record<string, unknown> | undefined])[]): void { for (const [i, choice] of choices.entries()) if (this.chosenWidening.get(choice.id) === choice.fields) { const value = prior[i]![1]; value === undefined ? this.chosenWidening.delete(choice.id) : this.chosenWidening.set(choice.id, value); } }

  /** Reapply the owner's permission choices before a restarted thread runs. */
  private async reapplyWidening(threadId: string): Promise<void> {
    for (const [id, fields] of this.chosenWidening) {
      try {
        await this.request("thread/settings/update", { threadId, ...fields });
      } catch (e) {
        throw new Error(`could not set the new thread's ${id} again: ${(e as Error).message}`);
      }
    }
  }

  /**
   * ONE-SHOT finalizer for every way one child can die, wired by {@link start} to `exit`, `close`
   * and `error`. A spawn failure (ENOENT/EACCES) emits `error` + `close` but never `exit` — an
   * exit-only handler would leave `initialize` pending forever while the mesh endpoint sits
   * connected with no Codex behind it.
   *
   * `from` is the child whose event this is, and a `from` that is no longer {@link child} is a
   * retired incarnation whose event arrived late. Node emits BOTH `exit` and `close` for a child
   * with piped stdio, and `close` waits for the streams, so it can land a tick or more after
   * `exit`. By then the host's `closed` handler has already called {@link start}, which clears
   * {@link finalized} as part of the next incarnation's state, so the second event for the DEAD
   * child passed the one-shot and settled again, emitting `closed` a second time carrying the dead
   * child's code. The restart rail counted that as a second crash and launched a third child for
   * one death: the fake app-server's journal held one `exit` line while the host printed
   * `app-server exited (7)` twice and spawned three. Keying the one-shot on the child rather than
   * on the driver is what this comment already claimed it was.
   */
  private finalizeChild(code: number, from: ChildProcess): void {
    if (from !== this.child) return;
    if (this.finalized) return;
    this.finalized = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`app-server gone (${p.method})`));
    }
    this.pending.clear();
    this.late.clear();
    this.liveTurns.clear();
    this.ownedTurns.clear();
    // Held terminals die with the thread that produced them: the host resets its own delivery
    // accounting on `closed` and re-drives the un-acked batch, so emitting a terminal for the
    // dead incarnation here would race the restart's accounting.
    this.pendingStarts.clear();
    if (this.compactClaim) this.endCompactClaim(this.compactClaim, new Error("app-server gone during the compaction"));
    this.compactionTurns.clear();
    this.buffered = [];
    this.finishedTurns.clear();
    // Whoever is awaiting MCP readiness is awaiting THIS child's. Releasing them here (rather
    // than leaving them armed) is what stops the NEXT incarnation's `ready` from resolving a
    // dead generation's continuation, which would run two recovery tails over one host.
    this.mcpStatus.set(MCP_DEAD, { status: "gone" });
    for (const w of [...this.mcpWaiters]) w();
    try {
      this.ws?.close();
    } catch {
      /* the child is already gone */
    }
    this.ws = undefined;
    this.serverBuild = undefined;
    this.emit("closed", code);
  }

  /** Spawn `codex app-server`, initialize, and start or reopen the thread. Resolves with its id.
   *  Re-callable: the host restarts a crashed app-server in place (same mesh lifecycle). */
  async start(threadId?: string): Promise<string> {
    // Stamp the new incarnation FIRST, synchronously — before any await, and before anything can
    // fail. That is what lets the caller capture its own generation on the very next line and
    // fence every later step against a restart that overtook it.
    const gen = ++this.generation;
    this.terminal = false;
    this.finalized = false;
    this.threadId = undefined;
    this.late.clear();
    this.threadBuild = undefined;
    this.serverBuild = undefined;
    this.threadProvider = undefined;
    this.mcpStatus.clear();
    // A fresh capability token per incarnation: a restarted app-server invalidates the old one,
    // so a stale TUI (or anything that scraped the previous token) cannot drive the new child.
    const token = randomBytes(32).toString("hex");
    const tokenFile = join(this.opts.codexHome, "remote-token");
    writeTokenFile(tokenFile, token);
    // Port 0 = let the OS pick; the child prints the one it got. Fixed ports would collide
    // between concurrent agents on one workstation.
    const args = [
      "app-server",
      "--listen",
      "ws://127.0.0.1:0",
      "--ws-auth",
      "capability-token",
      "--ws-token-file",
      tokenFile,
    ];
    for (const [k, v] of this.opts.configOverrides) args.push("-c", `${k}=${v}`);
    // The child inherits the host's (already allow-listed) env, keeping only the non-secret seat
    // attribution variables CLI control commands read (`cotal stop --self`), plus the per-agent
    // CODEX_HOME that keeps the operator's config/hooks/MCP servers out (see host.ts).
    const env: Record<string, string> = { CODEX_HOME: this.opts.codexHome };
    for (const [k, v] of Object.entries(process.env))
      if (v !== undefined && (!k.startsWith("COTAL_") || SEAT_ATTRIBUTION_ENV.has(k)) && k !== "CODEX_HOME") env[k] = v;
    for (const [k, v] of Object.entries(this.opts.extraEnv ?? {})) env[k] = v;
    const child = spawn(this.opts.bin ?? "codex", args, {
      cwd: this.opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    this.child = child;
    // In listen mode neither pipe is the protocol channel (the websocket is): they carry the
    // startup banner naming the port the OS assigned, then ordinary diagnostics. codex-cli 0.145
    // prints that banner on STDERR, so both streams are scanned rather than assuming one — the
    // port is the one thing we cannot proceed without.
    let banner = "";
    let sawBanner = false;
    const onBanner: ((url: string) => void)[] = [];
    const scan = (d: string): void => {
      this.lastOutput = (this.lastOutput + d).slice(-4000);
      if (!sawBanner) {
        banner += d;
        const m = /listening on:\s*(ws:\/\/\S+)/.exec(banner);
        if (m) {
          sawBanner = true;
          for (const f of onBanner) f(m[1]);
          return;
        }
      }
      // The child's output can repeat an MCP server's command or error text, so only its size is logged.
      this.log(`app-server wrote ${Buffer.byteLength(d)} bytes of output`);
    };
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", scan);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", scan);
    child.on("exit", (code, signal) => this.finalizeChild(code ?? (signal ? 1 : 0), child));
    child.on("close", (code, signal) => this.finalizeChild(code ?? (signal ? 1 : 0), child));
    child.on("error", (e) => {
      this.log(`app-server spawn/pipe error: ${e.message}`);
      this.finalizeChild(1, child);
    });

    // Wait for the port, then dial it. A child that dies during startup rejects here rather than
    // hanging: `closed` has already fired by then, so the host's restart rail owns the outcome.
    const url = await new Promise<string>((res, rej) => {
      if (sawBanner) return; // impossible before the listener is wired, but keep the branch honest
      const timer = setTimeout(
        () => rej(new Error(`codex app-server did not report a listen address within ${LISTEN_TIMEOUT_MS}ms`)),
        LISTEN_TIMEOUT_MS,
      );
      timer.unref?.();
      onBanner.push((u) => {
        clearTimeout(timer);
        res(u);
      });
      child.once("close", () => {
        clearTimeout(timer);
        // Overwhelmingly this is a codex too old to have the listener at all (`--listen` /
        // `--ws-auth` are part of the experimental v2 surface), which an operator cannot guess
        // from a bare exit — so the error names the check and the cure.
        rej(
          new Error(
            "codex app-server exited before it started listening — check `codex --version` " +
              `(${MIN_CODEX_VERSION} or later is required for the app-server listener) and upgrade if it is older`,
          ),
        );
      });
    });
    this.endpoint = { url, token, tokenFile };
    await this.connect(url, token);
    this.log(`app-server listening on ${url}`);

    const init = (await this.request("initialize", {
      clientInfo: { name: "cotal", title: "Cotal", version: "0.0.0" },
      // The experimental v2 surface this driver speaks is gated behind this capability.
      capabilities: { experimentalApi: true },
    })) as { userAgent?: string };
    this.notify("initialized");
    if (init?.userAgent) this.log(`app-server up: ${init.userAgent}`);
    const id = await this.openThread(threadId, gen);
    // Codex prefixes initialize.userAgent with originator/build_version, before the OS and client suffix.
    if (this.isCurrent(gen) && this.ws && typeof init?.userAgent === "string")
      this.serverBuild = /^[^\s/]+\/(\d+\.\d+\.\d+)(?: |$)/.exec(init.userAgent)?.[1];
    return id;
  }

  /** Resume by ID in the seat's CODEX_HOME, without importing a history or supplying a path. */
  private async openThread(threadId: string | undefined, gen: number): Promise<string> {
    if (!this.isCurrent(gen)) throw new Error("app-server incarnation ended before opening its thread");
    const method = threadId === undefined ? "thread/start" : "thread/resume";
    const started = (await this.request(method, {
      ...(threadId !== undefined ? { threadId, excludeTurns: true } : {}),
      cwd: this.opts.cwd,
      ...(this.opts.developerInstructions ? { developerInstructions: this.opts.developerInstructions } : {}),
      ...this.opts.threadSettings,
    })) as { thread?: { id?: string; cliVersion?: string }; model?: string; modelProvider?: string; reasoningEffort?: string | null; approvalPolicy?: unknown; sandbox?: { type?: unknown } };
    const id = started.thread?.id;
    if (typeof id !== "string" || !id.trim()) throw new Error(`${method} returned no thread id`);
    if (threadId !== undefined && id !== threadId) throw new Error(`thread/resume returned thread ${id}, expected ${threadId}`);
    if (!this.isCurrent(gen)) throw new Error("app-server incarnation ended while opening its thread");
    this.threadBuild = started.thread?.cliVersion;
    this.threadProvider = typeof started.modelProvider === "string" && started.modelProvider ? started.modelProvider : undefined;
    this.threadId = id;
    this.context = undefined;
    this.startedModel = started.model;
    await this.adoptStartedSettings(id, started);
    if (!this.isCurrent(gen)) throw new Error("app-server incarnation ended while configuring its thread");
    if (threadId === undefined) await this.primeThread(id);
    this.log(`thread ${id} (model ${started.model ?? "?"})`);
    return id;
  }

  /** Materialize a new rollout without a model turn. A managed checkpoint must be resumable even
   *  before its first turn, and reopening an existing rollout must not add another primer. */
  private async primeThread(id: string): Promise<void> {
    try {
      await this.request("thread/inject_items", {
        threadId: id,
        items: [{ type: "message", role: "user", content: [{ type: "input_text", text: PRIMER }] }],
      });
    } catch (e) {
      if (this.opts.requirePrimer) throw new Error(`could not persist the new Codex thread: ${(e as Error).message}`);
      this.log(`thread priming failed (TUI attach may need one turn first): ${(e as Error).message}`);
    }
  }

  /** Dial the child's websocket, presenting the capability token. Rejects (rather than hanging)
   *  on a refused or unauthorized handshake. */
  private connect(url: string, token: string): Promise<void> {
    return new Promise<void>((res, rej) => {
      const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
      this.ws = ws;
      const fail = (e: Error): void => {
        if (this.ws === ws) this.ws = undefined;
        rej(e);
      };
      ws.once("open", () => res());
      ws.once("error", (e: Error) => fail(new Error(`app-server websocket: ${e.message}`)));
      ws.on("message", (data: Buffer | string) => this.onData(String(data)));
      ws.on("close", () => {
        // The child's own exit is the authority for `closed` (it fires the finalizer). A socket
        // that drops while the child lives is still fatal to this driver: every request would
        // hang. Kill the child so the host's restart rail runs exactly one recovery path.
        if (this.ws === ws && this.child && !this.child.killed) {
          this.log("app-server websocket closed unexpectedly — killing the child to force a clean restart");
          this.child.kill("SIGKILL");
        }
      });
    });
  }

  /** The model the thread runs: the one it started with (config default or `-c model` override), or
   *  the owner's switch once Codex took it. */
  private startedModel?: string;

  get model(): string | undefined {
    return this.startedModel;
  }

  /** The owner's last model switch, which outlives the app-server. */
  private selection?: ModelSelection;

  /** The provider Codex named when opening this thread, on builds with a qualified native catalog. */
  get qualifiedModelProvider(): string | undefined {
    return !this.terminal && (this.threadBuild === "0.172.0" || this.threadBuild === "0.173.0") ? this.threadProvider : undefined;
  }

  /** A switch validates even hidden models. The owner picker reads only the visible catalog. */
  async listModels(browse?: { provider: string; signal: AbortSignal }): Promise<CodexModel[]> {
    const models: CodexModel[] = [];
    const seen = new Set<string>();
    const gen = this.gen;
    const modelProvider = browse?.provider ?? this.qualifiedModelProvider;
    let cursor: string | undefined;
    do {
      browse?.signal.throwIfAborted();
      if (!this.isCurrent(gen)) throw new Error("the Codex app-server changed");
      const params = { includeHidden: !browse, ...(modelProvider ? { modelProvider } : {}), ...(cursor ? { cursor } : {}), ...(browse ? { limit: 32 } : {}) };
      const page = (await (browse ? this.nativeRequest("model/list", params) : this.request("model/list", params, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false }))) as
        { data?: CodexModel[]; nextCursor?: string | null } | undefined;
      if (!Array.isArray(page?.data) || (browse && page.data.length > 32)) throw new Error("invalid Codex model page");
      models.push(...page.data);
      cursor = page.nextCursor ?? undefined;
      if (cursor && (typeof cursor !== "string" || seen.has(cursor) || (browse && seen.size >= 31)))
        throw new Error("invalid Codex model continuation");
      if (cursor) seen.add(cursor);
    } while (cursor);
    if (!this.isCurrent(gen)) throw new Error("the Codex app-server changed");
    return models;
  }

  /** Run the thread on `selection` from its next turn. The TUI's turns follow it too. */
  async switchModel(selection: ModelSelection): Promise<void> {
    if (!this.threadId) throw new Error("thread not started");
    await this.applyModel(this.threadId, selection);
  }
  private async applyModel(threadId: string, { model, effort }: ModelSelection): Promise<void> {
    const prior = this.selection, chosen = { model, effort };
    this.selection = chosen;
    try { await this.request("thread/settings/update", { threadId, model, effort }, { timeoutMs: NATIVE_READ_TIMEOUT_MS, counts: false, late: error => { if (error && this.selection === chosen) this.selection = prior; } }); }
    catch (e) { if (e instanceof AppServerRpcError && this.selection === chosen) this.selection = prior; throw e; }
    this.startedModel = model;
    if (this.settings) this.settings = { ...this.settings, model, effort };
  }

  /** The thread's settings as Codex last reported them, or undefined before the thread started. */
  get threadSettings(): CodexThreadSettings | undefined {
    return this.settings;
  }

  /** Run the thread in collaboration mode `mode` from its next turn. A mode write carries a model and
   *  an effort and Codex runs the thread on them (measured on codex-cli 0.170.0), so it sends the ones
   *  the thread runs now, and the mode changes nothing else. Resolves when Codex answers the write;
   *  `thread/settings/updated` then confirms it. */
  async setCollaborationMode(mode: CodexCollaborationMode): Promise<void> {
    if (!this.threadId || !this.settings) throw new Error("thread not started");
    await this.applyMode(this.threadId, mode);
    this.chosenMode = mode;
  }

  private async applyMode(threadId: string, mode: CodexCollaborationMode): Promise<void> {
    const model = this.settings?.model ?? this.startedModel;
    if (model === undefined) throw new Error("Codex has not said which model the thread runs");
    await this.request("thread/settings/update", {
      threadId,
      collaborationMode: { mode, settings: { model, reasoning_effort: this.settings?.effort ?? null, developer_instructions: null } },
    });
    // Codex answers the write before it reports the settings (measured), and the answer means it took
    // the mode, so the seat's read right after the write already shows it.
    if (this.settings && this.settings.mode !== mode) {
      this.settings = { ...this.settings, mode };
      this.emit("settingsChanged");
    }
  }

  /** A restarted app-server starts its thread in the default mode, so the owner's mode is sent again
   *  before the thread runs a turn. */
  private async reapplyMode(threadId: string): Promise<void> {
    const mode = this.chosenMode;
    if (mode === undefined || mode === "default") return;
    try {
      await this.applyMode(threadId, mode);
    } catch (e) {
      throw new Error(`could not switch the new thread to ${mode} mode again: ${(e as Error).message}`);
    }
  }

  /** Reapply the owner's model before a restarted thread runs. */
  private async reapplyModel(threadId: string): Promise<void> {
    const selection = this.selection;
    if (!selection) return;
    try {
      await this.applyModel(threadId, selection);
    } catch (e) {
      throw new Error(`could not switch the new thread to ${selection.model} at ${selection.effort} effort again: ${(e as Error).message}`);
    }
  }

  /** Begin a new user turn — wakes the session. The active turn id is adopted from the
   *  `turn/started` NOTIFICATION, never from this response: notifications are processed in wire
   *  order inside the read loop, so `turn/started` always precedes `turn/completed`, and by the
   *  time a terminal event is handled the id is set. Adopting from the awaited response instead
   *  would run as a later microtask — after a same-chunk `turn/started`+`turn/completed` already
   *  cleared the id — and would resurrect the dead turn (falsely busy forever). Each image goes
   *  as a data URL, and a turn of images alone sends no text. */
  async startTurn(text: string, images: readonly TurnImage[] = []): Promise<string | undefined> {
    if (!this.threadId) throw new Error("thread not started");
    const answer = await this.request("turn/start", {
      ...this.opts.turnSettings,
      threadId: this.threadId,
      input: [
        ...(text || images.length === 0 ? [{ type: "text", text, text_elements: [] }] : []),
        ...images.map((i) => ({ type: "image", url: `data:${i.mimeType};base64,${i.data}` })),
      ],
    });
    // The turn Codex started, which its rollout's `task_started` names too.
    const id = (answer as { turn?: { id?: unknown } } | undefined)?.turn?.id;
    return typeof id === "string" ? id : undefined;
  }

  /** The tokens in the thread's context window after its last model call, and the window's size,
   *  as Codex's own context meter counts them. Absent until Codex reported both. */
  get contextUsage(): { used: number; size: number } | undefined {
    return this.context;
  }

  /** The skills Codex finds for this thread's working directory, re-read from disk. A repo skill
   *  comes before a user or system skill of the same name (measured on codex-cli 0.170.0). */
  async listSkills(): Promise<CodexSkill[]> {
    const r = (await this.request("skills/list", { cwds: [this.opts.cwd], forceReload: true })) as { data?: { skills?: CodexSkill[] }[] } | undefined;
    if (!Array.isArray(r?.data)) throw new Error("skills/list answered with no data list");
    return r.data.flatMap((entry) => entry.skills ?? []);
  }

  /** Begin a turn that runs one skill. Codex loads the SKILL.md at `path` into the turn as that
   *  skill's instructions, apart from the user's text, which carries `args`. Codex skips a path it
   *  cannot read and runs the turn anyway, so the caller passes a path `skills/list` reported. */
  async startSkillTurn(name: string, path: string, args: string): Promise<void> {
    if (!this.threadId) throw new Error("thread not started");
    await this.request("turn/start", {
      ...this.opts.turnSettings,
      threadId: this.threadId,
      input: [{ type: "skill", name, path }, ...(args ? [{ type: "text", text: args, text_elements: [] }] : [])],
    });
  }

  /** Stop the turn running on the thread, ours or one started from the attached TUI. Codex answers
   *  `{}` and ends the turn `interrupted`, or refuses with "no active turn to interrupt" when the
   *  turn ended first (measured on codex-cli 0.170.0). */
  async interruptTurn(handle?: string): Promise<"interrupted" | "idle"> {
    // With `handle`, Codex's own `turnId` check stops that turn only: another or none is refused.
    const turnId = handle ?? this.currentTurnId;
    if (!this.threadId || !turnId) return "idle";
    try {
      await this.request("turn/interrupt", { threadId: this.threadId, turnId });
      return "interrupted";
    } catch (e) {
      if (e instanceof AppServerRpcError && e.message.includes("no active turn")) return "idle";
      throw e;
    }
  }

  /** Inject input into the turn currently in flight (true mid-turn steer). Returns false when
   *  there is no active turn or it just ended — the caller falls back to {@link startTurn} at the
   *  next turn boundary. `expectedTurnId` makes the injection race-safe: if the turn we aimed at
   *  already completed, the server rejects instead of silently binding to a newer turn. */
  async steer(text: string): Promise<boolean> {
    const turnId = this.currentTurnId;
    // A compaction's turn takes no words: they would wait in Codex's queue past this host's boundary.
    if (!turnId || this.compactClaim || this.compactionTurns.has(turnId)) return false;
    try {
      await this.steerTurn(turnId, text);
      return true;
    } catch (e) {
      this.log(`steer declined: ${(e as Error).message}`);
      return false;
    }
  }

  /** Hand `text` to the turn `turnId` on `threadId`, the running thread when omitted, with Codex's
   *  own guard, `expectedTurnId`: Codex refuses it with an error answer when that turn is not the one
   *  running, and enqueues nothing (codex-cli 0.170.0 answers "no active turn to steer" after the turn
   *  ended, and "expected active turn id ..." while another runs). An error answer throws
   *  {@link AppServerRpcError}; a request Codex never answered, or a child that went away, throws a
   *  plain error, and the words may have arrived. Resolves with the turn Codex names in its answer. */
  async steerTurn(turnId: string, text: string, threadId?: string): Promise<string | undefined> {
    const thread = threadId ?? this.threadId;
    if (!thread) throw new Error("thread not started");
    const answer = await this.request("turn/steer", {
      threadId: thread,
      input: [{ type: "text", text, text_elements: [] }],
      expectedTurnId: turnId,
    });
    const named = (answer as { turnId?: unknown } | undefined)?.turnId;
    return typeof named === "string" ? named : undefined;
  }

  /**
   * Block until codex reports the named MCP server READY, or fail.
   *
   * Without this the peer can come online MUTE: the thread starts fine, presence publishes, the
   * agent soaks deliveries — and every turn discovers it has no cotal_* tools, because the one
   * server carrying them never finished connecting. A tool-less mesh peer is exactly the silent
   * degradation this codebase refuses, so an unready server is fatal, not a warning.
   *
   * `gen` is the caller's incarnation ({@link gen}, captured right after {@link start}). Readiness
   * is a fact about ONE app-server child: without this fence a caller whose child died before it
   * even registered here would wait, see the REPLACEMENT's `ready`, and continue as though its
   * own generation had come up.
   */
  async awaitMcpReady(name: string, gen: number, timeoutMs = MCP_READY_TIMEOUT_MS): Promise<void> {
    const settled = (): { done: boolean; err?: string } => {
      if (!this.isCurrent(gen)) return { done: true, err: "this app-server incarnation was superseded by a restart" };
      if (this.mcpStatus.has(MCP_DEAD)) return { done: true, err: "the app-server died before its tools were ready" };
      const s = this.mcpStatus.get(name);
      if (!s) return { done: false };
      if (s.status === "ready") return { done: true };
      // Anything terminal that is not `ready` (failed / invalid config / auth refused) is final.
      if (s.status !== "starting") return { done: true, err: s.error ? `${s.status}: ${s.error}` : s.status };
      return { done: false };
    };
    const first = settled();
    if (first.done) {
      if (first.err) throw new Error(`codex could not start the ${name} MCP server (${first.err})`);
      return;
    }
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => {
        finish();
        rej(
          new Error(
            `codex did not connect to the ${name} MCP server within ${timeoutMs}ms — refusing to join the ` +
              `mesh without the cotal_* tools. Retry the spawn; if it repeats, check \`codex --version\` ` +
              `(${MIN_CODEX_VERSION}+) and the app-server output above for what it said about the server`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      const waiter = (): void => {
        const s = settled();
        if (!s.done) return;
        finish();
        if (s.err) rej(new Error(`codex could not start the ${name} MCP server (${s.err})`));
        else res();
      };
      const finish = (): void => {
        clearTimeout(timer);
        this.mcpWaiters.delete(waiter);
      };
      this.mcpWaiters.add(waiter);
    });
  }

  /** The account state Codex reports (`account/read`): `account` is null when no credentials
   *  resolve; `requiresOpenaiAuth` is false for fully custom model providers. */
  async readAccount(): Promise<{ account?: unknown; requiresOpenaiAuth?: boolean }> {
    return (await this.request("account/read", {})) as { account?: unknown; requiresOpenaiAuth?: boolean };
  }

  /** Cancel the in-flight turn, if any (its surfaced messages then redeliver — see host.ts). */
  async interrupt(): Promise<void> {
    const turnId = this.ownTurnId;
    if (!this.threadId || !turnId) return;
    try {
      await this.request("turn/interrupt", { threadId: this.threadId, turnId });
    } catch (e) {
      this.log(`interrupt failed: ${(e as Error).message}`);
    }
  }

  /**
   * Stop for good. DELIBERATE teardown, so it is marked terminal first: the child's death would
   * otherwise reach the host's crash-recovery rail, which would spawn a REPLACEMENT app-server
   * while the caller is busy exiting — leaving a listening codex orphaned behind a dead host.
   *
   * It also REAPS rather than just signalling. A SIGTERM that returns immediately leaves the
   * caller free to exit while the child is still winding down; a listening app-server is not
   * reaped by our pipes closing the way a stdio child was.
   */
  async stop(): Promise<void> {
    this.terminal = true;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = undefined;
    const child = this.child;
    // `killed` only means a signal was DELIVERED, not that the process is gone — a child already
    // signalled elsewhere (the websocket-drop SIGKILL, an unresponsive-child kill) still has to be
    // waited for here, or `stop()` returns while a listening app-server is still winding down.
    if (child && child.exitCode === null) {
      if (!child.killed) child.kill("SIGTERM");
      await new Promise<void>((res) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(escalate);
          clearTimeout(deadline);
          res();
        };
        const escalate = setTimeout(() => {
          child.kill("SIGKILL"); // a child that ignores SIGTERM must not outlive us
        }, STOP_GRACE_MS);
        // SIGKILL is not instantaneous either, so keep waiting for the actual `exit` after it —
        // with an outer deadline, because an unreapable child must not hang our own shutdown.
        const deadline = setTimeout(finish, STOP_GRACE_MS + STOP_KILL_GRACE_MS);
        escalate.unref?.();
        deadline.unref?.();
        child.once("exit", finish);
      });
    }
    // The listener is going away, so the token on disk is only a scrape target now.
    if (this.endpoint) rmSync(this.endpoint.tokenFile, { force: true });
  }

  // ---- JSON-RPC plumbing ---------------------------------------------------

  private consecutiveTimeouts = 0;
  /** Send one request; counted timeouts contribute to the unresponsive-child limit. */
  private request(method: string, params?: Record<string, unknown>, o: { timeoutMs?: number; counts?: boolean; late?: (error: boolean) => void } = {}): Promise<unknown> {
    const id = this.nextId++;
    const timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
    return new Promise<unknown>((resolve, reject) => {
      if (!this.writeLine({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }))
        return reject(new Error("app-server not running"));
      if (method === "turn/start") this.pendingStarts.add(id);
      if (method === COMPACT) this.compactClaim = { since: new Set() };
      const timer = setTimeout(() => {
        if (o.late) this.late.set(id, o.late);
        this.pending.delete(id);
        if (this.pendingStarts.delete(id)) this.releaseBuffered(); // a start that never answers can hold nothing
        if (o.counts === false) return reject(new Error(`${method} timed out after ${timeoutMs}ms`));
        this.consecutiveTimeouts++;
        this.log(`request ${method} timed out (${timeoutMs}ms, ${this.consecutiveTimeouts} consecutive)`);
        if (this.consecutiveTimeouts >= FATAL_CONSECUTIVE_TIMEOUTS) {
          this.log("app-server unresponsive — killing it so the host can exit and redeliver");
          this.child?.kill("SIGKILL"); // the exit finalizer rejects the rest + emits closed
        }
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, method, timer });
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    this.writeLine({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  private writeLine(obj: unknown): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(obj));
    return true;
  }

  /** One websocket frame. Unlike a byte stream a frame is already a COMPLETE unit — there is no
   *  partial message to carry across reads, and waiting for a trailing newline that framing does
   *  not require would stall the protocol forever. A frame may still pack several newline-
   *  delimited messages, so split, and process them in wire order. */
  private onData(chunk: string): void {
    for (const line of chunk.split("\n")) {
      const text = line.trim();
      if (!text) continue;
      let msg: RpcMessage;
      try {
        msg = JSON.parse(text) as RpcMessage;
      } catch {
        continue; // not a protocol line — ignore
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: RpcMessage): void {
    // Response to one of our requests (id, no method).
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id as number);
      if (!p) {
        const late = this.late.get(msg.id as number);
        if (late) { this.late.delete(msg.id as number); late(msg.error !== undefined); }
        return;
      }
      this.pending.delete(msg.id as number);
      clearTimeout(p.timer);
      this.consecutiveTimeouts = 0; // the child is alive and answering
      // Claim the turn HERE, not in the awaited continuation: this runs in wire order, so a frame
      // packing response+started+completed still claims the turn before its terminal is handled.
      // The claim must also land BEFORE the held terminals are released, so a terminal that
      // overtook this very response is finally recognized as ours rather than the human's.
      if (p.method === "turn/start") {
        if (!msg.error) {
          const t = (msg.result as { turn?: { id?: string } } | undefined)?.turn;
          if (t?.id) this.ownedTurns.add(t.id);
        }
        this.pendingStarts.delete(msg.id as number);
        this.releaseBuffered();
      }
      if (msg.error) p.reject(new AppServerRpcError(msg.error.code, msg.error.message ?? "app-server error"));
      else p.resolve(msg.result);
      return;
    }
    // Server→client request (id AND method): approvals and elicitations.
    if (msg.id !== undefined && msg.method) return this.onServerRequest(msg.id, msg.method, msg.params ?? {});
    // Notification (method, no id).
    if (msg.method) this.onNotification(msg.method, msg.params ?? {});
  }

  private onServerRequest(id: number | string, method: string, params: Record<string, unknown>): void {
    const approval = method === "execCommandApproval"
      || method === "applyPatchApproval"
      || method === "item/commandExecution/requestApproval"
      || method === "item/fileChange/requestApproval"
      || method === "item/permissions/requestApproval"
      || (method === "mcpServer/elicitation/request" && (params._meta as { codex_approval_kind?: unknown } | null | undefined)?.codex_approval_kind === "mcp_tool_call");
    this.emit("waiting", method, approval ? ({ code: "approval", source: method, since: Date.now() } satisfies PresenceCondition) : undefined);
    // A held request is answered later; its `serverRequest/resolved` ends the wait.
    if (this.opts.hold?.({ id, method, params, gen: this.generation })) return;
    // Anything not held is DECLINED with the method's own response shape: an unattended host must
    // never grant authority the policy didn't, and an unanswered request would hang the turn
    // forever. Method-specific: a generic suffix match must not answer shapes it doesn't know.
    if (method === "execCommandApproval" || method === "applyPatchApproval")
      this.writeLine({ jsonrpc: "2.0", id, result: { decision: "denied" } }); // legacy ReviewDecision
    else if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval")
      this.writeLine({ jsonrpc: "2.0", id, result: { decision: "decline" } }); // v2 decision enums
    else if (method === "item/permissions/requestApproval")
      this.writeLine({ jsonrpc: "2.0", id, result: { permissions: {}, scope: "turn" } }); // grants nothing
    // A cancel leaves Codex no saved decision, where a decline is the person's refusal.
    else if (method === "mcpServer/elicitation/request")
      this.writeLine({ jsonrpc: "2.0", id, result: { action: "cancel", content: null, _meta: null } });
    // Anything else (attestation, user-input): decline cleanly.
    else this.writeLine({ jsonrpc: "2.0", id, error: { code: -32601, message: "unsupported by the Cotal host" } });
    // The wait ended with the reply. Without this the turn could end waiting→idle, which is not the
    // working→idle turn boundary, and the condition would outlive the turn (#3840).
    this.emit("answered", method);
  }

  /** Answer a held server request. False when its incarnation is gone or the socket is closed,
   *  so nothing was written. */
  respond(request: ServerRequest, result: unknown): boolean {
    if (!this.isCurrent(request.gen)) return false;
    return this.writeLine({ jsonrpc: "2.0", id: request.id, result });
  }

  /** Tombstone a turn whose terminal has been seen, keeping only a short recent tail — a late
   *  `turn/started` follows its terminal by milliseconds, so unbounded history buys nothing while
   *  a long-lived agent would accumulate one entry per turn forever. */
  private markFinished(turnId: string): void {
    this.finishedTurns.add(turnId);
    while (this.finishedTurns.size > MAX_FINISHED_TURNS) {
      const oldest = this.finishedTurns.keys().next().value;
      if (oldest === undefined) break;
      this.finishedTurns.delete(oldest);
    }
  }

  /** Emit the terminals held while ownership was undecidable. Once no `turn/start` is outstanding
   *  the ownership set is settled, so each held turn gets its true `owned` — including one that
   *  completed before the response that claimed it ever arrived. */
  private releaseBuffered(): void {
    if (this.pendingStarts.size > 0 || this.buffered.length === 0) return;
    const held = this.buffered;
    this.buffered = [];
    for (const t of held) {
      const owned = this.ownedTurns.delete(t.turnId);
      // Liveness is reconciled here, not just at capture time: the terminal was held, and the
      // turn's `turn/started` may have landed during the hold. The tombstone stops that start
      // from being recorded at all, and this keeps the invariant local — a turn whose terminal
      // has been consumed is never left in `liveTurns`.
      this.liveTurns.delete(t.turnId);
      // The same closability rule the live path applies — deferred, not waived. A turn nobody
      // claimed and nobody ever saw start is still not ours to close.
      if (!owned && !t.wasLive) {
        this.log(`ignoring turn/completed for ${t.turnId} (neither live nor ours)`);
        continue;
      }
      this.emit("turnCompleted", { turnId: t.turnId, status: t.status, condition: t.condition, owned });
    }
  }

  private onNotification(method: string, params: Record<string, unknown>): void {
    // The native controls hear every notification and pick the ones that change a view (native.ts).
    this.emit("native", method, params);
    switch (method) {
      case "turn/started": {
        const turn = params.turn as { id?: string } | undefined;
        if (!turn?.id) return;
        // A start that arrives AFTER its own terminal is stale, and acting on it is fatal to
        // delivery: `liveTurns` would gain an id that no future terminal can ever remove, so
        // `busy` stays true forever — the loop refuses to drive, and `steerPending` refuses too
        // because no turn of ours is open. Every later message then buffers, silently, with no
        // error and no recovery short of a restart. The three events are independently ordered,
        // so this is not a hypothetical about a misbehaving server.
        if (this.finishedTurns.has(turn.id)) {
          this.log(`ignoring turn/started for ${turn.id} (its terminal already arrived)`);
          return;
        }
        this.liveTurns.add(turn.id);
        if (this.compactClaim && params.threadId === this.threadId) this.compactClaim.since.add(turn.id);
        // The turn starts with the mode Codex last reported, so that mode is now in force.
        if (this.settings && this.settings.turnMode !== this.settings.mode) {
          this.settings = { ...this.settings, turnMode: this.settings.mode };
          this.emit("settingsChanged");
        }
        this.emit("turnStarted", turn.id, this.ownedTurns.has(turn.id));
        return;
      }
      case "thread/compacted":
        this.claimCompaction(params.threadId, params.turnId);
        return;
      case "item/started":
      case "item/completed": {
        const item = params.item as ThreadItem | undefined;
        if (item?.type === "contextCompaction") this.claimCompaction(params.threadId, params.turnId);
        if (item) this.emit(method === "item/started" ? "itemStarted" : "itemCompleted", item, params.turnId as string | undefined);
        return;
      }
      case "item/agentMessage/delta":
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        if (params.threadId !== this.threadId || typeof params.delta !== "string" || params.delta.length === 0) return;
        this.emit("work");
        if (typeof params.itemId !== "string") return;
        if (method === "item/agentMessage/delta") this.emit("textDelta", params.itemId, params.delta, "text");
        if (method === "item/reasoning/summaryTextDelta") this.emit("textDelta", params.itemId, params.delta, "reasoning");
        return;
      case "mcpServer/startupStatus/updated": {
        const name = typeof params.name === "string" ? params.name : undefined;
        if (!name) return;
        if (typeof params.threadId === "string" && this.threadId && params.threadId !== this.threadId) return;
        const status = String(params.status ?? "");
        const error = params.error == null ? undefined : String(params.error);
        this.mcpStatus.set(name, { status, error });
        for (const w of [...this.mcpWaiters]) w();
        return;
      }
      case "turn/plan/updated":
        if (params.threadId === this.threadId) this.emit("planUpdated", { explanation: params.explanation, plan: params.plan });
        return;
      case "turn/failed": // terminal, but turn/completed (status:"failed") follows on the same turn
        return;
      case "thread/tokenUsage/updated": {
        const usage = params.tokenUsage as { last?: { totalTokens?: unknown }; modelContextWindow?: unknown } | undefined;
        const used = usage?.last?.totalTokens;
        const size = usage?.modelContextWindow;
        if (params.threadId === this.threadId && typeof used === "number" && typeof size === "number" && size > 0) this.context = { used, size };
        return;
      }
      case "thread/settings/updated": {
        if (params.threadId !== this.threadId) return;
        const s = params.threadSettings as Record<string, unknown> | undefined;
        if (!s) return;
        const cm = s.collaborationMode as { mode?: unknown } | undefined;
        const sandbox = s.sandboxPolicy as { type?: unknown } | undefined;
        this.settings = {
          mode: typeof cm?.mode === "string" ? cm.mode : this.settings?.mode ?? "default",
          turnMode: this.settings?.turnMode ?? "default",
          model: typeof s.model === "string" ? s.model : this.settings?.model,
          effort: typeof s.effort === "string" || s.effort === null ? (s.effort as string | null) : this.settings?.effort ?? null,
          approvalPolicy: "approvalPolicy" in s ? approvalName(s.approvalPolicy) : this.settings?.approvalPolicy,
          sandbox: typeof sandbox?.type === "string" ? sandbox.type : this.settings?.sandbox,
        };
        this.emit("settingsChanged");
        return;
      }
      case "serverRequest/resolved":
        if (params.threadId === this.threadId && (typeof params.requestId === "number" || typeof params.requestId === "string"))
          this.emit("resolved", params.requestId);
        return;
      case "turn/completed": {
        // Terminal events are correlated by EXACT turn id: a stale or duplicated terminal for a
        // turn that is not running must never close one that is. Fail closed on ambiguity: an
        // unknown id is ignored, and a MISSING/unrecognized status maps to "unknown" (no ack ->
        // redeliver, same as before, but never mistaken for a real operator interrupt) rather than
        // assumed successful.
        //
        // `owned` is the load-bearing part once a UI is attached. A turn a human started in the
        // TUI reaches this host too, and its completion says nothing about the batch WE surfaced
        // into OUR turn — acking on it would drop peer messages nobody ever saw.
        const turn = params.turn as { id?: string; status?: TurnStatus; error?: unknown } | undefined;
        if (!turn?.id) {
          this.log("ignoring turn/completed with no turn id");
          return;
        }
        // Record the terminal BEFORE anything can return early. Every path out of here — closed,
        // held, or ignored — must still tombstone the id, because a `turn/started` arriving after
        // this point is stale in all three cases.
        this.markFinished(turn.id);
        const wasLive = this.liveTurns.delete(turn.id);
        const wasOwned = this.ownedTurns.has(turn.id);
        const status: TurnStatus =
          turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted"
            ? turn.status
            : "unknown";
        const condition = status === "failed" ? codexCondition(turn.error) : undefined;
        if (!wasOwned) this.unmarkedEnd(turn.id, status);
        this.compactionTurns.delete(turn.id);
        // HOLD FIRST, decide later. While one of our `turn/start` requests is outstanding, an
        // unclaimed terminal is undecidable: it may belong to the turn that request is about to
        // name. `turn/started` and `turn/completed` may each overtake the response independently,
        // so the terminal can arrive with the turn never having been seen live AND not yet
        // claimed — which is exactly what the closability test below discards. Testing closability
        // first would therefore drop our own turn's boundary and leave the host armed forever,
        // while the late response claimed an already-dead id. `wasLive` rides along so the
        // decision, once it can be made, is the same one this code would have made now.
        if (!wasOwned && this.pendingStarts.size > 0) {
          this.buffered.push({ turnId: turn.id, status, condition, wasLive });
          return;
        }
        // A turn is closable if we ever SAW it start or if we CLAIMED it. Requiring both would
        // wedge the host on a turn whose `turn/started` never arrived (or arrived out of order):
        // the terminal would be discarded as unknown while the host still waits for a boundary
        // that can no longer come.
        if (!wasLive && !wasOwned) {
          this.log(`ignoring turn/completed for ${turn.id} (neither live nor ours)`);
          return;
        }
        const owned = this.ownedTurns.delete(turn.id);
        this.emit("turnCompleted", { turnId: turn.id, status, condition, owned });
        return;
      }
      default:
        return; // token usage and hook/thread status are not work progress
    }
  }
}
