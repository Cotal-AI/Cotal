/**
 * The released readers against the compaction marker.
 *
 * The frames are produced by the shipped `AguiEmitter`, over a write-ahead log and a fake endpoint: five
 * records, one pump each, make five frames. Between them they hold six markers covering all four
 * phases, two frames hold nothing else, and one holds markers among a tool call's events. The
 * PUBLISHED packages, 0.198.0 and 0.199.0, that read frames (`@cotal-ai/connector-core`, `@cotal-ai/core`,
 * `@cotal-ai/owner-session`, `@cotal-ai/acp` and `@cotal-ai/web`, with `@cotal-ai/workspace` beneath
 * acp) are installed into a scratch folder, and a plain Node child that imports nothing from this
 * checkout runs, over every frame: the released `parseAguiFrame`, frozen-body check and text renderer,
 * owner-session's `decodeFrame` and `FrameLog`, acp's `FrameMapper`, and the web client's frame
 * renderer. The web renderer is not exported from its browser bundle, so the child cuts it out of the
 * released bundle between two markers it checks for and runs that code. That slice depends on names the bundler
 * minified (`var tr=\`ag-ui.frame\``, `Mn(tr,dr)`, the tool result reader imported as `Sr as Re`), so a new
 * release can break it without its renderer having changed; the cell then fails on `found`, not on the renderer.
 *
 * It installs from the npm registry, so it is not in the offline gate. `COTAL_RELEASED_READER_DIR`
 * names a folder that already holds the packages at 0.198.0, and `COTAL_RELEASED_READER_DIR_0_199_0` one for 0.199.0. `COTAL_FRAMES_OUT` names a file that gets
 * the frames as one chat message per line, which is the form a reader receives.
 *
 * Run: pnpm smoke:agui-compaction-released:live
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventChannel, type Part } from "@cotal-ai/core";
import { createSuite, memorySubjectFrontier } from "@cotal-ai/smoke-kit";
import {
  runFinished, runStarted, textMessageContent, textMessageEnd, textMessageStart, toolCallEnd, toolCallStart, toolResultMarker,
  type AguiEvent,
} from "../src/agui.js";
import { AguiEmitter, type EmitterEndpoint } from "../src/agui-emitter.js";
import { compactionMarker } from "../src/agui-compaction.js";
import { JsonlFileSource } from "../src/durable-source.js";
import { EventWal } from "../src/event-wal.js";

const PACKAGES = ["connector-core", "core", "owner-session", "workspace", "acp", "web"].map((p) => `@cotal-ai/${p}`);
const { check, finish, passed, failed } = createSuite();
const TS = 1_700_000_000_000;
const SEAT = { owner: "local", actor: "seat" };
const channel = eventChannel(SEAT);

type Message = { channel: string; from: { id: string }; ts: number; parts: Part[] };
type Rec = { runId: string; events: AguiEvent[] };

/** Five records through the shipped emitter, one pump each: the frames as the endpoint received them. */
async function emit(dir: string): Promise<Message[]> {
  const turn: Rec[] = [
    { runId: "r1", events: [runStarted({ threadId: "t1", runId: "r1", timestamp: TS }), textMessageStart({ messageId: "m1", timestamp: TS, role: "assistant" }), textMessageContent({ messageId: "m1", delta: "before", timestamp: TS }), textMessageEnd({ messageId: "m1", timestamp: TS })] },
    { runId: "r1", events: [compactionMarker({ attemptId: "msg_1", phase: "started", reason: "auto", timestamp: TS }), compactionMarker({ attemptId: "msg_1", phase: "completed", reason: "auto", timestamp: TS })] },
    { runId: "r1", events: [toolCallStart({ toolCallId: "tc1", toolCallName: "Read", timestamp: TS }), toolCallEnd({ toolCallId: "tc1", timestamp: TS }), compactionMarker({ attemptId: "msg_2", phase: "started", timestamp: TS }), toolResultMarker({ toolCallId: "tc1", isError: false, timestamp: TS }), compactionMarker({ attemptId: "msg_2", phase: "failed", timestamp: TS })] },
    { runId: "r1", events: [compactionMarker({ attemptId: "msg_3", phase: "started", reason: "auto", timestamp: TS }), compactionMarker({ attemptId: "msg_3", phase: "skipped", reason: "auto", timestamp: TS })] },
    { runId: "r1", events: [textMessageStart({ messageId: "m2", timestamp: TS, role: "assistant" }), textMessageContent({ messageId: "m2", delta: "after", timestamp: TS }), textMessageEnd({ messageId: "m2", timestamp: TS }), runFinished({ threadId: "t1", runId: "r1", timestamp: TS })] },
  ];
  const messages: Message[] = [];
  const ep: EmitterEndpoint = {
    principal: SEAT, actorIsEphemeral: false, maxPayload: 1_000_000,
    assertExpectationSemantics: async () => {}, eventPayloadLimit: async () => 1_000_000,
    encodedSize: (o) => Buffer.byteLength(JSON.stringify(o)) + 100,
    multicastExpecting: async (o) => {
      messages.push({ channel: o.channel, from: { id: `${SEAT.owner}.${SEAT.actor}` }, ts: TS + messages.length, parts: o.parts });
      return { ack: { seq: messages.length, duplicate: false } };
    },
    publishEventPayload: async () => ({ ack: { seq: 0, duplicate: false } }),
  };
  mkdirSync(dir, { recursive: true });
  const journal = join(dir, "records.jsonl");
  writeFileSync(journal, "");
  const wal = await EventWal.open(join(dir, "wal.json"), { space: "sp", threadId: "t1", principal: `${SEAT.owner}.${SEAT.actor}`, subjectMayExist: false });
  const emitter = await AguiEmitter.start<Rec>({ endpoint: ep, wal, subjectFrontier: memorySubjectFrontier(), source: new JsonlFileSource<Rec>(journal), map: (r) => r });
  await emitter.pump();
  for (const rec of turn) {
    appendFileSync(journal, `${JSON.stringify(rec)}\n`);
    await emitter.pump();
  }
  return messages;
}

const READER = `
  import { parseAguiFrame, frozenBodyEgressVerdict, AguiBrackets, COTAL_CUSTOM_EVENTS } from "@cotal-ai/connector-core";
  import { aguiFramePartRenderer } from "@cotal-ai/connector-core/agui-render";
  import { decodeFrame, FrameLog } from "@cotal-ai/owner-session";
  import { FrameMapper } from "@cotal-ai/acp";
  import { readFileSync, readdirSync, writeFileSync } from "node:fs";
  import { pathToFileURL } from "node:url";
  import { join } from "node:path";
  const [, , inputPath, assets] = process.argv;
  const input = JSON.parse(readFileSync(inputPath, "utf8"));
  const attempt = (fn) => { try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, error: String(e.message ?? e) }; } };

  // The web client's frame renderer, cut out of the released browser bundle: it is not exported.
  const entry = readdirSync(assets).find((f) => /^index-.*\\.js$/.test(f));
  const controller = readdirSync(assets).find((f) => /^controller-.*\\.js$/.test(f));
  const bundle = readFileSync(join(assets, entry), "utf8");
  const from = bundle.indexOf("var tr=\`ag-ui.frame\`");
  const to = bundle.indexOf("Mn(tr,dr)");
  const found = from > 0 && to > from;
  let renderWeb;
  if (found) {
    const toolResult = (bundle.match(/Sr as Re/) ?? [])[0];
    writeFileSync(join(assets, "web-frame-renderer.mjs"),
      'import { Sr as Re } from "./' + controller + '";\\n' + bundle.slice(from, to) + "\\nexport { dr as renderFrame };\\n");
    renderWeb = (await import(pathToFileURL(join(assets, "web-frame-renderer.mjs")).href)).renderFrame;
  }

  const log = new FrameLog({ owner: "local", actor: "seat" });
  const acp = new FrameMapper("claude-code");
  const rows = input.map(({ subject, msg }) => {
    const part = msg.parts[0];
    const decoded = attempt(() => decodeFrame(msg, "events", subject));
    if (decoded.ok && decoded.value) log.add(decoded.value);
    return {
      parsed: attempt(() => parseAguiFrame(part).events.length),
      verdict: attempt(() => frozenBodyEgressVerdict([part])),
      text: attempt(() => aguiFramePartRenderer.render(part)),
      decoded: decoded.ok && decoded.value ? { events: decoded.value.events.length, seq: decoded.value.seq } : null,
      acp: decoded.ok && decoded.value ? attempt(() => { const m = acp.map(decoded.value); return { updates: m.updates.length, runs: m.runs.map((r) => r.kind), chunks: m.updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text) }; }) : { ok: false, error: "not decoded" },
      web: renderWeb ? attempt(() => renderWeb(part)) : { ok: false, error: "the renderer was not found in the released bundle" },
    };
  });
  const brackets = attempt(() => { const b = new AguiBrackets(); for (const { msg } of input) for (const e of msg.parts[0].events) b.accept(e); });
  process.stdout.write(JSON.stringify({ rows, found, logged: log.frames().length, table: COTAL_CUSTOM_EVENTS, producerBrackets: brackets }));
`;

/** The releases the frames are read by. 0.199.0 is the first that carries the reviewed marker name in its own
 *  producer table, and the reader code is otherwise the same; both are checked. */
const RELEASES = ["0.198.0", "0.199.0"];

/**
 * The folder of one release: `COTAL_RELEASED_READER_DIR` names a folder that holds 0.198.0 (as it did before);
 * `COTAL_RELEASED_READER_DIR_<version with _ for .>` names one for another release, and otherwise it is installed
 * into a scratch folder of its own.
 */
function folderOf(release: string): { dir: string; own: boolean } {
  const given = process.env[`COTAL_RELEASED_READER_DIR_${release.replaceAll(".", "_")}`] ?? (release === "0.198.0" ? process.env.COTAL_RELEASED_READER_DIR : undefined);
  return given === undefined ? { dir: mkdtempSync(join(tmpdir(), `cotal-released-reader-${release}-`)), own: true } : { dir: given, own: false };
}

const work = mkdtempSync(join(tmpdir(), "cotal-released-frames-"));
const folders = RELEASES.map((release) => ({ release, ...folderOf(release) }));
try {
  const messages = await emit(work);
  const compaction = messages.flatMap((m) => ((m.parts[0] as unknown as { events: Array<{ name?: string; value?: { phase: string } }> }).events).filter((e) => e.name === "cotal.context.compaction").map((e) => e.value!.phase));
  check("the shipped emitter produced five frames holding six markers of all four phases",
    messages.length === 5 && compaction.length === 6 && ["started", "completed", "failed", "skipped"].every((p) => compaction.includes(p)), { frames: messages.length, compaction });
  if (process.env.COTAL_FRAMES_OUT) writeFileSync(process.env.COTAL_FRAMES_OUT, messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
  const input = messages.map((msg) => ({ subject: `cotal.sp.chat.${SEAT.owner}.${SEAT.actor}.${channel}`, msg }));
  const counts = messages.map((m) => (m.parts[0] as unknown as { events: unknown[] }).events.length);

  for (const { release, dir, own } of folders) {
    if (own) {
      writeFileSync(join(dir, "package.json"), '{"name":"released-reader","private":true,"type":"module"}\n');
      execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...PACKAGES.map((p) => `${p}@${release}`)], { cwd: dir, stdio: "pipe" });
    }
    const installed = PACKAGES.map((p) => (JSON.parse(readFileSync(join(dir, "node_modules", p, "package.json"), "utf8")) as { version: string }).version);
    check(`the six reading packages are the published ${release}`, installed.every((v) => v === release), installed);

    writeFileSync(join(dir, "stream.json"), JSON.stringify(input));
    writeFileSync(join(dir, "reader.mjs"), READER);
    const out = JSON.parse(execFileSync("node", [join(dir, "reader.mjs"), join(dir, "stream.json"), join(dir, "node_modules/@cotal-ai/web/dist/web/assets")], { cwd: dir, encoding: "utf8" })) as {
      rows: Array<{
        parsed: { ok: boolean; value?: number }; verdict: { ok: boolean; value?: string }; text: { ok: boolean; value?: string };
        decoded: { events: number; seq: number } | null; acp: { ok: boolean; value?: { updates: number; runs: string[]; chunks: string[] } };
        web: { ok: boolean; value?: string; error?: string };
      }>;
      found: boolean; logged: number; table: string[]; producerBrackets: { ok: boolean; error?: string };
    };
    const every = (pick: (r: (typeof out.rows)[number], i: number) => boolean) => out.rows.length === 5 && out.rows.every(pick);
    // Both releases draw a marker as the plain custom line, one per marker: 0.199.0's renderers know no phase line
    // either, since this change is what adds it.
    const custom = (lines: string[]) => lines.join("\n").split("custom cotal.context.compaction").length - 1;
    const printed = out.rows.map((r) => r.text.value ?? "");
    const web = out.rows.map((r) => r.web.value ?? r.web.error ?? "");
    check(`${release} connector-core parseAguiFrame keeps every frame with every event (5 frames)`, every((r, i) => r.parsed.ok && r.parsed.value === counts[i]), out.rows.map((r) => r.parsed));
    check(`${release} connector-core frozen-body check says clean for every frame, skipped included`, every((r) => r.verdict.ok && r.verdict.value === "clean"), out.rows.map((r) => r.verdict));
    check(`${release} owner-session decodeFrame keeps every frame with every event, and its FrameLog holds all five`,
      every((r, i) => r.decoded?.events === counts[i] && r.decoded.seq === i + 1) && out.logged === 5, { decoded: out.rows.map((r) => r.decoded), logged: out.logged });
    check(`${release} connector-core text renderer renders every frame, names each of the six markers as a custom event line, and keeps the neighbours' lines`,
      every((r) => r.text.ok) && custom(printed) === 6 && printed[0]!.includes("before") && printed[4]!.includes("after") && printed[2]!.includes("Read"), printed);
    check(`${release} acp FrameMapper maps every frame without refusing one, keeps the run start and end, and keeps the text before and after the compactions`,
      every((r) => r.acp.ok) && out.rows[0]!.acp.value!.runs.join() === "start" && out.rows[4]!.acp.value!.runs.join() === "end" &&
        out.rows[0]!.acp.value!.chunks.includes("before") && out.rows[4]!.acp.value!.chunks.includes("after") && out.rows[1]!.acp.value!.updates === 0 && out.rows[3]!.acp.value!.updates === 0, out.rows.map((r) => r.acp));
    check(`${release} web client frame renderer (cut from the released bundle and run) renders every frame, names each of the six markers as a custom event line, and keeps the neighbours' lines`,
      out.found && every((r) => r.web.ok) && custom(web) === 6 && web[0]!.includes("before") && web[4]!.includes("after"), web);
    console.log(`  info: ${release}'s own producer brackets, which no reader runs, ${out.producerBrackets.ok ? "accept" : "refuse"} the stream: ${out.producerBrackets.error ?? "no error"}; its reviewed table is ${JSON.stringify(out.table)}`);
  }
  const EXPECTED = 1 + RELEASES.length * 7;
  check(`meta:every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
} finally {
  rmSync(work, { recursive: true, force: true });
  for (const { dir, own } of folders) if (own) rmSync(dir, { recursive: true, force: true });
}
finish();
