/**
 * WHAT A PEER-SIDE MANAGER CALL TELLS AN AGENT WHEN IT FAILS.
 *
 * `MeshAgent.managerInvoke` renders every manager-endpoint failure into the one line the `cotal_*`
 * tools hand back to an agent. It used to decide "nobody answered" from the CATALOG CODE — anything
 * `deadline-exceeded` got *"no responder answered - a manager may be down, or this credential holds
 * no <cmd> capability and the broker denied the request"*, and everything else got its bare code.
 * The code is not evidence of silence, and keying on it was wrong in BOTH directions:
 *
 *   - The broker's no-responders 503 is raised as `unavailable`, WITH the marker (endpoint-verbs
 *     `epCall`). That is the case where the capability-denial explanation is most certain, and the
 *     code-keyed branch was the one case that withheld it.
 *   - An answered `ok:false` describe is ALSO `unavailable`, WITHOUT the marker, and deliberately so.
 *     A manager answered. Telling an agent nobody did invites the retry that duplicates a spawn.
 *
 * THE AMBIGUOUS CELL, AND ITS TWIN. `unavailable` is correct under both conditions above, so no
 * single cell here pins anything. Cells 1 and 3 are the same code with the marker present and
 * absent, and they must render OPPOSITELY; either alone would stay green under a renderer that
 * ignored the marker entirely.
 *
 * WHAT THIS DOES AND DOES NOT PROVE. The errors below are CONSTRUCTED, so this grades the rendering
 * and nothing about the wire. That core attaches the marker exactly where it observed silence and
 * withholds it where a responder answered is gated separately and live, in `smoke:ep-invoke`
 * (`endpoint-invoke.smoke.ts:127` the deadline IS marked, `:139` an answered ok:false is NOT — "the
 * code alone is not evidence of silence"). Neither suite is sufficient alone.
 *
 * No broker: the MeshAgent constructor builds an endpoint but never connects, so `ep` is swapped for
 * one that throws. Run: pnpm smoke:manager-invoke-verdict
 */
import { declaredChannelAccess, EpEnvelopeError, EP_UNANSWERED, EP_UNBOUND_RESPONDER, EP_UNDECLARED_ARG, managerCallerBinding, submitAndFollowGoal } from "@cotal-ai/core";
import { MeshAgent } from "../src/agent.js";
import { DOCS_VERSION } from "../src/docs.js";
import type { AgentConfig } from "../src/config.js";
import { cotalToolSpecs } from "../src/tool-specs.js";

let pass = 0, fail = 0;
/** A cell RECORDS its verdict; it never throws. A throwing cell takes every cell below it with it,
 *  which turns one defect into a suite that reports nothing about anything after it. The tick is the
 *  repo's, not a word of this file's own: `mutation-proof` counts those ticks to tell "failed at my
 *  assertion" from "died before reaching it", and a suite that invents its own glyph reports zero
 *  marks and gives up that protection without saying so. */
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  \u2713 ${name}`); }
  else { fail++; console.log(`  \u2717 FAIL: ${name}`, extra ?? ""); }
};

const cfg: AgentConfig = {
  space: "smoke", name: "caller", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};

const openChannelAccess = () => declaredChannelAccess([], [], "open");
const legacyChannelRoute = () => "legacy" as const;

/** Render one failure through the real `managerInvoke`. `purgeHistory` is the shortest public path
 *  to it: no target block, no goal follow, so nothing between the throw and the rendering. */
async function render(thrown: unknown): Promise<string> {
  const a = new MeshAgent(cfg);
  (a as unknown as { ep: { invokeService: () => Promise<never>; principal: { owner: string; actor: string } } }).ep = {
    invokeService: () => Promise.reject(thrown),
    principal: { owner: "local", actor: "caller" },
  };
  Object.assign(a, { _connected: true, _transportConnected: true });
  const r = await a.purgeHistory();
  return r.ok === false ? (r.error ?? "") : `UNEXPECTED ok:true`;
}

const SILENCE = /no responder answered/;
const unanswered = { kind: EP_UNANSWERED, endpoint: "manager", command: "purge" };

console.log("the verdict comes from the marker, not the code:");

// 1. The live change. Broker no-responders is `unavailable` and carries the marker; the old
//    code-keyed branch printed the bare code and dropped the one explanation that was certain.
const noResponders = await render(new EpEnvelopeError("unavailable", "no responder for manager.purge (SPEC 13.5)", [unanswered]));
check("no-responders 503 (`unavailable`, MARKED) says nobody answered", SILENCE.test(noResponders), noResponders);
check("...and names the capability as a cause, which is what the code-keyed branch withheld",
  /capability and the broker denied/.test(noResponders), noResponders);

// 2. Unchanged: a describe that drew no reply at all.
const deadline = await render(new EpEnvelopeError("deadline-exceeded", "no describe reply from manager within 10000ms", [unanswered]));
check("an UNANSWERED deadline still says nobody answered", SILENCE.test(deadline), deadline);

// 3. THE TWIN of cell 1 — same code, no marker, opposite verdict. A manager answered.
const answered = await render(new EpEnvelopeError("unavailable", "describe(manager) failed: trusted auth view failed"));
check("an ANSWERED ok:false describe (`unavailable`, UNMARKED) does NOT say nobody answered", !SILENCE.test(answered), answered);
check("...it prints the responder's own cause under its own code",
  answered === "unavailable: describe(manager) failed: trusted auth view failed", answered);

// 4. The split. A responder handled the request; the effect may have landed. Core's account is what
//    an agent must read here, and it must not be overwritten with a claim of silence.
const split = await render(new EpEnvelopeError("failed-precondition",
  "instance A won the class queue but this UNPINNED handle resolved against B - THIS SAYS NOTHING ABOUT WHETHER THE COMMAND RAN",
  [{ kind: EP_UNBOUND_RESPONDER, endpoint: "manager", command: "purge", answeredBy: "A", boundTo: "B", pinned: false }]));
check("a class-queue split does NOT say nobody answered", !SILENCE.test(split), split);
check("...and core's account survives intact", split.includes("SAYS NOTHING ABOUT WHETHER THE COMMAND RAN"), split);

// 5. A failure carrying no envelope carries no provenance either, so no verdict is stated for it.
const plain = await render(new Error("connection closed"));
check("a non-envelope failure states no verdict at all", !SILENCE.test(plain) && plain === "connection closed", plain);

// Constructed claims grade coordinate parsing only; broker signature checks and issuer policy
// are not exercised by this file. No bearer command or connection is started here.
const owner = `u_${"a".repeat(26)}`;
const uid = "c".repeat(26), instanceId = "a".repeat(26);
const managerConfig: AgentConfig = {
  ...cfg, lifecycleUid: uid, managerInstanceId: instanceId,
  userAuth: { owner, actor: "caller", sentinelCreds: "unused", bearerCmd: ["not-executed"] },
};
const claims = { sub: owner, aud: cfg.space, act: { owner, actor: "caller", lifecycleUid: uid, view: "manager-caller", managerInstanceId: instanceId } };
const token = (value: unknown) => `unused.${Buffer.from(JSON.stringify(value)).toString("base64url")}.unused`;
const expected = { space: cfg.space, owner, actor: "caller", lifecycleUid: uid, instanceId };
const binding = managerCallerBinding(token(claims), expected);
check("manager control binds the exact server-selected instance and caller", binding.instanceId === instanceId && binding.caller.owner === owner && binding.caller.actor === "caller" && binding.caller.uid === uid);
check("an unpinned client uses the issuer's concrete selection", managerCallerBinding(token(claims), { ...expected, instanceId: undefined }).instanceId === instanceId);
const wrongClaims = [
  { ...claims, aud: "other-space" },
  { ...claims, sub: `u_${"b".repeat(26)}` },
  { ...claims, act: { ...claims.act, view: "admin" } },
  { ...claims, act: { ...claims.act, owner: `u_${"b".repeat(26)}` } },
  { ...claims, act: { ...claims.act, actor: "other" } },
  { ...claims, act: { ...claims.act, lifecycleUid: "d".repeat(26) } },
  { ...claims, act: { ...claims.act, managerInstanceId: "b".repeat(26) } },
  { ...claims, act: { ...claims.act, managerInstanceId: undefined } },
  { ...claims, act: { ...claims.act, managerInstanceId: "*" } },
];
for (const [index, value] of wrongClaims.entries()) {
  let refused = false;
  try { managerCallerBinding(token(value), expected); } catch { refused = true; }
  check(`manager control refuses foreign or malformed coordinates ${index + 1}`, refused);
}
let malformedRefused = false;
try { managerCallerBinding("not-a-bearer", expected); } catch { malformedRefused = true; }
check("manager control refuses an unparseable bearer", malformedRefused);

// This constructed endpoint grades dispatch only, not renewal or broker delivery. It deliberately
// does not execute the submission: the bearer helper must not run before the follower owns it.
const spawning = new MeshAgent(managerConfig);
let followedOnMain = false;
const standing = {
  channelAccess: () => declaredChannelAccess([], [], "last-known"),
  channelRoutingMode: legacyChannelRoute,
  principal: { owner, actor: "caller" },
  followServiceGoal: async (endpoint: string, submit: unknown, deadlineMs: number) => {
    followedOnMain = endpoint === "manager" && typeof submit === "function" && deadlineMs >= 40_000;
    return { reply: { ok: true, data: { name: "followed" } } };
  },
};
(spawning as unknown as { ep: unknown }).ep = standing;
Object.assign(spawning, { _connected: true, _transportConnected: true });
const spawned = await spawning.spawn("reviewer");
check("user spawn delegates follow to its standing endpoint before executing the bearer helper",
  followedOnMain && spawned.ok && (spawned.data as { name?: string })?.name === "followed" &&
  (spawning as unknown as { ep: unknown }).ep === standing);

// Dispatch checks only. The native two-manager replay supplies the process-exit proof.
const selfCalls: Array<{ command: string; args: unknown; opts: { instanceId?: string; target?: unknown } }> = [];
function selfAgent(config: AgentConfig): MeshAgent {
  const agent = new MeshAgent(config);
  (agent as unknown as { ep: unknown }).ep = {
    channelAccess: () => declaredChannelAccess(config.allowSubscribe, config.allowPublish, config.creds ? "last-known" : "open"),
    channelRoutingMode: legacyChannelRoute,
    principal: { owner: "local", actor: "caller" },
    invokeService: async (_endpoint: string, command: string, args: unknown, opts: { instanceId?: string; target?: unknown }) => {
      selfCalls.push({ command, args, opts });
      return { reply: { ok: true, data: { stopped: true } } };
    },
  };
  Object.assign(agent, { _connected: true, _transportConnected: true });
  return agent;
}
const openSelf = selfAgent({ ...cfg, managerInstanceId: instanceId });
await openSelf.despawn(undefined, { graceful: false });
check("open managed self-stop pins the launching manager", selfCalls.at(-1)?.opts.instanceId === instanceId);
check("self-stop retains its self authorization mode", selfCalls.at(-1)?.command === "stop" && JSON.stringify(selfCalls.at(-1)?.opts.target) === '{"mode":"self"}');
check("self-stop preserves explicit hard-stop selection", JSON.stringify(selfCalls.at(-1)?.args) === '{"graceful":false}');
await selfAgent(cfg).despawn();
check("an unbound open caller retains the class route", selfCalls.at(-1)?.opts.instanceId === undefined);
await selfAgent({ ...cfg, id: "caller", managerInstanceId: instanceId, staticManagerInstancePinned: true, creds: async () => "not-used" }).despawn();
check("static self-stop pins the launching manager", selfCalls.at(-1)?.opts.instanceId === instanceId);
await selfAgent({ ...cfg, id: "caller", managerInstanceId: instanceId, creds: async () => "not-used" }).despawn();
check("an old static class-only credential keeps its class route", selfCalls.at(-1)?.opts.instanceId === undefined);
const beforeRefusals = selfCalls.length;
const conversation = await selfAgent({ ...cfg, managerInstanceId: instanceId, turnRelay: false }).despawn();
check("conversation self-stop refuses without dispatch", !conversation.ok && selfCalls.length === beforeRefusals);
const overrideSelf = await openSelf.despawn(undefined, { instance: "b".repeat(26) });
check("a self-stop instance override still refuses without dispatch", !overrideSelf.ok && selfCalls.length === beforeRefusals);

// Dispatch only. The native two-manager replay supplies catalog and pending-goal evidence.
for (const [label, config, expected] of [
  ["open managed", { ...cfg, managerInstanceId: instanceId }, instanceId],
  ["open unbound", cfg, undefined],
  ["static managed", { ...cfg, id: "caller", managerInstanceId: instanceId, staticManagerInstancePinned: true, creds: async () => "not-used" }, undefined],
] as const) {
  const agent = selfAgent(config);
  await agent.definePersona({ name: "owned", prompt: "Owned fixture" });
  check(`${label} persona definition preserves its route`, selfCalls.at(-1)?.opts.instanceId === expected);
  await agent.listPersonas();
  check(`${label} persona listing preserves its route`, selfCalls.at(-1)?.opts.instanceId === expected);
  await agent.showPersona("owned");
  check(`${label} persona show preserves its route`, selfCalls.at(-1)?.opts.instanceId === expected);
  await agent.spawn("owned");
  check(`${label} spawn preserves its route`, selfCalls.at(-1)?.opts.instanceId === expected);
}
const explicit = selfAgent({ ...cfg, managerInstanceId: instanceId });
await explicit.listPersonas("b".repeat(26));
check("an existing explicit open persona selector stays explicit", selfCalls.at(-1)?.opts.instanceId === "b".repeat(26));

{
  const config = { ...cfg, id: "caller", managerInstanceId: instanceId, staticManagerInstancePinned: true, creds: async () => "not-used" };
  const agent = selfAgent(config) as unknown as {
    managerCalls: { managerInvoke(command: string, args: Record<string, unknown> | undefined, opts: { target: { mode: "self" }; instanceId?: string }): Promise<{ ok: boolean; error?: string }> };
  };
  for (const command of ["stop", "turn-participate", "turn-pending", "turn-yield", "turn-unconfirmed", "run-answer"]) {
    await agent.managerCalls.managerInvoke(command, undefined, { target: { mode: "self" } });
    check(`managerInvoke pins static self ${command} to the launching manager`, selfCalls.at(-1)?.opts.instanceId === instanceId);
  }
  await agent.managerCalls.managerInvoke("turn-pending", undefined, { target: { mode: "self" }, instanceId });
  check("managerInvoke accepts the matching launcher instance", selfCalls.at(-1)?.opts.instanceId === instanceId);
  const beforeMismatch = selfCalls.length;
  const mismatch = await agent.managerCalls.managerInvoke("turn-pending", undefined, { target: { mode: "self" }, instanceId: "b".repeat(26) });
  check("managerInvoke refuses a conflicting explicit instance before dispatch",
    !mismatch.ok && mismatch.error?.includes("conflicts with this static seat's launching Manager") === true && selfCalls.length === beforeMismatch, mismatch);
  await (agent as unknown as MeshAgent).run("answer", { runId: "run-1", stepKey: "/ask#0", value: "yes" });
  check("the run-answer convenience path pins the launching manager", selfCalls.at(-1)?.command === "run-answer" && selfCalls.at(-1)?.opts.instanceId === instanceId);
}

for (const [label, config, expected] of [
  ["open managed", { ...cfg, managerInstanceId: instanceId }, instanceId],
  ["open unbound", cfg, undefined],
  ["static managed", { ...cfg, id: "caller", managerInstanceId: instanceId, staticManagerInstancePinned: true, creds: async () => "not-used" }, instanceId],
  ["static class-only", { ...cfg, id: "caller", managerInstanceId: instanceId, creds: async () => "not-used" }, undefined],
  ["user managed", managerConfig, undefined],
] as const) {
  const calls: Array<{ endpoint: string; opts: { instanceId?: string; target?: { mode: string } } }> = [];
  const agent = new MeshAgent(config);
  (agent as unknown as { ep: unknown }).ep = {
    // `discoverService`, the endpoint's own name for it. The port member is called `describeService`
    // and forwards to `ep().discoverService`, so a fake that offers the port's name offers nothing the
    // describe path calls: it threw `is not a function`, the tool caught it as a describe failure, and
    // `calls` stayed empty. Three of the four `generic manager describe` cells then read a stale
    // `calls.at(-1)` and passed on `undefined === undefined`, which is why only one of them went red.
    discoverService: async (endpoint: string, opts: { instanceId?: string }) => {
      calls.push({ endpoint, opts });
      return { endpoint, owner: "local", responder: { instanceId, epoch: 0 }, commands: new Map() };
    },
    invokeService: async (endpoint: string, _command: string, _args: unknown, opts: { instanceId?: string; target?: { mode: string } }) => {
      calls.push({ endpoint, opts });
      return { reply: { ok: true, data: { turns: [] } }, responder: { instanceId, epoch: 0 } };
    },
  };
  const tools = cotalToolSpecs(config);
  await tools.find(t => t.name === "cotal_describe")!.run(agent, config, { endpoint: "manager", refresh: true });
  check(`${label} generic manager describe preserves credential routing`, calls.at(-1)?.opts.instanceId === expected);
  await tools.find(t => t.name === "cotal_invoke")!.run(agent, config, { endpoint: "manager", command: "turn-pending", self: true });
  check(`${label} generic manager self read preserves credential routing`, calls.at(-1)?.opts.instanceId === expected && calls.at(-1)?.opts.target?.mode === "self");
  await tools.find(t => t.name === "cotal_invoke")!.run(agent, config, { endpoint: "other", command: "read", self: true });
  check(`${label} another endpoint never receives a manager pin`, calls.at(-1)?.opts.instanceId === undefined);
  await tools.find(t => t.name === "cotal_invoke")!.run(agent, config, { endpoint: "manager", command: "status" });
  check(`${label} generic untargeted call retains its existing class route`, calls.at(-1)?.opts.instanceId === undefined);
  // An explicit instance pins any endpoint, and wins over the manager pin a seat would otherwise use.
  const pin = "p".repeat(26);
  await tools.find(t => t.name === "cotal_describe")!.run(agent, config, { endpoint: "com.example.orders", instance: pin });
  check(`${label} an explicit instance pins a third-party describe`, calls.at(-1)?.endpoint === "com.example.orders" && calls.at(-1)?.opts.instanceId === pin);
  await tools.find(t => t.name === "cotal_invoke")!.run(agent, config, { endpoint: "com.example.orders", command: "list", instance: pin });
  check(`${label} an explicit instance pins a third-party invoke`, calls.at(-1)?.opts.instanceId === pin);
  const callsBeforeSelfPin = calls.length;
  const selfPin = await tools.find(t => t.name === "cotal_invoke")!.run(agent, config, { endpoint: "manager", command: "turn-pending", self: true, instance: pin });
  if ("staticManagerInstancePinned" in config && config.staticManagerInstancePinned === true) {
    check(`${label} a conflicting explicit self instance is refused before dispatch`,
      selfPin.isError === true && selfPin.text.includes("conflicts with this static seat's launching Manager") && calls.length === callsBeforeSelfPin, selfPin);
  } else {
    check(`${label} an explicit self instance follows its credential routing`, calls.at(-1)?.opts.instanceId === pin && calls.at(-1)?.opts.target?.mode === "self");
  }
}
{
  const calls: Array<{ command: string; opts: { instanceId?: string; target?: { mode: string } } }> = [];
  const config = { ...cfg, id: "caller", managerInstanceId: instanceId, staticManagerInstancePinned: true, creds: async () => "not-used" };
  const agent = new MeshAgent(config);
  (agent as unknown as { ep: unknown }).ep = {
    principal: { owner: "local", actor: "caller" },
    discoverService: async (_endpoint: string, opts: { instanceId?: string }) => {
      calls.push({ command: "describe", opts });
      return { endpoint: "manager", owner: "local", responder: { instanceId, epoch: 0 }, commands: new Map() };
    },
    invokeService: async (_endpoint: string, command: string, _args: unknown, opts: { instanceId?: string; target?: { mode: string } }) => {
      calls.push({ command, opts });
      return { reply: { ok: true, data: {} }, responder: { instanceId, epoch: 0 } };
    },
  };
  Object.assign(agent, { _connected: true, _transportConnected: true });
  const tool = cotalToolSpecs(config).find(t => t.name === "cotal_invoke")!;
  const describe = cotalToolSpecs(config).find(t => t.name === "cotal_describe")!;
  const explicitInstance = "p".repeat(26);
  await describe.run(agent, config, { endpoint: "manager", refresh: true });
  check("cotal_describe without an instance uses the credential's launcher", calls.at(-1)?.opts.instanceId === instanceId);
  await describe.run(agent, config, { endpoint: "manager", instance: instanceId, refresh: true });
  check("cotal_describe accepts the matching launcher instance", calls.at(-1)?.opts.instanceId === instanceId);
  await describe.run(agent, config, { endpoint: "manager", instance: explicitInstance, refresh: true });
  check("cotal_describe keeps a conflicting explicit instance on its own route", calls.at(-1)?.opts.instanceId === explicitInstance);
  for (const command of ["stop", "turn-participate", "turn-pending", "turn-yield", "turn-unconfirmed", "run-answer"]) {
    await tool.run(agent, config, { endpoint: "manager", command, self: true });
    check(`cotal_invoke pins static self ${command} to the launching manager`,
      calls.at(-1)?.command === command && calls.at(-1)?.opts.instanceId === instanceId && calls.at(-1)?.opts.target?.mode === "self");
  }
  await tool.run(agent, config, { endpoint: "manager", command: "status" });
  check("cotal_invoke leaves unrelated static manager commands on their existing route", calls.at(-1)?.opts.instanceId === undefined);
  await tool.run(agent, config, { endpoint: "manager", command: "turn-pending", self: true, instance: instanceId });
  check("cotal_invoke accepts the matching launcher instance", calls.at(-1)?.command === "turn-pending" && calls.at(-1)?.opts.instanceId === instanceId);
  const beforeMismatch = calls.length;
  const mismatch = await tool.run(agent, config, { endpoint: "manager", command: "turn-pending", self: true, instance: explicitInstance });
  check("cotal_invoke refuses a conflicting explicit instance before dispatch",
    mismatch.isError === true && mismatch.text.includes("conflicts with this static seat's launching Manager") && calls.length === beforeMismatch, mismatch);
}
{
  const config = { ...cfg, id: "caller", managerInstanceId: instanceId, staticManagerInstancePinned: true, creds: async () => "not-used" };
  const agent = new MeshAgent(config);
  (agent as unknown as { ep: unknown }).ep = {
    principal: { owner: "local", actor: "caller" },
    invokeService: async () => { throw new EpEnvelopeError("unavailable", "no responder", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "turn-pending" }], "not-executed"); },
  };
  Object.assign(agent, { _connected: true, _transportConnected: true });
  const tool = cotalToolSpecs(config).find(t => t.name === "cotal_invoke")!;
  const result = await tool.run(agent, config, { endpoint: "manager", command: "turn-pending", self: true });
  check("a gone static launcher is reported unavailable without a class fallback",
    result.isError === true && result.text.includes(`TARGET_UNAVAILABLE: manager instance ${instanceId}`));
}
{
  const schema = cotalToolSpecs(cfg).find(t => t.name === "cotal_invoke")!.schema;
  check("cotal_invoke refuses an instance that is not a lifecycle token before any call",
    !schema.safeParse({ endpoint: "com.example.orders", command: "list", instance: "Not-A-Token" }).success && schema.safeParse({ endpoint: "com.example.orders", command: "list", instance: "p".repeat(26) }).success);
}

// Constructed throw exercises the actual managerInvoke -> spawn -> tool rendering pipeline.
// The paused-manager live replay supplies publication, late acceptance and goal-to-seat proof.
{
  const goalId = "published_spawn_request";
  const tools = cotalToolSpecs(cfg);
  const spawnTool = tools.find(t => t.name === "cotal_spawn")!;
  const unknown = async (error: EpEnvelopeError, model?: string) => {
    const agent = new MeshAgent(cfg);
    let calls = 0;
    (agent as unknown as { ep: unknown }).ep = {
      channelAccess: openChannelAccess,
      channelRoutingMode: legacyChannelRoute,
      invokeService: async () => { calls++; throw error; }, principal: { owner: "local", actor: "caller" },
    };
    Object.assign(agent, { _connected: true, _transportConnected: true });
    const result = await spawnTool.run(agent, cfg, { name: "reviewer", ...(model ? { model } : {}) });
    return { result, calls };
  };
  const submitted = new EpEnvelopeError("deadline-exceeded", "submission outcome is unknown", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "spawn", requestId: goalId }], "unknown");
  const { result, calls } = await unknown(submitted);
  check("an unknown submitted spawn is not reported as a plain failure", !result.isError && result.structured?.status === "unknown", result);
  check("unknown spawn text and structured data retain the same goal", result.text.includes(`goal "${goalId}"`) && result.structured?.goalId === goalId, result);
  check("unknown spawn gives an existing same-caller goal-result read", result.text.includes('command="goal-result"') && result.text.includes("as this same caller"), result);
  check("unknown spawn forbids retry and treats missing readback as inconclusive", result.text.includes("Do NOT retry") && result.text.includes("missing result does not prove"), result);
  check("the unknown result neither resubmits nor claims confirmed acceptance", calls === 1 && result.text.includes("Acceptance has not been confirmed"), { result, calls });
  const pinned = await unknown(submitted, "requested-model");
  check("a requested model does not discard the unknown goal or inspect an unallocated alias", pinned.calls === 1 && pinned.result.structured?.goalId === goalId, pinned);
  const silentConn = { flush: async () => {}, subscribe: () => ({ unsubscribe: () => {} }) };
  const fromCore = await submitAndFollowGoal(silentConn as never, "s", "manager", { owner: "local", actor: "caller", uid: "0".repeat(26) }, 200, async () => {
    throw new EpEnvelopeError("deadline-exceeded", "no reply to manager.spawn within the 50ms budget (SPEC 13.5)", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "spawn", requestId: goalId }], "unknown");
  }).then(() => undefined, (e: unknown) => e as EpEnvelopeError);
  const composed = await unknown(fromCore!);
  check("core unknown-submission guidance in cotal_spawn stays neutral beside goal-result",
    composed.result.text.includes("do NOT retry without first checking the goal's result or whether the requested change took effect (SPEC 13.6) Next: cotal_invoke")
      && !composed.result.text.includes("'ps'/'inspect'"), composed);
  for (const [label, error] of [
    ["describe deadline", new EpEnvelopeError("deadline-exceeded", "no describe reply", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "describe", requestId: goalId }])],
    ["broker no responder", new EpEnvelopeError("unavailable", "no responder", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "spawn", requestId: goalId }], "not-executed")],
    ["malformed request id", new EpEnvelopeError("deadline-exceeded", "unknown", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "spawn", requestId: "invalid.id" }], "unknown")],
    ["another endpoint", new EpEnvelopeError("deadline-exceeded", "unknown", [{ kind: EP_UNANSWERED, endpoint: "other", command: "spawn", requestId: goalId }], "unknown")],
  ] as const) {
    const r = await unknown(error);
    check(`${label} never manufactures a recoverable spawn goal`, r.result.isError === true && r.result.structured?.goalId === undefined, r);
  }
}

// Constructed errors grade only the diagnostic. The owned real manager/native-seat timeout
// replay measures same-id retries after both recorded and unsent yields.
{
  const goalId = "yield_timeout_turn";
  const yieldTool = cotalToolSpecs(cfg).find(t => t.name === "cotal_yield")!;
  const renderYield = async (error: EpEnvelopeError) => {
    const agent = new MeshAgent(cfg);
    let calls = 0;
    (agent as unknown as { ep: unknown }).ep = {
      invokeService: async () => { calls++; throw error; }, principal: { owner: "local", actor: "caller" },
    };
    Object.assign(agent, { _connected: true, _transportConnected: true });
    const active = (agent as unknown as { activeTurns: Map<string, unknown> }).activeTurns;
    active.set(goalId, { goalId, payload: "owned diagnostic", acceptedAt: Date.now(), deadlineAt: Date.now() + 60_000, surfaced: true });
    const result = await yieldTool.run(agent, cfg, { status: "blocked", turn: goalId });
    return { result, calls, retained: active.has(goalId) };
  };
  const detail = { kind: EP_UNANSWERED, endpoint: "manager", command: "turn-yield" };
  const unknown = await renderYield(new EpEnvelopeError("deadline-exceeded", "no reply to manager.turn-yield", [detail], "unknown"));
  check("unknown yield deadline says it may already be recorded, without no-responder advice",
    unknown.result.isError === true && unknown.result.text.includes("may already have been recorded") && !SILENCE.test(unknown.result.text), unknown);
  check("unknown yield names the measured same-turn retry and does not call it a read-only check",
    unknown.result.text.includes("same turn id") && unknown.result.text.includes("not which attempt settled it") &&
    unknown.result.text.includes("not a read-only check"), unknown);
  check("unknown yield diagnostic does not retry or discard the active turn",
    unknown.calls === 1 && unknown.retained, unknown);
  for (const [label, error] of [
    ["real no-responder", new EpEnvelopeError("unavailable", "no responder", [detail], "not-executed")],
    ["describe deadline", new EpEnvelopeError("deadline-exceeded", "no describe reply", [{ ...detail, command: "describe" }], "unknown")],
    ["not-executed deadline", new EpEnvelopeError("deadline-exceeded", "not submitted", [detail], "not-executed")],
  ] as const) {
    const r = await renderYield(error);
    check(`${label} yield retains the existing no-responder explanation`,
      SILENCE.test(r.result.text) && !r.result.text.includes("may already have been recorded"), r);
  }
  const answered = await renderYield(new EpEnvelopeError("permission-denied", "manager refused yield", undefined, "not-executed"));
  check("answered yield refusal retains its own cause without uncertainty or silence advice",
    answered.result.text.includes("permission-denied: manager refused yield") &&
    !SILENCE.test(answered.result.text) && !answered.result.text.includes("may already have been recorded"), answered);
}

// An argument the manager's contract does not declare means the manager runs another release. The
// refusal names the key, this connector's release, and which side to update by the version the bound
// manager reports. An unbound refusal names no manager, so none is asked.
{
  console.log("\nan argument the manager does not declare is named as version skew:");
  const renderSkew = async (bound: boolean, version: string | undefined) => {
    const agent = new MeshAgent(cfg);
    const calls: string[] = [];
    const refusal = new EpEnvelopeError("bad-request", "args do not validate against the input schema: / must NOT have additional properties: \"endpoints\"",
      [{ kind: EP_UNDECLARED_ARG, property: "endpoints", ...(bound ? { instanceId: "m1" } : {}) }], "not-executed");
    (agent as unknown as { ep: unknown }).ep = {
      invokeService: async (_endpoint: string, command: string) => {
        calls.push(command);
        if (command !== "status") throw refusal;
        return { reply: { ok: true, data: version === undefined ? {} : { version } }, responder: { instanceId: "m1" } };
      },
      principal: { owner: "local", actor: "caller" },
    };
    Object.assign(agent, { _connected: true, _transportConnected: true });
    const r = await agent.purgeHistory();
    return { text: r.ok === false ? (r.error ?? "") : "UNEXPECTED ok:true", calls };
  };
  const head = `bad-request: args do not validate against the input schema: / must NOT have additional properties: "endpoints". The manager's purge does not take "endpoints", which this connector at Cotal ${DOCS_VERSION} sends`;
  const older = await renderSkew(true, "0.1.0");
  check("an older bound manager is named as the side to update, with the command and the way around it",
    older.text === `${head}. The manager runs Cotal 0.1.0, the older side: on the manager's host run \`cotal update --self\`, then \`cotal manager restart\`, or, if you set "endpoints", call again without it`
      && older.calls.join(",") === "purge,status", older);
  const newer = await renderSkew(true, "999.0.0");
  check("a newer bound manager makes this connector the side to update",
    newer.text === `${head}. The manager runs Cotal 999.0.0, so this connector is the older side: run \`cotal update --self\` here and start a new session`, newer);
  const unbound = await renderSkew(false, "0.1.0");
  check("an unbound refusal asks no manager and still names the key and the update",
    unbound.text === `${head}, so the manager most likely runs an older Cotal: on the manager's host run \`cotal update --self\`, then \`cotal manager restart\`, or, if you set "endpoints", call again without it`
      && unbound.calls.join(",") === "purge", unbound);
}

// These constructed replies grade retry bookkeeping, not broker delivery. The real two-Manager
// readiness suite separately observes the allocation count through the shipped tool.
{
  const agent = selfAgent(cfg);
  let launches = 0;
  let state: "starting" | "unavailable" | "joined" = "starting";
  (agent as unknown as { ep: unknown }).ep = {
    channelAccess: openChannelAccess,
    channelRoutingMode: legacyChannelRoute,
    principal: { owner: "local", actor: "caller" },
    invokeService: async (_endpoint: string, command: string) => {
      if (command === "ps") {
        if (state === "unavailable") throw new Error("census unavailable");
        return { responder: { instanceId: "a".repeat(26), epoch: 0 }, reply: { ok: true, data: [{ name: "retry-seat", lifecycleUid: "u".repeat(26), presenceIdentityVerified: state === "joined", status: "running" }] } };
      }
      launches++;
      return { responder: { instanceId: "a".repeat(26), epoch: 0 }, reply: { ok: false, error: { code: "uncertain", message: "still starting" }, data: { name: "retry-seat", uid: "u".repeat(26), goalId: `retry-goal-${launches}` } } };
    },
  };
  const first = await agent.spawn("retry-seat", undefined, { launchOptions: { alpha: "a", beta: "b" } });
  const retry = await agent.spawn("retry-seat", undefined, { launchOptions: { beta: "b", alpha: "a" } });
  check("equivalent option ordering reuses the pending goal", launches === 1 && (retry.data as { goalId: string }).goalId === (first.data as { goalId: string }).goalId, retry);
  state = "unavailable";
  await agent.spawn("retry-seat", undefined, { launchOptions: { alpha: "a", beta: "b" } });
  check("an unavailable census cannot authorize a duplicate", launches === 1, launches);
  await agent.spawn("retry-seat", undefined, { launchOptions: { alpha: "different" } });
  check("a different spawn request remains distinct", launches === 2, launches);
  state = "joined";
  await agent.spawn("retry-seat", undefined, { launchOptions: { alpha: "a", beta: "b" } });
  check("verified exact-incarnation join releases the pending claim", launches === 3, launches);
}

// Constructed run-status replies grade cotal_run's step journal rendering.
{
  const runId = "run-0123456789abcdef0123456789abcdef";
  const runTool = cotalToolSpecs(cfg).find((t) => t.name === "cotal_run")!;
  const renderRunStatus = async (journal: Array<Record<string, unknown>>, state = "failed", revoked?: { by: string; reason: string }) => {
    const agent = selfAgent(cfg);
    (agent as unknown as { ep: unknown }).ep = {
      principal: { owner: "local", actor: "caller" },
      invokeService: async () => ({
        responder: { instanceId: "a".repeat(26), epoch: 0 },
        reply: {
          ok: true,
          data: {
            runId,
            endpoint: "manager",
            status: { state, holder: "m1", epoch: 1 },
            ...(revoked ? { revoked } : {}),
            journal,
          },
        },
      }),
    };
    return runTool.run(agent, cfg, { verb: "status", runId });
  };
  const reason = "role \"reviewer\" is outside the caller's grant";
  const withError = await renderRunStatus([
    { n: 0, kind: "activation", holder: "m1", epoch: 1, replayedTo: 0 },
    { n: 1, kind: "step", step: "/spawn:reviewer#0", outcome: "failed (L4000)", errorCode: "L4000", errorMessage: reason },
  ]);
  check(
    "cotal_run status renders a failed step's errorCode and errorMessage under the step line",
    !withError.isError && withError.text === [
      `run ${runId} on manager: failed, holder m1, epoch 1`,
      "#0  activation  holder=m1 epoch=1 replayedTo=0",
      "#1  step  /spawn:reviewer#0  failed (L4000)",
      `      error: L4000: ${reason}`,
    ].join("\n"),
    withError,
  );
  const withCodeOnly = await renderRunStatus([
    { n: 0, kind: "activation", holder: "m1", epoch: 1, replayedTo: 0 },
    { n: 1, kind: "step", step: "/spawn:reviewer#0", outcome: "failed", errorCode: "L4001" },
  ]);
  check(
    "cotal_run status renders a failed step's errorCode without errorMessage",
    !withCodeOnly.isError && withCodeOnly.text === [
      `run ${runId} on manager: failed, holder m1, epoch 1`,
      "#0  activation  holder=m1 epoch=1 replayedTo=0",
      "#1  step  /spawn:reviewer#0  failed",
      "      error: L4001",
    ].join("\n"),
    withCodeOnly,
  );
  const withMessageOnly = await renderRunStatus([
    { n: 0, kind: "activation", holder: "m1", epoch: 1, replayedTo: 0 },
    { n: 1, kind: "step", step: "/spawn:reviewer#0", outcome: "failed", errorMessage: reason },
  ]);
  check(
    "cotal_run status renders a failed step's errorMessage without errorCode",
    !withMessageOnly.isError && withMessageOnly.text === [
      `run ${runId} on manager: failed, holder m1, epoch 1`,
      "#0  activation  holder=m1 epoch=1 replayedTo=0",
      "#1  step  /spawn:reviewer#0  failed",
      `      error: ${reason}`,
    ].join("\n"),
    withMessageOnly,
  );
  const withoutError = await renderRunStatus([
    { n: 0, kind: "activation", holder: "m1", epoch: 1, replayedTo: 0 },
    { n: 1, kind: "step", step: "/spawn:reviewer#0", outcome: "ok" },
  ]);
  check(
    "cotal_run status renders a step without errorCode or errorMessage unchanged",
    !withoutError.isError && withoutError.text === [
      `run ${runId} on manager: failed, holder m1, epoch 1`,
      "#0  activation  holder=m1 epoch=1 replayedTo=0",
      "#1  step  /spawn:reviewer#0  ok",
    ].join("\n"),
    withoutError,
  );
  const answeredStep = { n: 1, kind: "step", step: "/checkpoint:one#0", state: "pending", outcome: "pending", asks: "First?", answer: { answerId: "a1", value: 1, by: "someone" } };
  const answeredRows = ["#1  step  /checkpoint:one#0  pending", "      asks: First?"];
  const unrecorded = await renderRunStatus([{ n: 0, kind: "activation", holder: "m1", epoch: 1, replayedTo: 0 }, answeredStep], "running");
  check(
    "cotal_run status says that an answered step is not recorded yet and how the run goes on",
    !unrecorded.isError && unrecorded.text === [
      `run ${runId} on manager: running, holder m1, epoch 1`,
      "#0  activation  holder=m1 epoch=1 replayedTo=0",
      ...answeredRows,
      "      answered, not recorded by the run yet",
      `The run has not recorded the answer to /checkpoint:one#0 yet. A running driver does that within seconds, so read the status again first. If this stays, nothing may be driving the run: the manager that had it has to start again, or cotal_run(verb="resume", runId="${runId}") continues it.`,
    ].join("\n"),
    unrecorded,
  );
  const revoked = await renderRunStatus([answeredStep], "running", { by: "smoke-operator", reason: "withdrawn" });
  check(
    "cotal_run status does not advise to resume a revoked run",
    revoked.text === [
      `run ${runId} on manager: running, holder m1, epoch 1`,
      ...answeredRows,
      "      answered, not recorded by the run yet",
      "The answer to /checkpoint:one#0 is saved, but the run's admission is revoked, so the run is not resumed or taken back.",
    ].join("\n"),
    revoked,
  );
  const open = await renderRunStatus([{ ...answeredStep, answer: undefined }], "running");
  const ended = await renderRunStatus([answeredStep]);
  check(
    "cotal_run status adds nothing for an open step or an ended run",
    open.text === [`run ${runId} on manager: running, holder m1, epoch 1`, ...answeredRows].join("\n") && ended.text === [`run ${runId} on manager: failed, holder m1, epoch 1`, ...answeredRows].join("\n"),
    { open, ended },
  );
}

const EXPECTED_CELLS = 132;
const ran = pass + fail;
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
if (ran !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE — ran ${ran} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  process.exitCode = 1;
} else process.exitCode = fail === 0 ? 0 : 1;
