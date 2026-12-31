/** A conversation that joined with `cotal_connect` publishes a turn's final answer before the run
 * finishes. Claude Code writes that answer after its `Stop` hooks return, so this suite appends it
 * only once the host has answered the hook, as Claude Code 2.1.333 was measured to. It runs the
 * connected Claude host, its event plane and a local broker. Identity issuance and Claude Code are
 * fixtures, and the transcript is written by this suite. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CotalEndpoint, isReachable, seedChannelRegistry, type CotalMessage } from "@cotal-ai/core";
import { AGUI_FRAME_KIND, parseAguiFrame } from "@cotal-ai/connector-core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { createAppHost } from "../src/app-host.js";
import { ClaudeEventHolder } from "../src/claude-events.js";

if (process.platform === "win32") skipSuite("the linked Claude host uses Unix sockets");
const { check, finish } = createSuite();
const SESSION = "0d6f3c1e-8a55-4c7b-9b0a-6a1d2f9c4e77";
const ACTOR = "linked";
const CHANNEL = `events.local.${ACTOR}`;
const SPACE = "linked-turn-end";
/** How long after its `Stop` hooks Claude Code 2.1.333 was measured to write the final answer. */
const WRITE_LAG_MS = 130;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const priorTmp = process.env.TMPDIR;
process.env.TMPDIR = dir;
const env = { HOME: dir, TMPDIR: dir, PATH: process.env.PATH };
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const cli = join(dir, "identity.cjs");
const transcript = join(dir, `${SESSION}.jsonl`);
const workspace = join(dir, "workspace");
mkdirSync(workspace);
writeFileSync(transcript, "");
const printed = { COTAL_ID: ACTOR, COTAL_NAME: ACTOR, COTAL_SPACE: SPACE, COTAL_SERVERS: servers,
  COTAL_ROLE: "generalist", COTAL_EVENTS: "1", COTAL_WORKSPACE_ROOT: workspace };
writeFileSync(cli, `console.log(JSON.stringify({ ok: true, env: ${JSON.stringify(printed)} }));\n`);

const line = (fields: Record<string, unknown>): string =>
  `${JSON.stringify({ sessionId: SESSION, timestamp: new Date().toISOString(), ...fields })}\n`;
const promptLine = (n: number): string =>
  line({ type: "user", uuid: `u-${n}`, promptId: `prompt-${n}`, origin: { kind: "human" }, message: { content: `prompt ${n}` } });
const answerLine = (uuid: string, text: string): string =>
  line({ type: "assistant", uuid, message: { id: `msg-${uuid}`, content: [{ type: "text", text }] } });

/** The Claude holder ends the turn's open streams before a position is read, and reports the
 *  terminal at the position it was handed instead of reading the source's end again. */
async function position() {
  const calls: string[] = [];
  const reported: Promise<string>[] = [];
  const emitter = {
    stopped: false, waitingTerminals: 0, openRunId: undefined,
    queueTerminal: (entry: { at: Promise<string> }) => { reported.push(entry.at); },
    takeOwed: () => undefined, pump: async () => {}, unsettled: () => ({ terminals: [], lastTurn: undefined }),
  };
  let reads = 0;
  const holder = new ClaudeEventHolder(async () => emitter as never, {
    onError: () => {},
    sourceEnd: async () => { calls.push("end"); return `at-${++reads}`; },
  });
  holder.endStreams = () => { calls.push("streams"); };
  try {
    holder.adopt(transcript, "startup");
    await holder.settled();
    const at = await holder.sourceEnd();
    await holder.closeRun(1, undefined, at);
    await holder.settled();
    check("the Claude holder ends the open streams before a position is read, and reports the terminal at the position it is handed",
      at === "at-1" && await reported[0] === "at-1" && calls.join() === "streams,end", { at, calls, reported: await reported[0] });
    await holder.closeRun(2);
    await holder.settled();
    check("...and reads the source's end itself when it is handed none",
      await reported[1] === "at-2" && calls.join() === "streams,end,streams,end", { calls, reported: await reported[1] });
  } catch (error) {
    check("the Claude holder's position cells ran to completion", false, error);
  } finally {
    await holder.close();
  }
}

async function linked() {
  const host = createAppHost({ cotal: () => [process.execPath, cli], cwd: dir, env });
  const observer = new CotalEndpoint({ space: SPACE, servers, card: { name: "Reader", kind: "agent", id: "reader" }, channels: [CHANNEL] });
  observer.on("error", () => {});
  const native = (hook_event_name: string, extra?: Record<string, unknown>) =>
    host.nativeEvent({ hook_event_name, session_id: SESSION, transcript_path: transcript, ...extra });
  // Read as it is published. A history read takes longer than the bound this suite times against.
  const frames: ReturnType<typeof parseAguiFrame>[] = [];
  observer.on("message", (m: CotalMessage) => {
    if (m.channel === CHANNEL) frames.push(...m.parts.filter((p) => p.kind === AGUI_FRAME_KIND).map(parseAguiFrame));
  });
  const wire = async () => frames;
  /** The stream as run boundaries and answer text, in published order. A prompt's own words are
   *  published as text too, and are left out here. */
  const order = async (): Promise<string[]> => (await wire()).flatMap((f) => f.events).flatMap((e) => {
    if (e.type === "RUN_STARTED") return ["start"];
    if (e.type === "RUN_FINISHED") return ["finish"];
    const said = e.type === "TEXT_MESSAGE_CONTENT" ? String((e as { delta?: unknown }).delta) : "prompt ";
    return said.startsWith("prompt ") ? [] : [`say:${said}`];
  });
  const finishes = async (): Promise<number> => (await order()).filter((e) => e === "finish").length;
  const untilFinishes = async (count: number, withinMs = 5_000): Promise<number> => {
    const started = performance.now();
    while (await finishes() < count && performance.now() - started < withinMs) await sleep(10);
    return performance.now() - started;
  };
  /** Open a turn: Claude Code runs the prompt's hook, then writes the prompt. */
  const prompt = async (n: number): Promise<void> => {
    await native("UserPromptSubmit", { prompt_id: `prompt-${n}` });
    appendFileSync(transcript, promptLine(n));
  };
  /** The `Stop` the personal hook pipe forwards: the prompt and a digest of the answer, no text. */
  const stop = (n: number, text: string) => native("Stop", { prompt_id: `prompt-${n}`, last_assistant_sha256: sha(text) });
  try {
    await observer.start();
    await native("SessionStart", { source: "startup" });
    await host.open("local", ACTOR, SESSION);

    // 1. The defect: the answer reaches the transcript only after the hook was answered.
    await prompt(1);
    await stop(1, "answer-1");
    await sleep(WRITE_LAG_MS);
    appendFileSync(transcript, answerLine("a-1", "answer-1"));
    await untilFinishes(1);
    check("an answer written after the Stop hook was answered is published before its run finishes",
      (await order()).join() === "start,say:answer-1,finish", await order());

    // 2. The same answer to the next prompt. The earlier one is on the other prompt's side.
    await prompt(2);
    await stop(2, "answer-1");
    await sleep(WRITE_LAG_MS * 2);
    check("an identical answer to the prompt before does not end this prompt's run", await finishes() === 1, await order());
    appendFileSync(transcript, answerLine("a-2", "answer-1"));
    await untilFinishes(2);
    check("...and the run finishes once its own answer is written",
      (await order()).slice(3).join() === "start,say:answer-1,finish", await order());

    // 3. An answer written in parts: an earlier text entry, then a line that arrives in two writes.
    await prompt(3);
    await stop(3, "answer-3 in full");
    appendFileSync(transcript, answerLine("a-3a", "answer-3"));
    await sleep(WRITE_LAG_MS);
    check("a text entry that is not the whole answer does not end the run", await finishes() === 2, await order());
    const whole = answerLine("a-3b", "answer-3 in full");
    appendFileSync(transcript, whole.slice(0, 40));
    await sleep(WRITE_LAG_MS);
    check("...and neither does a line that is not complete yet", await finishes() === 2, await order());
    appendFileSync(transcript, whole.slice(40));
    await untilFinishes(3);
    check("...and the run finishes on the full match, after both texts",
      (await order()).slice(6).join() === "start,say:answer-3,say:answer-3 in full,finish", await order());

    // 4. A digest nothing matches: the run closes after the bound, on its own turn.
    await prompt(4);
    await stop(4, "an answer that is never written");
    const answered = performance.now();
    appendFileSync(transcript, answerLine("a-4", "answer-4"));
    await untilFinishes(4);
    const waited = performance.now() - answered;
    check("a digest that matches no entry closes the run after the bounded wait", waited >= 600 && waited < 3_000, waited);
    check("...with what the transcript held by then", (await order()).slice(10).join() === "start,say:answer-4,finish", await order());

    // 5. No digest, as an older hook file or an empty answer sends: closed before the hook is answered.
    await prompt(5);
    appendFileSync(transcript, answerLine("a-5", "answer-5"));
    await native("Stop", { prompt_id: "prompt-5" });
    appendFileSync(transcript, promptLine(6));
    await untilFinishes(5);
    // The next prompt may already be read: its run starts after this one's finish, never before.
    check("a Stop with no digest closes its own run before the hook is answered",
      (await order()).slice(13, 17).join().replace(/,start$/, "") === "start,say:answer-5,finish", await order());

    // 6. The next prompt's record is already in the file behind the answer when the turn end is read.
    await native("UserPromptSubmit", { prompt_id: "prompt-6" });
    await stop(6, "answer-6");
    appendFileSync(transcript, answerLine("a-6", "answer-6") + promptLine(7));
    await native("UserPromptSubmit", { prompt_id: "prompt-7" });
    await untilFinishes(6);
    check("a later prompt already behind the answer leaves the answer in its own run, which that prompt closes",
      (await order()).slice(16).join() === "start,say:answer-6,finish,start", await order());
    await stop(7, "answer-7");
    await sleep(WRITE_LAG_MS);
    appendFileSync(transcript, answerLine("a-7", "answer-7"));
    await untilFinishes(7);
    check("...and the later prompt's run finishes once, on its own answer",
      (await order()).slice(19).join() === "start,say:answer-7,finish", await order());

    // 7. The next prompt's hook is not answered before the turn end before it is settled.
    await prompt(8);
    await stop(8, "answer-8");
    let next = false;
    const submitted = native("UserPromptSubmit", { prompt_id: "prompt-9" }).then(() => { next = true; });
    await sleep(WRITE_LAG_MS);
    check("the next prompt's hook waits while the turn end before it is unsettled", next === false && await finishes() === 7, await order());
    appendFileSync(transcript, answerLine("a-8", "answer-8"));
    await submitted;
    appendFileSync(transcript, promptLine(9));
    await stop(9, "answer-9");
    await sleep(WRITE_LAG_MS);
    appendFileSync(transcript, answerLine("a-9", "answer-9"));
    await untilFinishes(9);
    check("...and both runs close in order, each with its own answer",
      (await order()).slice(22).join() === "start,say:answer-8,finish,start,say:answer-9,finish", await order());

    const serialized = JSON.stringify(await wire());
    check("no frame carries a digest", [1, 3, 6, 7, 8, 9].every((n) => !serialized.includes(sha(`answer-${n}`))) && !serialized.includes(sha("answer-3 in full")));
  } finally {
    await Promise.all([host.closeAll(), observer.stop()]);
  }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await seedChannelRegistry({ servers, space: SPACE, file: { defaults: { replay: false }, channels: { [CHANNEL]: { replay: true } } } });
  await position();
  await linked();
} catch (error) {
  check("the linked turn end scenario ran to completion", false, error);
} finally {
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  if (priorTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = priorTmp;
  finish();
}
