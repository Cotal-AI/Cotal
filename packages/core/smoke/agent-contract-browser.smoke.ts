/**
 * Core's browser boundary for a reader of the `agent` endpoint (SPEC 13.22), from core's own source.
 *
 * 1. `@cotal-ai/core/agent-contract` bundles alone for a browser target with esbuild, and the bundle
 *    holds no Node built-in, no external import and no package beyond the one RFC 8785 library.
 * 2. The bundle loads in a bare context with no `process`, `require`, `Buffer` or Node module, and
 *    loading it hashes nothing: the context's `crypto.subtle.digest` counts every call.
 * 3. `agentPromptDigestAsync` from that bundle equals the synchronous `agentPromptDigest` on the same
 *    inputs, and refuses what the synchronous one refuses.
 * 4. `agentBrowserContractSource()` generates the agent cluster's validators with
 *    `generateBrowserContracts`, the generated module bundles for a browser, and its validators run
 *    with string code generation disabled. The earlier revision's contract is still identical.
 *
 * Run: pnpm smoke:agent-contract-browser   (no broker)
 */
import { build, type Metafile } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { webcrypto } from "node:crypto";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  AGENT_CLUSTER, AGENT_COMMAND_CANCEL_R18_OUTPUT_SCHEMA, AGENT_COMMAND_STATE_R18_OUTPUT_SCHEMA, AGENT_COMMANDS, AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA,
  AGENT_SENT_ITEM_R18_OUTPUT_SCHEMA, AGENT_SENT_R18_OUTPUT_SCHEMA, agentBrowserContractSource, agentClusterArtifacts, agentPromptDigest, agentPromptDigestAsync, type PromptContent } from "../src/agent-endpoint.js";
import { generateBrowserContracts } from "../src/browser-validators-build.js";
import { buildClusterArtifacts, buildClusterDocument } from "../src/endpoint-cluster.js";

const { check, finish } = createSuite();
const src = (file: string) => fileURLToPath(new URL(`../src/${file}`, import.meta.url));
/** The packages a browser bundle of the subpath may hold. json-canonicalize is RFC 8785 in plain JS. */
const ALLOWED_PACKAGES = new Set(["json-canonicalize"]);
/** Revision 11's closure digest: the node-free schema module and the compiled one must agree on it. */
const REVISION_11_CLOSURE = "sha256:b3a913dac613bf25c36506462469302cc58c3ddcbc1388e6a06dc0301caa0a1f";

function packagesIn(meta: Metafile): string[] {
  const names = new Set<string>();
  for (const input of Object.keys(meta.inputs)) {
    const m = /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (m) names.add(m[1]!);
  }
  return [...names].sort();
}
const nodeInputs = (meta: Metafile) => Object.keys(meta.inputs).filter((p) => p.startsWith("node:"));
const externals = (meta: Metafile) => Object.values(meta.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path));

// ── 1. the subpath bundles alone for a browser ──
const esm = await build({ entryPoints: [src("agent-contract.ts")], bundle: true, platform: "browser", format: "esm", target: "es2022", write: false, metafile: true, logLevel: "silent" });
check("the subpath bundles for platform=browser with no Node built-in", nodeInputs(esm.metafile).length === 0, nodeInputs(esm.metafile));
check("the bundle has no external import", externals(esm.metafile).length === 0, externals(esm.metafile));
check("the bundle holds no package but json-canonicalize", packagesIn(esm.metafile).every((p) => ALLOWED_PACKAGES.has(p)), packagesIn(esm.metafile));
const inputs = Object.keys(esm.metafile.inputs);
check("the bundle reaches none of subjects.ts, canonical.ts, schema-profile.ts or endpoint-cluster.ts",
  !inputs.some((p) => /src\/(subjects|canonical|schema-profile|endpoint-cluster)\.ts$/.test(p)), inputs.filter((p) => p.includes("/src/")));

// ── 2. it loads in a bare context and hashes nothing at load ──
const iife = await build({ entryPoints: [src("agent-contract.ts")], bundle: true, platform: "browser", format: "iife", globalName: "agentContract", target: "es2022", write: false, logLevel: "silent" });
let digests = 0;
const subtle = { digest: (algorithm: string, data: Uint8Array) => { digests++; return webcrypto.subtle.digest(algorithm, data); } };
const page = createContext({ TextEncoder, crypto: { subtle } }, { codeGeneration: { strings: false, wasm: false } });
runInContext(iife.outputFiles[0]!.text, page);
type Bundle = typeof import("../src/agent-contract.js");
const browser = runInContext("agentContract", page) as Bundle;
// The context is its own realm, as a page is: its digest takes values parsed there, never this realm's objects.
const digestInPage = runInContext("(json) => agentContract.agentPromptDigestAsync(JSON.parse(json))", page) as (json: string) => Promise<string>;
check("the bundle loads with no process, require or Buffer", runInContext("typeof process + typeof require + typeof Buffer", page) === "undefinedundefinedundefined");
check("loading the bundle computed no digest", digests === 0, digests);
check("the bundle carries the command names, the cluster revision and the closed schemas as data",
  browser.AGENT_CMD_TURN === "turn" && browser.AGENT_CMD_MODEL_CHOICES === "model-choices" && browser.AGENT_CLUSTER_REVISION === 19 && browser.AGENT_CMD_TURN_NOW === "turn-now" && browser.AGENT_COMMANDS.length === AGENT_COMMANDS.length
  && JSON.stringify(browser.AGENT_COMMANDS) === JSON.stringify(AGENT_COMMANDS) && Object.isFrozen(browser.AGENT_TURN_INPUT_SCHEMA));
check("the bundle carries the AG-UI frame kind", browser.AGUI_FRAME_KIND === "ag-ui.frame" && browser.isAguiFramePart({ kind: "ag-ui.frame", data: {} }) === true);
check("the bundle forms and recognises an event channel from the principal grammar",
  browser.eventChannel({ owner: "u_alice", actor: "coder" }) === "events.u_alice.coder"
  && JSON.stringify(browser.eventChannelPrincipal("events.u_alice.coder")) === JSON.stringify({ owner: "u_alice", actor: "coder" })
  && browser.eventChannelPrincipal("events.my-team.standup") === null && browser.isEventChannel("general") === false);

// ── 2b. the tool call view (SPEC 13.19), checked in the page with no Node ──
const viewDefect = runInContext("(json) => agentContract.toolViewDefect(JSON.parse(json))", page) as (json: string) => string | undefined;
const edit = { kind: "edit", title: "Edit src/a.ts", locations: [{ path: "src/a.ts", line: 3 }], diffs: [{ path: "src/a.ts", oldText: "a", newText: "b" }, { path: "new.ts", oldText: null, newText: "x" }] };
const viewCases: [string, unknown, string | undefined][] = [
  ["an edit with a location and two diffs", edit, undefined],
  ["a bare execute", { kind: "execute", title: "npm test" }, undefined],
  ["a title of 256 astral code points", { kind: "read", title: "\u{1F600}".repeat(256) }, undefined],
  ["a title of 257 code points", { kind: "read", title: "x".repeat(257) }, "title"],
  ["an empty title", { kind: "read", title: "" }, "title"],
  ["an unknown kind", { kind: "browse", title: "t" }, "kind"],
  ["an extra key on the view", { kind: "read", title: "t", rawInput: {} }, "rawInput"],
  ["an extra key on a location", { kind: "read", title: "t", locations: [{ path: "a", column: 2 }] }, "locations[0].column"],
  ["line 0", { kind: "read", title: "t", locations: [{ path: "a", line: 0 }] }, "locations[0].line"],
  ["a fractional line", { kind: "read", title: "t", locations: [{ path: "a", line: 1.5 }] }, "locations[0].line"],
  ["an empty path", { kind: "edit", title: "t", diffs: [{ path: "", oldText: "", newText: "" }] }, "diffs[0].path"],
  ["a diff without newText", { kind: "edit", title: "t", diffs: [{ path: "a", oldText: "x" }] }, "diffs[0].newText"],
  ["a lone surrogate in a diff", { kind: "edit", title: "t", diffs: [{ path: "a", oldText: null, newText: "\ud800" }] }, "diffs[0].newText"],
  ["65 locations", { kind: "read", title: "t", locations: Array.from({ length: 65 }, () => ({ path: "a" })) }, "locations"],
  ["a view over 1 MiB", { kind: "edit", title: "t", diffs: [{ path: "a", oldText: null, newText: "x".repeat(1048576) }] }, ""],
  ["an array", [], ""],
];
const viewMisses = viewCases.flatMap(([label, value, want]) => {
  // A lone surrogate does not survive JSON.stringify as one, so that case is checked in this realm.
  const got = label.includes("lone surrogate") ? browser.toolViewDefect(value) : viewDefect(JSON.stringify(value));
  return got === want ? [] : [{ label, want, got }];
});
check(`toolViewDefect names the right path on all ${viewCases.length} views, in the page`, viewMisses.length === 0, viewMisses);
check("the bundle carries the tool view bounds and kinds", browser.TOOL_VIEW_TITLE_MAX === 256 && browser.TOOL_VIEW_LOCATIONS_MAX === 64 && browser.TOOL_VIEW_DIFFS_MAX === 64
  && browser.TOOL_VIEW_MAX_BYTES === 1048576 && browser.TOOL_VIEW_KINDS.length === 10 && Object.isFrozen(browser.TOOL_VIEW_KINDS));
const schemaDoc = JSON.parse(readFileSync(fileURLToPath(new URL("../../../spec/cotal.schema.json", import.meta.url)), "utf8")) as { definitions: Record<string, { additionalProperties?: boolean; properties: Record<string, { maxLength?: number; maxItems?: number; enum?: string[] }> }> };
const schemaView = schemaDoc.definitions.ToolView;
check("spec/cotal.schema.json gives ToolView closed, with the validator's kinds and bounds",
  schemaView?.additionalProperties === false && schemaDoc.definitions.ToolViewLocation?.additionalProperties === false && schemaDoc.definitions.ToolViewDiff?.additionalProperties === false
  && schemaView.properties.title?.maxLength === browser.TOOL_VIEW_TITLE_MAX && schemaView.properties.locations?.maxItems === browser.TOOL_VIEW_LOCATIONS_MAX
  && schemaView.properties.diffs?.maxItems === browser.TOOL_VIEW_DIFFS_MAX && schemaDoc.definitions.ToolViewLocation?.properties.path?.maxLength === browser.TOOL_VIEW_PATH_MAX
  && JSON.stringify([...(schemaDoc.definitions.ToolViewKind as unknown as { enum: string[] }).enum].sort()) === JSON.stringify([...browser.TOOL_VIEW_KINDS].sort()),
  schemaView);

// ── 3. the async digest equals the synchronous one ──
const base: PromptContent = { kind: "permission", title: "Allow Bash: npm test?", options: [{ id: "allow", label: "Allow", effect: "proceed" }] };
const inputsForParity: PromptContent[] = [
  base,
  { ...base, title: "Zürich \u{1F600} \u00e9\u0301 ⟨tab\there⟩", body: { format: "markdown", text: "# hé\n\n```js\nconsole.log(\"</script>\")\n```" } },
  { ...base, subject: { type: "tool", name: "Bash", input: { kind: "shown", value: { z: 1, a: [1.5, 1e21, -0, 0.1, 2 ** 53], m: { "\u00e9": null, e: true } } }, cwd: "/work" } },
  { ...base, kind: "form", options: [{ id: "send", label: "Send", effect: "proceed", form: "required" }],
    form: { schema: { type: "object", properties: { n: { type: "integer", minimum: 0 }, s: { type: "string", enum: ["x", "y"] } }, required: ["n"] } } },
  { ...base, source: { harness: "claude-code", scope: "main", toolCallId: "toolu_01" }, subject: { type: "com.example.custom", data: { "\u2028": "\u2029" } } },
];
let same = 0;
for (const content of inputsForParity) {
  digests = 0;
  const viaWebCrypto = await digestInPage(JSON.stringify(content));
  if (viaWebCrypto === agentPromptDigest(content) && digests === 1) same++;
  else check(`parity for ${JSON.stringify(content).slice(0, 60)}`, false, { viaWebCrypto, sync: agentPromptDigest(content), digests });
}
check(`agentPromptDigestAsync equals agentPromptDigest on all ${inputsForParity.length} inputs, with one Web Crypto digest each`, same === inputsForParity.length);
const nodeSide = await Promise.all(inputsForParity.map(async (content) => (await agentPromptDigestAsync(content)) === agentPromptDigest(content)));
check("the package root's agentPromptDigestAsync equals agentPromptDigest on the same inputs in Node", nodeSide.every(Boolean), nodeSide);
const lone = { ...base, title: "bad \ud800 half" };
const syncRefuses = (() => { try { agentPromptDigest(lone); return false; } catch (e) { return /lone surrogate/.test((e as Error).message); } })();
const asyncRefuses = await digestInPage(JSON.stringify(lone)).then(() => false, (e: Error) => /lone surrogate/.test(e.message));
check("both refuse a lone surrogate, with the same reason", syncRefuses && asyncRefuses, { syncRefuses, asyncRefuses });

// ── 4. the browser contract source for the agent cluster ──
const source = agentBrowserContractSource();
const afterRevision11 = new Set(["model-choices", "turn-now", "queue", "queue-move", "session-steer", "mcp-templates", "mcp-change", "mcp-change-state"]);
// Revision 19 added `held` to these outputs; every earlier revision shipped them without it.
const beforeRevision19: Record<string, unknown> = {
  "command-cancel": AGENT_COMMAND_CANCEL_R18_OUTPUT_SCHEMA, "command-state": AGENT_COMMAND_STATE_R18_OUTPUT_SCHEMA,
  sent: AGENT_SENT_R18_OUTPUT_SCHEMA, "sent-item": AGENT_SENT_ITEM_R18_OUTPUT_SCHEMA,
};
const previousCommands = AGENT_COMMANDS.filter(c => !afterRevision11.has(c.name))
  .map(c => c.name === "native-controls" ? { ...c, output: AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA }
    : c.name in beforeRevision19 ? { ...c, output: beforeRevision19[c.name] } : c);
const previous = buildClusterArtifacts(buildClusterDocument(AGENT_CLUSTER.urn, 11, previousCommands));
check("the legacy native-controls output and original command set reproduce the full shipped revision 11 closure", previous.closureDigest === REVISION_11_CLOSURE, previous.closureDigest);
check("the source names the current cluster's closure digest", source.clusterDigest === agentClusterArtifacts().closureDigest, source.clusterDigest);
check("the source's document is the cluster document", JSON.stringify(source.document) === JSON.stringify(AGENT_CLUSTER) && source.label === "ai.cotal.agent@19");
const generated = generateBrowserContracts([source]);
const pinned = new Set(source.document.commands.flatMap((c) => [c.inputDigest, c.outputDigest]));
check("the generator accepts the source: one cluster, one validator per distinct schema", generated.clusters === 1 && generated.closures === pinned.size, { clusters: generated.clusters, closures: generated.closures, distinct: pinned.size });
const contracts = await build({
  stdin: { contents: generated.text, loader: "js", resolveDir: fileURLToPath(new URL("..", import.meta.url)) },
  bundle: true, platform: "browser", format: "iife", globalName: "agentValidators", target: "es2022", write: false, metafile: true, logLevel: "silent",
  plugins: [{ name: "core-src", setup(b) { b.onResolve({ filter: /^@cotal-ai\/core\/contract-validator$/ }, () => ({ path: src("contract-validator.ts") })); } }],
});
check("the generated validators bundle for platform=browser with no Node built-in or external import",
  nodeInputs(contracts.metafile).length === 0 && externals(contracts.metafile).length === 0, { node: nodeInputs(contracts.metafile), external: externals(contracts.metafile) });
const strict = createContext({ TextEncoder, TextDecoder, URL }, { codeGeneration: { strings: false, wasm: false } });
runInContext(contracts.outputFiles[0]!.text, strict);
type Validators = { contracts: { validators: Record<string, (v: unknown) => boolean>; clusters: Record<string, { commands: { name: string; inputDigest: string; outputDigest: string }[] }> } };
const { validators, clusters } = (runInContext("agentValidators", strict) as Validators).contracts;
const turn = clusters[source.clusterDigest]?.commands.find((c) => c.name === "turn");
const validTurn = turn ? validators[turn.inputDigest]?.({ text: "hi", images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }] }) : undefined;
const openTurn = turn ? validators[turn.inputDigest]?.({ text: "hi", extra: 1 }) : undefined;
check("with string code generation disabled, the turn validator admits a valid turn and refuses an undeclared field", validTurn === true && openTurn === false, { validTurn, openTurn });

const turnNow = clusters[source.clusterDigest]?.commands.find((c) => c.name === "turn-now");
const turnNowIn = turnNow && validators[turnNow.inputDigest];
const id = "a".repeat(26), key = "k".repeat(16);
check("the generated turn-now validator accepts either text or a queued id and refuses a mixed input",
  turnNowIn?.({ text: "hi", key }) === true && turnNowIn?.({ id, key }) === true
  && turnNowIn?.({ id, text: "hi", key }) === false && turnNowIn?.({ id, images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }], key }) === false);

const choices = clusters[source.clusterDigest]?.commands.find(c => c.name === "model-choices");
const modelAnswer = { runtime: { id: "process", startedAt: 1 }, items: [{ model: "fixture/one", variants: ["high"] }], more: false };
const modelIn = choices && validators[choices.inputDigest], modelOut = choices && validators[choices.outputDigest];
check("model choice input accepts only a bounded search, not a path or native request",
  modelIn?.({ query: " fixture one " }) === true && modelIn?.({ query: "a".repeat(257) }) === false && modelIn?.({ path: "test" }) === false);
check("model choice output admits IDs but refuses provider configuration or oversized results",
  modelOut?.(modelAnswer) === true && modelOut?.({ ...modelAnswer, items: [{ ...modelAnswer.items[0], settings: { opaque: true } }] }) === false &&
  modelOut?.({ ...modelAnswer, items: Array.from({ length: 33 }, () => modelAnswer.items[0]) }) === false);

const queue = clusters[source.clusterDigest]?.commands.find(c => c.name === "queue");
const move = clusters[source.clusterDigest]?.commands.find(c => c.name === "queue-move");
const queueAnswer = { runtime: modelAnswer.runtime, seq: 1, order: [{ id, kind: "turn" }] };
check("generated queue validators accept a closed order and one move target",
  queue !== undefined && move !== undefined && validators[queue.inputDigest]?.({}) === true
  && validators[queue.outputDigest]?.(queueAnswer) === true
  && validators[queue.outputDigest]?.({ ...queueAnswer, extra: true }) === false
  && validators[move.inputDigest]?.({ id, key, to: "front" }) === true
  && validators[move.inputDigest]?.({ id, key, before: "b".repeat(26), to: "front" }) === false
  && validators[move.outputDigest]?.({ id, ...queueAnswer }) === true);

finish();
