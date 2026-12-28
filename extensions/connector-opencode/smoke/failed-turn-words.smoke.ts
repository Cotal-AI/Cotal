/**
 * What the next OpenCode prompt says about a message whose turn failed, with no broker and no OpenCode: the shipped
 * batch and the shipped session readers over a real MeshAgent. OpenCode 1.19.6 and 2.6.7 keep a prompt they took when
 * the model then fails. `turn-wedge` drives the same through both plugins.
 *
 * Run: pnpm smoke:opencode-failed-turn-words
 */
import type { CotalMessage, Delivery } from "@cotal-ai/core";
import { MeshAgent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { OpenCodeMessageWithParts } from "../src/agui-source.js";
import type { OpenCode2Message, OpenCode2MessagePage } from "../src/agui-source2.js";
import { SurfacedBatch } from "../src/plugin-seams.js";
import { userTexts1, userTexts2 } from "../src/user-texts.js";

const { check, finish } = createSuite();

function seat(said: () => AsyncIterable<readonly string[]>) {
  const agent = new MeshAgent({
    name: "coder", space: "main", connector: "opencode", kind: "agent", servers: "nats://127.0.0.1:4222", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [],
  });
  agent.on("error", () => {});
  const inner = agent as unknown as { _connected: boolean; _transportConnected: boolean; ep: { emit(name: string, ...args: unknown[]): void } };
  Object.assign(inner, { _connected: true, _transportConnected: true });
  const acked: string[] = [];
  const dm = (id: string): void => {
    const message = { id, ts: Date.now(), space: "main", from: { id: "peer", name: "Peer" }, to: agent.id, parts: [{ kind: "text", text: `text of ${id}` }] } as CotalMessage;
    const delivery: Delivery = { durable: true, ack: () => { acked.push(id); }, nak: () => {}, redelivery: { deliveryCount: 1, ackWaitMs: 60_000, working: () => {} } };
    inner.ep.emit("message", message, delivery, { historical: false, kind: "dm" });
  };
  const batch = new SurfacedBatch(agent, said);
  /** What the next prompt carries of the inbox. */
  const next = async (): Promise<string | undefined> => {
    const held = await batch.heldBySession(agent.peekInbox("automatic"));
    return held && batch.inject(held);
  };
  return { agent, batch, acked, dm, next };
}
const GO_ON = "is already in this conversation, so it is not repeated. Go on where it stopped.";
const holds = (text: string | undefined, id: string): boolean => text?.includes(`text of ${id}`) === true;

/** A 1.x session: the messages it lists, and how often it was asked. */
function session1() {
  const messages: OpenCodeMessageWithParts[] = [], reads = { n: 0, refuse: false };
  const add = (role: string, ...texts: string[]): void => {
    messages.push({ info: { id: `m${messages.length}`, role }, parts: texts.map((text) => ({ type: "text", text })) } as unknown as OpenCodeMessageWithParts);
  };
  const said = () => userTexts1(async () => {
    reads.n += 1;
    if (reads.refuse) throw new Error("503 the session cannot be read");
    return messages;
  });
  return { add, reads, said };
}

{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  const first = await s.next();
  check("a message is sent in full, without a look into the session", holds(first, "task") && !first!.includes("earlier turn") && session.reads.n === 0, first);
  session.add("user", "the briefing", first!);
  s.batch.abandon();
  const second = await s.next();
  check("after its turn failed the agent is told to go on, and the message is not repeated", second?.includes(GO_ON) === true && !holds(second, "task") && session.reads.n === 1, second);
  s.batch.ack();
  check("it is acknowledged when that turn ends well", s.acked.join() === "task" && s.agent.inboxPreview().length === 0, s.acked);
  s.dm("later");
  const third = await s.next();
  check("an ordinary message afterwards is sent as always, without a look", holds(third, "later") && !third!.includes("earlier turn") && session.reads.n === 1, third);
}
{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  const first = await s.next();
  session.add("user", first!);
  s.batch.abandon();
  s.dm("second");
  const next = await s.next();
  check("a message that came after the failed turn is sent in full beside the word to go on", next?.includes(GO_ON) === true && !holds(next, "task") && holds(next, "second"), next);
}
{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  const first = await s.next();
  session.add("user", "the owner's own words");
  session.add("assistant", `The message was: ${first}`);
  s.batch.abandon();
  const next = await s.next();
  check("a message that no user message of the session holds is sent again in full", holds(next, "task") && !next!.includes("earlier turn"), next);
}
{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  session.add("user", (await s.next())!);
  s.batch.abandon();
  session.reads.refuse = true;
  const unread = await s.next();
  session.reads.refuse = false;
  const next = await s.next();
  check("while the session cannot be read nothing is sent, and the next try reads it again", unread === undefined && next?.includes(GO_ON) === true, { unread, next });
}
{
  const messages: OpenCode2Message[] = [], asked: (string | undefined)[] = [];
  let stuck = false;
  const page = async (next: string | undefined): Promise<OpenCode2MessagePage> => {
    asked.push(next);
    const from = Number(next ?? 0), to = from + 20;
    return { data: messages.slice(from, to), cursor: { next: stuck ? "0" : to < messages.length ? String(to) : null } };
  };
  const s = seat(() => userTexts2(page));
  const add = (type: string, text: string): void => { messages.unshift({ id: `m${messages.length}`, type, text, time: { created: 1 } }); };
  s.dm("task");
  add("user", (await s.next())!);
  for (let i = 0; i < 45; i++) add(i % 2 ? "user" : "idle", `the owner's words ${i}`);
  s.batch.abandon();
  const next = await s.next();
  check("a 2.x session is read page by page, newest first, until the message is found", next?.includes(GO_ON) === true && !holds(next, "task") && asked.join() === ",20,40", asked);
  s.batch.abandon();
  messages.length = 0;
  stuck = true;
  const repeated = await s.next();
  check("a server that lists the same page again is not asked without end", repeated === undefined && asked.length === 5, asked);
}
finish();
process.exit(process.exitCode ?? 0);
