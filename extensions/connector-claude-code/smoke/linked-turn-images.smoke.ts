/**
 * A turn with images on a conversation that joined with `cotal_connect`: the connector holds them
 * for that connection and the prompt names the reference, because this process can write no file
 * the person's own Claude Code would read.
 *
 * Covered: a session with a store takes images and a session with neither store nor folder does
 * not; the prompt carries the owner's words, the count and the reference, and no image text; the
 * reference returns that turn's images through `cotal_turn_images` on the same session's agent, and
 * a second turn's reference returns only its own; a turn over the byte bound is refused with
 * nothing submitted and nothing held; a prompt Claude drops releases what it held; the turn's end,
 * as the hooks report it, drops them; and a launch that named an image folder keeps the folder and
 * holds nothing. No broker and no Claude Code process.
 *
 * Run: pnpm smoke:claude-linked-turn-images
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnImage } from "@cotal-ai/core";
import {
  CommandRefused, cotalToolSpecs, MeshAgent, TURN_IMAGES_TOOL, TurnImageStore,
  type AgentConfig, type HookEvent, type ToolResult,
} from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
// The built derivation, so presence reads what the shipped runtime would publish.
import { servedCommands } from "../../connector-core/dist/agent-commands.js";
import type { CommandFeed } from "../src/command-feed.js";
import type { CommandAsk, ModAnswer } from "../src/command-frames.js";
import { claudeCommands } from "../src/commands.js";
import { createClaudeHandle } from "../src/hooks.js";
import { claudeSessionCommands } from "../src/session-commands.js";
import { TURN_IMAGES_ENV } from "../src/turn-images.js";

const { check, finish } = createSuite();
const scratch = mkdtempSync(join(tmpdir(), "linked-turn-images-"));
const BOUNDS = { runMs: 400, interruptMs: 400, compactMs: 400 };
const ANSWER_ID = "a".repeat(26);

const cfg: AgentConfig = {
  space: "smoke", name: "conversation", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};

const picture = (mimeType: TurnImage["mimeType"], body: string): TurnImage => ({ mimeType, data: Buffer.from(body).toString("base64") });
const RED = picture("image/png", "red-pixels-not-really-a-png");
const BLUE = picture("image/webp", "blue-pixels-not-really-a-webp");
const GREEN = picture("image/gif", "green-pixels-not-really-a-gif");
const SECRET = [RED, BLUE, GREEN].map((image) => image.data);

/** The command mod's stand-in: it records each request and answers the prompt as told. */
function stubFeed(outcome: () => ModAnswer = () => ({ id: ANSWER_ID, op: "prompt", outcome: "submitted" })) {
  const asked: CommandAsk[] = [];
  const feed: CommandFeed = {
    unsupported: () => undefined,
    awaiting: () => false,
    readerStatus: () => ({ attached: true, awaiting: false }),
    request: async (ask) => {
      asked.push(ask);
      return outcome();
    },
    watch: () => () => {},
    stream: () => {},
    streamCompactions: () => () => {},
    close: () => {},
  };
  return { feed, asked, prompts: (): string[] => asked.flatMap((ask) => (ask.op === "prompt" ? [ask.text] : [])) };
}

/** One linked session: the shipped dispatcher over a store, and the agent a tool call reaches it through. */
function session(store?: TurnImageStore, outcome?: () => ModAnswer) {
  const { feed, asked, prompts } = stubFeed(outcome);
  const dispatcher = claudeCommands({
    feed: () => feed, interrupting: () => undefined, warn: () => {}, bounds: BOUNDS,
    ...(store ? { imageStore: store } : {}),
  });
  return { dispatcher, asked, prompts, agent: new MeshAgent(cfg, undefined, { commands: dispatcher }) };
}

const spec = cotalToolSpecs(cfg, "claude-code", undefined, new Set([TURN_IMAGES_TOOL])).find((s) => s.name === TURN_IMAGES_TOOL)!;
const read = async (agent: MeshAgent, reference: string): Promise<ToolResult> => spec.run(agent, cfg, { reference });
const referenceIn = (prompt: string): string => /reference (turn-images-[0-9a-f]{32})\./.exec(prompt)?.[1] ?? "";
const types = (result: ToolResult): string => JSON.stringify((result.images ?? []).map((image) => image.mimeType));

async function takesImages(): Promise<void> {
  const store = new TurnImageStore();
  const held = session(store);
  check("a session holding a turn's images takes them", held.dispatcher.images === true && servedCommands(held.dispatcher).images === true, servedCommands(held.dispatcher));
  check("...and its agent names the store the tool reads", held.agent.turnImages === store);
  const neither = session();
  check("a session with no folder and no store takes none", neither.dispatcher.images === undefined && servedCommands(neither.dispatcher).images === false, servedCommands(neither.dispatcher));
  check("...and its agent names no store", neither.agent.turnImages === undefined);
}

async function oneTurn(): Promise<void> {
  const store = new TurnImageStore();
  const { dispatcher, agent, prompts } = session(store);
  await dispatcher.turn!({ text: "what is this?", images: [RED, BLUE] });
  const prompt = prompts().at(-1) ?? "";
  const reference = referenceIn(prompt);
  check("the mod is asked to submit the owner's words with the count and the reference",
    prompt.startsWith("what is this?\n\n2 images came with this message.") && prompt.includes(TURN_IMAGES_TOOL) && reference !== "", prompt.slice(0, 160));
  check("the prompt carries no image text", !SECRET.some((data) => prompt.includes(data)));
  const got = await read(agent, reference);
  check("the reference returns that turn's images on this session, in order, with their media types",
    got.isError === undefined && types(got) === '["image/png","image/webp"]', { text: got.text, types: types(got) });

  await dispatcher.turn!({ text: "", images: [GREEN] });
  const second = referenceIn(prompts().at(-1) ?? "");
  check("a second turn gets its own reference, and each returns only its own images",
    second !== reference && types(await read(agent, second)) === '["image/gif"]' && types(await read(agent, reference)) === '["image/png","image/webp"]');
}

async function refusals(): Promise<void> {
  const small = new TurnImageStore({ maxBytes: 8 });
  const { dispatcher, agent, asked } = session(small);
  let thrown: unknown;
  try { await dispatcher.turn!({ text: "look", images: [RED] }); } catch (e) { thrown = e; }
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  check("a turn over the byte bound is refused, failed-precondition", thrown instanceof CommandRefused && thrown.code === "failed-precondition", message);
  check("...nothing was submitted and no image text is in the refusal", asked.length === 0 && !SECRET.some((data) => message.includes(data)), asked.length);

  const dropped = session(new TurnImageStore(), () => ({ id: ANSWER_ID, op: "prompt", outcome: "refused", reason: "a Stop stands" }));
  let refusal: unknown;
  try { await dropped.dispatcher.turn!({ text: "look", images: [RED] }); } catch (e) { refusal = e; }
  const reference = referenceIn(dropped.prompts().at(-1) ?? "");
  const after = await read(dropped.agent, reference);
  check("a prompt Claude drops refuses the turn and releases what it held",
    refusal instanceof CommandRefused && reference !== "" && after.isError === true && (after.images ?? []).length === 0, after.text);
  check("an unknown reference on a live session returns no image", (await read(agent, "turn-images-00000000000000000000000000000000")).isError === true);
}

/** The signal a conversation's host drops a turn's images on: the hooks report the turn ended. */
async function turnEnds(): Promise<void> {
  const store = new TurnImageStore();
  const { dispatcher, agent, prompts } = session(store);
  (agent as unknown as { ep: unknown }).ep = {
    principal: { owner: "local", actor: "conversation" },
    setStatus: async () => {}, setCondition: async () => {}, noteActivity() {}, setActivity: async () => {}, setAttention: async () => {},
    joinedChannels: () => [], getChannelConfig: () => undefined,
    invokeService: async () => ({ reply: { ok: true, data: { turns: [] } } }),
  };
  (agent as unknown as { _connected: boolean })._connected = true;
  const claude = createClaudeHandle({ idle: () => store.clear() });
  const frame = (name: string): HookEvent => ({ hook_event_name: name, transcript_path: join(scratch, "none.jsonl") });
  await dispatcher.turn!({ text: "what is this?", images: [RED] });
  const reference = referenceIn(prompts().at(-1) ?? "");
  await claude.handle(agent, frame("UserPromptSubmit"));
  check("the images are still held while the turn runs", (await read(agent, reference)).images?.length === 1);
  await claude.handle(agent, frame("Stop"));
  check("the turn's end drops them, and the reference returns no image", (await read(agent, reference)).isError === true);
  check("...and the harness reads idle, which is when the queue takes the next turn", agent.status === "idle", agent.status);
}

/** A seat a manager launched keeps the folder its launch named, whatever store it is offered. */
function launchedSeat(): void {
  const store = new TurnImageStore();
  const { feed } = stubFeed();
  const opts = {
    armed: false, warn: () => {}, feed: () => feed, agent: () => ({ once: () => {} }) as unknown as MeshAgent,
    interrupting: () => undefined, publishes: () => false, openTurn: () => undefined, imageStore: store,
  };
  const launched = claudeSessionCommands({ ...opts, env: { [TURN_IMAGES_ENV]: scratch } });
  check("a launch that named an image folder holds nothing here", launched.turnImages === undefined && launched.images === true, launched.images);
  const linked = claudeSessionCommands({ ...opts, env: {} });
  check("a conversation with no folder holds its turn's images", linked.turnImages === store && linked.images === true);
}

try {
  await takesImages();
  await oneTurn();
  await refusals();
  await turnEnds();
  launchedSeat();
} catch (e) {
  check("the suite ran to its end", false, (e as Error).stack);
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
