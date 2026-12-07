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
import { usageModel } from "../src/usage-model.js";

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

const FULL = { inputTokens: 1200, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 80, reasoningTokens: 30, costUsd: 0.0123, model: "claude-x" };

// ledger: a run's steps are summed, and only when every one of them is final
{
  const meta = runUsageMeta([
    { input: 1000, cacheRead: 800, cacheWrite: 50, output: 40, reasoning: 10, costUsd: 0.01, model: "p/a" },
    { input: 200, cacheRead: 100, cacheWrite: 50, output: 40, reasoning: 20, costUsd: 0.0023, model: "p/b" },
  ]);
  check("ledger: counts are summed over the steps and the model is the last step's",
    JSON.stringify(meta) === JSON.stringify({ usage: { inputTokens: 1200, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 80, reasoningTokens: 30, costUsd: 0.0123, model: "b" } }), meta);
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
  partial.attach("r", "s1", { final: true, usage: { input: 10, output: 5, model: "p/early" } });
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

// model: the one rule every connector's value passes through
{
  const arnProfile = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-20250514-v1:0";
  const arnApp = "arn:aws:bedrock:eu-west-1:210987654321:application-inference-profile/a1b2c3d4e5f6";
  const vertex = "projects/acme-prod-482910/locations/us-east5/publishers/anthropic/models/claude-sonnet-4@20250514";
  const ft = "ft:gpt-4o-2024-08-06:acme-org:proj:9abc";
  check("model: an inference-profile ARN is cut at its last / and keeps its resource name, the account id gone", usageModel(arnProfile) === "us.anthropic.claude-sonnet-4-20250514-v1:0", usageModel(arnProfile));
  check("model: an application inference profile ARN keeps its resource name", usageModel(arnApp) === "a1b2c3d4e5f6", usageModel(arnApp));
  check("model: a Vertex path drops the project and location", usageModel(vertex) === "claude-sonnet-4@20250514", usageModel(vertex));
  check("model: a Fireworks account path drops the account", usageModel("fireworks/accounts/acme-corp/models/ft-1") === "ft-1");
  check("model: a provider/model pair keeps the model only", usageModel("anthropic/claude-sonnet-4-5") === "claude-sonnet-4-5");
  check("model: a fine-tune keeps ft: and its base model only", usageModel(ft) === "ft:gpt-4o-2024-08-06", usageModel(ft));
  check("model: an ft: with no base is omitted", usageModel("ft:") === undefined && usageModel("ft::org") === undefined);
  check("model: a version suffix with one : is kept", usageModel("us.anthropic.claude-sonnet-4-20250514-v1:0") === "us.anthropic.claude-sonnet-4-20250514-v1:0" && usageModel("qwen2.5-coder:32b") === "qwen2.5-coder:32b");
  check("model: two : in a value that is not ft: is omitted", usageModel("a:b:c") === undefined && usageModel("vendor/model:one:two") === undefined);
  check("model: nothing after the last / is no model", usageModel("anthropic/") === undefined && usageModel("/") === undefined);
  check("model: the cut at the last / comes before every other test, so a provider prefix on arn:local does not hide it", usageModel("amazon-bedrock/arn:local") === undefined && usageModel("cliproxy/arn:aws:iam::123456789012:root") === undefined);
  check("model: an arn: value with no / has no resource name and is omitted", usageModel("arn:local") === undefined && usageModel("arn:aws:iam::123456789012:root") === undefined && usageModel("arn:") === undefined);
  check("model: only a value of 12 digits is omitted, as is one holding a run of 12", usageModel("123456789012") === undefined && usageModel("m-123456789012") === undefined && usageModel("m-12345678901") === "m-12345678901");
  check("model: 128 characters pass and 129 are omitted, never truncated", usageModel("m".repeat(128)) === "m".repeat(128) && usageModel("m".repeat(129)) === undefined && usageModel("m".repeat(200)) === undefined);
  check("model: a space, a control character or a non-ASCII letter is omitted", usageModel("claude x") === undefined && usageModel("claude\u0007x") === undefined && usageModel("clauđe") === undefined && usageModel("a\nb") === undefined);
  check("model: an ordinary id passes unchanged", usageModel("gpt-5.5") === "gpt-5.5" && usageModel("opus-5@2025+beta") === "opus-5@2025+beta");
  check("model: an empty value and a non-string are omitted", usageModel("") === undefined && usageModel(42) === undefined && usageModel(undefined) === undefined);
  const noName = runUsageMeta([{ input: 10, output: 5, model: "arn:local" }]);
  check("model: an arn: value with no / keeps the counts and names no model", same(noName, { usage: { inputTokens: 10, outputTokens: 5 } }), noName);
  const bad = runUsageMeta([{ input: 10, output: 5, model: "bad model name" }]);
  check("model: counts are still reported when the model is omitted", same(bad, { usage: { inputTokens: 10, outputTokens: 5 } }), bad);
  const reduced = runUsageMeta([{ input: 10, output: 5, model: arnApp }]);
  check("model: runUsageMeta reduces a model before it reaches the block", same(reduced, { usage: { inputTokens: 10, outputTokens: 5, model: "a1b2c3d4e5f6" } }), reduced);
  const finished = (cotal: CotalMeta, marked = true) => { const e = runFinished({ threadId: "t", runId: "r", timestamp: 1, cotal }); return marked ? markAppEnded(e) : e; };
  const [policed] = applyAguiEgressPolicy([finished({ usage: { inputTokens: 1, model: arnApp } })]);
  check("model: the egress policy reduces a model a connector's own meta carried and publishes no appEnded mark", same((policed as { cotal?: unknown }).cotal, { usage: { inputTokens: 1, model: "a1b2c3d4e5f6" } }), policed);
  const [dropped] = applyAguiEgressPolicy([finished({ usage: { inputTokens: 1, model: "x".repeat(200) } })]);
  check("model: the egress policy omits an unfit model and keeps the counts", same((dropped as { cotal?: unknown }).cotal, { usage: { inputTokens: 1 } }), dropped);
  const [empty] = applyAguiEgressPolicy([finished({ usage: { model: "x".repeat(200) } })]);
  check("model: a block whose only member was an unfit model is no block", !("cotal" in (empty as object)), empty);
  const [kept] = applyAguiEgressPolicy([finished({ tsSource: "arrival", usage: { model: "x y" } })]);
  check("model: an unfit-only block leaves the event's other cotal members", same((kept as { cotal?: unknown }).cotal, { tsSource: "arrival" }), kept);
  const [undef] = applyAguiEgressPolicy([finished({ usage: { inputTokens: undefined, outputTokens: undefined } as never })]);
  check("usage: a block whose members are all undefined is no block, not an empty object", !("cotal" in (undef as object)), undef);
  const [mixed] = applyAguiEgressPolicy([finished({ usage: { inputTokens: "5", outputTokens: 3, cacheReadTokens: -1, costUsd: Number.NaN, model: "claude-x", secret: "x" } as never })]);
  check("usage: only finite non-negative numbers and a fit model survive, and an unknown member is dropped", same((mixed as { cotal?: unknown }).cotal, { usage: { outputTokens: 3, model: "claude-x" } }), mixed);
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
  check("model: a frozen frame carrying an unfit model is refused on replay", verdict({ usage: { inputTokens: 1, model: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/x" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: "m-123456789012" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: "a b" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: 7 } }) === "usage-model" && verdict({ usage: { inputTokens: 1, model: "a/b" } }) === "usage-model");
  check("usage: a frozen frame carrying an appEnded mark, an empty block or usage on a RUN_ERROR is refused on replay", verdict({ appEnded: true }) === "usage-model" && verdict({ usage: {} }) === "usage-model" && verdict({ usage: { inputTokens: 1 } }, "RUN_ERROR") === "usage-model");
  const startFrame = (cotal: unknown) => ({ kind: "ag-ui.frame", protocol: AGUI_PROTOCOL, threadId: "t", runId: "r", epoch: "e", seq: 0, events: [{ type: "RUN_STARTED", threadId: "t", runId: "r", cotal }] }) as unknown as Part;
  check("usage: a frozen frame carrying usage on an event that is not a RUN_FINISHED is refused on replay", frozenBodyEgressVerdict([startFrame({ usage: { inputTokens: 1 } })]) === "usage-model");
  check("usage: a frozen frame whose usage holds a non-numeric count or an unknown member is refused on replay", verdict({ usage: { inputTokens: "5" } }) === "usage-model" && verdict({ usage: { inputTokens: 1, secret: "x" } }) === "usage-model" && verdict({ usage: { inputTokens: -1 } }) === "usage-model" && verdict({ usage: "x" }) === "usage-model");
  check("model: a frozen frame carrying a clean model, or none, replays clean", verdict({ usage: { inputTokens: 1, model: "claude-x" } }) === "clean" && verdict({ usage: { inputTokens: 1 } }) === "clean" && verdict(undefined) === "clean");
}

// the published 0.198.0 reader, vendored byte for byte (fixtures/published-0.198.0/README.md), run on the frames this tree emits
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
    "unfit model": { usage: { ...FULL, model: "x".repeat(200) } }, "unfit only": { usage: { model: "x y" } },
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
}
finally {
  rmSync(dir, { recursive: true, force: true });
}

finish();
