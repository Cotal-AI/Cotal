/**
 * Which message a direct message answers (`src/agent-messaging.ts`).
 *
 * An agent often answers one message in several steps: a first word, progress, the result. Each step
 * names the same message in `replyTo`, so the peer can file all of them under its own question. The
 * cells send through the shipped `AgentMessaging` and read what it publishes.
 *
 * Run: pnpm smoke:dm-reply-target
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { applyAgentHandoff, exportAgentHandoff, type AgentHandoffParts, type AgentRestoreTargets } from "../src/agent-handoff.js";
import type { InboxItem } from "../src/agent-inbox.js";
import { AgentMessaging, type AgentMessagingDeps } from "../src/agent-messaging.js";

const { check, finish } = createSuite();

interface Published { replyTo?: string; contextId?: string }

function session() {
  const unanswered: AgentRestoreTargets["unanswered"] = new Map();
  const published: Published[] = [];
  const peers = ["bridge", "other"].map((name) => ({ card: { id: name, name }, status: "idle" }));
  const messaging = new AgentMessaging({
    config: () => ({ space: "s" }),
    id: () => "me",
    unanswered: () => unanswered,
    requireConnected: async () => {},
    readRoster: async () => ({ roster: peers }),
    port: () => ({
      read: { roster: () => peers },
      publish: {
        unicast: async (_to: string, text: string, { replyTo, contextId }: Published) => {
          published.push({ replyTo, contextId });
          return { msg: { id: `sent-${published.length}`, ts: 1, from: { id: "me", name: "me" }, parts: [{ kind: "text", text }] }, ack: { seq: 1, duplicate: false } };
        },
      },
    }),
  } as unknown as AgentMessagingDeps);
  const hear = (id: string, contextId?: string, fromId = "bridge") =>
    messaging.noteDirected({ id, kind: "dm", fromId, fromName: fromId, text: `text of ${id}`, contextId } as InboxItem);
  /** What the DM was published with, or why it was refused. */
  const dm = async (replyTo?: string, to = "bridge"): Promise<Published | string> => {
    try {
      await messaging.dm(to, "hello", { replyTo });
      return published.at(-1)!;
    } catch (e) {
      return (e as Error).message;
    }
  };
  return { messaging, unanswered, hear, dm };
}
const same = (got: Published | string, want: Published) => typeof got !== "string" && got.replyTo === want.replyTo && got.contextId === want.contextId;

{
  const s = session();
  s.hear("ask", "thread-1");
  s.hear("unrelated", "thread-2");
  const steps = [await s.dm("ask"), await s.dm("ask"), await s.dm("ask")];
  check("three answers that name one message all reach its conversation", steps.every((got) => same(got, { replyTo: "ask", contextId: "thread-1" })), steps);
  check("they answer nothing else", [...s.unanswered.keys()].join() === "unrelated", [...s.unanswered.keys()]);
  const guess = await s.dm();
  check("a later DM that names nothing answers the message that still waits", same(guess, { replyTo: "unrelated", contextId: "thread-2" }), guess);
}
{
  const s = session();
  s.hear("ask", "thread-1");
  await s.dm("ask");
  const [stranger, unknown] = [await s.dm("ask", "other"), await s.dm("never-heard")];
  check("an answered message cannot be named in a DM to another peer", typeof stranger === "string" && stranger.includes("not a message from this peer"), stranger);
  check("a message this session never got cannot be named", typeof unknown === "string" && unknown.includes("not a message from this peer"), unknown);
}
{
  const s = session();
  await s.messaging.withCorrelation({ contextId: "mine", peerId: "bridge" }, () => s.dm());
  s.hear("answer", "mine");
  const got = await s.dm("answer");
  check("a peer's answer to this session's own question can be named", same(got, { replyTo: "answer", contextId: "mine" }), got);
}
{
  const s = session(), next = session();
  s.hear("ask", "thread-1");
  await s.dm("ask");
  const rest = {
    inbox: { exportHandoffState: () => ({ handledIds: [], handledIdsPrev: [], channelModes: [] }), importHandoffState: () => {} },
    activeTurns: new Map(), settledTurns: new Map(), presence: { exportSwitchedModel: () => undefined, restoreSwitchedModel: () => {} },
  };
  const state = JSON.parse(JSON.stringify(exportAgentHandoff({ ...rest, unanswered: s.unanswered, messaging: s.messaging } as unknown as AgentHandoffParts, [])));
  applyAgentHandoff(state, { ...rest, unanswered: next.unanswered, messaging: next.messaging } as unknown as AgentRestoreTargets);
  const got = await next.dm("ask");
  check("an answered message can still be named after a connector update", same(got, { replyTo: "ask", contextId: "thread-1" }), got);
}
{
  const s = session();
  for (let i = 0; i < 1_100; i++) {
    s.hear(`m-${i}`, `c-${i}`);
    await s.dm(`m-${i}`);
  }
  const [oldest, newest] = [await s.dm("m-0"), await s.dm("m-1099")];
  check("a session forgets the oldest of more than 1,024 answered messages", typeof oldest === "string" && same(newest, { replyTo: "m-1099", contextId: "c-1099" }), { oldest, newest });
}
finish();
