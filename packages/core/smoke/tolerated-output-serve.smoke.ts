/**
 * Tolerated outputs against a real broker (SPEC 13.7 "Tolerated output"). A served cluster at
 * revision 2 adds optional reply fields and lists revision 1's output digest. A request pinned to
 * the served output gets every field; one pinned to the listed earlier output gets the reply with
 * the additions removed; any other pin, or a changed input pin, is refused `contract-mismatch`
 * before the handler runs. A multi-member output with no tolerance list serves as before. A def
 * that does not supply what its declaration lists cannot start serving. `describe` names each
 * cluster's `urn` and `revision`, also when a partial view drops the inline document. A browser
 * caller that holds only revision 1 falls back to it: the tolerated command answers in revision 1's
 * terms, and a command whose pins the endpoint no longer honors refuses while the rest work. A reply
 * whose served-only field is invalid is refused before anything is removed. The principal route
 * answers a listed earlier pin the same way, and its describe names `urn` and `revision`. A reply is
 * sized as the pinned caller receives it, and a release hook that changes a kept object after
 * validation cannot reach the old caller. A goal-result proof cut off by the follow's deadline reports
 * nothing submitted.
 *
 * Run: pnpm smoke:tolerated-output-serve   (needs nats-server on PATH)
 */
import nodeAssert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, countedAssert, emitSentinel, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  authorizeServeGrant, buildClusterDocument, epPrincipalCall, type EpPrincipal, compileContract, contractDigest, createEndpointStreams, epCallerReplyFilter,
  epRequestSubject, isReachable, mintLifecycleUid, openRecordsBucket, parseEpSubject, recordSpecKey, RECORD_KINDS,
  serveEndpoint, singleDocumentClosure, VOID_SCHEMA, EpEnvelopeError, EP_UNANSWERED, unansweredRequest, type EndpointReply, type EpCommandDef,
} from "../src/index.js";
import { openBrowserEndpointCaller, type BrowserContractSet } from "../src/browser-control.js";
import { describeContracts, servePrincipalRoute } from "../src/endpoint-serve.js";
import { proveGoalResult } from "../src/browser-goal-proof.js";
import { submitAndFollowGoalWith } from "../src/endpoint-goal-follow.js";
import { verifyGoalResultFact } from "../src/browser-control.js";
import { prepareContractValidator } from "../src/contract-validator.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const space = "tolerated-output", endpoint = "org.example.tolerant", owner = `u_${"a".repeat(26)}`;
const URN = "org.example.tolerant";
const caller = { owner, actor: "caller", uid: mintLifecycleUid() }, instanceId = mintLifecycleUid();
const nonce = () => randomUUID().replaceAll("-", "");
const closed = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ type: "object", additionalProperties: false, properties, ...extra });
const digestOf = (root: unknown) => singleDocumentClosure(root).closureDigest;

// `meta` is a kept nested object with no addition, so a reply keeps the handler's own object there.
const META = closed({ tag: { type: "string" } });
const EARLIER = closed({ name: { type: "string" }, inner: closed({ kept: { type: "integer" } }), meta: META }, { required: ["name"] });
const SERVED = closed({ name: { type: "string" }, inner: closed({ kept: { type: "integer" }, added: { type: "integer" } }), meta: META, extra: { type: "string" } }, { required: ["name"] });
const member = { type: "string", minLength: 1 }, memberDigest = contractDigest(member);
const MULTI_ROOT = closed({ name: { $ref: `cotal:${memberDigest}` } });
const SAME = closed({ ok: { type: "boolean" } });

const voidC = compileContract({ root: VOID_SCHEMA }), served = compileContract({ root: SERVED }), earlier = compileContract({ root: EARLIER });
const multi = compileContract({ root: MULTI_ROOT, members: { [memberDigest]: member } }), same = compileContract({ root: SAME });
const D_IN = voidC.closureDigest, D_OUT = served.closureDigest, D_EARLIER = earlier.closureDigest;

// Revision 2, what the endpoint serves. `multi` keeps a multi-member output closure; its digest is set by hand.
const rev2 = buildClusterDocument(URN, 2, [
  { name: "read", targeted: false, capability: "example.read", input: VOID_SCHEMA, output: SERVED, toleratedOutputs: [EARLIER] },
  { name: "same", targeted: false, capability: "example.read", input: VOID_SCHEMA, output: SAME },
  { name: "multi", targeted: false, capability: "example.read", input: VOID_SCHEMA, output: SAME },
]);
rev2.commands[2]!.outputDigest = multi.closureDigest;

const port = await freePort(), servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", dir, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
let nc: NatsConnection | undefined, serving: ReturnType<typeof serveEndpoint> | undefined;
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  nc = await connect({ servers });
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), space);
  const records = await openRecordsBucket(nc, space);
  const manifest = { v: 1, root: contractDigest(rev2), members: [] };
  const artifacts = new Map<string, unknown>([[contractDigest(rev2), rev2], [contractDigest(manifest), manifest]]);
  await records.create(recordSpecKey(RECORD_KINDS.svc, [endpoint, instanceId]), new TextEncoder().encode(JSON.stringify({
    endpoint, owner, clusterDigests: [contractDigest(manifest)], protocol: { v: 1 },
  })));
  const grant = await authorizeServeGrant(records, { space, endpoint, instanceId, epoch: 1, holder: { owner },
    authority: { authorize: () => ({ authorized: true, revision: 1 }) }, readProcessEpoch: () => 1,
    readClusterArtifact: (digest) => artifacts.get(digest) });

  const handled: string[] = [];
  let readResult: unknown = { name: "n", extra: "x", inner: { kept: 1, added: 2 } };
  let sizeCap: number | undefined, mutateOnRelease = false;
  const fits: boolean[] = [];
  const defs = (readContract: EpCommandDef["contract"]): EpCommandDef[] => [
    { command: "read", contract: readContract, handler: (ctx) => {
      handled.push("read");
      if (sizeCap !== undefined) fits.push(ctx.replyFits!(readResult, sizeCap));
      if (!mutateOnRelease) return readResult;
      const meta: Record<string, unknown> = { tag: "t" };
      ctx.beforeReply!(async () => { meta.undeclared = "late"; meta.tag = 7; return () => {}; });
      return { name: "n", extra: "x", inner: { kept: 1, added: 2 }, meta };
    } },
    { command: "same", contract: { input: voidC, output: same }, handler: () => { handled.push("same"); return { ok: true }; } },
    { command: "multi", contract: { input: voidC, output: multi }, handler: () => { handled.push("multi"); return { name: "m" }; } },
  ];
  let visible = ["read", "same", "multi"];
  const authz = { view: () => ({ commands: visible }) };
  assert.throws(() => serveEndpoint(nc!, space, grant, defs({ input: voidC, output: served }), authz),
    /supplies no compiled contract/, "a def that does not supply a listed earlier output cannot serve");
  assert.throws(() => serveEndpoint(nc!, space, grant, defs({ input: voidC, output: served, toleratedOutputs: [earlier, same] }), authz),
    /does not list/, "a def that supplies an unlisted earlier output cannot serve");
  serving = serveEndpoint(nc, space, grant, defs({ input: voidC, output: served, toleratedOutputs: [earlier] }), authz);
  await nc.flush();

  const call = async (command: string, inputDigest: string, outputDigest: string): Promise<EndpointReply> => {
    const reqNonce = nonce();
    const subject = epRequestSubject(space, { endpoint, command, route: { mode: "one" }, caller, nonce: reqNonce });
    const reply = new Promise<EndpointReply>((resolve, reject) => {
      const timer = setTimeout(() => { sub.unsubscribe(); reject(new Error(`${command} reply timeout`)); }, 3000);
      const sub = nc!.subscribe(epCallerReplyFilter(space, caller), { callback: (error, message) => {
        if (error) { clearTimeout(timer); sub.unsubscribe(); reject(error); return; }
        const parsed = parseEpSubject(message.subject);
        if (!parsed || parsed.plane !== "reply" || parsed.nonce !== reqNonce) return;
        clearTimeout(timer); sub.unsubscribe(); resolve(JSON.parse(new TextDecoder().decode(message.data)) as EndpointReply);
      } });
    });
    await nc!.flush();
    nc!.publish(subject, new TextEncoder().encode(JSON.stringify({ v: 1, id: nonce(), op: { endpoint, command, inputDigest, outputDigest },
      class: "ephemeral", replyExpected: true, deadlineMs: 2000, args: null, from: { id: `${owner}.caller`, name: "caller" } })));
    return reply;
  };
  const refusedBeforeEffect = async (command: string, inputDigest: string, outputDigest: string) => {
    const count = handled.length;
    const r = await call(command, inputDigest, outputDigest);
    assert.equal(r.ok, false); assert.equal(r.error?.code, "contract-mismatch"); assert.equal(r.error?.outcome, "not-executed");
    assert.equal(handled.length, count, `${command} did not run`);
  };

  // The served pin gets every field; the listed earlier pin gets the reply in its own terms.
  const full = await call("read", D_IN, D_OUT);
  assert.equal(full.ok, true);
  assert.deepEqual(full.data, { name: "n", extra: "x", inner: { kept: 1, added: 2 } });
  const tolerated = await call("read", D_IN, D_EARLIER);
  assert.equal(tolerated.ok, true);
  assert.deepEqual(tolerated.data, { name: "n", inner: { kept: 1 } });
  assert.equal(earlier.validate(tolerated.data), true);
  // Requests stay exact, and only a listed output digest is honored.
  await refusedBeforeEffect("read", D_IN, digestOf(closed({ name: { type: "string" } })));
  await refusedBeforeEffect("read", digestOf(SAME), D_EARLIER);
  await refusedBeforeEffect("same", D_IN, D_EARLIER);
  // A multi-member output with no tolerance list serves its exact pin, and nothing else.
  const multiReply = await call("multi", D_IN, multi.closureDigest);
  assert.equal(multiReply.ok, true); assert.deepEqual(multiReply.data, { name: "m" });
  await refusedBeforeEffect("multi", D_IN, D_EARLIER);
  // A cast pinned to a listed earlier output runs, and no reply is sent.
  const castCount = handled.length, castNonce = nonce();
  let castReplies = 0;
  const castSub = nc.subscribe(epCallerReplyFilter(space, caller), { callback: (_e, m) => { const p = parseEpSubject(m.subject); if (p?.plane === "reply" && p.nonce === castNonce) castReplies++; } });
  nc.publish(epRequestSubject(space, { endpoint, command: "read", route: { mode: "one" }, caller, nonce: castNonce }), new TextEncoder().encode(JSON.stringify({
    v: 1, id: nonce(), op: { endpoint, command: "read", inputDigest: D_IN, outputDigest: D_EARLIER }, class: "ephemeral", replyExpected: false,
    args: null, from: { id: `${owner}.caller`, name: "caller" } })));
  await nc.flush();
  for (let i = 0; i < 40 && handled.length === castCount; i++) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 200));
  castSub.unsubscribe();
  assert.equal(handled.length, castCount + 1, "the cast ran"); assert.equal(castReplies, 0, "and drew no reply");
  // A served-only field that breaks the served schema is refused as the responder's bug, after it ran.
  readResult = { name: "n", extra: "x", inner: { kept: 1, added: "not an integer" } };
  const invalid = await call("read", D_IN, D_EARLIER);
  assert.equal(invalid.ok, false); assert.equal(invalid.error?.code, "internal"); assert.equal(invalid.error?.outcome, "executed");
  readResult = { name: "n", extra: "x", inner: { kept: 1, added: 2 } };
  // A reply is sized as the pinned caller receives it: a cap between the pinned and the full frame.
  readResult = { name: "n", extra: "x".repeat(4000), inner: { kept: 1, added: 2 } };
  sizeCap = 2000;
  await call("read", D_IN, D_EARLIER); await call("read", D_IN, D_OUT);
  assert.deepEqual(fits, [true, false], "the earlier pin fits under the cap and the served pin does not");
  sizeCap = undefined; readResult = { name: "n", extra: "x", inner: { kept: 1, added: 2 } };
  // A release hook that changes a kept object after validation does not reach the old caller.
  mutateOnRelease = true;
  const released = await call("read", D_IN, D_EARLIER);
  assert.equal(released.ok, true); assert.deepEqual(released.data, { name: "n", inner: { kept: 1 }, meta: { tag: "t" } });
  mutateOnRelease = false;

  // describe names urn and revision, on a full view and on a partial one that drops the document.
  const describeAnswer = async () => {
    const r = await call("describe", undefined as unknown as string, undefined as unknown as string);
    return r.data as { descriptor: { clusters: Array<{ urn?: string; revision?: number; commands: string[]; document?: unknown }> } };
  };
  visible = ["read", "same", "multi"];
  const fullView = (await describeAnswer()).descriptor.clusters[0]!;
  assert.equal(fullView.urn, URN); assert.equal(fullView.revision, 2);
  visible = ["read", "same"];
  const partial = (await describeAnswer()).descriptor.clusters[0]!;
  assert.equal(partial.urn, URN); assert.equal(partial.revision, 2);
  assert.equal(partial.document, undefined, "a partial view still drops the inline document");
  assert.deepEqual(partial.commands, ["read", "same"]);
  visible = ["read", "same", "multi"];

  // A browser host that holds only revision 1 falls back to it (rule 4).
  const setOf = (multiOut: unknown): BrowserContractSet => {
    const rev1 = { urn: URN, revision: 1, commands: [
      { name: "read", class: "ephemeral", targeted: false, capability: "example.read", inputDigest: D_IN, outputDigest: D_EARLIER },
      { name: "same", class: "ephemeral", targeted: false, capability: "example.read", inputDigest: D_IN, outputDigest: digestOf(SAME) },
      { name: "multi", class: "ephemeral", targeted: false, capability: "example.read", inputDigest: D_IN, outputDigest: digestOf(multiOut) },
    ] };
    return {
      validators: Object.fromEntries([VOID_SCHEMA, EARLIER, SAME, multiOut].map((root) => [digestOf(root), prepareContractValidator({ root })])),
      clusters: { [digestOf(rev1)]: rev1 },
    };
  };
  const host = await openBrowserEndpointCaller({ nc, space, endpoint, caller, instanceId, contracts: setOf(closed({ name: { type: "string" } })), deadlineMs: 3000 });
  assert.ok([...host.service.commands.values()].every((c) => c.fallback === true), "every command is a fallback command");
  const hostRead = await host.invoke("read");
  assert.equal(hostRead.outcome, "replied"); assert.equal(hostRead.reply.ok, true);
  assert.deepEqual(hostRead.reply.data, { name: "n", inner: { kept: 1 } }, "the responder answers in the host's earlier contract");
  const hostSame = await host.invoke("same");
  assert.equal(hostSame.reply.ok, true);
  // A command whose input changed is refused before it runs, and the host keeps the rest.
  const changedInput = setOf(closed({ name: { type: "string" } }));
  const sameRow = Object.values(changedInput.clusters)[0]!.commands.find((c) => c.name === "same")!;
  (sameRow as { inputDigest: string }).inputDigest = digestOf(SAME);
  const inputHost = await openBrowserEndpointCaller({ nc, space, endpoint, caller, instanceId, contracts: changedInput, deadlineMs: 3000 });
  const before = handled.length;
  const inputRefused = await inputHost.invoke("same", { ok: true });
  assert.equal(inputRefused.reply.error?.code, "contract-mismatch"); assert.equal(inputRefused.reply.error?.outcome, "not-executed");
  assert.equal(handled.length, before, "the command whose input changed did not run");
  assert.equal((await inputHost.invoke("read")).reply.ok, true);
  const count = handled.length;
  const hostMulti = await host.invoke("multi");
  assert.equal(hostMulti.reply.ok, false); assert.equal(hostMulti.reply.error?.code, "contract-mismatch");
  assert.equal(hostMulti.reply.error?.outcome, "not-executed"); assert.equal(handled.length, count, "the refused command did not run");

  // The principal route: the same pins, the same answer, and urn and revision in its describe.
  const agent: EpPrincipal = { owner, actor: "agent", uid: mintLifecycleUid(), runtimeId: randomUUID() };
  const principalDoc = buildClusterDocument("org.example.agentish", 3, [
    { name: "read", targeted: false, authorities: ["owner"], capability: "example.read", input: VOID_SCHEMA, output: SERVED, toleratedOutputs: [EARLIER] },
  ]);
  const principalHandler = () => ({ name: "p", extra: "x", inner: { kept: 1, added: 2 } });
  assert.throws(() => servePrincipalRoute(nc!, space, agent, { endpoint: "agent", cluster: principalDoc,
    handlers: [{ command: "read", contract: { input: voidC, output: served }, handler: principalHandler }] }), /supplies no compiled contract/);
  const principal = servePrincipalRoute(nc, space, agent, { endpoint: "agent", cluster: principalDoc,
    handlers: [{ command: "read", contract: { input: voidC, output: served, toleratedOutputs: [earlier] }, handler: principalHandler }] });
  try {
    await principal.ready;
    const via = (output: typeof served, command = "read") => epPrincipalCall(nc!, space, { principal: agent, authority: "owner" },
      { endpoint: "agent", command, caller, contract: { input: voidC, output } }, { deadlineMs: 3000 });
    assert.deepEqual((await via(served)).data, { name: "p", extra: "x", inner: { kept: 1, added: 2 } });
    assert.deepEqual((await via(earlier)).data, { name: "p", inner: { kept: 1 } });
    const unlisted = await via(compileContract({ root: closed({ name: { type: "string" } }) }));
    assert.equal(unlisted.ok, false); assert.equal(unlisted.error?.code, "contract-mismatch"); assert.equal(unlisted.error?.outcome, "not-executed");
    const described = await epPrincipalCall(nc, space, { principal: agent, authority: "owner" },
      { endpoint: "agent", command: "describe", caller, contract: describeContracts() }, { deadlineMs: 3000 });
    const answer = described.data as { descriptor?: { clusters: Array<{ urn?: string; revision?: number }> } } | undefined;
    assert.equal(answer?.descriptor?.clusters[0]?.urn, "org.example.agentish");
    assert.equal(answer?.descriptor?.clusters[0]?.revision, 3);
  } finally { await principal.stop(); }

  // A goal-result proof still pending at the follow's deadline: not-executed, and nothing submitted.
  let submits = 0;
  const cutOff = await submitAndFollowGoalWith(verifyGoalResultFact, nc, space, endpoint, caller, 300,
    async () => { submits++; throw new Error("never submitted"); }, {
      prepare: (signal) => proveGoalResult(endpoint, signal, () => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new EpEnvelopeError("unavailable", "observation cancelled", [{ kind: EP_UNANSWERED, endpoint, command: "goal-result", rail: "ep" }], "unknown")), { once: true });
      })),
    }).then(() => undefined, (e: unknown) => e);
  assert.ok(cutOff instanceof EpEnvelopeError && cutOff.outcome === "not-executed" && !unansweredRequest(cutOff), `a cut-off proof reports not-executed: ${String(cutOff)}`);
  assert.equal(submits, 0, "nothing was submitted");

  console.log(`tolerated output serve: ${counted.cells()} cells passed`);
  emitSentinel({ passed: counted.cells(), failed: 0 });
} finally {
  await serving?.stop(); await nc?.close(); await killAndAwaitExit(broker);
  rmSync(dir, { recursive: true, force: true }); release();
}
