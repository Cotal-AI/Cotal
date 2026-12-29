/**
 * cotal_spawn parity smoke — proves the MCP spawn door carries the same harness/model/variant/prompt knobs as the
 * operator's `cotal spawn --detach`. The `cotal_spawn` tool forwards to MeshAgent.spawn, which (1c.2b/2c)
 * puts `agent` plus model selectors into the manager's v0.4 `spawn` command. Static mode records the
 * generic `CotalEndpoint.invokeService` path. User mode records the command boundary to grade spawn
 * arguments and model attestation, not the borrowed credential or wire transport. No NATS: the
 * MeshAgent constructor builds an endpoint but never connects. User control dispatch and claim
 * parsing have separate cells in manager-invoke-verdict. Run with: pnpm smoke:spawn-args
 *
 * #972: a requested `model` that the manager does not record is a refusal, not a successful spawn on
 * the harness default. The mock inspect is the attestation; a spawn that never inspects cannot tell
 * a landed pin from a dropped one.
 *
 * A launch that stands while only its pin read fails is a partial outcome: the seat, its id, its
 * manager and runtime, the unaudited pin and `cotal ps --on <manager>`, in the text and in the
 * structured content the MCP renderer sends. A refusal there read as "nothing was spawned", and the
 * caller's retry started a second seat on the same work.
 *
 * An inline `persona` rides whole to the manager through a closed schema, and its `model` is audited
 * like the override. `cotal_persona` carries `capabilities` and `endpoints` for the manager to bound.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MeshAgent } from "../src/agent.js";
import { SPAWN_TIMEOUT_MS } from "../src/agent-supervision.js";
import { cotalToolSpecs, parseToolArgs } from "../src/tool-specs.js";
import { registerCotalTools } from "../src/tools.js";
import type { AgentConfig } from "../src/config.js";
import { compileContract, declaredChannelAccess, describeEndpoint, epCast, EpEnvelopeError, EP_UNANSWERED, EP_UNDECLARED_ARG, VOID_SCHEMA, type ChannelAccess } from "@cotal-ai/core";

let failures = 0, checks = 0;
function check(label: string, cond: boolean, extra?: unknown): void {
  checks++;
  console.log(`${cond ? "✓" : "✗"} ${label}${cond ? "" : ` — ${extra ?? ""}`}`);
  if (!cond) failures++;
}

const cfg: AgentConfig = {
  space: "smoke", name: "caller", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};

type Recorded = { endpoint: string; command: string; args?: Record<string, unknown>; opts?: { target?: unknown; deadlineMs?: number; instanceId?: string } };
type InvokeEp = {
  ep: {
    invokeService: (endpoint: string, command: string, args?: Record<string, unknown>, opts?: { target?: unknown; deadlineMs?: number; instanceId?: string }) => Promise<unknown>;
    principal: { owner: string; actor: string };
    channelAccess: () => ChannelAccess;
    channelRoutingMode: () => "legacy";
  };
};

function fixtureChannelAccess(config: AgentConfig) {
  return {
    channelAccess: () => declaredChannelAccess(config.allowSubscribe, config.allowPublish, config.userAuth || config.creds ? "last-known" : "open"),
    channelRoutingMode: () => "legacy" as const,
  };
}

function record(agent: MeshAgent, inspectModel?: string): Recorded[] {
  const calls: Recorded[] = [];
  (agent as unknown as InvokeEp).ep = {
    ...fixtureChannelAccess(agent.config),
    invokeService: (endpoint, command, args, opts) => {
      calls.push({ endpoint, command, args, opts });
      if (command === "inspect") {
        const data = inspectModel === undefined ? { name: args?.name } : { name: args?.name, model: inspectModel };
        return Promise.resolve({ reply: { ok: true, data }, responder: { endpoint, instanceId: "i", epoch: 0 } });
      }
      return Promise.resolve({ reply: { ok: true, data: { name: args?.name, mode: "pty" } }, responder: { endpoint, instanceId: "i", epoch: 0 } });
    },
    principal: { owner: "local", actor: "caller" },
  };
  // This suite grades spawn/audit composition. Owner resolution is exercised on the live broker
  // by named-read-owner, so the constructed raw command boundary does not invent a presence roster.
  (agent as unknown as { invokeEndpointRaw: typeof agent.ep.invokeService }).invokeEndpointRaw = agent.ep.invokeService.bind(agent.ep);
  Object.assign(agent, { _connected: true, _transportConnected: true });
  return calls;
}

function spawnCall(calls: Recorded[]): Recorded | undefined {
  return calls.find((c) => c.command === "spawn");
}

const a = new MeshAgent(cfg);
const callsA = record(a, "sonnet");
const INSTANCE = "iiiiiiiiiiiiiiiiiiiiiiiiii";

// Full knobs: harness + model selectors + the kickoff prompt ride through to the manager's
// v0.4 `spawn` command. The prompt is what makes a fresh, never-prompted session take its first
// turn; a channel nudge reaches Claude but does not start that first turn on its own.
const pinned = await a.spawn("rev", "reviewer", { agent: "opencode", model: "sonnet", variant: "high", prompt: "Review the current diff.", instance: INSTANCE });
const rec = spawnCall(callsA);
check("command is the manager endpoint's `spawn`", rec?.endpoint === "manager" && rec?.command === "spawn", rec);
check("name forwarded", rec?.args?.name === "rev");
check("role forwarded", rec?.args?.role === "reviewer");
check("agent (harness) forwarded", rec?.args?.agent === "opencode", rec?.args?.agent);
check("model forwarded", rec?.args?.model === "sonnet", rec?.args?.model);
check("variant forwarded", rec?.args?.variant === "high", rec?.args?.variant);
check("kickoff prompt forwarded", rec?.args?.prompt === "Review the current diff.", rec?.args?.prompt);
// #159 B1: the manager replies to `spawn` only on a real outcome (join / exit / ~30s readiness
// backstop) — the request must carry the long spawn window, not fall back to the op default.
check("request outlives the readiness wait (SPAWN_TIMEOUT_MS, not the default deadline)", rec?.opts?.deadlineMs === SPAWN_TIMEOUT_MS, rec?.opts?.deadlineMs);
check("instance pin reaches invokeService and requests a pinned resolve", rec?.opts?.instanceId === INSTANCE, rec?.opts);
check("inspect attests the recorded pin", callsA.some((c) => c.command === "inspect" && c.args?.name === "rev"), callsA);
check("model attestation stays on the pinned manager", callsA.find((c) => c.command === "inspect")?.opts?.instanceId === INSTANCE, callsA);
check("recorded model rides the spawn result", pinned.ok === true && (pinned.data as { model?: string } | undefined)?.model === "sonnet", pinned);

// The boundary option above must select core's exact-instance describe rail. A minimal fake NATS
// connection records the real describeEndpoint publication and lets its short deadline expire.
let describedSubject = "";
let statusDone: (() => void) | undefined;
const statusStream = {
  [Symbol.asyncIterator]() { return this; },
  next: () => new Promise<IteratorResult<{ type: string; error?: unknown }>>((resolve) => { statusDone = () => resolve({ done: true, value: undefined }); }),
  stop: () => statusDone?.(),
};
const routeProbe = {
  status: () => statusStream,
  subscribe: () => ({ unsubscribe() {} }),
  publish: (subject: string) => { describedSubject = subject; },
} as unknown as Parameters<typeof describeEndpoint>[0];
await describeEndpoint(routeProbe, "smoke", "manager", { owner: "local", actor: "caller", uid: "uuuuuuuuuuuuuuuuuuuuuuuuuu" }, { instanceId: INSTANCE, deadlineMs: 1 }).catch(() => undefined);
check("core resolve pin publishes describe on the exact manager instance rail", describedSubject.includes(`.ep.inst.manager.${INSTANCE}.describe.`), describedSubject);

// Name-only: agent/model/variant absent → STRIPPED before the closed input contract validates
// (a present-but-undefined key would refuse at additionalProperties:false), so the manager
// applies its defaults (env/Claude, file model).
const plain = new MeshAgent(cfg);
const callsPlain = record(plain);
await plain.spawn("plain");
const recPlain = spawnCall(callsPlain);
check("name-only: agent key absent", !("agent" in (recPlain?.args ?? {})));
check("name-only: model key absent", !("model" in (recPlain?.args ?? {})));
check("name-only: variant key absent", !("variant" in (recPlain?.args ?? {})));
check("name-only: role key absent", !("role" in (recPlain?.args ?? {})));
check("name-only: prompt key absent", !("prompt" in (recPlain?.args ?? {})));
check("name-only: once key absent", !("once" in (recPlain?.args ?? {})));
check("name-only: invokeService stays unpinned", recPlain?.opts?.instanceId === undefined, recPlain?.opts);
check("name-only: inspect is not required when no model was requested", !callsPlain.some((c) => c.command === "inspect"));

// The published cotal_spawn surface carries the prompt too — proving MeshAgent.spawn alone is not
// enough, because the live failure entered through the tool and that door omitted the field.
const spawnTool = cotalToolSpecs(cfg).find((s) => s.name === "cotal_spawn") as
  | { schema: { shape: Record<string, unknown> }; run: (agent: MeshAgent, config: AgentConfig, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }> }
  | undefined;
check("cotal_spawn schema exposes the kickoff prompt", spawnTool !== undefined && "prompt" in spawnTool.schema.shape);
check("cotal_spawn schema exposes the manager instance pin", spawnTool !== undefined && "instance" in spawnTool.schema.shape);
check("cotal_spawn schema exposes the seat runtime", spawnTool !== undefined && "runtime" in spawnTool.schema.shape);
const toolAgent = new MeshAgent(cfg);
const callsTool = record(toolAgent);
await spawnTool?.run(toolAgent, cfg, { name: "tool-rev", prompt: "Start the review now." });
check("cotal_spawn tool forwards the kickoff prompt", spawnCall(callsTool)?.args?.prompt === "Start the review now.", spawnCall(callsTool)?.args?.prompt);

// `once` and its `deadline`: the tool folds the duration into the op's `once.deadlineMs`, leaves the
// default to the manager, and refuses a malformed or orphaned deadline before anything is sent.
const onceSpawn = async (args: Record<string, unknown>) => {
  const agent = new MeshAgent(cfg);
  const calls = record(agent);
  const reply = await spawnTool!.run(agent, cfg, { name: "helper", prompt: "Do one thing.", ...args });
  return { reply, sent: spawnCall(calls)?.args };
};
const onceDefault = await onceSpawn({ once: true });
check("once with no deadline sends an empty once, so the manager applies its default", JSON.stringify(onceDefault.sent?.once) === "{}", onceDefault.sent);
const onceTimed = await onceSpawn({ once: true, deadline: "30m" });
check("a deadline duration reaches the manager as milliseconds", (onceTimed.sent?.once as { deadlineMs?: number } | undefined)?.deadlineMs === 1_800_000, onceTimed.sent);
const onceOpen = await onceSpawn({ once: true, deadline: "-1" });
check("-1 reaches the manager as no deadline", (onceOpen.sent?.once as { deadlineMs?: number } | undefined)?.deadlineMs === -1, onceOpen.sent);
const orphan = await onceSpawn({ deadline: "30m" });
check("a deadline without once is refused and nothing is sent", orphan.reply.isError === true && /only to a once spawn/.test(orphan.reply.text) && orphan.sent === undefined, orphan);
const malformed = await Promise.all(["0s", "abc", "-2", "99999999999999999999d"].map((deadline) => onceSpawn({ once: true, deadline })));
check("a deadline that is not a positive duration or -1 is refused and nothing is sent", malformed.every((m) => m.reply.isError === true && m.sent === undefined), malformed.map((m) => m.reply.text));
const taskAgent = new MeshAgent(cfg);
(taskAgent as unknown as InvokeEp).ep = {
  ...fixtureChannelAccess(taskAgent.config),
  invokeService: (endpoint) => Promise.resolve({ reply: { ok: true, data: { name: "helper", mode: "pty", once: { goalId: "task-goal", deadlineAt: Date.UTC(2030, 0, 1) } } }, responder: { endpoint, instanceId: "i", epoch: 0 } }),
  principal: { owner: "local", actor: "caller" },
};
Object.assign(taskAgent, { _connected: true, _transportConnected: true });
const taskReply = await spawnTool!.run(taskAgent, cfg, { name: "helper", prompt: "Do one thing.", once: true });
check("a once spawn's result names its task goal, its deadline and how to read the outcome",
  /Its task is goal "task-goal", with a deadline of 2030-01-01T00:00:00.000Z/.test(taskReply.text) && /command="goal-result", args=\{"goalId":"task-goal"\}/.test(taskReply.text), taskReply.text);

const pinToolAgent = new MeshAgent(cfg);
const callsPinTool = record(pinToolAgent);
await spawnTool?.run(pinToolAgent, cfg, { name: "tool-pin", instance: INSTANCE });
check("cotal_spawn tool forwards the manager instance pin", spawnCall(callsPinTool)?.opts?.instanceId === INSTANCE, spawnCall(callsPinTool)?.opts);

const runtimeAgent = new MeshAgent(cfg);
const callsRuntime = record(runtimeAgent);
await spawnTool?.run(runtimeAgent, cfg, { name: "tool-runtime", runtime: "tmux" });
check("cotal_spawn tool forwards the seat runtime", spawnCall(callsRuntime)?.args?.runtime === "tmux", spawnCall(callsRuntime)?.args);
check("name-only runtime stays absent", !("runtime" in (recPlain?.args ?? {})));
const blankRuntime = spawnTool?.schema.shape.runtime as { safeParse: (value: unknown) => { success: boolean } } | undefined;
check("cotal_spawn schema refuses a blank runtime", blankRuntime?.safeParse("  ").success === false, blankRuntime?.safeParse("  "));

const malformedAgent = new MeshAgent(cfg);
const callsMalformed = record(malformedAgent);
const malformedReply = await spawnTool?.run(malformedAgent, cfg, { name: "bad-pin", instance: "not.a.lifecycle.token" });
check(
  "a malformed instance is refused before invoke",
  malformedReply?.isError === true && /instance .* is not a valid lifecycle token/.test(malformedReply.text) && callsMalformed.length === 0,
  { reply: malformedReply, calls: callsMalformed },
);

// User mode now borrows instance-bound control authority instead of using invokeService.
// Record the command boundary here: these cells grade the real spawn/inspect composition only.
// They do not pretend a recording endpoint exercises the user credential exchange or broker.
const u = new MeshAgent({ ...cfg, userAuth: { bearerCmd: ["not-executed"], sentinelCreds: "sentinel", owner: "u_x", actor: "cli" } } as AgentConfig);
const callsUser: Omit<Recorded, "endpoint">[] = [];
(u as unknown as { managerInvoke: (command: string, args?: Record<string, unknown>, opts?: Recorded["opts"]) => Promise<unknown> }).managerInvoke = async (command, args, opts) => {
  callsUser.push({ command, args, opts });
  return { ok: true, data: command === "inspect" ? { name: args?.name, model: "sonnet" } : { name: args?.name, mode: "pty" } };
};
Object.assign(u, { _connected: true, _transportConnected: true });
const recUserReply = await u.spawn("rev", "reviewer", { agent: "opencode", model: "sonnet" });
const recUser = callsUser.find((call) => call.command === "spawn");
check("user mode: spawn forwards harness and model at the command boundary",
  recUser?.args?.agent === "opencode" && recUser?.args?.model === "sonnet", recUser);
check("user mode: request carries the readiness window too", recUser?.opts?.deadlineMs === SPAWN_TIMEOUT_MS, recUser?.opts?.deadlineMs);
check("user mode: recorded model rides the spawn result", callsUser.some((call) => call.command === "inspect" && call.args?.name === "rev") && recUserReply.ok === true && (recUserReply.data as { model?: string } | undefined)?.model === "sonnet", recUserReply);

const authority = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
const explicit = "bbbbbbbbbbbbbbbbbbbbbbbbbb";
const disagreeing = new MeshAgent({ ...cfg, managerInstanceId: authority, userAuth: { bearerCmd: ["not-executed"], sentinelCreds: "sentinel", owner: "u_x", actor: "cli" } } as AgentConfig);
const callsDisagreeing: Omit<Recorded, "endpoint">[] = [];
(disagreeing as unknown as { managerInvoke: (command: string, args?: Record<string, unknown>, opts?: Recorded["opts"]) => Promise<unknown> }).managerInvoke = async (command, args, opts) => {
  callsDisagreeing.push({ command, args, opts });
  return { ok: true, data: { name: args?.name, mode: "pty" } };
};
Object.assign(disagreeing, { _connected: true, _transportConnected: true });
const disagreementReply = await disagreeing.spawn("rev", undefined, { instance: explicit });
check(
  "user mode: an explicit instance that differs from credential authority is refused before invoke",
  disagreementReply.ok === false && /differs from this credential's instance authority/.test(disagreementReply.error ?? "") &&
    disagreementReply.error?.includes(`launching Manager (${authority})`) === true && /Cotal Cloud.*CLI on the target computer/.test(disagreementReply.error) && callsDisagreeing.length === 0,
  { reply: disagreementReply, calls: callsDisagreeing },
);

const otherCatalog = await disagreeing.listPersonas(explicit);
check("a refused catalog pin identifies the launching Manager without invoking it",
  !otherCatalog.ok && otherCatalog.error?.includes(`launching Manager (${authority})`) === true && callsDisagreeing.length === 0, otherCatalog);

// A personal connection gets its Manager id from a participation lease, so no Manager launched it.
const participantUid = "llllllllllllllllllllllllll";
const participant = new MeshAgent({ ...cfg, turnRelay: false, lifecycleUid: participantUid, userAuth: { bearerCmd: ["not-executed"], sentinelCreds: "sentinel", owner: "u_x", actor: "cli" } } as AgentConfig);
(participant as unknown as { ep: unknown }).ep = {
  ...fixtureChannelAccess(participant.config), card: { name: cfg.name }, principal: { owner: "u_x", actor: "cli" },
};
participant.authorizeNativeTurnParticipation({ owner: "u_x", actor: "cli", lifecycleUid: participantUid, name: cfg.name, managerInstanceId: authority, expiresAt: Date.now() + 60_000 });
const callsParticipant: Omit<Recorded, "endpoint">[] = [];
(participant as unknown as { managerInvoke: (command: string, args?: Record<string, unknown>, opts?: Recorded["opts"]) => Promise<unknown> }).managerInvoke = async (command, args, opts) => {
  callsParticipant.push({ command, args, opts });
  return { ok: true, data: { name: args?.name, mode: "pty" } };
};
Object.assign(participant, { _connected: true, _transportConnected: true });
const participantSpawn = await participant.spawn("rev", undefined, { instance: explicit });
console.log(`participant spawn refusal: ${participantSpawn.error}`);
check(
  "a participant's refused spawn pin names its Manager without calling it the launcher",
  participantSpawn.ok === false && /differs from this credential's instance authority/.test(participantSpawn.error ?? "") &&
    participantSpawn.error?.includes(authority) === true && !/launching Manager/.test(participantSpawn.error) && callsParticipant.length === 0,
  JSON.stringify({ reply: participantSpawn, calls: callsParticipant }),
);
const participantCatalog = await participant.listPersonas(explicit);
console.log(`participant catalog refusal: ${participantCatalog.error}`);
check(
  "a participant's refused catalog pin names its Manager without calling it the launcher",
  !participantCatalog.ok && /differs from this credential's instance authority/.test(participantCatalog.error ?? "") &&
    participantCatalog.error?.includes(authority) === true && !/launching Manager/.test(participantCatalog.error) && callsParticipant.length === 0,
  JSON.stringify({ reply: participantCatalog, calls: callsParticipant }),
);

// #972: a requested pin that inspect does not record is a refusal, not a successful default-model seat.
const dropped = new MeshAgent(cfg);
record(dropped);
const droppedReply = await dropped.spawn("rev", "reviewer", { model: "grok-4.6" });
check(
  "a requested model the manager did not record is refused",
  droppedReply.ok === false && /requested model "grok-4.6"/.test(droppedReply.error ?? "") && /no model pin/.test(droppedReply.error ?? ""),
  droppedReply,
);

const mismatched = new MeshAgent(cfg);
record(mismatched, "claude-opus-4.6");
const mismatchedReply = await mismatched.spawn("rev", "reviewer", { model: "grok-4.6" });
check(
  "a requested model that inspect records as a different pin is refused",
  mismatchedReply.ok === false && /requested model "grok-4.6"/.test(mismatchedReply.error ?? "") && /claude-opus-4.6/.test(mismatchedReply.error ?? ""),
  mismatchedReply,
);

const empty = await a.spawn("rev", "reviewer", { model: "   " });
check("an empty model string is refused before invoke", empty.ok === false && /model: must not be empty/.test(empty.error ?? ""), empty);

const named = new MeshAgent(cfg);
record(named, "grok-4.6");
const toolReply = await spawnTool?.run(named, cfg, { name: "rev", model: "grok-4.6" });
check(
  "cotal_spawn tool names the recorded model on success",
  toolReply?.isError !== true && /recorded model "grok-4.6"/.test(toolReply?.text ?? ""),
  toolReply,
);

// A launch that stands with only its pin read failed. Static mode, so the real managerInvoke turns
// each thrown failure into the reply the audit reads, and the answering manager rides the reply.
const MANAGER = "mmmmmmmmmmmmmmmmmmmmmmmmmm";
const PIN = "grok-4.6";
const launched = { ok: true, data: { name: "rev", id: "u_x.rev", agent: "claude", mode: "orca", lifecycleUid: "llllllllllllllllllllllllll" } };
type Structured = {
  status?: string; name?: string; id?: string; manager?: string; runtime?: string; joined?: boolean; next?: string; message?: string;
  model?: { requested?: string; audited?: boolean; reported?: boolean; error?: string };
};
type Result = { text: string; isError?: boolean; structured?: Structured };

/** `spawn` answers `spawned` from MANAGER; `inspect` throws `failure`. */
function auditFails(agent: MeshAgent, failure: unknown, spawned: Record<string, unknown> = launched): MeshAgent {
  (agent as unknown as InvokeEp).ep = {
    ...fixtureChannelAccess(agent.config),
    invokeService: (endpoint, command) => command === "inspect"
      ? Promise.reject(failure)
      : Promise.resolve({ reply: spawned, responder: { endpoint, instanceId: MANAGER, epoch: 0 } }),
    principal: { owner: "local", actor: "caller" },
  };
  (agent as unknown as { invokeEndpointRaw: typeof agent.ep.invokeService }).invokeEndpointRaw = agent.ep.invokeService.bind(agent.ep);
  Object.assign(agent, { _connected: true, _transportConnected: true });
  return agent;
}
const spawnWith = async (failure: unknown, spawned?: Record<string, unknown>) =>
  await spawnTool!.run(auditFails(new MeshAgent(cfg), failure, spawned), cfg, { name: "rev", model: PIN }) as Result;
const silence = new EpEnvelopeError("deadline-exceeded", "no reply to manager.inspect within the 10000ms budget (SPEC 13.5)", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "inspect" }]);

// The hosted failure: the pin read's own connection timed out, and the transport said only "timeout".
const timedOut = await auditFails(new MeshAgent(cfg), new Error("timeout")).spawn("rev", "reviewer", { model: PIN });
const timedOutData = timedOut.data as { model?: string; pinAudit?: { requested?: string; error?: string; unreported?: true } } | undefined;
check(
  "a launch whose pin read timed out stands, with the failed audit beside it and no pin in its place",
  timedOut.ok === true && timedOutData?.pinAudit?.requested === PIN && timedOutData.pinAudit.error === "timeout" && timedOutData.pinAudit.unreported === undefined && timedOutData.model === undefined,
  timedOut,
);

const partial = await spawnWith(new Error("timeout"));
check(
  "cotal_spawn reports it as a partial outcome naming the seat, its id, manager, harness and runtime",
  partial.isError !== true && !/Couldn't spawn/.test(partial.text) && /it joined the mesh/.test(partial.text) && partial.text.includes("(id u_x.rev, manager " + MANAGER + ", harness claude, runtime orca)")
    && partial.text.includes(`model pin "${PIN}" could not be audited (timeout)`)
    && partial.text.endsWith("It is running, so spawning it again would start a second agent. To check which model it runs, inspect it with cotal_invoke on the manager endpoint."),
  partial,
);
const st = partial.structured;
check(
  "the partial's structured payload carries the same facts and the whole message",
  st?.status === "partial" && st.name === "rev" && st.id === "u_x.rev" && st.manager === MANAGER && st.runtime === "orca" && st.joined === true
    && st.model?.requested === PIN && st.model.audited === false && st.model.reported === true && st.model.error === "timeout"
    && (st as any).next === undefined && st.message === partial.text,
  st,
);

const silent = await spawnWith(silence);
check(
  "a manager that did not answer the pin read within its budget leaves the pin unaudited",
  silent.isError !== true && /could not be audited \(no reply to manager\.inspect within the 10000ms budget/.test(silent.text) && silent.structured?.model?.reported === true,
  silent,
);

const unserved = await spawnWith(new EpEnvelopeError("not-found", `command "inspect" is not in manager's visible surface; describe lists spawn`));
check(
  "a manager with no inspect for this caller did not report the pin, and the result says so",
  unserved.isError !== true && unserved.text.includes(`model pin "${PIN}" was not reported by this manager (not-found: command "inspect"`) && unserved.structured?.model?.reported === false,
  unserved,
);

const unanswered = await spawnWith(new EpEnvelopeError("unavailable", "no responder for manager.inspect (SPEC 13.5)", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "inspect" }], "not-executed"));
check(
  "a pin read no responder took is not reported by this manager either",
  unanswered.isError !== true && /was not reported by this manager/.test(unanswered.text) && unanswered.structured?.model?.reported === false,
  unanswered,
);

const denial = `permission-denied: the describe for manager was REFUSED BY THE BROKER, not unanswered: this caller's credential does not authorize publishing to "cotal.private.ep.inst.manager.${MANAGER}.describe.local.UDI3ASZOF3B5NBVJLT6WGN34JMDEOCMERF5ZLYGEJ4PQSN4V37E6V7QQ.d6s1ej9y6692wtfdndbe4yrg9a5x0uf.raw-denial" (the instance rail for ${MANAGER}: an instance-addressed call needs a credential minted with that instance, not a class-rail one).`;
const denied = await spawnWith(new Error(denial));
const safeDenial = "permission-denied: this caller may not read the helper's model pin";
check(
  "a broker denial says the caller may not read the model pin, without its principal or subject",
  denied.isError !== true && denied.text.includes(`model pin "${PIN}" could not be audited (${safeDenial})`)
    && !denied.text.includes("REFUSED BY THE BROKER") && !denied.text.includes("cotal.private")
    && denied.structured?.model?.error === safeDenial && denied.structured.message === denied.text
    && !JSON.stringify(denied.structured).includes("UDI3ASZOF3B5NBVJLT6WGN34JMDEOCMERF5ZLYGEJ4PQSN4V37E6V7QQ"),
  denied,
);

const accepted = { name: "rev", owner: "u_x", actor: "rev", uid: "uuuuuuuuuuuuuuuuuuuuuuuuuu", goalId: "g", fingerprint: "f", executor: { lifecycleUid: MANAGER, epoch: 0 } };
const booting = await spawnWith(new Error("timeout"), { id: "g", ok: false, error: { code: "uncertain", message: "rev did not join within its readiness window" }, data: accepted });
check(
  "a launch still booting with its pin unaudited is the same partial, marked as not joined",
  booting.isError !== true && /has not joined the mesh within its readiness window/.test(booting.text) && booting.text.includes(`(id rev, manager ${MANAGER})`)
    && booting.text.endsWith("An identical retry in this session while it is starting returns the same goal. To check on it, inspect it with cotal_invoke on the manager endpoint rather than spawning with different options.")
    && booting.structured?.joined === false && booting.structured.manager === MANAGER && !("runtime" in booting.structured),
  booting,
);

const refused = await spawnWith(new Error("timeout"), { id: "g", ok: false, error: { code: "failed-precondition", message: `no persona "rev"` } });
check(
  "a launch the manager refused keeps the refusal shape even when the pin read also fails",
  refused.isError === true && /^Couldn't spawn rev: no persona "rev"/.test(refused.text) && refused.structured === undefined,
  refused,
);
check("a spawn whose pin was audited carries no structured payload", toolReply?.isError !== true && (toolReply as Result | undefined)?.structured === undefined, toolReply);

// The Claude Code renderer: hosts that show structured content see the partial there.
const mcp = new McpServer({ name: "spawn-args", version: "0.0.0" });
registerCotalTools(mcp, auditFails(new MeshAgent(cfg), new Error("timeout")), cfg, "smoke");
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "spawn-args-client", version: "0.0.0" });
await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
const viaMcp = await client.callTool({ name: "cotal_spawn", arguments: { name: "rev", model: PIN } });
const mcpStructured = viaMcp.structuredContent as Structured | undefined;
const mcpText = viaMcp.content as Array<{ type: string; text: string }>;
check(
  "the MCP renderer sends the partial as structured content, with its JSON as text too",
  viaMcp.isError !== true && mcpStructured?.status === "partial" && mcpStructured.message === mcpText[0]?.text && mcpText[1]?.text === JSON.stringify(mcpStructured),
  viaMcp,
);
await client.close();

// Channels on the peer door. `join` rides to the manager and is bounded HERE by the caller's read
// ACL, before anything is sent; the caller's own ACL rides as `callerAcl`, which the manager uses
// only for a persona that names no channel. A helper spawned from a seat on #general used to start
// on no channel with no way to say otherwise, and its first cotal_send was refused.
const reader: AgentConfig = { ...cfg, subscribe: ["general"], allowSubscribe: ["general", "review"], allowPublish: ["general"] };
check("cotal_spawn schema exposes join", spawnTool !== undefined && "join" in spawnTool.schema.shape);
const joinAgent = new MeshAgent(reader);
const callsJoin = record(joinAgent);
await spawnTool?.run(joinAgent, reader, { name: "helper", join: ["review"] });
check("cotal_spawn tool forwards join", JSON.stringify(spawnCall(callsJoin)?.args?.join) === JSON.stringify(["review"]), spawnCall(callsJoin)?.args);
check(
  "the spawn carries the caller's own ACL as callerAcl",
  JSON.stringify(spawnCall(callsJoin)?.args?.callerAcl) === JSON.stringify({ allowSubscribe: ["general", "review"], allowPublish: ["general"] }),
  spawnCall(callsJoin)?.args?.callerAcl,
);
check("an agent without a file permission does not report its capabilities", !("callerCapabilities" in (spawnCall(callsJoin)?.args ?? {})), spawnCall(callsJoin)?.args);
{
  const agent = new MeshAgent({ ...reader, allowPublish: ["general", "review"] });
  const calls = record(agent);
  const rights = { revision: 1, scope: ["spawn"], allowSubscribe: ["general", "temporary"], allowPublish: ["general"], ownAsks: [] };
  Object.assign(agent, { [Symbol.for("cotal.session-capabilities")]: { rights } });
  await agent.spawn("narrowed");
  check("hosted spawn leaves out cut channels and never hands on temporary additions",
    JSON.stringify(spawnCall(calls)?.args?.callerAcl) === JSON.stringify({ allowSubscribe: ["general"], allowPublish: ["general"] }), calls);
  Object.assign(agent, { [Symbol.for("cotal.session-capabilities")]: { rights: "unavailable" } });
  await agent.spawn("unavailable");
  check("an unavailable live view leaves the launch report for the host to check",
    JSON.stringify(calls.at(-1)?.args?.callerAcl) === JSON.stringify({ allowSubscribe: ["general", "review"], allowPublish: ["general", "review"] }), calls);
}
{
  const opener: AgentConfig = { ...reader, capabilities: ["spawn", "artifacts-read"] };
  const agent = new MeshAgent(opener), calls = record(agent);
  await agent.spawn("helper");
  check("an agent with one reports its capabilities", JSON.stringify(spawnCall(calls)?.args?.callerCapabilities) === JSON.stringify(["spawn", "artifacts-read"]), spawnCall(calls)?.args);
  /** A spawn by `who` whose requests with the argument `key` meet `refuse`. */
  const refusing = async (key: string, refuse: (args: Record<string, unknown>) => Promise<unknown>, who = opener) => {
    const asking = new MeshAgent(who), sent = record(asking);
    meeting(asking, key, refuse);
    const reply = await asking.spawn("helper");
    const args = sent.filter((c) => c.command === "spawn").map((c) => c.args ?? {});
    return { ok: reply.ok, spawns: args.map((a) => "callerCapabilities" in a), args, error: reply.error, notice: reply.fileNotice, told: async () => (await spawnTool!.run(asking, who, { name: "helper" })).text };
  };
  /** Let the spawns of `asking` that carry the argument `key` meet `refuse`. */
  const meeting = (asking: MeshAgent, key: string, refuse: (args: Record<string, unknown>) => Promise<unknown>) => {
    const raw = asking as unknown as { invokeEndpointRaw: MeshAgent["invokeEndpoint"] }, answer = raw.invokeEndpointRaw;
    raw.invokeEndpointRaw = (endpoint, command, args, opts) => {
      const answered = answer(endpoint, command, args, opts);
      return command === "spawn" && args !== undefined && key in args ? answered.then(async (reply) => await refuse(args) ?? reply) as typeof answered : answered;
    };
    return asking;
  };
  /** Core's own check of the args against the contract of a manager that does not know `key`. It throws before it
   *  touches the connection, which is why there is none here. */
  const unknownTo = (key: string) => (args: Record<string, unknown>) => epCast(undefined as never, "s", { mode: "one" }, {
    endpoint: "manager", command: "spawn", caller: { owner: "local", actor: "caller", uid: "a".repeat(26) }, args,
    contract: { input: compileContract({ root: { type: "object", properties: Object.fromEntries(Object.keys(args).filter((k) => k !== key).map((k) => [k, {}])), additionalProperties: false } }), output: compileContract({ root: VOID_SCHEMA }) },
  });
  const words = { code: "bad-request" as const, message: "callerCapabilities is not declared", details: [{ kind: EP_UNDECLARED_ARG, property: "callerCapabilities" }] };
  const thrown = (outcome: "not-executed" | "unknown") => () => Promise.reject(new EpEnvelopeError(words.code, words.message, words.details, outcome));
  const returned = () => Promise.resolve({ reply: { ok: false, error: { ...words, outcome: "not-executed" } }, responder: { endpoint: "manager", instanceId: "i", epoch: 0 } });
  const older = await refusing("callerCapabilities", unknownTo("callerCapabilities"));
  check("a manager of an earlier release, whose contract does not know the report, is asked once more without it", older.ok && JSON.stringify(older.spawns) === "[true,false]", JSON.stringify(older));
  const denied = (outcome: "not-executed" | "unknown") => () => Promise.resolve({ reply: { ok: false, error: { code: "permission-denied", message: "agent \"helper\" would exceed its spawner's grant - delegation only narrows: scope [artifacts-read] beyond [spawn]", outcome } }, responder: { endpoint: "manager", instanceId: "i", epoch: 0 } });
  const withdrawn = await refusing("callerCapabilities", denied("not-executed"));
  check("an agent whose file permission was withdrawn after its launch still starts the helper, without the report", withdrawn.ok && JSON.stringify(withdrawn.spawns) === "[true,false]", JSON.stringify(withdrawn));
  const { callerCapabilities: _report, ...firstAsk } = withdrawn.args[0]!;
  check("and the second request is the first one without the report, with nothing added", JSON.stringify(withdrawn.args[1]) === JSON.stringify(firstAsk) && Object.keys(firstAsk).length > 0, withdrawn.args);
  // A host that compares the report with what the spawner holds now, as the shipped one does.
  const sender: AgentConfig = { ...reader, capabilities: ["spawn", "artifacts"] };
  const hostWhere = (...held: string[]) => async (args: Record<string, unknown>) =>
    ["artifacts", "artifacts-read"].some((c) => (args.callerCapabilities as string[]).includes(c) && !held.includes(c)) ? denied("not-executed")() : undefined;
  const reports = (r: Awaited<ReturnType<typeof refusing>>) => JSON.stringify([r.ok, r.args.map((a) => a.callerCapabilities ?? null)]);
  const still = await refusing("callerCapabilities", hostWhere("artifacts"), sender);
  check("control: an agent that still may send files is asked about once", reports(still) === JSON.stringify([true, [["spawn", "artifacts"]]]), reports(still));
  const narrowed = await refusing("callerCapabilities", hostWhere("artifacts-read"), sender);
  check("an agent that may only open files since its launch hands on just that", reports(narrowed) === JSON.stringify([true, [["spawn", "artifacts"], ["artifacts-read"]]]), reports(narrowed));
  const lost = await refusing("callerCapabilities", hostWhere(), sender);
  check("one that lost both starts its helper without files", reports(lost) === JSON.stringify([true, [["spawn", "artifacts"], ["artifacts-read"], null]]), reports(lost));
  check("the spawner is told what its helper did not get and why, and nothing when it got everything",
    still.notice === undefined && /^Your permission to send files was not handed on: the mesh refused it \(.*exceed its spawner's grant.*\)\. .*it can only open files\.$/.test(narrowed.notice ?? "") &&
    /^Your file permission was not handed on: the mesh refused it \(/.test(lost.notice ?? "") && /older Cotal/.test(older.notice ?? ""), { still: still.notice, narrowed: narrowed.notice, lost: lost.notice, older: older.notice });
  const told = { still: await still.told(), narrowed: await narrowed.told() };
  check("and cotal_spawn's answer carries it", !told.still.includes("handed on") && told.narrowed.includes(narrowed.notice ?? "missing"), told);
  // The same narrowed agent, where the pin of its helper cannot be read or the helper is still starting.
  const narrower = (spawned?: Record<string, unknown>) => meeting(auditFails(new MeshAgent(sender), new Error("timeout"), spawned), "callerCapabilities", hostWhere("artifacts-read"));
  const stillStarting = { id: "g", ok: false, error: { code: "uncertain", message: "rev did not join within its readiness window" }, data: accepted };
  const sayings = await Promise.all([[undefined, PIN], [stillStarting, PIN], [stillStarting, undefined]].map(async ([spawned, model]) => await spawnTool!.run(narrower(spawned as Record<string, unknown> | undefined), sender, { name: "rev", ...(model ? { model } : {}) }) as Result));
  check("so do the answers for a helper whose pin was not read and for one that is still starting, in the text and in the structured message",
    JSON.stringify(sayings.map((s) => s.structured?.status)) === JSON.stringify(["partial", "partial", "starting"]) && sayings.every((s) => s.text.endsWith(narrowed.notice ?? "missing") && s.structured?.message === s.text), sayings);
  // And where the outcome of the narrowed spawn stays open: accepted without a result in time, or never answered.
  const open = narrower({ ...stillStarting, error: { code: "deadline-exceeded", message: "no result in time", outcome: "unknown" } });
  const ending = (error: EpEnvelopeError) => {
    const unanswered = new MeshAgent(sender);
    record(unanswered);
    return meeting(unanswered, "callerCapabilities", async (args) => await hostWhere("artifacts-read")(args) ?? Promise.reject(error));
  };
  const silent = ending(new EpEnvelopeError("deadline-exceeded", "no reply", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "spawn", requestId: "r1" }], "unknown"));
  for (const [what, asking] of [["a helper that was accepted and gave no result in time", open], ["a spawn that nobody answered", silent]] as const) {
    const answer = await spawnTool!.run(asking, sender, { name: "rev" }) as Result;
    check(`so does the answer for ${what}`, answer.structured?.status === "unknown" && answer.text.endsWith(narrowed.notice ?? "missing") && answer.structured.message === answer.text, answer);
  }
  const cut = await spawnTool!.run(ending(new EpEnvelopeError("unavailable", "the connection closed", undefined, "unknown")), sender, { name: "rev" }) as Result;
  check("so does the answer for a spawn whose outcome is unknown and that names no goal", cut.isError === true && /the connection closed/.test(cut.text) && cut.text.endsWith(narrowed.notice ?? "missing"), cut);
  // The helper that was not started carries no notice, whichever request was refused for another reason.
  const failing = (at: number) => { let asked = 0; return async (args: Record<string, unknown>) => ++asked === at ? { reply: { ok: false, error: { code: "unavailable", message: "no seat is free", outcome: "not-executed" } }, responder: { endpoint: "manager", instanceId: "i", epoch: 0 } } : "callerCapabilities" in args ? denied("not-executed")() : undefined; };
  const unstarted = [await refusing("name", failing(2), sender), await refusing("name", failing(3), sender)];
  check("a spawn that failed after the file permission was refused carries no notice", unstarted.every((r) => !r.ok && r.error === "no seat is free" && r.notice === undefined) && JSON.stringify(unstarted.map((r) => r.spawns.length)) === "[2,3]", unstarted);
  const others = { roleOfThatName: await refusing("callerCapabilities", () => Promise.resolve({ reply: { ok: false, error: { code: "permission-denied", message: "agent \"helper\" would exceed its spawner's grant - delegation only narrows: scope [role:artifacts] beyond [spawn, artifacts]", outcome: "not-executed" } }, responder: { endpoint: "manager", instanceId: "i", epoch: 0 } }), sender), notAboutFiles: await refusing("callerCapabilities", () => Promise.resolve({ reply: { ok: false, error: { code: "permission-denied", message: "the bearer expired", outcome: "not-executed" } }, responder: { endpoint: "manager", instanceId: "i", epoch: 0 } })), maybeStarted: await refusing("callerCapabilities", denied("unknown")), anotherArg: await refusing("name", unknownTo("name")), returned: await refusing("callerCapabilities", returned), thrown: await refusing("callerCapabilities", thrown("not-executed")), unknown: await refusing("callerCapabilities", thrown("unknown")) };
  check("a refusal that does not name the file permission or after which the helper may run, another refused argument, and the same words returned by the manager or raised after the send, are not asked again",
    Object.values(others).every((r) => !r.ok && r.spawns.length === 1), JSON.stringify(others));
}
const direct = new MeshAgent(reader);
const callsDirect = record(direct);
await direct.spawn("helper", undefined, { join: ["general"] });
check("MeshAgent.spawn forwards join", JSON.stringify(spawnCall(callsDirect)?.args?.join) === JSON.stringify(["general"]), spawnCall(callsDirect)?.args);
check("name-only join stays absent", spawnCall(callsA)?.args?.join === undefined, spawnCall(callsA)?.args);
const outside = new MeshAgent(reader);
const callsOutside = record(outside);
const outsideReply = await outside.spawn("helper", undefined, { join: ["ops"] });
check(
  "a join outside the caller's read ACL is refused before invoke",
  outsideReply.ok === false && /join: #ops: it's outside your read ACL/.test(outsideReply.error ?? "") && callsOutside.length === 0,
  outsideReply,
);
const wild = new MeshAgent(reader);
const callsWild = record(wild);
const wildReply = await wild.spawn("helper", undefined, { join: ["team.>"] });
check("a wildcard join is refused before invoke", wildReply.ok === false && /concrete channel/.test(wildReply.error ?? "") && callsWild.length === 0, wildReply);

// The inline persona rides whole to the manager, which validates and bounds it as it does a file.
// The tool's schema is closed, so a field the record has no slot for (`config`, `owner`) is refused
// before anything is sent, and the persona body cannot be empty.
const personaShape = spawnTool?.schema.shape.persona as { safeParse: (value: unknown) => { success: boolean } } | undefined;
check("cotal_spawn schema exposes the inline persona", personaShape !== undefined);
check("the inline persona schema takes the documented record", personaShape?.safeParse({ prompt: "You review diffs.", role: "reviewer", allowPublish: [], capabilities: ["spawn"], save: true }).success === true);
check("the inline persona schema takes endpoints and refuses an entry key it has no slot for",
  personaShape?.safeParse({ prompt: "x", endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] }).success === true
    && personaShape?.safeParse({ prompt: "x", endpoints: [{ endpoint: "com.example.orders", commands: ["list"], target: "self" }] }).success === false
    && personaShape?.safeParse({ prompt: "x", endpoints: [{ endpoint: "com.example.orders", commands: [] }] }).success === false);
check("the inline persona schema refuses a field it has no slot for", personaShape?.safeParse({ prompt: "x", config: "/etc/passwd" }).success === false && personaShape?.safeParse({ prompt: "x", owner: "u_x.someone" }).success === false);
check("the inline persona schema refuses an empty body", personaShape?.safeParse({ prompt: "" }).success === false);
const inline = { prompt: "You review diffs.", role: "reviewer", subscribe: ["general"], allowPublish: [], capabilities: ["spawn"], endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] };
const inlineAgent = new MeshAgent(reader);
const callsInline = record(inlineAgent);
await spawnTool?.run(inlineAgent, reader, { name: "helper", persona: inline, prompt: "Review the diff." });
const recInline = spawnCall(callsInline);
check("cotal_spawn tool forwards the inline persona whole, beside its first-turn prompt",
  JSON.stringify(recInline?.args?.persona) === JSON.stringify(inline) && recInline?.args?.prompt === "Review the diff." && recInline?.args?.name === "helper", recInline?.args);
check("name-only persona stays absent", spawnCall(callsPlain)?.args?.persona === undefined, spawnCall(callsPlain)?.args);
const inlinePin = new MeshAgent(cfg);
const callsInlinePin = record(inlinePin);
const inlinePinReply = await inlinePin.spawn("helper", undefined, { persona: { prompt: "x", model: "grok-4.6" } });
check("an inline persona's model the manager did not record is refused like an override",
  inlinePinReply.ok === false && /requested model "grok-4.6"/.test(inlinePinReply.error ?? "") && callsInlinePin.some((c) => c.command === "inspect"), inlinePinReply);
check("the inline model is not sent again as a top-level override", !("model" in (spawnCall(callsInlinePin)?.args ?? {})), spawnCall(callsInlinePin)?.args);
// The record is forwarded as written, so the audit compares the manager's pin with the model as sent.
const paddedPin = new MeshAgent(cfg);
record(paddedPin, " grok-4.6 ");
const paddedReply = await paddedPin.spawn("helper", undefined, { persona: { prompt: "x", model: " grok-4.6 " } });
check("an inline model the manager recorded as sent is not reported as a dropped pin",
  paddedReply.ok === true && (paddedReply.data as { model?: string } | undefined)?.model === " grok-4.6 ", paddedReply);
const inlineLanded = new MeshAgent(cfg);
record(inlineLanded, "grok-4.6");
const landedReply = await inlineLanded.spawn("helper", undefined, { persona: { prompt: "x", model: "grok-4.6" } });
check("an inline model the manager recorded rides the spawn result", landedReply.ok === true && (landedReply.data as { model?: string } | undefined)?.model === "grok-4.6", landedReply);
const overrideAgent = new MeshAgent(cfg);
const callsOverride = record(overrideAgent, "sonnet");
const overrideReply = await overrideAgent.spawn("helper", undefined, { model: "sonnet", persona: { prompt: "x", model: "grok-4.6" } });
check("a top-level model wins over the inline one: both are sent, and the audit reads the top-level pin",
  overrideReply.ok === true && spawnCall(callsOverride)?.args?.model === "sonnet" && (spawnCall(callsOverride)?.args?.persona as { model?: string } | undefined)?.model === "grok-4.6", overrideReply);

// cotal_persona carries `capabilities` to the manager, which bounds them against the definer.
const personaTool = cotalToolSpecs(cfg).find((s) => s.name === "cotal_persona") as
  | { schema: { shape: Record<string, unknown> }; run: (agent: MeshAgent, config: AgentConfig, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }> }
  | undefined;
check("cotal_persona schema exposes capabilities", personaTool !== undefined && "capabilities" in personaTool.schema.shape);
const personaName = personaTool?.schema.shape.name as { safeParse: (name: string) => { success: boolean; error?: Error } } | undefined;
const invalidPersonaName = personaName?.safeParse("-reviewer");
check("cotal_persona refuses a leading hyphen and accepts a corrected name",
  invalidPersonaName?.success === false && invalidPersonaName.error?.message.includes("starting with a letter, digit or _") === true &&
  personaName?.safeParse("reviewer").success === true, invalidPersonaName);
const definer = new MeshAgent(cfg);
const callsDefine = record(definer);
await personaTool?.run(definer, cfg, { name: "probe", prompt: "You probe.", capabilities: ["spawn"] });
const recDefine = callsDefine.find((c) => c.command === "define-persona");
check("cotal_persona forwards capabilities for the manager to bound", JSON.stringify(recDefine?.args?.capabilities) === JSON.stringify(["spawn"]), recDefine?.args);
const callsDefineEp = record(definer);
await personaTool?.run(definer, cfg, { name: "probe", prompt: "You probe.", endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] });
const recDefineEp = callsDefineEp.find((c) => c.command === "define-persona");
check("and endpoints the same way", JSON.stringify(recDefineEp?.args?.endpoints) === JSON.stringify([{ endpoint: "com.example.orders", commands: ["list"] }]), recDefineEp?.args);

{
  const tags = ["code", "area:billing"];
  const definition = { name: "probe", prompt: "You probe." };
  const define = cotalToolSpecs(cfg).find(spec => spec.name === "cotal_persona");
  const spawn = cotalToolSpecs(reader).find(spec => spec.name === "cotal_spawn");
  if (!define || !spawn) throw new Error("fixture: persona definition and spawn tools must be available");
  const sent = record(definer);
  for (const args of [definition, { ...definition, tags }, { ...definition, tags: [] }])
    await define.run(definer, cfg, parseToolArgs(define, args));
  const calls = sent.filter(call => call.command === "define-persona");
  check("cotal_persona sends the author's tags, preserves an empty list and keeps omission", calls.length === 3 &&
    !Object.hasOwn(calls[0]?.args ?? {}, "tags") && JSON.stringify(calls[1]?.args?.tags) === JSON.stringify(tags) &&
    JSON.stringify(calls[2]?.args?.tags) === "[]", calls);

  const sentSpawns = record(inlineAgent);
  const inline = { prompt: definition.prompt };
  for (const persona of [inline, { ...inline, tags }, { ...inline, tags: [] }])
    await spawn.run(inlineAgent, reader, parseToolArgs(spawn, { name: "helper", persona }));
  const spawns = sentSpawns.filter(call => call.command === "spawn");
  check("cotal_spawn sends the author's tags, preserves an empty list and keeps omission", spawns.length === 3 &&
    JSON.stringify(spawns[0]?.args?.persona) === JSON.stringify({ prompt: definition.prompt }) &&
    JSON.stringify(spawns[1]?.args?.persona) === JSON.stringify({ prompt: definition.prompt, tags }) &&
    JSON.stringify(spawns[2]?.args?.persona) === JSON.stringify({ prompt: definition.prompt, tags: [] }), spawns);

  const readerAgent = new MeshAgent(cfg);
  const row = { name: "probe", tags };
  (readerAgent as unknown as InvokeEp).ep = {
    ...fixtureChannelAccess(readerAgent.config),
    invokeService: (endpoint, command) => Promise.resolve({ reply: { ok: true, data: command === "show-persona" ? row : { personas: [row, { name: "other" }] } },
      responder: { endpoint, instanceId: "i", epoch: 0 } }),
    principal: { owner: "local", actor: "caller" },
  };
  (readerAgent as unknown as { invokeEndpointRaw: typeof readerAgent.ep.invokeService }).invokeEndpointRaw = readerAgent.ep.invokeService.bind(readerAgent.ep);
  Object.assign(readerAgent, { _connected: true, _transportConnected: true });
  const tool = cotalToolSpecs(cfg).find(spec => spec.name === "cotal_personas");
  const shown = await tool?.run(readerAgent, cfg, { name: row.name });
  const listed = await tool?.run(readerAgent, cfg, {});
  const origin = "tags, as its author wrote them: code, area:billing";
  check("cotal_personas prints the author as the origin on show and list", shown?.text.includes(origin) === true &&
    listed?.text.includes(`probe\n  ${origin}\nother`) === true, { shown, listed });
}

// #5490: the result of a started seat says where it is and the next move. It names only the join the
// caller passed: the reply carries no channel list, and a persona may list channels the caller
// cannot read. The run path is the tool's own, over a manager reply shaped as the manager sends it.
const startedWith = async (args: Record<string, unknown>, data: Record<string, unknown>) => {
  const agent = new MeshAgent(reader);
  (agent as unknown as InvokeEp).ep = {
    ...fixtureChannelAccess(agent.config),
    invokeService: (endpoint) => Promise.resolve({ reply: { ok: true, data }, responder: { endpoint, instanceId: "i", epoch: 0 } }),
    principal: { owner: "local", actor: "caller" },
  };
  Object.assign(agent, { _connected: true, _transportConnected: true });
  return spawnTool!.run(agent, reader, args);
};
const onChannel = await startedWith({ name: "helper", join: ["review"] }, { name: "helper", mode: "tmux" });
check(
  "a spawn with join names the channel, where the brief goes, when to mention it and to despawn it",
  onChannel.text === "Started helper on #review (tmux). Post the brief there, and mention it only when it must act. Despawn it when its job is done.",
  onChannel.text,
);
const noJoin = await startedWith({ name: "helper" }, { name: "helper", mode: "tmux" });
check(
  "a spawn without join says the seat has only its persona's channels and names join",
  noJoin.text === "Started helper (tmux) without join, so it starts only on the channels its persona lists, which may be none. Pass join to put it on the task's channel.",
  noJoin.text,
);
const renamed = await startedWith({ name: "helper", join: ["review"] }, { name: "helper_2", mode: "tmux" });
check("a renamed seat leads with the name it got and the name that was taken", renamed.text.startsWith('Started helper_2 ("helper" was taken) on #review (tmux).'), renamed.text);
const waiting = await startedWith({ name: "helper", join: ["review"] }, { name: "helper", mode: "tmux", waitingFor: "Claude's session picker" });
check(
  "a seat waiting for the operator says it has not joined the mesh yet",
  waiting.text === "Started helper (tmux), but it is waiting for the operator at Claude's session picker and joins the mesh after that. It starts on #review.",
  waiting.text,
);
const onceOn = await startedWith({ name: "helper", join: ["review"], prompt: "Do one thing.", once: true }, { name: "helper", mode: "tmux", once: { goalId: "g1" } });
check(
  "a once seat is not told to be despawned, since its manager stops it",
  onceOn.text.startsWith('Started helper on #review (tmux). Post the brief there, and mention it only when it must act. Its task is goal "g1"') && !onceOn.text.includes("Despawn it"),
  onceOn.text,
);

// The result names the harness the manager started, so the spawner can confirm it got the one it
// asked for, and learns which one the manager resolved when it asked for none.
const asked = await startedWith({ name: "helper", agent: "opencode", join: ["review"] }, { name: "helper", agent: "opencode", mode: "tmux" });
check(
  "a spawn that asks for a harness names the harness it started",
  asked.text === "Started helper on #review (harness opencode, tmux). Post the brief there, and mention it only when it must act. Despawn it when its job is done.",
  asked.text,
);
const resolved = await startedWith({ name: "helper", join: ["review"] }, { name: "helper", agent: "claude", mode: "tmux" });
check(
  "a spawn that names no harness shows the one the manager resolved",
  resolved.text === "Started helper on #review (harness claude, tmux). Post the brief there, and mention it only when it must act. Despawn it when its job is done.",
  resolved.text,
);
check(
  "a partial outcome names the harness in its text and its structured payload",
  partial.text.includes(`(id u_x.rev, manager ${MANAGER}, harness claude, runtime orca)`) && (partial.structured as { agent?: string } | undefined)?.agent === "claude",
  partial,
);

const EXPECTED_CHECKS = 110;
if (checks !== EXPECTED_CHECKS) {
  failures++;
  console.log(`SUITE INCOMPLETE: ${checks} of ${EXPECTED_CHECKS} checks`);
}
console.log(`\nSPAWN-ARGS SMOKE ${failures === 0 ? "OK ✅" : "FAILED ❌"} — ${checks} checks, ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
