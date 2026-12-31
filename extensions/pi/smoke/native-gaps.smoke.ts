/**
 * End-to-end proof of the Pi connector's native controls and command lanes on a real static-auth
 * `nats-server` broker against the real `@earendil-works/pi-coding-agent` SDK (`AgentSession` +
 * `SessionManager`):
 *  - Connected placement (`C`, own Pi host with no Manager custody): presence flags, broker refusal
 *    of a restricted observer, native catalog (`mcp` truthfully unimplemented), saved-session listing
 *    and saved-session `history` reads without creating folders or turns, `settings`, live
 *    `model-choices`, typed `compact` (argument refusal, empty no-op, and live summarization into a
 *    `Compaction` checkpoint), `session-rename` (bad title refusal, applied journal write, state
 *    read-back, stale revision refusal), and mid-turn owner `steer` (idle refusal, pending handover,
 *    same-key replay, single-run continuation on the event plane, stale refusal).
 *  - Managed placement (`M`, supervised launch with custody and control socket): launch-pinned
 *    `sessions` isolation (1 active row only, hiding sibling saved sessions) and `session-rename`.
 *
 * Run: pnpm smoke:pi-native-gaps
 */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_ENDPOINT, CotalEndpoint, DEV_OWNER, EpEnvelopeError, createSpaceAuth, eventChannel,
  isAguiFramePart, isReachable, mintCreds, mintLifecycleUid, newIdentity,
  provisionAgent, seedChannelRegistry, serverConfig, setupSpaceStreams,
  type CotalMessage, type EndpointReply, type EpPrincipal, type ModelChoicesOutput, type NativeActionOutput,
  type NativeControlsOutput, type Presence, type SentItemOutput,
} from "@cotal-ai/core";
import { controlEndpoint, materialEnv, parseAguiFrame } from "@cotal-ai/connector-core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai";
import {
  AuthStorage, DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager,
  createAgentSession, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import cotalMesh from "../src/extension.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 15_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) if (cond()) return true;
  return cond();
};
const keyOf = (prefix: string) => `${prefix}-${randomBytes(12).toString("hex")}`;

async function settled<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await p }; } catch (error) { return { ok: false, error }; }
}

function errorCode(res: { ok: true; value: EndpointReply } | { ok: false; error: unknown }): string | undefined {
  if (res.ok) return res.value.ok ? undefined : res.value.error.code;
  return res.error instanceof EpEnvelopeError ? res.error.code : "broker-refused";
}

const dir = realpathSync(mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)));
const cwd = join(dir, "project");
const sessionDir = join(dir, "sessions");
mkdirSync(cwd, { recursive: true });
mkdirSync(sessionDir, { recursive: true });
const priorEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("COTAL_") || k === "PI_SESSION_ID"));
for (const k of Object.keys(priorEnv)) delete process.env[k];

const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = `pinative_${randomUUID().slice(0, 8)}`;
const spaceAuth = await createSpaceAuth(space);
writeFileSync(join(dir, "server.conf"), serverConfig(spaceAuth, [spaceAuth], {
  transport: { kind: "plaintext" }, port, storeDir: join(dir, "js"),
}));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

const ownerIdentity = newIdentity();
const ownerUid = mintLifecycleUid();
const ownerCaller = new CotalEndpoint({
  space, servers, lifecycleUid: ownerUid,
  creds: () => mintCreds(spaceAuth, ownerIdentity, "agent-caller", { lifecycleUid: ownerUid }),
  card: { id: ownerIdentity.id, name: "owner-caller", kind: "endpoint" },
  channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
});
ownerCaller.on("error", () => {});

const obsIdentity = newIdentity();
const obsCreds = await mintCreds(spaceAuth, obsIdentity, "observer");
const observer = new CotalEndpoint({
  space, servers,
  creds: obsCreds,
  card: { id: obsIdentity.id, name: "observer", kind: "endpoint" },
  channels: [], consume: false, registerPresence: false, watchPresence: true, watchChannels: false,
});
observer.on("error", () => {});

const faux = registerFauxProvider({ provider: "pi-gaps-faux", tokensPerSecond: 30 });
const artifacts: string[] = [];

async function callOwner<T = unknown>(principal: EpPrincipal, command: string, args: Record<string, unknown> = {}) {
  const res = await settled(ownerCaller.callPrincipal({
    endpoint: AGENT_ENDPOINT, principal, command, authority: "owner", args, deadlineMs: 25_000,
  }));
  if (!res.ok) return { ok: false as const, code: errorCode(res), error: res.error };
  if (!res.value.ok) return { ok: false as const, code: res.value.error.code, details: res.value.error.details, outcome: res.value.error.outcome, message: res.value.error.message };
  return { ok: true as const, data: res.value.data as T };
}

async function waitSentSettled(principal: EpPrincipal, id: string): Promise<SentItemOutput | undefined> {
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(50)) {
    const res = await callOwner<SentItemOutput>(principal, "sent-item", { id });
    if (res.ok && res.data.state.kind !== "queued" && res.data.state.kind !== "taken") return res.data;
  }
  return undefined;
}

let mgr: CotalEndpoint | undefined;
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 60, delayMs: 100 });
  const provCreds = await mintCreds(spaceAuth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds: provCreds });
  const connectedId = newIdentity();
  const connectedUid = mintLifecycleUid();
  const connectedEvents = eventChannel({ owner: DEV_OWNER, actor: connectedId.id });
  const managedId = newIdentity();
  const managedUid = mintLifecycleUid();
  const managedEvents = eventChannel({ owner: DEV_OWNER, actor: managedId.id });
  await seedChannelRegistry({
    servers, space, creds: provCreds,
    file: { defaults: { replay: false }, channels: { [connectedEvents]: { replay: true }, [managedEvents]: { replay: true } } },
  });
  mgr = new CotalEndpoint({
    space, servers, creds: provCreds,
    card: { name: "mgr", kind: "endpoint" },
    consume: false, registerPresence: false, watchPresence: false,
  });
  mgr.on("error", () => {});
  await mgr.start();
  await ownerCaller.start();
  await observer.start();

  // Seed one saved session in `sessionDir` for `cwd`, before starting connected or managed seats.
  const savedManager = SessionManager.create(cwd, sessionDir);
  savedManager.appendMessage({ role: "user", content: "SAVED-PROMPT-1", timestamp: Date.now() - 2000 });
  savedManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "SAVED-ANSWER-1" }],
    api: faux.api, provider: "pi-gaps-faux", model: faux.getModel().id,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now() - 1000,
  });
  savedManager.appendSessionInfo("Earlier saved work");
  const savedNativeId = savedManager.getSessionId();

  // ── 1. Connected placement (C: no custody, no control socket) ──────────────────────────────────
  const connectedCreds = await provisionAgent(mgr, spaceAuth, connectedId, {
    subscribe: [], allowSubscribe: [], allowPublish: [connectedEvents], lifecycleUid: connectedUid, durableMembership: false,
  });
  const connectedCredsPath = join(dir, "connected.creds");
  writeFileSync(connectedCredsPath, connectedCreds, { mode: 0o600 });
  const watcherId = newIdentity();
  const watcherUid = mintLifecycleUid();
  const watcherCreds = await provisionAgent(mgr, spaceAuth, watcherId, {
    subscribe: [connectedEvents], allowSubscribe: [connectedEvents], allowPublish: [], lifecycleUid: watcherUid, durableMembership: false,
  });
  const connectedFrames: ReturnType<typeof parseAguiFrame>[] = [];
  const connectedWatcher = new CotalEndpoint({
    space, servers, creds: watcherCreds,
    card: { id: watcherId.id, name: "connected-watcher", kind: "agent" },
    channels: [connectedEvents], lifecycleUid: watcherUid, registerPresence: false, watchPresence: false,
  });
  connectedWatcher.on("error", () => {});
  connectedWatcher.on("message", (msg: CotalMessage) => {
    if (msg.channel !== connectedEvents) return;
    for (const part of msg.parts) if (isAguiFramePart(part)) connectedFrames.push(parseAguiFrame(part));
  });
  await connectedWatcher.start();

  const authStorage = AuthStorage.inMemory();
  authStorage.setRuntimeApiKey("pi-gaps-faux", "test-key");
  const modelRegistry = ModelRegistry.inMemory(authStorage);
  const fauxModel = faux.getModel();
  modelRegistry.registerProvider("pi-gaps-faux", {
    baseUrl: fauxModel.baseUrl,
    apiKey: "test-key",
    api: faux.api,
    models: [{
      id: fauxModel.id,
      name: fauxModel.name,
      reasoning: fauxModel.reasoning,
      input: fauxModel.input,
      cost: fauxModel.cost,
      contextWindow: fauxModel.contextWindow,
      maxTokens: fauxModel.maxTokens,
    }],
  });
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 20, reserveTokens: 50 },
    retry: { enabled: true },
  });
  const connectedManager = SessionManager.create(cwd, sessionDir);
  const steerSendsById = new Map<string, number>();
  let throwBeforeSend = false;
  const connectedAdapter = (pi: ExtensionAPI) => {
    const rawSendMessage = pi.sendMessage.bind(pi);
    pi.sendMessage = ((message, options) => {
      const custom = message as { customType?: unknown; details?: { steerId?: unknown } };
      if (custom?.customType === "cotal-steer") {
        if (throwBeforeSend) {
          throwBeforeSend = false;
          throw new Error("simulated synchronous send failure before agent.steer");
        }
        if (typeof custom.details?.steerId === "string") {
          steerSendsById.set(custom.details.steerId, (steerSendsById.get(custom.details.steerId) ?? 0) + 1);
        }
      }
      return rawSendMessage(message, options);
    }) as typeof pi.sendMessage;
    // Simulate Pi 1.7.0's `getSettings` and `scopedModels` surface on the pinned 0.79.10 SDK host.
    (pi as ExtensionAPI & { getSettings?: () => unknown }).getSettings = () => ({
      compaction: { enabled: false }, retry: { enabled: true },
    });
    pi.on("session_start", (_ev, ctx) => {
      (ctx as typeof ctx & { scopedModels?: unknown[] }).scopedModels ??= [];
    });
    return cotalMesh(pi, { piVersion: "1.7.0" });
  };

  // Bad-creds SDK embed surfaces its setup error in extensionsResult.errors instead of failing silently.
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  Object.assign(process.env, {
    COTAL_SPACE: space, COTAL_NAME: "pi-bad-creds", COTAL_ID: newIdentity().id,
    COTAL_LIFECYCLE_UID: mintLifecycleUid(), COTAL_CREDS: join(dir, "missing.creds"), COTAL_SERVERS: servers,
  });
  const badResources = new DefaultResourceLoader({ cwd, agentDir: dir, extensionFactories: [connectedAdapter] });
  await badResources.reload();
  const badEmbed = await createAgentSession({
    cwd, agentDir: dir, model: fauxModel, resourceLoader: badResources,
    authStorage, modelRegistry, sessionManager: SessionManager.inMemory(cwd), settingsManager: settings, noTools: "all",
  });
  const badErrors = badEmbed.extensionsResult.errors;
  const sawMissingCreds = badErrors.length === 1 && Boolean(badErrors[0]?.error.includes("ENOENT"));
  check("bad-creds SDK embed surfaces the missing-creds cause in extensionsResult.errors",
    sawMissingCreds, `errors=${badErrors.length}; enoent=${sawMissingCreds}`);
  badEmbed.session.dispose();

  let postSendTurnEndMode: "off" | "await-only" | "await-and-abort" = "off";
  let postSendHookRuns = 0;
  const afterSteerHook = (pi: ExtensionAPI) => {
    pi.on("turn_end", async (_ev, ctx) => {
      if (postSendTurnEndMode === "off") return;
      const mode = postSendTurnEndMode;
      postSendTurnEndMode = "off";
      postSendHookRuns++;
      await sleep(25);
      if (mode === "await-and-abort") ctx.abort();
    });
  };

  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  Object.assign(process.env, {
    COTAL_SPACE: space, COTAL_NAME: "pi-connected", COTAL_ID: connectedId.id,
    COTAL_LIFECYCLE_UID: connectedUid, COTAL_EVENTS: "1", COTAL_WORKSPACE_ROOT: dir,
    COTAL_ALLOW_PUBLISH: connectedEvents,
    ...materialEnv({ creds: connectedCredsPath, servers }, artifacts),
  });
  const connectedResources = new DefaultResourceLoader({ cwd, agentDir: dir, extensionFactories: [connectedAdapter, afterSteerHook] });
  await connectedResources.reload();
  check("connected pi extension loaded without errors",
    connectedResources.getExtensions().errors.length === 0,
    `errors=${connectedResources.getExtensions().errors.length}`);
  const { session: connectedSession } = await createAgentSession({
    cwd, agentDir: dir, model: faux.getModel(), resourceLoader: connectedResources,
    authStorage, modelRegistry, sessionManager: connectedManager, settingsManager: settings, noTools: "all",
  });
  await connectedSession.bindExtensions({ mode: "print", onError: (err) => { throw new Error(String(err)); } });

  const findPresence = (actor: string): Presence | undefined =>
    observer.getRoster().find((p) => p.card.actor === actor && p.agentEndpoint !== undefined && p.runtime !== undefined);
  const describePresence = (actor: string): string => {
    const roster = observer.getRoster();
    const p = roster.find((entry) => entry.card.actor === actor);
    const ep = p?.agentEndpoint;
    return [
      `roster size ${roster.length}`,
      `presence found: ${p !== undefined}`,
      `runtime present: ${p?.runtime !== undefined}`,
      `status idle: ${p?.status === "idle"}`,
      `steer: ${ep?.steer === true}`,
      `steerReach ok: ${ep?.steerReach === "tool-boundary"}`,
      `steerAs ok: ${ep?.steerAs === "note"}`,
      `nativeControls: ${ep?.nativeControls === true}`,
      `nativeActions: ${ep?.nativeActions === true}`,
    ].join("; ");
  };
  const connectedJoined = await until(() => {
    const p = findPresence(connectedId.id);
    return p?.status === "idle" && p.agentEndpoint?.steer === true &&
      p.agentEndpoint.steerReach === "tool-boundary" && p.agentEndpoint.steerAs === "note" &&
      p.agentEndpoint.nativeControls === true && p.agentEndpoint.nativeActions === true;
  });
  check("connected pi joins and advertises steer, nativeControls and nativeActions",
    connectedJoined, describePresence(connectedId.id));

  const cPres = findPresence(connectedId.id);
  if (cPres?.runtime) {
    const cPrincipal: EpPrincipal = { owner: DEV_OWNER, actor: connectedId.id, uid: connectedUid, runtimeId: cPres.runtime.id };

    // Negative auth case: restricted observer cannot invoke native-controls or model-choices.
    const obsNative = await settled(observer.callPrincipal({
      endpoint: AGENT_ENDPOINT, principal: cPrincipal, command: "native-controls", authority: "owner",
      args: { runtimeId: cPrincipal.runtimeId, kind: "catalog" }, deadlineMs: 5_000,
    }));
    const obsModels = await settled(observer.callPrincipal({
      endpoint: AGENT_ENDPOINT, principal: cPrincipal, command: "model-choices", authority: "owner",
      args: {}, deadlineMs: 5_000,
    }));
    check("restricted observer is broker-denied on native-controls and model-choices", !obsNative.ok && !obsModels.ok);

    // Native catalog + MCP unimplemented
    const catalog = await callOwner<NativeControlsOutput>(cPrincipal, "native-controls", { runtimeId: cPrincipal.runtimeId, kind: "catalog" });
    check("connected catalog lists extensions, writable sessions, history, checkpoints and read-only settings",
      catalog.ok && catalog.data.kind === "catalog" &&
      JSON.stringify(catalog.data.items) === JSON.stringify([
        { kind: "extensions", writable: false },
        { kind: "sessions", writable: true },
        { kind: "history", writable: false },
        { kind: "checkpoints", writable: false },
        { kind: "settings", writable: false },
      ]), `ok=${catalog.ok}; items=${catalog.ok ? catalog.data.items.length : 0}`);
    const mcpRefused = await callOwner(cPrincipal, "native-controls", { runtimeId: cPrincipal.runtimeId, kind: "mcp" });
    check("MCP read is truthfully unimplemented",
      !mcpRefused.ok && mcpRefused.code === "unimplemented",
      `ok=${mcpRefused.ok}; unimplemented=${!mcpRefused.ok && mcpRefused.code === "unimplemented"}`);

    // Connected saved sessions + saved history + settings + model-choices
    const sessions1 = await callOwner<Extract<NativeControlsOutput, { kind: "sessions" }>>(
      cPrincipal, "native-controls", { runtimeId: cPrincipal.runtimeId, kind: "sessions" },
    );
    const activeRow1 = sessions1.ok ? sessions1.data.items.find((r) => r.current) : undefined;
    const savedRow1 = sessions1.ok ? sessions1.data.items.find((r) => !r.current) : undefined;
    check("connected sessions lists active session (with rename) and prior saved session (read-only, private id withheld)",
      Boolean(sessions1.ok && sessions1.data.items.length === 2 && activeRow1 && savedRow1 &&
        activeRow1.actions[0]?.action === "session-rename" && savedRow1.state === "saved" &&
        savedRow1.title === "Earlier saved work" && savedRow1.actions.length === 0 &&
        !JSON.stringify(sessions1.data).includes(savedNativeId) && !JSON.stringify(sessions1.data).includes(cwd)),
      `ok=${sessions1.ok}; items=${sessions1.ok ? sessions1.data.items.length : 0}`);

    const savedHistory = savedRow1 ? await callOwner<Extract<NativeControlsOutput, { kind: "history" }>>(
      cPrincipal, "native-controls", { runtimeId: cPrincipal.runtimeId, kind: "history", resourceId: savedRow1.id },
    ) : undefined;
    check("connected host pages saved session history without starting a turn",
      Boolean(savedHistory?.ok && savedHistory.data.items.map((r) => `${r.role}:${r.text}`).join("|") === "user:SAVED-PROMPT-1|assistant:SAVED-ANSWER-1"),
      `ok=${savedHistory?.ok === true}; items=${savedHistory?.ok ? savedHistory.data.items.length : 0}`);

    const settingsRead = await callOwner<Extract<NativeControlsOutput, { kind: "settings" }>>(
      cPrincipal, "native-controls", { runtimeId: cPrincipal.runtimeId, kind: "settings" },
    );
    check("connected host serves read-only settings",
      settingsRead.ok && settingsRead.data.items.length === 2 && settingsRead.data.items.every((r) => !r.editable && r.actions.length === 0));

    const modelsRead = await callOwner<ModelChoicesOutput>(cPrincipal, "model-choices", { query: faux.getModel().id.toUpperCase() });
    check("connected host serves live model-choices search",
      modelsRead.ok && modelsRead.data.items.some((m) => m.model === `pi-gaps-faux/${faux.getModel().id}`),
      `ok=${modelsRead.ok}; items=${modelsRead.ok ? modelsRead.data.items.length : 0}`);

    // Typed compact: argument refusal, empty no-op, then real compaction after a turn
    const cmdList = await callOwner<{ supported: boolean; commands?: { name: string; target: string }[] }>(cPrincipal, "commands");
    check("commands lists typed compact", Boolean(cmdList.ok && cmdList.data.commands?.some((c) => c.name === "compact" && c.target === "command")));

    const badCompact = await callOwner<{ id: string }>(cPrincipal, "command", { target: "command", name: "compact", args: "extra" });
    const badCompactItem = badCompact.ok ? await waitSentSettled(cPrincipal, badCompact.data.id) : undefined;
    check("compact with arguments settles refused failed-precondition",
      badCompactItem?.state.kind === "refused" && badCompactItem.state.code === "failed-precondition",
      `refused=${badCompactItem?.state.kind === "refused"}`);

    const emptyCompact = await callOwner<{ id: string }>(cPrincipal, "command", { target: "command", name: "compact" });
    const emptyCompactItem = emptyCompact.ok ? await waitSentSettled(cPrincipal, emptyCompact.data.id) : undefined;
    check("compact on empty session confirms no-op without failing",
      emptyCompactItem?.state.kind === "started" && emptyCompactItem.output === "Pi did not compact this conversation.",
      `started=${emptyCompactItem?.state.kind === "started"}`);

    // Run two real turns so compaction has history beyond keepRecentTokens: 1, then run typed compact
    faux.setResponses([fauxAssistantMessage("First seeded answer for compaction ".repeat(12))]);
    const seed1 = await callOwner<{ id: string }>(cPrincipal, "turn", { text: "Seed conversation one ".repeat(12) });
    check("first seed turn accepted and finished", Boolean(seed1.ok && await until(() =>
      connectedFrames.some((f) => f.events.some((e) => e.type === "RUN_FINISHED")) && findPresence(connectedId.id)?.status === "idle")));

    faux.setResponses([fauxAssistantMessage("Second seeded answer for compaction.")]);
    const framesBeforeSeed2 = connectedFrames.length;
    const seed2 = await callOwner<{ id: string }>(cPrincipal, "turn", { text: "Second seeded prompt for compaction." });
    check("second seed turn finished", Boolean(seed2.ok && await until(() =>
      connectedFrames.slice(framesBeforeSeed2).some((f) => f.events.some((e) => e.type === "RUN_FINISHED")) && findPresence(connectedId.id)?.status === "idle")));

    const framesBeforeCompact = connectedFrames.length;
    faux.setResponses([
      fauxAssistantMessage("Structured summary of the conversation."),
      fauxAssistantMessage("Turn context summary."),
    ]);
    const realCompact = await callOwner<{ id: string }>(cPrincipal, "command", { target: "command", name: "compact" });
    const realCompactItem = realCompact.ok ? await waitSentSettled(cPrincipal, realCompact.data.id) : undefined;
    const compactCode = realCompactItem?.state && "code" in realCompactItem.state ? realCompactItem.state.code : "none";
    check("typed compact summarizes conversation privately and reports Conversation compacted.",
      realCompactItem?.state.kind === "started" && realCompactItem.output === "Conversation compacted." &&
      connectedFrames.slice(framesBeforeCompact).length === 0,
      `kind=${realCompactItem?.state.kind ?? "none"}; code=${compactCode}; frames=${connectedFrames.slice(framesBeforeCompact).length}`);

    const checkpointsAfterCompact = await callOwner<Extract<NativeControlsOutput, { kind: "checkpoints" }>>(
      cPrincipal, "native-controls", { runtimeId: cPrincipal.runtimeId, kind: "checkpoints" },
    );
    check("checkpoints view includes the new Compaction entry",
      Boolean(checkpointsAfterCompact.ok && checkpointsAfterCompact.data.items.some((r) => r.title === "Compaction")),
      `ok=${checkpointsAfterCompact.ok}; items=${checkpointsAfterCompact.ok ? checkpointsAfterCompact.data.items.length : 0}`);

    // Session rename on connected placement
    const sessionsBeforeRename = await callOwner<Extract<NativeControlsOutput, { kind: "sessions" }>>(
      cPrincipal, "native-controls", { runtimeId: cPrincipal.runtimeId, kind: "sessions" },
    );
    const currentBeforeRename = sessionsBeforeRename.ok ? sessionsBeforeRename.data.items.find((r) => r.current) : undefined;
    const badRename = await callOwner<NativeActionOutput>(cPrincipal, "native-action", {
      runtimeId: cPrincipal.runtimeId, revision: sessionsBeforeRename.ok ? sessionsBeforeRename.data.revision : "",
      key: keyOf("badrename"), action: "session-rename", resourceId: currentBeforeRename?.id ?? "", args: { title: "/compact" },
    });
    check("slash-command session title is refused bad-request",
      badRename.ok && badRename.data.state.status === "refused" && badRename.data.state.code === "bad-request",
      `ok=${badRename.ok}; refused=${badRename.ok && badRename.data.state.status === "refused"}`);

    const sessionsForRename = await callOwner<Extract<NativeControlsOutput, { kind: "sessions" }>>(
      cPrincipal, "native-controls", { runtimeId: cPrincipal.runtimeId, kind: "sessions" },
    );
    const currentForRename = sessionsForRename.ok ? sessionsForRename.data.items.find((r) => r.current) : undefined;
    const renameKey = keyOf("rename");
    const appliedRename = await callOwner<NativeActionOutput>(cPrincipal, "native-action", {
      runtimeId: cPrincipal.runtimeId, revision: sessionsForRename.ok ? sessionsForRename.data.revision : "",
      key: renameKey, action: "session-rename", resourceId: currentForRename?.id ?? "", args: { title: "Connected workspace chat" },
    });
    const renameState = await callOwner<NativeActionOutput>(cPrincipal, "native-action-state", {
      runtimeId: cPrincipal.runtimeId, key: renameKey,
    });
    const sessionsAfterRename = await callOwner<Extract<NativeControlsOutput, { kind: "sessions" }>>(
      cPrincipal, "native-controls", { runtimeId: cPrincipal.runtimeId, kind: "sessions" },
    );
    const staleRename = await callOwner<NativeActionOutput>(cPrincipal, "native-action", {
      runtimeId: cPrincipal.runtimeId, revision: sessionsForRename.ok ? sessionsForRename.data.revision : "",
      key: keyOf("stalerename"), action: "session-rename", resourceId: currentForRename?.id ?? "", args: { title: "Stale title" },
    });
    const sessionFile = connectedManager.getSessionFile();
    const journalText = sessionFile ? readFileSync(sessionFile, "utf8") : "";
    check("session-rename applies, persists session_info, reads back, and invalidates the prior revision",
      appliedRename.ok && appliedRename.data.state.status === "applied" &&
      renameState.ok && renameState.data.state.status === "applied" &&
      sessionsAfterRename.ok && sessionsAfterRename.data.items.find((r) => r.current)?.title === "Connected workspace chat" &&
      journalText.includes('"Connected workspace chat"') &&
      !staleRename.ok && staleRename.code === "failed-precondition",
      `applied=${appliedRename.ok && appliedRename.data.state.status === "applied"}; staleRefused=${!staleRename.ok}`);

    // Owner steer: idle refusal, active pending -> appended continuation under one runId, replay, stale refusal
    const idleSteer = await callOwner(cPrincipal, "steer", {
      text: "idle steer", run: { threadId: connectedManager.getSessionId(), runId: "no-run" }, key: keyOf("idlesteer"),
    });
    check("idle steer is refused failed-precondition",
      !idleSteer.ok && idleSteer.code === "failed-precondition",
      `refused=${!idleSteer.ok && idleSteer.code === "failed-precondition"}`);

    const steerAt = connectedFrames.length;
    faux.setResponses([
      fauxAssistantMessage("Streaming initial response ".repeat(25)),
      fauxAssistantMessage("STEERED-TOKEN-CONFIRMED"),
    ]);
    const longTurn = await callOwner<{ id: string }>(cPrincipal, "turn", { text: "Write a long streaming response." });
    check("long turn accepted", longTurn.ok);
    const sawRunStart = await until(() =>
      connectedFrames.slice(steerAt).some((f) => f.events.some((e) => e.type === "RUN_STARTED")));
    const runFrame = connectedFrames.slice(steerAt).find((f) => f.events.some((e) => e.type === "RUN_STARTED"));
    check("event plane opened RUN_STARTED while streaming", sawRunStart && Boolean(runFrame));

    if (runFrame) {
      const steerKey = keyOf("livesteer");
      const steerArgs = {
        text: "Include STEERED-TOKEN-CONFIRMED",
        run: { threadId: runFrame.threadId, runId: runFrame.runId },
        key: steerKey,
      };
      const firstSteer = await callOwner<{ id: string; delivered: string }>(cPrincipal, "steer", steerArgs);
      const firstSteerDetail = !firstSteer.ok ? (firstSteer.details?.[0] as { id?: string; state?: string } | undefined) : undefined;
      const replayPending = await callOwner<{ id: string; delivered: string }>(cPrincipal, "steer", steerArgs);
      const replayDetail = !replayPending.ok ? (replayPending.details?.[0] as { id?: string; state?: string } | undefined) : undefined;
      check("mid-turn steer answers unavailable/pending and same-key replay returns the same steer id",
        !firstSteer.ok && firstSteer.code === "unavailable" && firstSteerDetail?.state === "pending" &&
        typeof firstSteerDetail.id === "string" && !replayPending.ok && replayDetail?.id === firstSteerDetail.id,
        `pending=${!firstSteer.ok && firstSteerDetail?.state === "pending"}; sameId=${Boolean(firstSteerDetail?.id && replayDetail?.id === firstSteerDetail.id)}`);

      const settledSteerItem = typeof firstSteerDetail?.id === "string"
        ? await waitSentSettled(cPrincipal, firstSteerDetail.id) : undefined;
      const sawSteeredReply = await until(() =>
        connectedFrames.slice(steerAt).flatMap((f) => f.events)
          .some((e) => e.type === "TEXT_MESSAGE_CONTENT" && String((e as { delta?: string }).delta ?? "").includes("STEERED-TOKEN-CONFIRMED")));
      await until(() => findPresence(connectedId.id)?.status === "idle");
      const replayDelivered = await callOwner<{ id: string; delivered: string }>(cPrincipal, "steer", steerArgs);
      const runStartedIds = new Set(
        connectedFrames.slice(steerAt).filter((f) => f.events.some((e) => e.type === "RUN_STARTED")).map((f) => f.runId),
      );
      const staleSteer = await callOwner(cPrincipal, "steer", {
        text: "late steer", run: { threadId: runFrame.threadId, runId: runFrame.runId }, key: keyOf("stalesteer"),
      });
      check("steered continuation lands in the same single AG-UI run, settles started, answers delivered on replay, and refuses stale steer",
        settledSteerItem?.state.kind === "started" && sawSteeredReply && runStartedIds.size === 1 &&
        replayDelivered.ok && replayDelivered.data.id === firstSteerDetail?.id && replayDelivered.data.delivered === "running-turn" &&
        !staleSteer.ok && staleSteer.code === "failed-precondition",
        `started=${settledSteerItem?.state.kind === "started"}; steered=${sawSteeredReply}; runs=${runStartedIds.size}; replayOk=${replayDelivered.ok}; staleRefused=${!staleSteer.ok}`);
    }

    // (b) A second extension's turn_end handler awaits after Cotal's synchronous host.send, without aborting.
    const awaitOkAt = connectedFrames.length;
    const hooksBeforeOk = postSendHookRuns;
    postSendTurnEndMode = "await-only";
    faux.setResponses([
      fauxAssistantMessage("Streaming before awaited turn_end ".repeat(25)),
      fauxAssistantMessage("AWAITED-TURN-END-CONFIRMED"),
    ]);
    const awaitOkTurn = await callOwner<{ id: string }>(cPrincipal, "turn", { text: "Run awaited turn_end without abort." });
    const sawAwaitOkStart = Boolean(awaitOkTurn.ok && await until(() =>
      connectedFrames.slice(awaitOkAt).some((f) => f.events.some((e) => e.type === "RUN_STARTED"))));
    const awaitOkFrame = connectedFrames.slice(awaitOkAt).find((f) => f.events.some((e) => e.type === "RUN_STARTED"));
    if (sawAwaitOkStart && awaitOkFrame) {
      const awaitOkArgs = {
        text: "Include AWAITED-TURN-END-CONFIRMED",
        run: { threadId: awaitOkFrame.threadId, runId: awaitOkFrame.runId },
        key: keyOf("awaitok"),
      };
      const firstAwaitOk = await callOwner<{ id: string; delivered: string }>(cPrincipal, "steer", awaitOkArgs);
      const awaitOkId = !firstAwaitOk.ok ? (firstAwaitOk.details?.[0] as { id?: string } | undefined)?.id : undefined;
      const settledAwaitOk = typeof awaitOkId === "string" ? await waitSentSettled(cPrincipal, awaitOkId) : undefined;
      const sawAwaitOkText = await until(() =>
        connectedFrames.slice(awaitOkAt).flatMap((f) => f.events)
          .some((e) => e.type === "TEXT_MESSAGE_CONTENT" && String((e as { delta?: string }).delta ?? "").includes("AWAITED-TURN-END-CONFIRMED")));
      await until(() => findPresence(connectedId.id)?.status === "idle");
      const replayAwaitOk = await callOwner<{ id: string; delivered: string }>(cPrincipal, "steer", awaitOkArgs);
      check("second extension awaiting turn_end without abort still settles steer appended",
        postSendHookRuns === hooksBeforeOk + 1 && settledAwaitOk?.state.kind === "started" &&
        sawAwaitOkText && replayAwaitOk.ok && replayAwaitOk.data.delivered === "running-turn",
        `hookRan=${postSendHookRuns === hooksBeforeOk + 1}; kind=${settledAwaitOk?.state.kind ?? "none"}; steered=${sawAwaitOkText}; replayOk=${replayAwaitOk.ok}`);
    } else {
      check("second extension awaiting turn_end without abort still settles steer appended", false, "started=false");
    }

    // (a) A second extension's turn_end handler awaits, then aborts after Cotal's synchronous host.send.
    // Pi keeps the steered words across the abort and sends them in the next prompt's context, so the
    // steer must settle `unknown` rather than `refused` (`dropped`).
    const awaitAbortAt = connectedFrames.length;
    const hooksBeforeAbort = postSendHookRuns;
    postSendTurnEndMode = "await-and-abort";
    faux.setResponses([
      fauxAssistantMessage("Streaming before awaited turn_end abort ".repeat(25)),
      fauxAssistantMessage("ABORTED-CONTINUATION-PLACEHOLDER"),
    ]);
    const awaitAbortTurn = await callOwner<{ id: string }>(cPrincipal, "turn", { text: "Run awaited turn_end then abort." });
    const sawAwaitAbortStart = Boolean(awaitAbortTurn.ok && await until(() =>
      connectedFrames.slice(awaitAbortAt).some((f) => f.events.some((e) => e.type === "RUN_STARTED"))));
    const awaitAbortFrame = connectedFrames.slice(awaitAbortAt).find((f) => f.events.some((e) => e.type === "RUN_STARTED"));
    if (sawAwaitAbortStart && awaitAbortFrame) {
      const awaitAbortArgs = {
        text: "POST-SEND-ABORT-STEER-WORDS",
        run: { threadId: awaitAbortFrame.threadId, runId: awaitAbortFrame.runId },
        key: keyOf("awaitabort"),
      };
      const firstAwaitAbort = await callOwner<{ id: string; delivered: string }>(cPrincipal, "steer", awaitAbortArgs);
      const awaitAbortId = !firstAwaitAbort.ok ? (firstAwaitAbort.details?.[0] as { id?: string } | undefined)?.id : undefined;
      const settledAwaitAbort = typeof awaitAbortId === "string" ? await waitSentSettled(cPrincipal, awaitAbortId) : undefined;
      await until(() =>
        connectedFrames.slice(awaitAbortAt).some((f) => f.events.some((e) => e.type === "RUN_FINISHED" || e.type === "RUN_ERROR")) &&
        findPresence(connectedId.id)?.status === "idle");
      const replayAwaitAbort = await callOwner<{ id: string; delivered: string }>(cPrincipal, "steer", awaitAbortArgs);
      const replayAbortState = !replayAwaitAbort.ok
        ? (replayAwaitAbort.details?.[0] as { state?: string } | undefined)?.state : undefined;

      let nextPromptWordCount = 0;
      const afterAbortAt = connectedFrames.length;
      faux.setResponses([
        (context) => {
          nextPromptWordCount = JSON.stringify(context.messages).split("POST-SEND-ABORT-STEER-WORDS").length - 1;
          return fauxAssistantMessage("POST-ABORT-NEXT-PROMPT-DONE");
        },
      ]);
      const nextAfterAbort = await callOwner<{ id: string }>(cPrincipal, "turn", { text: "Prompt after post-send abort." });
      const nextAfterAbortDone = Boolean(nextAfterAbort.ok && await until(() =>
        connectedFrames.slice(afterAbortAt).some((f) => f.events.some((e) => e.type === "RUN_FINISHED")) &&
        findPresence(connectedId.id)?.status === "idle"));
      const steerSendCount = typeof awaitAbortId === "string" ? (steerSendsById.get(awaitAbortId) ?? 0) : 0;

      check("post-send turn_end abort settles steer unknown while pi carries the words once into the next prompt without resend",
        postSendHookRuns === hooksBeforeAbort + 1 && settledAwaitAbort?.state.kind === "unknown" &&
        !replayAwaitAbort.ok && replayAwaitAbort.code === "internal" && replayAbortState === "unknown" &&
        nextAfterAbortDone && nextPromptWordCount === 1 && steerSendCount === 1,
        `hooks=${postSendHookRuns - hooksBeforeAbort}; unknown=${settledAwaitAbort?.state.kind === "unknown" ? 1 : 0}; replayUnknown=${replayAbortState === "unknown" ? 1 : 0}; nextDone=${nextAfterAbortDone ? 1 : 0}; wordCount=${nextPromptWordCount}; sends=${steerSendCount}`);
    } else {
      check("post-send turn_end abort settles steer unknown while pi carries the words once into the next prompt without resend", false, "started=0");
    }

    // Synchronous throw in host.send before agent.steer: words never reached pi, so outcome is dropped/refused
    // and pi's steering queue remains untouched.
    const throwAt = connectedFrames.length;
    faux.setResponses([fauxAssistantMessage("Streaming before synchronous send throw ".repeat(25))]);
    const throwTurn = await callOwner<{ id: string }>(cPrincipal, "turn", { text: "Run synchronous send throw check." });
    const sawThrowStart = Boolean(throwTurn.ok && await until(() =>
      connectedFrames.slice(throwAt).some((f) => f.events.some((e) => e.type === "RUN_STARTED"))));
    const throwFrame = connectedFrames.slice(throwAt).find((f) => f.events.some((e) => e.type === "RUN_STARTED"));
    if (sawThrowStart && throwFrame) {
      throwBeforeSend = true;
      const throwArgs = {
        text: "NEVER-QUEUED-WORDS",
        run: { threadId: throwFrame.threadId, runId: throwFrame.runId },
        key: keyOf("syncsendthrow"),
      };
      const firstThrow = await callOwner<{ id: string; delivered: string }>(cPrincipal, "steer", throwArgs);
      const throwId = !firstThrow.ok ? (firstThrow.details?.[0] as { id?: string } | undefined)?.id : undefined;
      const settledThrow = typeof throwId === "string" ? await waitSentSettled(cPrincipal, throwId) : undefined;
      await until(() =>
        connectedFrames.slice(throwAt).some((f) => f.events.some((e) => e.type === "RUN_FINISHED")) &&
        findPresence(connectedId.id)?.status === "idle");
      const queueUntouched = !connectedSession.agent.hasQueuedMessages() && connectedSession.pendingMessageCount === 0;
      const throwSends = typeof throwId === "string" ? (steerSendsById.get(throwId) ?? 0) : 0;
      const replayThrow = await callOwner<{ id: string; delivered: string }>(cPrincipal, "steer", throwArgs);
      const replayThrowState = !replayThrow.ok
        ? (replayThrow.details?.[0] as { state?: string } | undefined)?.state : undefined;
      check("synchronous host.send throw before agent.steer settles dropped/refused and leaves pi queue empty",
        settledThrow?.state.kind === "refused" && settledThrow.state.code === "failed-precondition" &&
        !replayThrow.ok && replayThrow.code === "failed-precondition" && replayThrowState === "refused" &&
        queueUntouched && throwSends === 0,
        `refused=${settledThrow?.state.kind === "refused" ? 1 : 0}; replayRefused=${replayThrowState === "refused" ? 1 : 0}; queueEmpty=${queueUntouched ? 1 : 0}; sends=${throwSends}`);
    } else {
      check("synchronous host.send throw before agent.steer settles dropped/refused and leaves pi queue empty", false, "started=0");
    }
  }

  await (connectedSession as unknown as { _extensionRunner: { emit(e: unknown): Promise<void> } })._extensionRunner.emit({
    type: "session_shutdown", reason: "quit",
  });
  connectedSession.dispose();
  await connectedWatcher.stop();

  // ── 2. Managed placement (M: supervised custody + control socket) ─────────────────────────────
  const managedSessionId = randomUUID();
  const managedCreds = await provisionAgent(mgr, spaceAuth, managedId, {
    subscribe: [], allowSubscribe: [], allowPublish: [managedEvents], lifecycleUid: managedUid, durableMembership: false,
  });
  const managedCredsPath = join(dir, "managed.creds");
  writeFileSync(managedCredsPath, managedCreds, { mode: 0o600 });
  const control = controlEndpoint(space, "pi-managed", artifacts);
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  Object.assign(process.env, {
    COTAL_SPACE: space, COTAL_NAME: "pi-managed", COTAL_ID: managedId.id,
    COTAL_LIFECYCLE_UID: managedUid, COTAL_PI_SUPERVISED_CWD: cwd,
    COTAL_PI_EXPECTED_SESSION: managedSessionId, COTAL_PI_FRESH_SESSION: "1",
    COTAL_CONTROL_SOCKET: control.path, COTAL_WORKSPACE_ROOT: dir,
    COTAL_ALLOW_PUBLISH: managedEvents,
    ...materialEnv({ creds: managedCredsPath, servers, control }, artifacts),
  });
  const managedManager = SessionManager.create(cwd, sessionDir, { id: managedSessionId });
  const managedResources = new DefaultResourceLoader({ cwd, agentDir: dir, extensionFactories: [connectedAdapter] });
  await managedResources.reload();
  check("managed pi extension loaded without errors",
    managedResources.getExtensions().errors.length === 0,
    `errors=${managedResources.getExtensions().errors.length}`);
  const { session: managedSession } = await createAgentSession({
    cwd, agentDir: dir, model: faux.getModel(), resourceLoader: managedResources,
    authStorage, modelRegistry, sessionManager: managedManager, settingsManager: settings, noTools: "all",
  });
  await managedSession.bindExtensions({ mode: "print", onError: (err) => { throw new Error(String(err)); } });

  const managedJoined = await until(() => {
    const p = findPresence(managedId.id);
    return p?.status === "idle" && p.agentEndpoint?.nativeControls === true && p.agentEndpoint.nativeActions === true;
  });
  check("managed pi seat joins with nativeControls and nativeActions",
    managedJoined, describePresence(managedId.id));
  const mPres = findPresence(managedId.id);
  if (mPres?.runtime) {
    const mPrincipal: EpPrincipal = { owner: DEV_OWNER, actor: managedId.id, uid: managedUid, runtimeId: mPres.runtime.id };
    const managedSessions = await callOwner<Extract<NativeControlsOutput, { kind: "sessions" }>>(
      mPrincipal, "native-controls", { runtimeId: mPrincipal.runtimeId, kind: "sessions" },
    );
    check("managed seat isolates sessions view to its 1 launch-pinned session and offers session-rename",
      Boolean(managedSessions.ok && managedSessions.data.items.length === 1 && managedSessions.data.items[0]?.current === true &&
        managedSessions.data.items[0].actions[0]?.action === "session-rename"),
      `ok=${managedSessions.ok}; items=${managedSessions.ok ? managedSessions.data.items.length : 0}`);
    const managedRowId = managedSessions.ok ? (managedSessions.data.items[0]?.id ?? "") : "";
    const managedRename = await callOwner<NativeActionOutput>(mPrincipal, "native-action", {
      runtimeId: mPrincipal.runtimeId, revision: managedSessions.ok ? managedSessions.data.revision : "",
      key: keyOf("mrename"), action: "session-rename", resourceId: managedRowId,
      args: { title: "Managed seat title" },
    });
    const managedAfter = await callOwner<Extract<NativeControlsOutput, { kind: "sessions" }>>(
      mPrincipal, "native-controls", { runtimeId: mPrincipal.runtimeId, kind: "sessions" },
    );
    check("managed seat applies session-rename before first file flush and reads it back",
      managedRename.ok && managedRename.data.state.status === "applied" &&
      managedAfter.ok && managedAfter.data.items[0]?.title === "Managed seat title",
      `applied=${managedRename.ok && managedRename.data.state.status === "applied"}; readBack=${Boolean(managedAfter.ok && managedAfter.data.items[0]?.title === "Managed seat title")}`);
  }

  await (managedSession as unknown as { _extensionRunner: { emit(e: unknown): Promise<void> } })._extensionRunner.emit({
    type: "session_shutdown", reason: "quit",
  });
  managedSession.dispose();
} finally {
  faux.unregister();
  await ownerCaller.stop().catch(() => {});
  await observer.stop().catch(() => {});
  await mgr?.stop().catch(() => {});
  for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_") || k === "PI_SESSION_ID") delete process.env[k];
  Object.assign(process.env, priorEnv);
  await killAndAwaitExit(broker).catch(() => {});
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
}

finish();
