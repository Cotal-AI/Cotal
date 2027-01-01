/** The local gateway for personal Claude conversations. Issuance and retirement stay in the CLI;
 * native lifecycle and transcripts stay in this adapter and are bound to an explicit session. */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import { alreadyConnected, appIdentityDiagnostic, ApprovalRequired, configFromEnv, eventPlaneArmed, GATEWAY_ENDPOINT_TOOLS, GATEWAY_FILE_TOOLS, GATEWAY_TOOLS, JsonlFileSource, NATIVE_GATEWAY_TOOLS, MeshAgent, NameTaken, personalAgentOptions, TURN_IMAGES_TOOL, TurnImageStore, type GatewayConnection, type GatewayHost, type HookEvent, type NativeTurnParticipationLease } from "@cotal-ai/connector-core";
import { mayFetchArtifacts, type ConversationApprovalPending, type ConversationGrant, type ConversationPending, type ConversationSelection } from "@cotal-ai/core";
import { createClaudeHandle, type ClaudeHooks } from "./hooks.js";
import { createClaudeEventPlane } from "./claude-events.js";
import type { CommandFeed } from "./command-feed.js";
import { commandTurns } from "./commands.js";
import { serveLinkedPrompts, type LinkedPromptServer, type LiveConnection } from "./linked-prompts.js";
import { claudeSessionCommands } from "./session-commands.js";

const warn = (msg: string): void => void process.stderr.write(`[cotal-connector] ${msg}\n`);
const PLUMBING_MS = 60_000;
const JOIN_MS = 20_000;
/** How long a disconnect waits for the event plane's queued work before it stops the agent. */
const PLANE_SETTLE_MS = 3_000;
/** How often a pending request is replayed to the authority while the person decides, and how long
 *  past its expiry a replay may still bring the recorded decision before the host stops asking. */
const WATCH = { pollMs: 10_000, graceMs: 60_000 };

/** What the person decided about a bound conversation's pending request. `id` is the approval the
 *  conversation already holds; an approved request is finished with `cotal_connect` and that id. */
export interface ApprovalNotice { name: string; status: "approved" | "denied" | "expired" | "refused"; id: string }

interface AppHostOptions {
  cotal: () => readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Tell the bound native session what the person decided. True when a reader heard it. */
  notify?: (session: string, notice: ApprovalNotice) => boolean;
  /** Told when this host starts or stops following a bound session's pending request. */
  following?: (session: string, on: boolean) => void;
  /** Obtain a finite authority-issued lease for this exact personal identity. */
  participate?: (connection: GatewayConnection) => Promise<NativeTurnParticipationLease>;
  /** Deliver one pending workflow turn through the bound native session wake feed. */
  turn?: (session: string, connectionId: string, text: string) => boolean;
  /** This Claude Code process's command socket, which serves each connection's agent commands. */
  commands?: CommandFeed;
  watch?: typeof WATCH;
}

interface AppHost extends GatewayHost {
  closeAll(): Promise<void>;
  nativeEvent(event: Record<string, unknown>): Promise<void>;
  sessionFor(id: string): string | undefined;
  /** The bound session whose pending request this host follows under `approvalId`. */
  awaiting(approvalId: string): string | undefined;
}

interface NativeBinding { session: string; path: string; event: HookEvent }
interface Held {
  conn: GatewayConnection;
  dir?: string;
  resumable?: boolean;
  retireSession?: boolean;
  releaseProofless?: boolean;
  retireRequested?: boolean;
  session?: string;
  hooks?: ClaudeHooks;
  /** The control endpoint this conversation's own hook holds a tool permission on. */
  prompts?: LinkedPromptServer;
  plane?: ReturnType<typeof createClaudeEventPlane>;
  closing?: Promise<boolean>;
  stopped?: boolean;
  /** Why the last retirement of a stopped connection did not finish. */
  unfinished?: string;
}

async function closeApproval(h: Held, call: (args: string[]) => Promise<Reply>, retire: (dir?: string) => Promise<void>): Promise<void> {
  if (h.retireRequested && h.retireSession && h.session) {
    const reply = await call(["retire-session", "--session", h.session]);
    if (!reply.ok) throw new Error(("error" in reply && reply.error) || "conversation approval retirement is unconfirmed");
  } else if (h.retireRequested || !h.resumable) await retire(h.dir);
  else if (h.releaseProofless && h.dir) {
    const reply = await call(["release", "--dir", h.dir]);
    if (!reply.ok) throw new Error(("error" in reply && reply.error) || "proofless credential cleanup is unconfirmed");
  }
}

type Reply = { ok: true; env: Record<string, string>; retire?: { dir: string }; grant?: ConversationGrant; savedApproval?: string; accessChanged?: true }
  | ({ ok: false; pending: true; error?: string; watchOnly?: true } & ConversationPending)
  | { ok: false; pending?: false; taken?: true; error?: string; refused?: "denied" | "expired" | "refused"; retryable?: boolean };

async function savedApprovalFor(bindings: ReadonlyMap<string, NativeBinding>, held: ReadonlyMap<string, Held>, plumbing: (args: string[]) => Promise<Reply>): Promise<string | undefined> {
  if (bindings.size !== 1) return undefined;
  const session = bindings.keys().next().value!;
  const connected = () => [...held.values()].some((h) => h.session === session && !h.stopped);
  if (connected()) return undefined;
  const reply = await plumbing(["saved-approval", "--session", session]);
  return reply.ok && bindings.size === 1 && bindings.has(session) && !connected() ? reply.savedApproval : undefined;
}

/** A bound session's request the person has not decided. The host replays it until the authority
 *  records a decision, the request expires, or the session ends; an issued identity waits here,
 *  unclaimed, for that conversation's own `cotal_connect`. */
interface Watch {
  watchOnly?: true;
  name: string;
  space?: string;
  selection?: ConversationSelection;
  suggest?: boolean;
  args: string[];
  approval: ConversationApprovalPending;
  timer?: NodeJS.Timeout;
  /** The credential directory of an identity the authority issued that no connection has claimed. */
  issued?: string;
  stopped: boolean;
}

/** Registration is shared across the Code server. Each connection still gets its own subset. */
export const CODE_GATEWAY_TOOLS: ReadonlySet<string> = new Set([...NATIVE_GATEWAY_TOOLS, ...GATEWAY_ENDPOINT_TOOLS]);

/** An endpoint decides each call from the signed-in conversation's own caller grants. */
function grantedTools(grant: ConversationGrant, signedIn: boolean): Set<string> {
  return new Set([
    ...GATEWAY_TOOLS,
    ...(signedIn ? GATEWAY_ENDPOINT_TOOLS : []),
    "cotal_reconnect",
    ...(grant.scope.includes("spawn") ? ["cotal_spawn", "cotal_persona", "cotal_personas", "cotal_despawn"] : []),
    ...(grant.scope.includes("run") ? ["cotal_run", "cotal_turn_participate", "cotal_yield"] : []),
    ...(grant.scope.includes("artifacts") ? GATEWAY_FILE_TOOLS : mayFetchArtifacts(grant.scope) ? ["cotal_artifact_fetch"] : []),
  ]);
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One state for a stopped connection whose retirement is unfinished, whichever tool meets it. */
function unfinished(id: string, why: string): string {
  return `This conversation is disconnected from the mesh, but its identity cleanup is not finished: ${why}. ` +
    `Call cotal_disconnect with connection_id ${id} to retry it now, or cotal_connect to retry it and then connect again.`;
}

/** Stop a conversation's event plane before its agent stops, waiting at most {@link PLANE_SETTLE_MS}
 *  for the holder's queued work. That work is a flush still publishing, and while the mesh is down
 *  it ends only when its publish fails, so an unbounded wait kept a disconnect from reaching the
 *  agent stop. Work still running when the wait ends is not cancelled: the agent stop that follows
 *  closes the connection under it, and its events stay in the transcript. */
async function closePlane(plane: ReturnType<typeof createClaudeEventPlane> | undefined): Promise<void> {
  if (!plane) return;
  plane.stop();
  let timer: NodeJS.Timeout | undefined;
  const settled = await Promise.race([
    plane.events.close().then(() => true, () => true),
    new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), PLANE_SETTLE_MS); }),
  ]);
  clearTimeout(timer);
  if (!settled)
    process.stderr.write(`[cotal-connector] the event plane did not settle within ${PLANE_SETTLE_MS / 1000} s of the disconnect; stopping the connection anyway, and unpublished events stay in the transcript\n`);
}

function launchEnv(base: NodeJS.ProcessEnv, printed: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith("COTAL_") || k === "COTAL_HOME") env[k] = v;
  return { ...env, ...printed };
}

function identityCall(o: AppHostOptions, args: string[]): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const cotal = o.cotal();
    execFile(cotal[0]!, [...cotal.slice(1), "app-identity", ...args], { cwd: o.cwd, env: o.env, timeout: PLUMBING_MS, windowsHide: true }, (error, stdout, stderr) => {
      try { resolve(JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Reply); }
      catch {
        const diagnostic = args[0] === "provision" && typeof error?.code === "number"
          ? appIdentityDiagnostic(stderr, "The recorded Cotal CLI cannot enforce permission approval. Update Cotal, run `cotal setup`, then reopen Claude. No connection was started.")
          : undefined;
        reject(new Error(diagnostic ?? "the Cotal CLI did not return an identity result; any saved request was retained for recovery"));
      }
    });
  });
}

/** A bound session's pending approval request: replay it against the saved record until it is
 *  decided, expires, or the session ends. `stopWatch` and `startWatch` are this host's own
 *  interface into it; `tell` and `replay` stay internal to how a watch is driven. */
function createApprovalWatch(
  o: AppHostOptions,
  watches: Map<string, Watch>,
  refusals: Map<string, { name: string; id: string; error: string }>,
  serial: <T>(fn: () => Promise<T>) => Promise<T>,
  plumbing: (args: string[]) => Promise<Reply>,
  watch: typeof WATCH,
): { stopWatch: (session: string) => Watch | undefined; startWatch: (session: string, request: Omit<Watch, "stopped">) => void } {
  const stopWatch = (session: string): Watch | undefined => {
    const w = watches.get(session);
    if (!w) return undefined;
    w.stopped = true;
    if (w.timer) clearTimeout(w.timer);
    watches.delete(session);
    o.following?.(session, false);
    return w;
  };
  const tell = (session: string, w: Watch, status: ApprovalNotice["status"]): void => {
    let heard = false;
    try { heard = o.notify?.(session, { name: w.name, status, id: w.approval.id }) ?? false; } catch { heard = false; }
    if (!heard) process.stderr.write(`[cotal-connector] a personal connection request was ${status}, but its native session has no reader to tell\n`);
  };
  // One replay of the saved request, alone among CLI runs. Only the authority's recorded answer
  // decides anything here: an issued identity waits for the conversation's own cotal_connect, a
  // refusal is final and the CLI has already dropped the request, and a run with no result is tried
  // again. Nothing is replayed past the request's own expiry and a grace for the recorded answer.
  const replay = (session: string, w: Watch): void => {
    w.timer = undefined;
    void serial(async () => {
      if (w.stopped) return;
      let reply: Reply | undefined;
      try { reply = await plumbing(w.watchOnly ? [...w.args, "--watch-approval"] : w.args); } catch { reply = undefined; }
      if (w.stopped) return;
      if (reply?.ok) {
        w.stopped = true;
        w.issued = reply.env.COTAL_BEARER_CMD ? undefined : reply.retire?.dir;
        tell(session, w, "approved");
        return;
      }
      if (reply && !reply.ok && !reply.pending && (reply.refused || reply.retryable === false)) {
        stopWatch(session);
        const status = reply.refused === "denied" || reply.refused === "expired" ? reply.refused : "refused";
        if (status === "refused") refusals.set(session, { name: w.name, id: w.approval.id, error: reply.error ?? "The mesh refused this connection. No automatic retry will be made." });
        tell(session, w, status);
        return;
      }
      if (reply && !reply.ok && reply.pending) w.approval = reply.approval;
      if (Date.now() > Date.parse(w.approval.expiresAt) + watch.graceMs) {
        stopWatch(session);
        process.stderr.write("[cotal-connector] a personal connection request passed its expiry without a recorded decision; cotal_connect asks again\n");
        return;
      }
      w.timer = setTimeout(() => replay(session, w), watch.pollMs);
      w.timer.unref();
    });
  };
  const startWatch = (session: string, request: Omit<Watch, "stopped">): void => {
    const current = watches.get(session);
    if (current && current.approval.id === request.approval.id && !current.stopped) { current.approval = request.approval; return; }
    stopWatch(session);
    const w: Watch = { ...request, stopped: false };
    watches.set(session, w);
    o.following?.(session, true);
    w.timer = setTimeout(() => replay(session, w), watch.pollMs);
    w.timer.unref();
  };
  return { stopWatch, startWatch };
}

/** Retire one identity, and clear the ones other conversations left behind. */
function createIdentityCleanup(plumbing: (args: string[]) => Promise<Reply>): { retire: (dir?: string) => Promise<void>; reap: (space?: string) => void } {
  let reaping: Promise<void> | undefined;
  let reapAgain = false;
  let reapSpace: string | undefined;
  const retire = async (dir?: string): Promise<void> => {
    if (!dir) return;
    const reply = await plumbing(["retire", "--dir", dir]);
    if (!reply.ok) throw new Error(("error" in reply && reply.error) || "identity retirement is unconfirmed");
  };
  // Retiring other conversations' dead identities runs after a connection and never delays one. A
  // request made while a run is in flight starts one more run when it ends.
  const reap = (space?: string): void => {
    if (reaping) { reapAgain = true; reapSpace = space; return; }
    reaping = plumbing(["reap", ...(space === undefined ? [] : ["--space", space])]).then(() => {}, () => {}).finally(() => {
      reaping = undefined;
      if (reapAgain) { reapAgain = false; const next = reapSpace; reapSpace = undefined; reap(next); }
    });
  };
  return { retire, reap };
}

export function createAppHost(o: AppHostOptions): AppHost {
  const held = new Map<string, Held>();
  const bindings = new Map<string, NativeBinding>();
  const pending = new Map<string, string>();
  const watches = new Map<string, Watch>();
  let boundStream: { connectionId: string; detach: () => void } | undefined;
  const detachBoundStream = (connectionId: string): void => {
    if (boundStream?.connectionId !== connectionId) return;
    boundStream.detach();
    boundStream = undefined;
  };
  // A native refusal notice carries no server text. Reading its approval handle returns this
  // saved explanation without issuing another request or asking for another approval.
  const refusals = new Map<string, { name: string; id: string; error: string }>();
  const watch = o.watch ?? WATCH;
  let opening: Promise<unknown> = Promise.resolve();
  /** Every CLI provision runs alone: a replay and a `cotal_connect` for one session share a record lock. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opening.then(fn);
    opening = next.catch(() => {});
    return next;
  };
  const plumbing = (args: string[]) => identityCall(o, args);
  const { retire, reap } = createIdentityCleanup(plumbing);
  const { stopWatch, startWatch } = createApprovalWatch(o, watches, refusals, serial, plumbing, watch);
  /** Serve this conversation's tool permissions on a control endpoint of its own, which only this
   *  session's hook can read the key of. The desk is read when a permission opens and again when
   *  its answer arrives, so a connection stopped, retired or re-bound in between answers nothing. */
  const offerPrompts = async (id: string, binding: NativeBinding, space: string, label: string, images?: TurnImageStore): Promise<void> => {
    if (process.platform === "win32") return; // prompts are not served there, and the hook knows it
    // The id this reads back is the one the conversation's own tool calls carry, so the turn-image
    // rule compares against the connection the host holds now rather than one captured at startup.
    const live = (): LiveConnection | undefined => {
      const h = held.get(id);
      if (!h || h.stopped || h.closing || h.session !== binding.session) return undefined;
      if (bindings.get(binding.session)?.path !== binding.path) return undefined;
      const desk = h.conn.agent.prompts;
      return desk ? { id: h.conn.id, desk } : undefined;
    };
    const server = await serveLinkedPrompts({ session: binding.session, transcript: binding.path, space, name: label, live, warn, ...(images ? { images } : {}),
      claudeVersion: () => o.commands?.claudeVersion?.() });
    const current = held.get(id);
    if (current && !current.closing) current.prompts = server;
    else server.close();
  };
  const open = async (name: string, context?: string, selection?: ConversationSelection, approvalId?: string, space?: string, suggest = false): Promise<GatewayConnection> => {
    // The native hook binds this conversation before the connect call. It does not put the session
    // into the call's arguments: a host that blocks a hook for changing tool input would refuse the
    // first connect. One bound session is this server's conversation. More than one is not a guess.
    if (context === undefined && bindings.size === 1) context = bindings.keys().next().value;
    const binding = context ? bindings.get(context) : undefined;
    if (context && !binding) throw new Error("the native conversation has not bound its lifecycle and transcript; no identity was requested");
    const refusal = context ? refusals.get(context) : undefined;
    if (approvalId !== undefined && refusal) {
      if (refusal.id !== approvalId || refusal.name !== name) throw new Error("approval_id does not name this conversation's refused request");
      throw new Error(refusal.error);
    }
    // approval_id resumes only this conversation's own pending request. It proves nothing: the CLI
    // replays the saved request and the authority's record decides.
    const watched = context ? watches.get(context) : undefined;
    if (approvalId !== undefined && watched && watched.approval.id !== approvalId)
      throw new Error("approval_id does not name this conversation's pending request; nothing was connected. Call cotal_connect with the approval_id from this conversation's own pending result, or without one");
    // A decision notice names the request, not every argument of the original call.
    // Fill only omitted choices from this session's matching watch; the full comparison below still applies.
    if (approvalId !== undefined && watched) {
      space ??= watched.space;
      // A call naming a selection is compared whole. One that names none resumes the request as it was made.
      if (selection === undefined && watched.selection !== undefined) { selection = watched.selection; suggest = watched.suggest === true; }
    }
    const prior = context ? [...held].find(([, h]) => h.session === context) : undefined;
    // With several conversations bound, only the caller's own argument says which one asks, so none is named.
    if (prior && !prior[1].stopped) throw bindings.size === 1 ? alreadyConnected("this native conversation", prior[1].conn)
      : new Error("this native conversation already has a connection. Use that one. Only to connect under another name, space or permissions, pass it to cotal_disconnect first: that gives up any approval the person gave for it.");
    // Retry the stopped connection's original cleanup without turning release into retirement.
    if (prior) await close(prior[0], !prior[1].retireRequested);
    const previous = context ? pending.get(context) : undefined;
    if (previous) {
      try { await retire(previous); }
      catch (error) { throw new Error(`this conversation's previous identity cleanup is not finished: ${reason(error)}. Call cotal_connect again to retry it`); }
      pending.delete(context!);
    }
    const args = ["provision", "--require-approval", "--name", name, ...(space === undefined ? [] : ["--space", space]), ...(binding ? ["--session", binding.session, "--events"] : []),
      ...(selection ? ["--selection", JSON.stringify(selection)] : []), ...(suggest ? ["--suggest"] : [])];
    if (watched && JSON.stringify(watched.args) !== JSON.stringify(args)) {
      if (approvalId !== undefined)
        throw new Error("approval_id resumes only the unchanged request; omit it to replace the pending name or permissions");
      stopWatch(context!);
      // Retire any issued identity the watcher collected but the conversation did not claim.
      if (watched.issued) {
        try { await retire(watched.issued); }
        catch (error) { pending.set(context!, watched.issued); throw error; }
      }
    }
    if (context) refusals.delete(context);
    const reply = await plumbing(args);
    if (!reply.ok) {
      if (reply.pending) {
        // A bound session can be told the decision, so the host follows the request for it.
        if (binding) startWatch(binding.session, { name, args, space, selection, suggest, approval: reply.approval, watchOnly: reply.watchOnly });
        throw new ApprovalRequired({ requestId: reply.requestId, approval: reply.approval, proposed: reply.proposed }, space, reply.error);
      }
      if ((reply.refused || reply.retryable === false) && binding) stopWatch(binding.session);
      if (reply.taken) throw new NameTaken(name);
      throw new Error(reply.error ?? "identity provisioning failed");
    }
    if (binding) stopWatch(binding.session);
    const dir = reply.retire?.dir;
    let agent: MeshAgent | undefined;
    let plane: ReturnType<typeof createClaudeEventPlane> | undefined;
    let id: string | undefined;
    try {
      // Approval can take minutes. Do not publish the conversation's pre-approval transcript later.
      const transcriptBoundary = binding ? await new JsonlFileSource(binding.path).end() : undefined;
      const env = launchEnv(o.env, reply.env);
      const config = configFromEnv(env);
      config.connector = "claude";
      // No run turn is addressed to a conversation. Its own bearer command exchanges its own
      // secret for a manager-call view, so manager calls carry only what its grant holds.
      config.turnRelay = false;
      if (eventPlaneArmed(config, env) && !binding) throw new Error("this mesh requires a bound native event source");
      let hooks: ClaudeHooks | undefined;
      // This process cannot give Claude Code a file to read, so a turn's images stay here and the
      // conversation reads them with `cotal_turn_images` on this connection alone.
      const images = o.commands ? new TurnImageStore() : undefined;
      agent = new MeshAgent(config, env, {
        ...personalAgentOptions(),
        ...(o.commands ? { commands: claudeSessionCommands({
          env, armed: eventPlaneArmed(config, env), warn, feed: () => o.commands, agent: () => agent!,
          interrupting: () => hooks?.interrupting(agent!), publishes: () => plane?.events !== undefined, openTurn: () => plane?.openTurn(),
          imageStore: images,
        }) } : {}),
      });
      if (images) agent.once("stopping", () => images.clear());
      const turns = o.commands ? commandTurns(agent) : undefined;
      agent.on("error", () => process.stderr.write("[cotal-connector] personal connection error; inspect cotal_connection_status\n"));
      if (eventPlaneArmed(config, env)) plane = createClaudeEventPlane(agent, config, env);
      // Native ingress owns messages. Lifecycle forwarding has no command-hook reply consumer,
      // so it must not acquire a second delivery hold for context that nobody can receive.
      // The seat reads idle once the turn that held images ended, and the drop runs before the
      // queue takes the next turn, so a turn that has not started keeps its own.
      hooks = binding ? createClaudeHandle({ env, events: () => plane?.events, delivery: false, turns: true, replyFirst: true, idle: () => { images?.clear(); turns?.idle(); } }) : undefined;
      void agent.start().catch(() => {}); // The readiness waiter reports the refusal.
      await agent.waitUntilConnected(JOIN_MS);
      if (binding) {
        if (plane && transcriptBoundary !== undefined) await plane.prepareConnectedTranscript(binding.path, transcriptBoundary);
        hooks?.adoptTranscript(binding.path, "resume");
      }
      const tools = reply.grant ? grantedTools(reply.grant, !!binding && !!config.userAuth) : new Set(GATEWAY_TOOLS);
      if (images) tools.add(TURN_IMAGES_TOOL);
      // Only a Code conversation has a folder of its own. Claude Desktop's is no project, and it is not bound.
      const files = binding && env.COTAL_WORKSPACE_ROOT ? { save: env.COTAL_WORKSPACE_ROOT, send: o.cwd } : undefined;
      const conn: GatewayConnection = { id: randomUUID(), agent, config, tools, ...(files ? { files } : {}),
        ...(reply.accessChanged === true ? { accessChanged: true } : {}) };
      id = conn.id;
      held.set(conn.id, { conn, dir, resumable: !!config.userAuth, session: binding?.session, hooks, plane,
        retireSession: reply.env.COTAL_RETIRE_APPROVAL_SESSION === "1", releaseProofless: reply.env.COTAL_RELEASE_PROOFLESS_APPROVAL === "1" });
      if (binding) await offerPrompts(conn.id, binding, config.space, config.name, images);
      if (binding && hooks) await hooks.handle(agent, binding.event);
      const current = held.get(conn.id);
      if (binding && current && !current.closing && !agent.stopping) {
        // The feed belongs to the Claude process. Only the current binding may receive its events.
        boundStream?.detach();
        boundStream = plane && o.commands ? {
          connectionId: conn.id, detach: o.commands.streamBound(binding.session, plane.deltas, plane.compaction, plane.feedLost),
        } : undefined;
        if (boundStream) agent.once("stopping", () => detachBoundStream(conn.id));
      }
      if (config.userAuth) reap(config.space);
      return conn;
    } catch (error) {
      // The conversation never got this connection's id, so it could not disconnect it either.
      if (id !== undefined) { held.get(id)?.prompts?.close(); held.delete(id); }
      await closePlane(plane);
      await agent?.stop().catch(() => {});
      try { if (!reply.env.COTAL_BEARER_CMD) await retire(dir); }
      catch { if (context && dir) pending.set(context, dir); }
      throw error;
    }
  };
  const close = async (id: string, release = false): Promise<boolean> => {
    const h = held.get(id);
    if (!h) return false;
    if (!release) h.retireRequested = true;
    if (h.closing) return h.closing;
    h.closing = (async () => {
      h.prompts?.close();
      h.prompts = undefined;
      if (!h.stopped) {
        detachBoundStream(id);
        await closePlane(h.plane);
        await h.conn.agent.stop();
        h.stopped = true;
      }
      try {
        if (h.retireRequested && h.session) stopWatch(h.session);
        await closeApproval(h, plumbing, retire);
      }
      catch (error) { h.unfinished = reason(error); throw new Error(unfinished(id, h.unfinished)); }
      held.delete(id);
      return true;
    })();
    try { return await h.closing; }
    finally { h.closing = undefined; }
  };
  return {
    account: () => "local",
    open: (_account, name, context, selection, approvalId, space, suggest) => serial(() => open(name, context, selection, approvalId, space, suggest)),
    async find(_account, id) {
      const h = held.get(id);
      if (h?.stopped) throw new Error(h.closing ? "This conversation is disconnecting from the mesh." : unfinished(id, h.unfinished ?? "it was interrupted"));
      return h?.conn;
    },
    savedApproval: () => savedApprovalFor(bindings, held, plumbing),
    close: (_account, id) => serial(() => close(id)),
    ...(o.participate ? { participate: (_account: string, connection: GatewayConnection) => o.participate!(connection) } : {}),
    sessionFor: (id) => held.get(id)?.session,
    awaiting: (approvalId) => [...watches].find(([, w]) => w.approval.id === approvalId)?.[0],
    async nativeEvent(event) {
      const session = event.session_id;
      if (typeof session !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(session) || typeof event.hook_event_name !== "string")
        throw new Error("invalid native session binding");
      if (event.agent_id !== undefined) return;
      const previous = bindings.get(session);
      const path = typeof event.transcript_path === "string" ? event.transcript_path : previous?.path;
      if (!path || !isAbsolute(path) || basename(path) !== `${session}.jsonl` || (previous && previous.path !== path))
        throw new Error("native transcript does not match its explicit session identity");
      const bound = { ...event, transcript_path: path } as HookEvent;
      bindings.set(session, { session, path, event: bound });
      for (const [id, h] of held) {
        if (h.session !== session || h.stopped) continue;
        // The personal pipe carries metadata only, which is all the evidence rule reads: the end of
        // its call, a turn's end and the session's end close a permission nobody answered here.
        h.prompts?.observe(bound);
        // The gateway owns peer inbox consumption. An authorized run turn is the sole lifecycle
        // payload: send the hook's exact context through the bound native reader, then feed the
        // delivery verdict back to the existing two-phase turn correlation.
        const reply = await h.hooks?.handle(h.conn.agent, bound);
        const context = (reply?.hookSpecificOutput as { additionalContext?: unknown } | undefined)?.additionalContext;
        if (event.hook_event_name === "SessionStart" && typeof context === "string")
          h.hooks?.onReply(bound, o.turn?.(session, id, context) === true);
        if (event.hook_event_name === "SessionEnd") await close(id, true);
      }
      if (event.hook_event_name === "SessionEnd") {
        bindings.delete(session);
        refusals.delete(session);
        // Retire watcher-issued material that the conversation did not claim.
        const w = stopWatch(session);
        if (w?.issued) {
          const dir = w.issued;
          await serial(() => retire(dir)).catch(() => pending.set(session, dir));
        }
      }
    },
    async closeAll() {
      refusals.clear();
      const unclaimed = [...watches.keys()].flatMap((session) => stopWatch(session)?.issued ?? []);
      const results = await Promise.allSettled([...held.keys()].map((id) => close(id, true)));
      for (const dir of unclaimed) {
        try { await serial(() => retire(dir)); } catch (error) { results.push({ status: "rejected", reason: error }); }
      }
      if (results.some((r) => r.status === "rejected") || pending.size)
        throw new Error("some personal identities have pending cleanup; their saved lifecycle records were retained");
    },
  };
}
