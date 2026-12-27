import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memorySubjectFrontier } from "@cotal-ai/smoke-kit";
import type { Part } from "@cotal-ai/core";
import { AguiEmitter, type EmitterEndpoint } from "../src/agui-emitter.js";
import { EventWal } from "../src/event-wal.js";
import { JsonlFileSource } from "../src/durable-source.js";
import { runStarted, toolCallStart, toolCallArgs, toolCallEnd, toolCallResult, toolResultMarker } from "../src/agui.js";
const root = await mkdtemp(join(tmpdir(), "payload-emitter-"));
await mkdir(join(root,"thread"));
const path = join(root,"thread","wal.json"), src=join(root,"source.jsonl");
await writeFile(src,"");
const calls: {rail:string;parts:Part[]}[]=[];
const ep: EmitterEndpoint = {
 principal:{owner:"local",actor:"seat"},actorIsEphemeral:false,maxPayload:10000,
 assertExpectationSemantics:async()=>{},eventPayloadLimit:async()=>1500,
 encodedSize:o=>Buffer.byteLength(JSON.stringify(o))+100,
 multicastExpecting:async o=>{calls.push({rail:"public",parts:o.parts});return {ack:{seq:2,duplicate:false}};},
 publishEventPayload:async o=>{calls.push({rail:"payload",parts:o.parts});return {ack:{seq:1,duplicate:false}};},
};
const wal=await EventWal.open(path,{space:"payload",threadId:"native",principal:"local.seat",subjectMayExist:false});
const emitter=await AguiEmitter.start({endpoint:ep,wal,subjectFrontier:memorySubjectFrontier(),source:new JsonlFileSource(src),map:()=>({runId:"run",events:[runStarted({threadId:"native",runId:"run",timestamp:1}),toolCallStart({toolCallId:"call",toolCallName:"bash",timestamp:2}),toolCallArgs({toolCallId:"call",delta:'{"command":"printf test"}',timestamp:2}),toolCallEnd({toolCallId:"call",timestamp:3}),toolCallResult({messageId:"result",toolCallId:"call",content:"x".repeat(10000),timestamp:3}),toolResultMarker({toolCallId:"call",isError:false,timestamp:3})]})});
await emitter.pump();
await writeFile(src,'{}\n');
await emitter.pump();
assert.deepEqual(calls.map(c=>c.rail),["payload","public"]);
assert.ok(JSON.stringify(calls[0]).includes("cotalPayloadCut"));
assert.ok(JSON.stringify(calls[0]).includes("sha256"));
assert.ok(!JSON.stringify(calls[1]).includes("TOOL_CALL_ARGS"));
assert.ok(!JSON.stringify(calls[1]).includes("TOOL_CALL_RESULT"));
assert.equal(wal.pending,null);
console.log("PASS sibling payload before public commit, whole-body cut marker, public fence retained");
const ownRoot=await mkdtemp(join(tmpdir(),"payload-own-"));
await mkdir(join(ownRoot,"thread"));
const ownSrc=join(ownRoot,"source.jsonl"); await writeFile(ownSrc,"");
const ownWal=await EventWal.open(join(ownRoot,"thread","wal.json"),{space:"payload",threadId:"native",principal:"local.seat",subjectMayExist:false});
calls.length=0;
const ownEmitter=await AguiEmitter.start({endpoint:ep,wal:ownWal,subjectFrontier:memorySubjectFrontier(),source:new JsonlFileSource(ownSrc),map:()=>({runId:"run",events:[runStarted({threadId:"native",runId:"run",timestamp:1}),toolCallStart({toolCallId:"own",toolCallName:"mcp__cotal__cotal_spawn",timestamp:2}),toolCallArgs({toolCallId:"own",delta:'{"launch":"credential-canary"}',timestamp:2}),toolCallEnd({toolCallId:"own",timestamp:3}),toolCallResult({messageId:"result",toolCallId:"own",content:"credential-canary",timestamp:3}),toolResultMarker({toolCallId:"own",isError:false,timestamp:3})]})});
await ownEmitter.pump(); await writeFile(ownSrc,'{}\n'); await ownEmitter.pump();
assert.deepEqual(calls.map(c=>c.rail),["public"]);
assert.ok(!JSON.stringify(calls).includes("credential-canary"));
assert.deepEqual(ownWal.payloadCalls,{});
console.log("PASS catalog-identified own-tool args and launch result excluded");
const withheldRoot=await mkdtemp(join(tmpdir(),"payload-withheld-"));
await mkdir(join(withheldRoot,"thread"));
const withheldSrc=join(withheldRoot,"source.jsonl"); await writeFile(withheldSrc,"");
const withheldWal=await EventWal.open(join(withheldRoot,"thread","wal.json"),{space:"payload",threadId:"native",principal:"local.seat",subjectMayExist:false});
calls.length=0;
const withheld=await AguiEmitter.start({endpoint:ep,withholdPayloads:true,wal:withheldWal,subjectFrontier:memorySubjectFrontier(),source:new JsonlFileSource(withheldSrc),map:()=>({runId:"run",events:[runStarted({threadId:"native",runId:"run",timestamp:1}),toolCallStart({toolCallId:"call",toolCallName:"bash",timestamp:2}),toolCallArgs({toolCallId:"call",delta:"withheld-input",timestamp:2}),toolCallEnd({toolCallId:"call",timestamp:3}),toolCallResult({messageId:"result",toolCallId:"call",content:"withheld-output",timestamp:3}),toolResultMarker({toolCallId:"call",isError:false,timestamp:3})]})});
await withheld.pump(); await writeFile(withheldSrc,'{}\n'); await withheld.pump();
assert.deepEqual(calls.map(c=>c.rail),["public"]);
assert.ok(!JSON.stringify(calls).includes("withheld-input"));
assert.ok(!JSON.stringify(calls).includes("withheld-output"));
console.log("PASS explicit withholding retains public status only");

for (const mode of ["missing-api", "missing-stream", "error"] as const) {
  const legacyRoot = await mkdtemp(join(tmpdir(), "payload-legacy-"));
  await mkdir(join(legacyRoot, "thread"));
  const legacySrc = join(legacyRoot, "source.jsonl");
  await writeFile(legacySrc, "");
  const legacyWal = await EventWal.open(join(legacyRoot, "thread", "wal.json"), { space: "payload", threadId: "native", principal: "local.seat", subjectMayExist: false });
  const failure = new Error("authorization/network/config sentinel");
  const legacyEp: EmitterEndpoint = { ...ep, eventPayloadLimit: mode === "missing-api" ? undefined : async () => { if (mode === "error") throw failure; return null; }, publishEventPayload: mode === "missing-api" ? undefined : ep.publishEventPayload };
  calls.length = 0;
  const start = () => AguiEmitter.start({ endpoint: legacyEp, wal: legacyWal, subjectFrontier: memorySubjectFrontier(), source: new JsonlFileSource(legacySrc), map: () => ({ runId: "run", events: [runStarted({ threadId: "native", runId: "run", timestamp: 1 }), toolCallStart({ toolCallId: "call", toolCallName: "bash", timestamp: 2 }), toolCallArgs({ toolCallId: "call", delta: "legacy-private-input", timestamp: 2 }), toolCallEnd({ toolCallId: "call", timestamp: 3 }), toolCallResult({ messageId: "result", toolCallId: "call", content: "legacy-private-output", timestamp: 3 })] }) });
  if (mode === "error") {
    await assert.rejects(start, error => error === failure);
    assert.equal(calls.length, 0);
    continue;
  }
  const legacy = await start();
  await legacy.pump(); await writeFile(legacySrc, "{}\n"); await legacy.pump();
  assert.deepEqual(calls.map(call => call.rail), ["public"]);
  assert.ok(JSON.stringify(calls).includes("bash"));
  assert.ok(!JSON.stringify(calls).includes("legacy-private"));
  assert.deepEqual(legacyWal.payloadCalls, {});
  // A missing rail must not fold a frozen sibling, even if both acknowledgements are durable.
  for (const acked of [false, true]) {
    const frozenWal = await EventWal.open(join(legacyRoot, "thread", `frozen-${acked}.json`), { space: "payload", threadId: "native", principal: "local.seat", subjectMayExist: false });
    const frontier = memorySubjectFrontier();
    await frozenWal.bindSubjectFrontier(frontier);
    await frozenWal.beginSend({ id: `frozen${acked}`, E: 0, seq: 1, sourceCursor: "frozen-cursor", body: [{ kind: "text", text: "status" }], brackets: { run: undefined, text: [], reasoning: [], tools: [] }, payload: { id: `sibling${acked}`, E: 0, body: [{ kind: "text", text: "private" }] } });
    if (acked) { await frozenWal.recordPayloadAck(1); await frozenWal.recordAck(3); }
    const pending = JSON.stringify(frozenWal.pending);
    await assert.rejects(() => AguiEmitter.start({ endpoint: legacyEp, wal: frozenWal, subjectFrontier: frontier, source: new JsonlFileSource(legacySrc), map: () => null }), /previously frozen sibling payload requires an available/);
    assert.equal(JSON.stringify(frozenWal.pending), pending);
  }
}
console.log("PASS legacy adapters and missing streams preserve metadata, failures propagate, frozen siblings refuse recovery");

const sharedRoot = await mkdtemp(join(tmpdir(), "payload-shared-"));
let payloadTip = 0;
let publicTip = 0;
const sharedFrontier = memorySubjectFrontier();
const sharedEp: EmitterEndpoint = { ...ep,
  publishEventPayload: async o => { assert.equal(o.expectedLastSubjectSeq, payloadTip); return { ack: { seq: ++payloadTip, duplicate: false } }; },
  multicastExpecting: async o => { assert.equal(o.expectedLastSubjectSeq, publicTip); return { ack: { seq: ++publicTip, duplicate: false } }; },
};
for (const threadId of ["first", "second"]) {
  await mkdir(join(sharedRoot, threadId));
  const sourcePath = join(sharedRoot, threadId, "source.jsonl");
  await writeFile(sourcePath, "");
  const threadWal = await EventWal.open(join(sharedRoot, threadId, "wal.json"), { space: "payload", threadId, principal: "local.seat", subjectMayExist: false });
  const threadEmitter = await AguiEmitter.start({ endpoint: sharedEp, wal: threadWal, subjectFrontier: sharedFrontier, source: new JsonlFileSource(sourcePath), map: () => ({ runId: "run", events: [runStarted({ threadId, runId: "run", timestamp: 1 }), toolCallStart({ toolCallId: "call", toolCallName: "bash", timestamp: 2 }), toolCallArgs({ toolCallId: "call", delta: "input", timestamp: 2 }), toolCallEnd({ toolCallId: "call", timestamp: 3 })] }) });
  await threadEmitter.pump(); await writeFile(sourcePath, "{}\n"); await threadEmitter.pump();
}
assert.equal(payloadTip, 2);
console.log("PASS same space/principal sibling threads share payload subject frontier");

// A tool call view (SPEC 13.19) shares the frame's budget with the arguments, rides the payload
// rail only, and never stops the event plane.
async function viewRun(o: { label: string; limit: number; name?: string; withhold?: boolean; argsView: unknown; resultView?: unknown; startView?: unknown; delta?: string }) {
  const dir = await mkdtemp(join(tmpdir(), `payload-view-${o.label}-`));
  await mkdir(join(dir, "thread"));
  const sourcePath = join(dir, "source.jsonl");
  await writeFile(sourcePath, "");
  const viewWal = await EventWal.open(join(dir, "thread", "wal.json"), { space: "payload", threadId: "native", principal: "local.seat", subjectMayExist: false });
  const rails: { rail: string; parts: Part[] }[] = [];
  const viewEp: EmitterEndpoint = { ...ep, eventPayloadLimit: async () => o.limit,
    multicastExpecting: async m => { rails.push({ rail: "public", parts: m.parts }); return { ack: { seq: rails.length, duplicate: false } }; },
    publishEventPayload: async m => { rails.push({ rail: "payload", parts: m.parts }); return { ack: { seq: rails.length, duplicate: false } }; } };
  const meta = (view: unknown) => (view === undefined ? {} : { cotal: { view, providerMessageId: "keep" } as never });
  const name = o.name ?? "Edit";
  const viewEmitter = await AguiEmitter.start({ endpoint: viewEp, withholdPayloads: o.withhold === true, wal: viewWal, subjectFrontier: memorySubjectFrontier(), source: new JsonlFileSource(sourcePath), map: () => ({ runId: "run", events: [
    runStarted({ threadId: "native", runId: "run", timestamp: 1 }),
    toolCallStart({ toolCallId: "call", toolCallName: name, timestamp: 2, ...meta(o.startView) }),
    toolCallArgs({ toolCallId: "call", delta: o.delta ?? '{"file_path":"a.ts"}', timestamp: 2, ...meta(o.argsView) }),
    toolCallEnd({ toolCallId: "call", timestamp: 3 }),
    toolCallResult({ messageId: "result", toolCallId: "call", content: "ok", timestamp: 3, ...meta(o.resultView) }),
    toolResultMarker({ toolCallId: "call", isError: false, timestamp: 3 }),
  ] }) });
  await viewEmitter.pump(); await writeFile(sourcePath, "{}\n"); await viewEmitter.pump();
  const events = (rail: string) => rails.filter(r => r.rail === rail).flatMap(r => r.parts.flatMap(p => (p as unknown as { events: Record<string, unknown>[] }).events));
  return { rails, payload: events("payload"), public: events("public"), wal: viewWal };
}
const view = { kind: "edit", title: "Edit a.ts", locations: [{ path: "a.ts" }], diffs: [{ path: "a.ts", oldText: "old-canary", newText: "new-canary" }] };
const argsOf = (events: Record<string, unknown>[]) => events.find(e => e.type === "TOOL_CALL_ARGS") as { delta: string; cotal?: { view?: unknown; providerMessageId?: string } } | undefined;

const fits = await viewRun({ label: "fits", limit: 100000, argsView: view, startView: view, resultView: view });
assert.deepEqual(fits.rails.map(r => r.rail), ["payload", "public"]);
assert.deepEqual(argsOf(fits.payload)?.cotal?.view, view);
assert.equal(argsOf(fits.payload)?.cotal?.providerMessageId, "keep");
assert.ok(!("view" in ((fits.payload.find(e => e.type === "TOOL_CALL_RESULT")?.cotal ?? {}) as object)), "a view on a result is dropped");
assert.ok(!JSON.stringify(fits.public).includes("canary"), "no view reaches the event channel");
assert.ok(fits.public.some(e => e.type === "TOOL_CALL_START" && (e.cotal as { providerMessageId?: string } | undefined)?.providerMessageId === "keep"), "the rest of cotal stays on the start");
console.log("PASS a view that fits rides its TOOL_CALL_ARGS on the payload rail only, with the rest of cotal kept");

const bad = await viewRun({ label: "bad", limit: 100000, argsView: { ...view, rawInput: { secret: "canary" } } });
assert.ok(argsOf(bad.payload) && !("view" in (argsOf(bad.payload)!.cotal ?? {})), "a view outside the closed shape is dropped");
assert.equal(argsOf(bad.payload)?.delta, '{"file_path":"a.ts"}');
assert.ok(!JSON.stringify(bad.rails).includes("canary"));
console.log("PASS a view outside the closed shape is dropped and the arguments kept");

const big = { kind: "edit", title: "Edit a.ts", diffs: [{ path: "a.ts", oldText: null, newText: "v".repeat(4000) }] };
const viewOnly = await viewRun({ label: "view-only", limit: 1500, argsView: big });
assert.deepEqual(viewOnly.rails.map(r => r.rail), ["payload", "public"]);
assert.equal(argsOf(viewOnly.payload)?.delta, '{"file_path":"a.ts"}', "the arguments fit once the view is gone, so they are not cut");
assert.ok(!("view" in (argsOf(viewOnly.payload)?.cotal ?? {})));
assert.ok(!JSON.stringify(viewOnly.rails).includes("cotalPayloadCut"));
console.log("PASS a view that alone overflows the frame is dropped first, and the arguments stay whole");

const both = await viewRun({ label: "both", limit: 1500, argsView: big, delta: JSON.stringify({ content: "a".repeat(4000) }) });
assert.deepEqual(both.rails.map(r => r.rail), ["payload", "public"]);
assert.ok(argsOf(both.payload)?.delta.includes("cotalPayloadCut"), "the arguments are cut");
assert.ok(!("view" in (argsOf(both.payload)?.cotal ?? {})), "no view beside cut arguments");
assert.equal(both.wal.pending, null);
console.log("PASS arguments cut to fit carry no view, and the event plane continues");

const huge = await viewRun({ label: "huge", limit: 1500, argsView: { kind: "edit", title: "Edit a.ts", diffs: [{ path: "a.ts", oldText: null, newText: "h".repeat(2_000_000) }] } });
assert.deepEqual(huge.rails.map(r => r.rail), ["payload", "public"]);
assert.ok(!JSON.stringify(huge.rails).includes("hhhh"));
assert.equal(huge.wal.pending, null);
console.log("PASS a view over its own 1 MiB bound never stops the event plane");

const withheldView = await viewRun({ label: "withheld", limit: 100000, withhold: true, argsView: view });
assert.deepEqual(withheldView.rails.map(r => r.rail), ["public"]);
assert.ok(!JSON.stringify(withheldView.rails).includes("canary"));
console.log("PASS withheld arguments take their view with them");

const ownToolNames = [
  "mcp__cotal__cotal_send",
  "mcp__plugin_cotal_cotal__cotal_inbox",
  "mcp__cotal__cotal_wait",
  "cotal_connect",
  "cotal_disconnect",
  "mcp__plugin_cotal_cotal__cotal_turn_participate",
  "mcp__renamed_server__cotal_inbox",
  "cotal_artifact_fetch",
  "mcp__cotal__cotal_artifact_fetch",
  "mcp__plugin_cotal_cotal__cotal_artifact_fetch",
  "cotal_artifact_send",
  "mcp__cotal__cotal_artifact_send",
  "mcp__plugin_cotal_cotal__cotal_artifact_send",
  "cotal_artifact_unshare",
  "mcp__cotal__cotal_artifact_unshare",
  "mcp__plugin_cotal_cotal__cotal_artifact_unshare",
  "cotal_tags",
  "mcp__cotal__cotal_tags",
  "mcp__plugin_cotal_cotal__cotal_tags",
];
const ownToolRails = [];
for (const name of ownToolNames) {
  const own = await viewRun({ label: name, limit: 100000, name, argsView: view });
  assert.ok(own.public.some(e => e.type === "TOOL_CALL_START" && e.toolCallName === name), name);
  assert.ok(!JSON.stringify(own.public).includes("canary"), name);
  ownToolRails.push({ name, rails: own.rails.map(r => r.rail) });
}
assert.deepEqual(ownToolRails, ownToolNames.map(name => ({ name, rails: ["public"] })));
console.log("PASS registered Cotal tools publish metadata only across host name forms");
{
  const { isCotalPayloadExcludedTool } = await import("../src/event-payload-policy.js");
  assert.equal(isCotalPayloadExcludedTool("cotal_artifact_fetch"), true, "the artifact fetch tool's payload is withheld");
  assert.equal(isCotalPayloadExcludedTool("mcp__cotal__cotal_artifact_fetch"), true, "and in the launch's MCP form");
  assert.equal(isCotalPayloadExcludedTool("mcp__plugin_cotal_cotal__cotal_artifact_fetch"), true, "and in the plugin's MCP form");
  assert.equal(isCotalPayloadExcludedTool("mcp__other__read_file"), false, "a tool this package does not register keeps its payload");
  console.log("PASS the artifact fetch tool is a registered Cotal tool in every name form");

  for (const name of ["cotal_tags", "mcp__cotal__cotal_tags", "mcp__plugin_cotal_cotal__cotal_tags"])
    assert.equal(isCotalPayloadExcludedTool(name), true, name);
  assert.equal(isCotalPayloadExcludedTool("mcp__other__read_file"), false);
  console.log("PASS the channel tags tool is excluded in every name form");

  const catalog = await readFile(new URL("../../../docs/mcp-tools.mdx", import.meta.url), "utf8");
  const names = new Set(Array.from(catalog.matchAll(/^## `(cotal_[a-z0-9_]+)`\s*$/gm), match => match[1]));
  assert.ok(names.has("cotal_tags") && names.has("cotal_send"), "the catalog includes channel tags and send");
  for (const name of names) {
    assert.equal(isCotalPayloadExcludedTool(name), true, name);
    assert.equal(isCotalPayloadExcludedTool(`mcp__cotal__${name}`), true, `mcp__cotal__${name}`);
  }
  console.log(`PASS all ${names.size} documented tools are excluded under their bare and MCP names`);
}

const unregistered = await viewRun({ label: "unregistered", limit: 100000, name: "mcp__other__cotal_unregistered", argsView: view });
assert.deepEqual(unregistered.rails.map(r => r.rail), ["payload", "public"]);
assert.deepEqual(unregistered.payload.map(e => e.type), ["TOOL_CALL_ARGS", "TOOL_CALL_RESULT"]);
console.log("PASS unregistered tools with Cotal-style names still publish payloads");

// The shared builders every connector's mapper calls: each answers a view inside core's shape.
{
  const { boundedView, editView, executeView, patchView, readView, searchView, writeView, fetchView } = await import("../src/tool-view-build.js");
  const { toolViewDefect } = await import("@cotal-ai/core");
  const built = [
    executeView(["bash", "-lc", "npm test"], "shell"), executeView("x\n".repeat(400), "bash"), readView("a.ts", "Read", 12), readView(undefined, "Read"),
    searchView("needle", "Grep", "src"), fetchView("https://example.com", "WebFetch"), editView("a.ts", "Edit", [{ path: "a.ts", oldText: "a", newText: "b" }]),
    writeView("b.ts", "Write", "body"), patchView("*** Begin Patch\n*** Add File: n.ts\n+one\n*** Update File: o.ts\n@@\n-two\n+three\n*** Delete File: d.ts\n*** End Patch", "apply_patch"),
    editView("p".repeat(5000), "Edit"),
  ];
  assert.deepEqual(built.map(v => toolViewDefect(boundedView(v))), built.map(() => undefined));
  assert.equal(Array.from(boundedView(built[1]!)!.title).length, 256);
  assert.deepEqual(patchView("*** Begin Patch\n*** Add File: n.ts\n+one\n*** Update File: o.ts\n@@\n-two\n+three\n*** Delete File: d.ts\n*** End Patch", "apply_patch").diffs,
    [{ path: "n.ts", oldText: null, newText: "one" }, { path: "o.ts", oldText: "two", newText: "three" }, { path: "d.ts", oldText: "", newText: "" }]);
  assert.deepEqual(editView("p".repeat(5000), "Edit"), { kind: "edit", title: "Edit" });
  assert.equal(boundedView({ kind: "edit", title: "t", diffs: [{ path: "a", oldText: null, newText: "\ud800" }] }), undefined);
  console.log("PASS the shared view builders answer views inside core's closed shape");
}
