/**
 * The run usage block, from the ledger a connector keeps to the frame the emitter writes.
 *
 * The holder, the emitter, the WAL and the egress fence are the shipped ones. Only the broker is an
 * instrument that records what it was asked to publish, so each claim is read off the frame that
 * would leave: the closing event carries the block, `model` included, byte for byte, and the fence
 * calls the frame clean.
 *
 * Run: pnpm smoke:agui-run-usage
 */
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Part } from "@cotal-ai/core";
import { createSuite, memorySubjectFrontier } from "@cotal-ai/smoke-kit";
import { AGUI_EVENT_TYPE, AGUI_PROTOCOL, applyAguiEgressPolicy, frozenBodyEgressVerdict, markAppEnded, runError, runFinished, runStarted, type AguiEvent, type AguiFrame, type CotalMeta } from "../src/agui.js";
import { AguiEmitter } from "../src/agui-emitter.js";
import { AguiEmitterHolder } from "../src/agui-holder.js";
import { JsonlFileSource } from "../src/durable-source.js";
import { EventWal } from "../src/event-wal.js";
import { RunUsageLedger, runUsageMeta } from "../src/run-usage.js";
import { MODEL_FAMILIES, MODEL_VERSION_LETTERS, MODEL_WORDS, usageModel } from "../src/usage-model.js";

const { check, finish } = createSuite();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

class FakeEndpoint {
  readonly principal = { owner: "local", actor: "aaa" };
  readonly actorIsEphemeral = false;
  maxPayload = 4096;
  published: Part[][] = [];
  async assertExpectationSemantics(): Promise<void> {}
  encodedSize(o: { channel: string; parts: Part[]; id: string; expectedLastSubjectSeq: number }): number {
    return Buffer.byteLength(JSON.stringify(o), "utf8") + 64;
  }
  async multicastExpecting(o: { channel: string; parts: Part[]; id: string; expectedLastSubjectSeq: number }): Promise<{ ack: { seq: number; duplicate: boolean } }> {
    this.published.push(o.parts);
    return { ack: { seq: this.published.length, duplicate: false } };
  }
}

const FULL = { inputTokens: 1200, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 80, reasoningTokens: 30, costUsd: 0.0123, model: "claude-sonnet-5-5" };

// ledger: a run's steps are summed, and only when every one of them is final
{
  const meta = runUsageMeta([
    { input: 1000, cacheRead: 800, cacheWrite: 50, output: 40, reasoning: 10, costUsd: 0.01, model: "claude-sonnet-5-5" },
    { input: 200, cacheRead: 100, cacheWrite: 50, output: 40, reasoning: 20, costUsd: 0.0023, model: "claude-opus-4-1-20250805" },
  ]);
  check("ledger: counts are summed over the steps and the model is the last step's",
    JSON.stringify(meta) === JSON.stringify({ usage: { inputTokens: 1200, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 80, reasoningTokens: 30, costUsd: 0.0123, model: "claude-opus-4-1-20250805" } }), meta);
  check("ledger: a count no step reported is omitted, not zero",
    JSON.stringify(runUsageMeta([{ input: 5, output: 2 }])) === JSON.stringify({ usage: { inputTokens: 5, outputTokens: 2 } }));
  check("ledger: steps that reported nothing give no block", runUsageMeta([{}, {}]) === undefined && runUsageMeta([]) === undefined);
  check("ledger: a cache total above the input it is part of is dropped, not published",
    JSON.stringify(runUsageMeta([{ input: 10, cacheRead: 50, output: 3 }])) === JSON.stringify({ usage: { inputTokens: 10, outputTokens: 3 } }));
  check("ledger: a negative or non-finite count is not a report", runUsageMeta([{ input: -1, output: Number.NaN }]) === undefined);

  const ledger = new RunUsageLedger("resumed");
  ledger.attach("r1", "s1", { final: true, usage: { input: 10, output: 5 } });
  ledger.attach("r1", "s2", { final: false, usage: { input: 1, output: 1 } });
  check("ledger: a run with a step still being written reports no block", ledger.meta("r1") === undefined);
  ledger.refresh("s2", { final: true, usage: { input: 20, output: 7 } });
  check("ledger: a refreshed step replaces its earlier reading instead of adding to it",
    JSON.stringify(ledger.meta("r1")) === JSON.stringify({ usage: { inputTokens: 30, outputTokens: 12 } }), ledger.meta("r1"));
  ledger.refresh("never-attached", { final: true, usage: { input: 999 } });
  ledger.attach("r2", "s3", { final: true, usage: { input: 3, output: 1 } });
  check("ledger: a second run carries its own numbers, not a running total",
    JSON.stringify(ledger.meta("r2")) === JSON.stringify({ usage: { inputTokens: 3, outputTokens: 1 } }) && ledger.meta("r1") !== undefined);
  const partial = new RunUsageLedger();
  partial.attach("r", "s1", { final: true, usage: { input: 10, output: 5, model: "claude-sonnet-5-5" } });
  partial.attach("r", "s2", { final: true });
  check("ledger: a run whose last step has no usage reports nothing, not the sum of the others", partial.meta("r") === undefined, partial.meta("r"));
  const first = new RunUsageLedger();
  first.attach("r", "s1", { final: true });
  first.attach("r", "s2", { final: true, usage: { input: 10, output: 5 } });
  check("ledger: a run whose first step has no usage reports nothing either", first.meta("r") === undefined, first.meta("r"));
  const gated = new RunUsageLedger();
  gated.attach("r", "s1", { final: true, usage: { input: 10, output: 5 } });
  gated.attach("r", "gate", { final: true, guard: true });
  check("ledger: a guard reading gates a run without being a step that needs usage", same(gated.meta("r")?.usage, { inputTokens: 10, outputTokens: 5 }), gated.meta("r"));
  const begun = new RunUsageLedger();
  begun.attach("r", "s1", { final: true, usage: { input: 10, output: 5 } });
  begun.begin("r", "s2");
  check("ledger: a step that has begun and has no reading yet makes the run report nothing", begun.meta("r") === undefined, begun.meta("r"));
  begun.begin("r", "s2");
  check("ledger: begin again changes nothing", begun.meta("r") === undefined);
  begun.attach("r", "s2", { final: true, usage: { input: 20, output: 7 } });
  check("ledger: the step's reading completes the run", same(begun.meta("r")?.usage, { inputTokens: 30, outputTokens: 12 }), begun.meta("r"));
  begun.begin("r", "s2");
  check("ledger: a step already read keeps its reading when it is begun again", same(begun.meta("r")?.usage, { inputTokens: 30, outputTokens: 12 }), begun.meta("r"));
  const hands = new RunUsageLedger();
  hands.attach("r", "s1", { final: true, usage: { input: 10, output: 5 }, continues: true });
  check("ledger: a run whose last step continues, such as into a tool call, reports nothing", hands.meta("r") === undefined, hands.meta("r"));
  hands.attach("r", "s2", { final: true, usage: { input: 20, output: 7 } });
  check("ledger: and reports every step once its last step does not continue", same(hands.meta("r")?.usage, { inputTokens: 30, outputTokens: 12 }), hands.meta("r"));
  const middle = new RunUsageLedger();
  middle.attach("r", "s1", { final: true, usage: { input: 10, output: 5 }, continues: true });
  middle.attach("r", "s2", { final: true, usage: { input: 20, output: 7 }, continues: true });
  middle.attach("r", "s3", { final: true, usage: { input: 1, output: 1 } });
  check("ledger: only the last step's continuing counts, since each earlier one was followed by a step that reported", same(middle.meta("r")?.usage, { inputTokens: 31, outputTokens: 13 }), middle.meta("r"));
  ledger.forget("r1");
  check("ledger: a forgotten run holds nothing, and the run open at start reports none",
    ledger.meta("r1") === undefined && new RunUsageLedger("r9").meta("r9") === undefined);
}

// model: the closed rule every connector's value passes through (src/usage-model.ts holds the grammar and the lists)
{
  /** Every entry of the family list, the word list and the letter list, each with the name that keeps it. */
  const FAMILY_CELLS: Record<string, string> = {
    claude: "claude-sonnet-5-5", gpt: "gpt-6.2-sol", chatgpt: "chatgpt-4o-latest", o: "o3", codex: "codex-mini-latest",
    gemini: "gemini-2.5-flash-lite", gemma: "gemma-3-27b", grok: "grok-4", glm: "glm-4.6", llama: "llama-3.3-70b-instruct",
    mistral: "mistral-large-latest", codestral: "codestral-latest", devstral: "devstral-small", magistral: "magistral-medium",
    ministral: "ministral-8b", pixtral: "pixtral-large", qwen: "qwen2.5-coder:32b", qwq: "qwq-32b", deepseek: "deepseek-chat-v3.1",
    kimi: "kimi-k2", minimax: "minimax-m1", nova: "nova-pro", command: "command-r-plus", phi: "phi-4-mini", sonar: "sonar-pro",
  };
  const WORD_CELLS: Record<string, string> = {
    opus: "claude-opus-4-1-20250805", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5", fable: "claude-fable-5-2",
    mythos: "claude-mythos-5-2", mini: "gpt-4o-mini", nano: "gpt-5-nano", micro: "nova-micro", pro: "gemini-2.5-pro",
    max: "qwen-max", plus: "qwen-plus", ultra: "gemini-1.0-ultra", flash: "gemini-2.5-flash", lite: "gemini-2.5-flash-lite",
    turbo: "gpt-4-turbo", preview: "gemini-2.5-pro-preview", latest: "chatgpt-4o-latest", exp: "gemini-2.0-flash-exp",
    thinking: "gemini-2.0-flash-thinking-exp", reasoning: "grok-4-fast-reasoning", reasoner: "deepseek-reasoner", high: "o3-mini-high",
    medium: "magistral-medium", fast: "grok-4-fast", chat: "deepseek-chat", instruct: "llama-3.3-70b-instruct", coder: "qwen2.5-coder",
    code: "grok-code-fast-1", codex: "gpt-5-codex", vision: "llama-3.2-11b-vision", large: "mistral-large-latest", small: "devstral-small",
    sol: "gpt-6.2-sol", air: "glm-4-air", long: "glm-4-long", beta: "grok-beta", free: "glm-4.5-air:free", premier: "nova-premier",
    r: "command-r-plus",
  };
  const LETTER_CELLS: Record<string, string> = { v: "deepseek-chat-v3.1", k: "kimi-k2", r: "deepseek-r1", m: "minimax-m1" };
  const entryCells = (cells: Record<string, string>, list: Iterable<string>): { missing: string[]; extra: string[]; dropped: string[] } => {
    const listed = [...list];
    return {
      missing: listed.filter((x) => cells[x] === undefined),
      extra: Object.keys(cells).filter((x) => !listed.includes(x)),
      dropped: Object.values(cells).filter((name) => usageModel(name) !== name),
    };
  };
  const families = entryCells(FAMILY_CELLS, MODEL_FAMILIES), words = entryCells(WORD_CELLS, MODEL_WORDS), letters = entryCells(LETTER_CELLS, MODEL_VERSION_LETTERS);
  check(`model: every one of the ${MODEL_FAMILIES.size} families on the list has a kept cell, and each cell is published unchanged`,
    families.missing.length === 0 && families.extra.length === 0 && families.dropped.length === 0, families);
  check(`model: every one of the ${MODEL_WORDS.size} words on the list has a kept cell, and each cell is published unchanged`,
    words.missing.length === 0 && words.extra.length === 0 && words.dropped.length === 0, words);
  check("model: every letter a version token may start with has a kept cell, and each cell is published unchanged",
    letters.missing.length === 0 && letters.extra.length === 0 && letters.dropped.length === 0, letters);
  check("model: each kept cell contains the list entry it is the cell for",
    Object.entries({ ...FAMILY_CELLS, ...WORD_CELLS }).every(([entry, name]) => name.includes(entry)), "an example does not contain its list entry");
  const unchanged = ["o4-mini", "llama3.1", "claude-sonnet-4@20250514", "us.anthropic.claude-sonnet-4-20250514-v1:0", "anthropic.claude-sonnet-4-20250514-v1:0", "gpt-1234567"];
  check("model: names with a date suffix, a cloud prefix, a version directly after the family and a bare number of up to 8 digits are published unchanged",
    unchanged.every((n) => usageModel(n) === n), unchanged.map((n) => [n, usageModel(n)]).filter(([n, m]) => n !== m));
  const cutCases: [string, string][] = [
    ["cliproxy/claude-sonnet-5-5", "claude-sonnet-5-5"], ["anthropic/claude-sonnet-4.5", "claude-sonnet-4.5"],
    ["projects/acme-prod-482910/locations/us-east5/publishers/anthropic/models/claude-sonnet-4@20250514", "claude-sonnet-4@20250514"],
  ];
  check("model: a provider, a project path and a Vertex path are cut at the last / and the model is published",
    cutCases.every(([input, out]) => usageModel(input) === out), cutCases.map(([i]) => [i, usageModel(i)]));
  const NONE: Record<string, string[]> = {
    "a deployment name or gateway alias": ["my-gpt4-prod", "acme-claude", "prod-eu-1"],
    "a family with an unknown word": ["gpt-acme-prod", "claude-internal-build"],
    "a family followed by an unlisted letter and digits": ["gpt-u1234567", "claude-x9"],
    "a Bedrock application inference profile id": ["arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/ab12cd34ef56"],
    "a fine-tune": ["ft:gpt-4o-2024-08-06:acme-org:proj:9abc", "fireworks/accounts/acme-corp/models/ft-1", "curie:ft-acme-2023-01-01"],
    "a key-shaped string": ["sk-proj-abcdef0123456789"],
    "a credentialed host": ["user:secret@host"],
    "an arn:local, even behind a provider, a trailing slash and an empty string": ["amazon-bedrock/arn:local", "arn:local", "anthropic/", ""],
    "upper case, a space and 129 characters": ["Claude-Sonnet-5-5", "claude sonnet", "m".repeat(129)],
    "nine tokens": ["gpt-1-2-3-4-5-6-7-8-9"],
    "a 9-digit version token": ["gpt-123456789"],
    "a run of 9 digits after a dot, or stuck to a family": ["gpt-4.123456789", "qwen123456789", "qwen1.123456789", "claude-sonnet-5.5.123456789"],
    "two suffixes": ["gpt-4o:free@20250101"],
    "o alone and o with a word": ["o", "o-mini"],
    "a family that is not on the list": ["mixtral-8x7b"],
  };
  for (const [what, inputs] of Object.entries(NONE))
    check(`model: ${what} names no model`, inputs.every((n) => usageModel(n) === undefined), inputs.map((n) => [n, usageModel(n)]).filter(([, m]) => m !== undefined));
  check("model: a non-string names no model", usageModel(42) === undefined && usageModel(undefined) === undefined && usageModel(null) === undefined && usageModel({}) === undefined);
  check("model: the edges of the grammar: an empty token, a lone family, two prefixes, a bare suffix, 8 and 9 character tails",
    usageModel("gpt-") === undefined && usageModel("-gpt") === undefined && usageModel("gpt--4") === undefined && usageModel("gpt") === "gpt"
    && usageModel("eu.us.claude-sonnet-4") === undefined && usageModel("anthropic.") === undefined && usageModel("gpt-4@2025") === undefined
    && usageModel("gpt-12345678ab") === "gpt-12345678ab" && usageModel("gpt-12345678abc") === undefined && usageModel("gpt-4ooo") === undefined);
  const policed2 = (model: string) => (applyAguiEgressPolicy([runFinished({ threadId: "t", runId: "r", timestamp: 1, cotal: { usage: { inputTokens: 1, model } } })].map(markAppEnded))[0] as { cotal?: { usage?: { inputTokens?: number; model?: string } } }).cotal?.usage;
  const viaPolicy = [...unchanged, "claude-sonnet-5-5", "o3", "glm-4.5-air:free"].filter((n) => policed2(n)?.model !== n || policed2(n)?.inputTokens !== 1);
  check("model: through the egress policy, names the rule emits unchanged keep their model and their counts", viaPolicy.length === 0, viaPolicy);
  const policyCut = cutCases.filter(([input, out]) => policed2(input)?.model !== out);
  check("model: through the egress policy, a path is cut at the last / and the model is published", policyCut.length === 0, policyCut);
  const policyNone = Object.values(NONE).flat().filter((n) => { const u = policed2(n); return u === undefined || "model" in u || u.inputTokens !== 1; });
  check("model: through the egress policy, every name that names no model loses the model and keeps the counts", policyNone.length === 0, policyNone);
  const ADDRESS_SHAPED = ["gpt-10.24.88.199", "gpt-123456.789012", "gpt-123456-789012", "qwen2.5.1.7", "claude-sonnet-123456-789012"];
  const addressBad = ADDRESS_SHAPED.filter((n) => usageModel(n) !== undefined || (policed2(n) !== undefined && "model" in policed2(n)!));
  check("model: a number with more than two dotted groups, or two adjacent groups of 6 or more digits, is not a model version, also through the egress policy",
    addressBad.length === 0, addressBad);
  const REAL_SHAPES = ["claude-opus-4-1-20250805", "claude-3-5-sonnet-20241022", "gpt-4.1", "llama-3.3-70b-instruct", "gemini-2.5-flash-lite", "qwen2.5-coder:32b", "us.anthropic.claude-sonnet-4-20250514-v1:0", "gpt-1234567"];
  check("model: the two address-shape rules refuse no name the lists and the dated forms accept", REAL_SHAPES.every((n) => usageModel(n) === n), REAL_SHAPES.filter((n) => usageModel(n) !== n));
  const STILL_PASS = ["o12345678", "org/o482910", "claude-v12345678az", "claude-sonnet-4@12345678", "private-org/claude"];
  check("model: limits the PR states, pinned: a name that has the public shape of a model passes whatever it really is (a single-letter family with a long number, a version token with 8 digits and 2 letters, any 8 digits after @, a bare family after a path)",
    STILL_PASS.every((n) => usageModel(n) !== undefined), STILL_PASS.filter((n) => usageModel(n) === undefined));
  const SLASH_JOINED: [string, string][] = [["acme-corp/gpt-4o", "gpt-4o"], ["org-123/proj-9/gpt-4o", "gpt-4o"]];
  const OTHER_JOINED = ["acme-corp.gpt-4o", "acme-corp:gpt-4o", "acme-corp@gpt-4o", "gpt-4o@acme-corp", "gpt-4o:acme-corp", "gpt-4o-acme-corp", "us.acme.claude-sonnet-4", "openai.acme.gpt-4o"];
  const slashBad = SLASH_JOINED.filter(([input, out]) => usageModel(input) !== out || policed2(input)?.model !== out || policed2(input)?.inputTokens !== 1);
  check("model: no account, project or organisation part rides on the model value for a provider without ARNs: a part joined with / is cut and the model is published, also through the egress policy",
    slashBad.length === 0, slashBad);
  const otherBad = OTHER_JOINED.filter((n) => { const u = policed2(n); return usageModel(n) !== undefined || u === undefined || "model" in u || u.inputTokens !== 1; });
  check("model: no account, project or organisation part rides on the model value for a provider without ARNs: a part joined with anything but / gives no model and keeps the counts, also through the egress policy",
    otherBad.length === 0, otherBad);
  const lastPrivate = runUsageMeta([{ input: 10, output: 5, model: "claude-sonnet-5-5" }, { input: 4, output: 2, model: "acme-private-deploy" }]);
  check("model: when the last step's model is not one the rule emits, the block names none, not an earlier step's", same(lastPrivate, { usage: { inputTokens: 14, outputTokens: 7 } }), lastPrivate);
  const lastNamed = runUsageMeta([{ input: 10, output: 5, model: "acme-private-deploy" }, { input: 4, output: 2, model: "claude-sonnet-5-5" }]);
  check("model: a private earlier step does not hide the last step's model when that one is emitted", same(lastNamed, { usage: { inputTokens: 14, outputTokens: 7, model: "claude-sonnet-5-5" } }), lastNamed);
  const noName = runUsageMeta([{ input: 10, output: 5, model: "arn:local" }]);
  check("model: an arn: value with no / keeps the counts and names no model", same(noName, { usage: { inputTokens: 10, outputTokens: 5 } }), noName);
  const bad = runUsageMeta([{ input: 10, output: 5, model: "my-gpt4-prod" }]);
  check("model: counts are still reported when the model is omitted", same(bad, { usage: { inputTokens: 10, outputTokens: 5 } }), bad);
  const reduced = runUsageMeta([{ input: 10, output: 5, model: "cliproxy/claude-sonnet-5-5" }]);
  check("model: runUsageMeta cuts a model at the last / before it reaches the block", same(reduced, { usage: { inputTokens: 10, outputTokens: 5, model: "claude-sonnet-5-5" } }), reduced);
  const finished = (cotal: CotalMeta, marked = true) => { const e = runFinished({ threadId: "t", runId: "r", timestamp: 1, cotal }); return marked ? markAppEnded(e) : e; };
  const [policed] = applyAguiEgressPolicy([finished({ usage: { inputTokens: 1, model: "cliproxy/claude-sonnet-5-5" } })]);
  check("model: the egress policy cuts a model a connector's own meta carried and publishes no appEnded mark", same((policed as { cotal?: unknown }).cotal, { usage: { inputTokens: 1, model: "claude-sonnet-5-5" } }), policed);
  const [dropped] = applyAguiEgressPolicy([finished({ usage: { inputTokens: 1, model: "x".repeat(200) } })]);
  check("model: the egress policy omits an unfit model and keeps the counts", same((dropped as { cotal?: unknown }).cotal, { usage: { inputTokens: 1 } }), dropped);
  const [empty] = applyAguiEgressPolicy([finished({ usage: { model: "x".repeat(200) } })]);
  check("model: a block whose only member was an unfit model is no block", !("cotal" in (empty as object)), empty);
  const [kept] = applyAguiEgressPolicy([finished({ tsSource: "arrival", usage: { model: "my-gpt4-prod" } })]);
  check("model: an unfit-only block leaves the event's other cotal members", same((kept as { cotal?: unknown }).cotal, { tsSource: "arrival" }), kept);
  const [undef] = applyAguiEgressPolicy([finished({ usage: { inputTokens: undefined, outputTokens: undefined } as never })]);
  check("usage: a block whose members are all undefined is no block, not an empty object", !("cotal" in (undef as object)), undef);
  const [mixed] = applyAguiEgressPolicy([finished({ usage: { inputTokens: "5", outputTokens: 3, cacheReadTokens: -1, costUsd: Number.NaN, model: "claude-sonnet-5-5", secret: "x" } as never })]);
  check("usage: only finite non-negative numbers and a fit model survive, and an unknown member is dropped", same((mixed as { cotal?: unknown }).cotal, { usage: { outputTokens: 3, model: "claude-sonnet-5-5" } }), mixed);
  const [stray] = applyAguiEgressPolicy([markAppEnded(runFinished({ threadId: "t", runId: "r", timestamp: 1 }))]);
  check("usage: a finish marked appEnded with no usage loses only the mark", !("cotal" in (stray as object)), stray);
  const [onStart] = applyAguiEgressPolicy([{ ...runStarted({ threadId: "t", runId: "r", timestamp: 1 }), cotal: { appEnded: true, usage: { inputTokens: 1 } } } as AguiEvent]);
  check("usage: an event that is not a RUN_FINISHED loses usage and the mark, whatever it was handed", !("cotal" in (onStart as object)), onStart);
  const [unmarked] = applyAguiEgressPolicy([finished({ usage: { inputTokens: 1 } }, false)]);
  check("usage: a finish the app did not end loses its usage at egress", !("cotal" in (unmarked as object)), unmarked);
  const [errored] = applyAguiEgressPolicy([markAppEnded(runError({ message: "x", timestamp: 1, cotal: { usage: { inputTokens: 1 } } })) as never]);
  check("usage: a RUN_ERROR never carries usage, marked or not", !("cotal" in (errored as object)), errored);
  const [stamp] = applyAguiEgressPolicy([finished({ tsSource: "arrival", runIdSource: "connector" } as CotalMeta)]);
  check("usage: the appEnded mark never leaves, and other members stay", same((stamp as { cotal?: unknown }).cotal, { tsSource: "arrival", runIdSource: "connector" }), stamp);
  const frozen = (cotal: unknown, type = "RUN_FINISHED") => ({ kind: "ag-ui.frame", protocol: AGUI_PROTOCOL, threadId: "t", runId: "r", epoch: "e", seq: 0, events: [type === "RUN_ERROR" ? { type, message: "run failed", cotal } : { type, threadId: "t", runId: "r", cotal }] }) as unknown as Part;
  const verdict = (cotal: unknown, type?: string) => frozenBodyEgressVerdict([frozen(cotal, type)]);
  const replayNone = Object.values(NONE).flat().filter((n) => verdict({ usage: { inputTokens: 1, model: n } }) !== "usage-model");
  check("model: a frozen frame carrying any name that names no model is refused on replay", replayNone.length === 0, replayNone);
  check("model: a frozen frame carrying an unfit model is refused on replay", verdict({ usage: { inputTokens: 1, model: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/x" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: "m-123456789012" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: "a b" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: 7 } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: "a/b" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: "cliproxy/claude-sonnet-5-5" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: "my-gpt4-prod" } }) === "usage-model");
  check("usage: a frozen frame carrying an appEnded mark, an empty block or usage on a RUN_ERROR is refused on replay", verdict({ appEnded: true }) === "usage-model" && verdict({ usage: {} }) === "usage-model" && verdict({ usage: { inputTokens: 1 } }, "RUN_ERROR") === "usage-model");
  const startFrame = (cotal: unknown) => ({ kind: "ag-ui.frame", protocol: AGUI_PROTOCOL, threadId: "t", runId: "r", epoch: "e", seq: 0, events: [{ type: "RUN_STARTED", threadId: "t", runId: "r", cotal }] }) as unknown as Part;
  check("usage: a frozen frame carrying usage on an event that is not a RUN_FINISHED is refused on replay", frozenBodyEgressVerdict([startFrame({ usage: { inputTokens: 1 } })]) === "usage-model");
  check("usage: a frozen frame whose usage holds a non-numeric count or an unknown member is refused on replay", verdict({ usage: { inputTokens: "5" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, secret: "x" } }) === "usage-model" && verdict({ usage: { inputTokens: -1 } }) === "usage-model" && verdict({ usage: "x" }) === "usage-model");
  check("model: a frozen frame carrying a clean model, or none, replays clean", verdict({ usage: { inputTokens: 1, model: "claude-sonnet-5-5" } }) === "clean" && verdict({ usage: { inputTokens: 1 } }) === "clean" && verdict(undefined) === "clean");
}

// the published 0.198.0 reader, vendored byte for byte (fixtures/published-0.198.0/README.md), run on frames built here by the shipped
// egress policy around hand-made events; the frames the real emitter wrote are read by it in the wire cells further down
{
  const dir0 = new URL("./fixtures/published-0.198.0/", import.meta.url);
  const sha = createHash("sha256").update(readFileSync(new URL("agui.js", dir0))).digest("hex");
  check("published reader: the vendored file is the one the note records, so an edit to it turns this red", sha === "b271cc9e776bb876c4d381abd167a942534c5b3076c3da8cc2a6fec631e7ac63", sha);
  // The four constants the frozen reader takes from core (frame kind, event types, isAguiFramePart, toolViewDefect)
  // come from this workspace's BUILT core. These are the sha256 of the three files that carry them, taken from
  // `package/dist/` of the published @cotal-ai/core@0.198.0 tarball (integrity in fixtures/published-0.198.0/README.md).
  const coreDist = dirname(fileURLToPath(import.meta.resolve("@cotal-ai/core")));
  const released: Record<string, string> = {
    "agui-kind.js": "f7833bf907a0619bf7af37811dede91d76b368503869ac3eccfb30f6bf05d3af",
    "tool-view.js": "67c7188207d897ea2ae5512a2ae796371bfaae3e573b8576eb2a2bbf29badf40",
    "canonical-json.js": "6c003824c6ccb7cee5b808d52800be3f356b93622409d9d3e42023b4d24dffb1",
  };
  for (const [file, expected] of Object.entries(released)) {
    const actual = createHash("sha256").update(readFileSync(join(coreDist, file))).digest("hex");
    check(`published reader: the frozen reader still runs on 0.198.0's own core module ${file}`, actual === expected,
      `the frozen 0.198.0 reader no longer runs on 0.198.0's own modules: this workspace's built core ${file} is ${actual}, not the release's ${expected}. Decide whether to vendor the release's core modules after all, or to drop this cell with the reader.`);
  }
  type Old = {
    AguiBrackets: new () => { accept(e: unknown): void; readonly runId?: string };
    parseAguiFrame(part: unknown): { events: unknown[] };
    extraPropertyPath(part: Record<string, unknown>): string | undefined;
    frozenBodyEgressVerdict(body: readonly unknown[]): string;
    applyAguiEgressPolicy(events: readonly unknown[]): { type: string; cotal?: unknown }[];
  };
  const old = (await import(new URL("agui.js", dir0).href)) as unknown as Old;
  const frameOf = (events: unknown[]): Part => ({ kind: "ag-ui.frame", protocol: AGUI_PROTOCOL, threadId: "t", runId: "r", epoch: "e", seq: 0, events }) as unknown as Part;
  const started = runStarted({ threadId: "t", runId: "r", timestamp: 1 });
  const wire = (event: AguiEvent): AguiEvent => applyAguiEgressPolicy([event])[0]!;

  // what this tree puts on the wire for each way a run can close
  const appEnded = wire(markAppEnded(runFinished({ threadId: "t", runId: "r", timestamp: 2, cotal: { runIdSource: "connector", usage: FULL } })));
  const connectorMade = wire(runFinished({ threadId: "t", runId: "r", timestamp: 2, cotal: { usage: FULL } }));
  const failed = wire(runError({ message: "x", timestamp: 2, cotal: { usage: FULL } }));
  check("published reader: this tree's app-ended finish carries the block, and the other two closes carry none",
    same((appEnded as { cotal?: { usage?: unknown } }).cotal?.usage, FULL) && !("cotal" in connectorMade) && !("cotal" in failed), [appEnded, connectorMade, failed]);

  for (const [name, closing] of [["an app-ended RUN_FINISHED with the block", appEnded], ["a connector-made RUN_FINISHED without it", connectorMade], ["a RUN_ERROR without it", failed]] as const) {
    const part = frameOf([wire(started), closing]);
    let parsed: { events: unknown[] } | undefined;
    let error = "";
    try { parsed = old.parseAguiFrame(part); } catch (e) { error = (e as Error).message; }
    check(`published reader: parses ${name}`, parsed !== undefined && parsed.events.length === 2, error);
    check(`published reader: its closed-schema fence finds nothing extra in ${name}`, old.extraPropertyPath(part as unknown as Record<string, unknown>) === undefined, old.extraPropertyPath(part as unknown as Record<string, unknown>));
    check(`published reader: its egress verdict on ${name} is clean`, old.frozenBodyEgressVerdict([part]) === "clean", old.frozenBodyEgressVerdict([part]));
    const brackets = new old.AguiBrackets();
    let balanced = true;
    try { for (const e of (part as unknown as { events: unknown[] }).events) brackets.accept(e); } catch { balanced = false; }
    check(`published reader: its bracket machine accepts ${name} and closes the run`, balanced && brackets.runId === undefined);
  }
  const [kept] = old.applyAguiEgressPolicy([appEnded]);
  check("published reader: its egress policy keeps the block, model included, on the finish, and reads everything it read before",
    same((kept as { cotal?: { usage?: unknown } }).cotal?.usage, FULL) && kept!.type === "RUN_FINISHED");
}

// emitter, holder and fence: usage rides only on a finish the app ended, through the real holder, emitter, WAL and fence
const dir = mkdtempSync(join(tmpdir(), "agui-usage-"));
type Kind = "app-ended finish" | "connector finish" | "error" | "unfit model" | "unfit only" | "none";
async function closeWith(kind: Kind) {
  const d = join(dir, kind.replace(/\W/g, "-"));
  mkdirSync(d, { recursive: true });
  const src = join(d, "session.jsonl");
  writeFileSync(src, "");
  const wal = await EventWal.open(join(d, "wal.json"), { space: "main", threadId: "t1", principal: "local.aaa", subjectMayExist: false });
  const ep = new FakeEndpoint();
  const map = (r: { open: string }) => ({ runId: r.open, events: [runStarted({ threadId: "t1", runId: r.open, timestamp: 1 })] as AguiEvent[] });
  const asked: string[] = [];
  const usage: Record<Kind, CotalMeta | undefined> = {
    "app-ended finish": { usage: FULL }, "connector finish": { usage: FULL }, error: { usage: FULL }, none: undefined,
    "unfit model": { usage: { ...FULL, model: "x".repeat(200) } }, "unfit only": { usage: { model: "my-gpt4-prod" } },
  };
  const errors: string[] = [];
  const holder = new AguiEmitterHolder<{ open: string }>(
    async () => AguiEmitter.start({ endpoint: ep as never, wal, subjectFrontier: memorySubjectFrontier(), source: new JsonlFileSource<{ open: string }>(src), map }),
    { onError: (e) => errors.push(e.message), sourceEnd: (p) => new JsonlFileSource(p).end(), runMeta: (id) => { asked.push(id); return usage[kind]; } },
  );
  holder.flush(src);
  await holder.settled();
  appendFileSync(src, `${JSON.stringify({ open: "run-a" })}\n`);
  holder.flush(src);
  await holder.settled();
  const appEnded = kind !== "connector finish" && kind !== "error";
  void holder.closeRun(99, kind === "error" ? { message: "upstream said no", code: "APIError" } : undefined, appEnded);
  await holder.settled();
  // the epoch goes on: the next run opens and closes
  appendFileSync(src, `${JSON.stringify({ open: "run-b" })}\n`);
  holder.flush(src);
  await holder.settled();
  void holder.closeRun(120, undefined, false);
  await holder.settled();
  const frames = ep.published.map((parts) => parts[0] as unknown as AguiFrame);
  const closing = frames.find((f) => f.events.some((e) => e.type === AGUI_EVENT_TYPE.RUN_FINISHED || e.type === AGUI_EVENT_TYPE.RUN_ERROR) && f.runId === "run-a")!;
  return { event: closing.events[0] as AguiEvent & { cotal?: Record<string, unknown> }, frames, asked, errors };
}
/** Freeze a body holding `cotal` on one event in the WAL, reopen it, and start the emitter on it: the halt it raises, or none. */
async function haltFor(cotal: unknown, type: "RUN_FINISHED" | "RUN_ERROR" | "RUN_STARTED" = "RUN_FINISHED"): Promise<{ reason?: string; message?: string }> {
  const d = mkdtempSync(join(tmpdir(), "agui-usage-halt-"));
  try {
    const walPath = join(d, "wal.json");
    const src = join(d, "session.jsonl");
    writeFileSync(src, "");
    const sf = memorySubjectFrontier();
    const wal = await EventWal.open(walPath, { space: "main", threadId: "t1", principal: "local.aaa", subjectMayExist: false });
    await wal.bindSubjectFrontier(sf);
    const event = type === "RUN_ERROR" ? { type, message: "run failed", cotal } : type === "RUN_STARTED" ? { type, threadId: "t1", runId: "r", timestamp: 1, cotal } : { type, threadId: "t1", runId: "r", timestamp: 1, cotal };
    const body = [{ kind: "ag-ui.frame", protocol: AGUI_PROTOCOL, threadId: "t1", runId: "r", epoch: wal.epoch, seq: 0, events: [event] }] as unknown as Part[];
    await wal.beginSend({ id: "frozen-1", E: 0, seq: 1, sourceCursor: "1:2:0:0000000000000000", body, brackets: { run: "r", text: [], reasoning: [], tools: [] } });
    const reopened = await EventWal.open(walPath, { space: "main", threadId: "t1", principal: "local.aaa", subjectMayExist: true });
    try {
      await AguiEmitter.start({ endpoint: new FakeEndpoint() as never, wal: reopened, subjectFrontier: sf, source: new JsonlFileSource<{ open: string }>(src), map: () => null });
      return {};
    } catch (e) {
      return { reason: (e as { reason?: string }).reason, message: (e as Error).message };
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}
try {
  const done = await closeWith("app-ended finish");
  check("wire: a RUN_FINISHED the app ended carries the block, model included, unchanged", done.event.type === AGUI_EVENT_TYPE.RUN_FINISHED && same(done.event.cotal, { usage: FULL }) && done.errors.length === 0, done.event);
  check("wire: nothing the emitter wrote carries the appEnded mark, and the fence calls every frame clean", done.frames.every((f) => !JSON.stringify(f).includes("appEnded") && frozenBodyEgressVerdict([f as unknown as Part]) === "clean"));
  const connector = await closeWith("connector finish");
  check("wire: a close the connector makes on its own carries no usage, and runMeta is not asked", connector.event.type === AGUI_EVENT_TYPE.RUN_FINISHED && !("cotal" in connector.event) && connector.asked.length === 0, connector.event);
  const failed = await closeWith("error");
  check("wire: a RUN_ERROR carries no usage, and runMeta is not asked", failed.event.type === AGUI_EVENT_TYPE.RUN_ERROR && !("cotal" in failed.event) && failed.asked.length === 0, failed.event);
  const none = await closeWith("none");
  check("wire: an app-ended run the connector has no numbers for closes with no cotal at all", none.event.type === AGUI_EVENT_TYPE.RUN_FINISHED && !("cotal" in none.event), none.event);
  const unfit = await closeWith("unfit model");
  const withoutModel = Object.fromEntries(Object.entries(FULL).filter(([k]) => k !== "model"));
  check("wire: an unfit model handed to closeRun is left out, the counts stay, and the emitter does not halt", same(unfit.event.cotal, { usage: withoutModel }) && unfit.errors.length === 0, [unfit.event, unfit.errors]);
  check("wire: the epoch goes on after it: the next run opens and closes", unfit.frames.some((f) => f.runId === "run-b" && f.events.some((e) => e.type === AGUI_EVENT_TYPE.RUN_FINISHED)), unfit.frames.map((f) => f.runId));
  const only = await closeWith("unfit only");
  check("wire: a block whose only member was an unfit model is no block, and the emitter does not halt", !("cotal" in only.event) && only.errors.length === 0, [only.event, only.errors]);
  const written = done.frames.filter((f) => f.runId === "run-a").map((f) => ({ ...f, epoch: "e" }));
  const kept = JSON.parse(readFileSync(new URL("fixtures/usage-run-frames.json", import.meta.url), "utf8"));
  check("fixture: usage-run-frames.json is the two frames the real emitter wrote for an app-ended run with the block, epoch aside, so the session readers' suites read what is published", same(written, kept), written);
  // the frames the real holder, emitter, WAL and fence wrote above, read by the vendored 0.198.0 reader
  type OldReader = {
    AguiBrackets: new () => { accept(e: unknown): void; readonly runId?: string };
    parseAguiFrame(part: unknown): { events: unknown[] };
    extraPropertyPath(part: Record<string, unknown>): string | undefined;
    frozenBodyEgressVerdict(body: readonly unknown[]): string;
  };
  const oldReader = (await import(new URL("fixtures/published-0.198.0/agui.js", import.meta.url).href)) as unknown as OldReader;
  for (const [what, run] of [["an app-ended finish with the block", done], ["a close the connector made", connector], ["an error close", failed]] as const) {
    const frames = run.frames.filter((f) => f.runId === "run-a");
    const brackets = new oldReader.AguiBrackets();
    let problem = "";
    try {
      for (const frame of frames) {
        const part = frame as unknown as Record<string, unknown>;
        if (oldReader.parseAguiFrame(part).events.length !== frame.events.length) problem = "events lost";
        if (oldReader.extraPropertyPath(part) !== undefined) problem = `extra ${oldReader.extraPropertyPath(part)}`;
        if (oldReader.frozenBodyEgressVerdict([part]) !== "clean") problem = `verdict ${oldReader.frozenBodyEgressVerdict([part])}`;
        for (const e of frame.events) brackets.accept(e);
      }
    } catch (e) { problem = (e as Error).message; }
    check(`published reader, on the real emitter's frames: ${what} parses whole, passes its fence and egress verdict, and closes the run`, problem === "" && frames.length === 2 && brackets.runId === undefined, { problem, frames: frames.length });
  }
  const why = {
    mark: await haltFor({ appEnded: true }),
    model: await haltFor({ usage: { inputTokens: 1, model: "acme-private-deploy" } }),
    count: await haltFor({ usage: { inputTokens: "5" } }),
    empty: await haltFor({ usage: {} }),
    onError: await haltFor({ usage: { inputTokens: 1 } }, "RUN_ERROR"),
    onStart: await haltFor({ usage: { inputTokens: 1 } }, "RUN_STARTED"),
  };
  check("halt: every cause is refused on recovery as egress-usage-model", Object.values(why).every((h) => h.reason === "egress-usage-model"), why);
  check("halt: the message for a model the rule does not emit names the model rule and not a count", /model/.test(why.model.message ?? "") && /closed|public model famil/.test(why.model.message ?? "") && !/12 digits/.test(why.model.message ?? ""), why.model.message);
  check("halt: the message for an appEnded mark says the mark is never published", /appEnded/.test(why.mark.message ?? "") && /never published/.test(why.mark.message ?? ""), why.mark.message);
  check("halt: the message for usage on a RUN_ERROR or any event that is not a RUN_FINISHED says so", /RUN_FINISHED/.test(why.onError.message ?? "") && /RUN_FINISHED/.test(why.onStart.message ?? ""), [why.onError.message, why.onStart.message]);
  check("halt: the message for a count that is not a finite non-negative number, and for an empty block, names the counts", /\bcounts?\b/.test(why.count.message ?? "") && /\bcounts?\b/.test(why.empty.message ?? ""), [why.count.message, why.empty.message]);
  check("halt: the causes are told apart: the messages for a mark, a model, a count and usage off a RUN_FINISHED are four different texts", new Set([why.mark.message, why.model.message, why.count.message, why.onError.message]).size === 4, why);
}
finally {
  rmSync(dir, { recursive: true, force: true });
}

finish();
