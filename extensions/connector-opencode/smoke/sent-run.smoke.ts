/**
 * OpenCode ties an owner's turn to the run its event plane shows it in (SPEC 13.22 `sent`, plan 5.3
 * O1), with no broker and no OpenCode: connector-core's real command lane and read-back store, the
 * shipped 1.x and 2.x dispatchers over a recording `api`, and the shipped mappers wrapped as the plugins
 * wrap them, fed the records OpenCode writes for that prompt.
 *
 * Covered, for each version: the owner's turn is sent under a `msg_` id OpenCode keeps (2.x `id`, 1.x
 * `messageID`) and that orders by time; the run its user message opens (2.x) or the run its answering
 * assistant opens through `parentID` (1.x) is reported, and `sent` lists the turn with it; a user
 * message that is not an owner's turn ties nothing. The id format: `msg_`, 12 hex digits of the time,
 * then the turn id's letters.
 *
 * What OpenCode does with the id was measured on the real servers (oc2-id-probe.mjs on 2.4.3,
 * oc1-id-probe.mjs on 1.19.6), not here.
 *
 * Run: pnpm smoke:opencode-sent-run
 */
import type { SentOutput } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { createCommandLane } from "../../connector-core/dist/agent-commands.js";
import { createSentStore } from "../../connector-core/dist/sent-store.js";
import { createOpenCodeMapper } from "../src/agui-map.js";
import { createOpenCode2Mapper } from "../src/agui-map2.js";
import { opencode1Commands } from "../src/commands1.js";
import { opencode2Commands } from "../src/commands2.js";
import { OwnerMessages, ownerMessageId, withAnswerRunOpened, withUserRunOpened } from "../src/sent-runs.js";

const { check, finish } = createSuite();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const ctx = (args: Record<string, unknown>) => ({
  request: { args, id: "E".repeat(64), deadlineMs: 30_000 }, principal: { owner: "u_a", actor: "ody", uid: "u0000000000000000000000000", runtimeId: "rt1" },
  caller: { owner: "u_a", actor: "web", uid: "u1" }, replyFits: () => true, signal: new AbortController().signal,
}) as never;

/** A seat: the real lane and store, with `owned` reporting into the store. */
function seat() {
  const store = createSentStore({ authed: true });
  const owned = new OwnerMessages((id, run) => store.run(id, run));
  const list = async () => (await store.handlers.find((h) => h.command === "sent")!.handler(ctx({}))) as SentOutput;
  return { store, owned, list };
}

console.log("\nthe id");
{
  const id = ownerMessageId("abc_DEF-123", 1_796_000_000_000);
  check("an owner message id is msg_, 12 hex digits of the time, then the turn id's letters", /^msg_[0-9a-f]{12}abcDEF123$/.test(id), id);
  check("a later one orders after an earlier one, as OpenCode's own ascending ids do", ownerMessageId("x", 1_796_000_000_001) > ownerMessageId("x", 1_796_000_000_000));
}

console.log("\nOpenCode 2.x");
{
  const s = seat();
  const posts: Record<string, unknown>[] = [];
  const commands = opencode2Commands({
    api: async (path, init) => { if (path.endsWith("/prompt")) posts.push(JSON.parse(String(init?.body))); return undefined as never; },
    ensureSession: async () => "ses_2", session: () => "ses_2", compactSession: () => "ses_2", firstTurnSystem: () => undefined, primed: () => {},
    signal: new AbortController().signal, owned: s.owned,
  });
  const lane = createCommandLane(commands.dispatcher, () => {}, undefined, s.store);
  const queued = (await lane.handlers.find((h) => h.command === "turn")!.handler(ctx({ text: "OWNER" }))) as { id: string };
  await lane.dispatchNext();
  const sentId = posts[0]?.id as string | undefined;
  check("the owner's turn is sent with a msg_ id", typeof sentId === "string" && sentId.startsWith("msg_"), posts);
  let n = 0;
  const mapper = createOpenCode2Mapper({ threadId: "ses_2", mintRunId: () => `run-${++n}` });
  const map = withUserRunOpened(mapper.mapMerged, (messageId, runId) => commands.owned?.opened("ses_2", messageId, runId));
  const user = (id: string) => ({ harness: { message: { id, type: "user", time: { created: 1 } }, index: 0 } }) as never;
  map(user(sentId!));
  check("the run its user message opens is listed with the owner's turn", same((await s.list()).items.find((x) => x.id === queued.id)?.run, { threadId: "ses_2", runId: "run-1" }), await s.list());
  map({ harness: { message: { id: "msg_idle", type: "idle", time: { created: 2 } }, index: 0 } } as never);
  map(user("msg_000000000000someoneelse"));
  check("a user message that is not an owner's turn ties nothing", (await s.list()).items.length === 1 && n === 2);
}

console.log("\nOpenCode 1.x");
{
  const s = seat();
  const posts: Record<string, unknown>[] = [];
  const commands = opencode1Commands({
    api: async (path, init) => { if (path.endsWith("/prompt_async")) posts.push(JSON.parse(String(init?.body))); return undefined as never; },
    ensureSession: async () => "ses_1", running: () => undefined, markInterrupt: () => {}, firstTurnSystem: () => undefined, primed: () => {},
    launch: {}, warn: () => {}, owned: s.owned,
  });
  const lane = createCommandLane(commands.dispatcher, () => {}, undefined, s.store);
  const queued = (await lane.handlers.find((h) => h.command === "turn")!.handler(ctx({ text: "OWNER" }))) as { id: string };
  await lane.dispatchNext();
  const sentId = posts[0]?.messageID as string | undefined;
  check("the owner's turn is sent with a msg_ messageID", typeof sentId === "string" && sentId.startsWith("msg_"), posts);
  let n = 0;
  const mapper = createOpenCodeMapper({ threadId: "ses_1", mintRunId: () => `run-${++n}` });
  const map = withAnswerRunOpened(mapper.mapMerged, (messageId, runId) => commands.owned?.opened("ses_1", messageId, runId));
  const rec = (message: Record<string, unknown>, part: Record<string, unknown>) => ({ harness: { message, part } }) as never;
  map(rec({ id: sentId, role: "user", time: { created: 1 } }, { id: "prt_u", messageID: sentId, type: "text", text: "OWNER" }));
  map(rec({ id: "msg_a1", role: "assistant", parentID: sentId, time: { created: 2 } }, { id: "msg_a1", messageID: "msg_a1", type: "assistant-header" }));
  check("the run its answering assistant opens, through parentID, is listed with the owner's turn", same((await s.list()).items.find((x) => x.id === queued.id)?.run, { threadId: "ses_1", runId: "run-1" }), await s.list());
  map(rec({ id: "msg_u2", role: "user", time: { created: 3 } }, { id: "prt_u2", messageID: "msg_u2", type: "text", text: "mesh" }));
  map(rec({ id: "msg_a2", role: "assistant", parentID: "msg_u2", time: { created: 4 } }, { id: "msg_a2", messageID: "msg_a2", type: "assistant-header" }));
  check("an assistant answering a prompt that is not an owner's turn ties nothing", (await s.list()).items.length === 1 && n === 2);
}

finish();
