/**
 * Which message a direct message answers (`src/agent-messaging.ts`).
 *
 * An agent often answers one message in several steps: a first word, progress, the result. Each step
 * names the same message in `replyTo`, so the peer can file all of them under its own question. A DM
 * about something else says so with `newConversation`. A peer that reconnects gets a new id and keeps
 * its name, so the message a DM answers also says which of them it goes to. The cells send through the
 * shipped `AgentMessaging` and read what it publishes.
 *
 * Run: pnpm smoke:dm-reply-target
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { applyAgentHandoff, exportAgentHandoff, type AgentHandoffParts, type AgentRestoreTargets } from "../src/agent-handoff.js";
import type { InboxItem } from "../src/agent-inbox.js";
import { AgentMessaging, type AgentMessagingDeps } from "../src/agent-messaging.js";

const { check, finish } = createSuite();

interface Published { to?: string; replyTo?: string; contextId?: string }

/** A session whose roster holds `present`, by instance id and name. `failure` is why the roster could not be read. */
function session(present: [id: string, name: string][] = [["bridge", "bridge"], ["other", "other"]], failure?: Error, self = "me") {
  const unanswered: AgentRestoreTargets["unanswered"] = new Map();
  const published: Published[] = [];
  const repliedTo: string[] = [];
  const peers = present.map(([id, name]) => ({ card: { id, name }, status: "idle" }));
  const messaging = new AgentMessaging({
    config: () => ({ space: "s" }),
    id: () => self,
    unanswered: () => unanswered,
    repliedTo: (id: string) => { repliedTo.push(id); },
    requireConnected: async () => {},
    readRoster: async () => ({ roster: peers, failure }),
    port: () => ({
      read: { roster: () => peers, card: () => ({ id: self, name: "me" }) },
      publish: {
        unicast: async (to: string, text: string, { replyTo, contextId }: Published) => {
          published.push({ to, replyTo, contextId });
          return { msg: { id: `sent-${published.length}`, ts: 1, from: { id: "me", name: "me" }, parts: [{ kind: "text", text }] }, ack: { seq: 1, duplicate: false } };
        },
      },
    }),
  } as unknown as AgentMessagingDeps);
  const hear = (id: string, contextId?: string, fromId = "bridge", fromName = fromId) =>
    messaging.noteDirected({ id, kind: "dm", fromId, fromName, text: `text of ${id}`, contextId } as InboxItem);
  /** What the DM was published with, or why it was refused. */
  const dm = async (replyTo?: string, to = "bridge", newConversation?: boolean): Promise<Published | string> => {
    try {
      await messaging.dm(to, "hello", { replyTo, newConversation });
      return published.at(-1)!;
    } catch (e) {
      return (e as Error).message;
    }
  };
  return { messaging, unanswered, published, repliedTo, hear, dm };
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
  check("the inbox is told only of a message a DM named by its id", s.repliedTo.length === 3 && s.repliedTo.every((id) => id === "ask"), s.repliedTo);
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
  const waits = s.unanswered.has("answer");
  const got = await s.dm("answer");
  check("a peer's answer to this session's own question waits for nothing and can be named", !waits && same(got, { replyTo: "answer", contextId: "mine" }), { waits, got });
}
{
  const s = session();
  s.hear("ask", "thread-1");
  await s.dm("ask");
  const [again, elsewhere] = await s.messaging.withCorrelation({ replyTo: "ask" }, async () => [await s.dm(), await s.dm(undefined, "other")]);
  check("a call bound to an answered message still reaches its conversation", same(again, { replyTo: "ask", contextId: "thread-1" }), again);
  check("a DM to another peer in that call carries neither", same(elsewhere, {}), elsewhere);
}
{
  const s = session(), next = session(), damaged = session(), long = session();
  s.hear("ask", "thread-1");
  await s.dm("ask");
  let imports = 0;
  const rest = {
    inbox: { exportHandoffState: () => ({ handledIds: [], handledIdsPrev: [], channelModes: [] }), importHandoffState: () => { imports++; } },
    activeTurns: new Map(), settledTurns: new Map(), presence: { exportSwitchedModel: () => undefined, restoreSwitchedModel: () => {} },
  };
  const state = JSON.parse(JSON.stringify(exportAgentHandoff({ ...rest, unanswered: s.unanswered, messaging: s.messaging } as unknown as AgentHandoffParts, [])));
  applyAgentHandoff(state, { ...rest, unanswered: next.unanswered, messaging: next.messaging } as unknown as AgentRestoreTargets);
  const got = await next.dm("ask");
  check("an answered message can still be named after a connector update", same(got, { replyTo: "ask", contextId: "thread-1" }), got);
  damaged.hear("waiting");
  imports = 0;
  const targets = { ...rest, unanswered: damaged.unanswered, messaging: damaged.messaging } as unknown as AgentRestoreTargets;
  for (const row of [null, ["ask"], ["ask", null], ["ask", {}], [1, { fromId: "bridge" }], ["ask", { fromId: "bridge", contextId: 123 }]])
    applyAgentHandoff({ ...state, answered: [row] }, targets);
  check("a handoff with a damaged answered message changes nothing", imports === 0 && damaged.unanswered.has("waiting") && damaged.messaging.answered.size === 0, { imports, answered: [...damaged.messaging.answered] });
  const many = Array.from({ length: 1_100 }, (_, i) => [`m-${i}`, { fromId: "bridge", contextId: `c-${i}` }]);
  applyAgentHandoff({ ...state, answered: many }, { ...rest, unanswered: long.unanswered, messaging: long.messaging } as unknown as AgentRestoreTargets);
  const keys = [...long.messaging.answered.keys()];
  check("a handoff keeps the newest 1,024 answered messages", keys.length === 1_024 && keys[0] === "m-76" && keys.at(-1) === "m-1099", { size: keys.length, first: keys[0] });
}
{
  const s = session();
  for (let i = 0; i < 1_100; i++) {
    s.hear(`m-${i}`, `c-${i}`);
    await s.dm(`m-${i}`);
  }
  const [forgotten, oldest] = [await s.dm("m-75"), await s.dm("m-76")];
  check("a session forgets the oldest of more than 1,024 answered messages",
    typeof forgotten === "string" && forgotten.includes("not a message from this peer") && same(oldest, { replyTo: "m-76", contextId: "c-76" }), { forgotten, oldest });
}
{
  const s = session();
  s.hear("ask", "thread-1");
  const single = await s.dm(undefined, "bridge", true);
  check("a DM that starts a new conversation answers no waiting message", same(single, {}), single);
  const both = await s.dm("ask", "bridge", true);
  check("naming a message and starting a new conversation is refused by name", typeof both === "string" && both.includes('"replyTo"') && both.includes('"newConversation"') && both.includes("Set only one of them") && s.unanswered.has("ask"), both);
  s.hear("unrelated", "thread-2");
  const refused = await s.dm();
  check("the refusal to guess between conversations names the way to start a new one", typeof refused === "string" && refused.includes('"newConversation"'), refused);
  const several = await s.dm(undefined, "bridge", true);
  check("it is sent while messages from several conversations wait", same(several, {}), several);
  check("they all keep waiting", [...s.unanswered.keys()].join() === "ask,unrelated", [...s.unanswered.keys()]);
}
{
  // Hermes answers each question in a session of its own, with the question bound to every send.
  const s = session();
  s.messaging.setContextId("window");
  s.hear("ask", "thread-1");
  const got = await s.messaging.withCorrelation({ replyTo: "ask", contextId: "thread-1" }, () => s.dm(undefined, "bridge", true));
  check("it leaves the conversation of the message bound to the call", same(got, { contextId: "window" }) && s.unanswered.has("ask"), got);
  const own = await s.messaging.withCorrelation({ contextId: "mine", peerId: "bridge" }, () => s.dm(undefined, "bridge", true));
  s.hear("reply", "mine");
  check("a question asked this way still gets its answer back", same(own, { contextId: "mine" }) && !s.unanswered.has("reply"), own);
}
{
  // The bridge wrote, reconnected under a new id, wrote again, and so on. Only the last one is present.
  const s = session([["bridge-now", "bridge"], ["other", "other"]]);
  for (const id of ["gone-1", "gone-2", "bridge-now"]) s.hear(`from-${id}`, `thread-${id}`, id, "bridge");
  const guess = await s.dm();
  check("a name that earlier sessions share is refused, and nothing is sent", typeof guess === "string" && guess.includes('"bridge" is ambiguous') && s.published.length === 0, guess);
  check("the refusal says which one is on the roster and names the others, newest first",
    typeof guess === "string" && guess.includes("On the roster: bridge (bridge-now).") && guess.includes("bridge (gone-2); bridge (gone-1)."), guess);
  check("it names both ways to send by name", typeof guess === "string" && guess.includes('"replyTo"') && guess.includes('"newConversation": true'), guess);
  const now = await s.dm("from-bridge-now", " Bridge ");
  check("an answer by name goes to the sender of the message it names", same(now, { replyTo: "from-bridge-now", contextId: "thread-bridge-now" }) && s.published.at(-1)?.to === "bridge-now", now);
  const gone = await s.dm("from-gone-1");
  check("also when that sender has left the roster", same(gone, { replyTo: "from-gone-1", contextId: "thread-gone-1" }) && s.published.at(-1)?.to === "gone-1", gone);
  const fresh = await s.dm(undefined, "bridge", true);
  check("a new conversation by name goes to the one on the roster", same(fresh, {}) && s.published.at(-1)?.to === "bridge-now", fresh);
  const elsewhere = await s.dm("from-gone-2", "other");
  check("a message does not lead a DM to another name", typeof elsewhere === "string" && elsewhere.includes("not a message from this peer"), elsewhere);
}
{
  const s = session([["one", "bridge"], ["two", "bridge"], ["three", "renamed"]]);
  s.hear("from-two", "thread-2", "two", "bridge");
  s.hear("from-three", "thread-3", "three", "bridge");
  const two = await s.dm("from-two");
  check("of two present peers with one name the answer goes to the sender", same(two, { replyTo: "from-two", contextId: "thread-2" }) && s.published.at(-1)?.to === "two", two);
  const [old, renamed] = [await s.dm("from-three"), await s.dm("from-three", "renamed")];
  check("a renamed sender is addressed by its present name only", typeof old === "string" && same(renamed, { replyTo: "from-three", contextId: "thread-3" }), { old, renamed });
}
{
  const s = session([["bridge-now", "bridge"]]);
  s.hear("from-namesake", undefined, "namesake", "bridge-now");
  const got = await s.dm("from-namesake", "bridge-now");
  check("an instance id is never read as another peer's name", typeof got === "string" && got.includes("not a message from this peer") && s.published.length === 0, got);
}
{
  // No roster was ever read, so nothing says whether a target is a name or the instance id of a peer.
  const s = session([], new Error("the read timed out"));
  s.hear("ask", "thread-1", "bridge-now", "bridge");
  s.hear("from-namesake", "thread-2", "namesake", "alice-id");
  const [byName, byId, sender] = [await s.dm("ask"), await s.dm("from-namesake", "alice-id"), await s.dm("ask", "bridge-now")];
  check("without any roster an answer by name is refused, and one by the sender's id is sent",
    [byName, byId].every((got) => typeof got === "string" && got.includes("cannot verify")) && same(sender, { replyTo: "ask", contextId: "thread-1" }) && s.published.length === 1, { byName, byId, sender });
}
{
  // The last roster that was read has the session the bridge had before.
  const s = session([["bridge-old", "bridge"], ["other", "other"]], new Error("the read timed out"));
  s.hear("ask", "thread-1", "bridge-now", "bridge");
  s.hear("earlier", "thread-2", "bridge-old", "bridge");
  const [now, old, elsewhere] = [await s.dm("ask"), await s.dm("earlier"), await s.dm("ask", "other")];
  check("when the last roster has another peer under the name, the refusal says that the roster could not be read",
    typeof now === "string" && now.includes('cannot verify peer "bridge"') && now.includes("the read timed out"), now);
  check("an answer to the peer on the last roster is sent", same(old, { replyTo: "earlier", contextId: "thread-2" }) && s.published.length === 1 && s.published[0]!.to === "bridge-old", old);
  check("a message from a peer of another name is refused as before", typeof elsewhere === "string" && elsewhere.includes("not a message from this peer"), elsewhere);
}
{
  // The last roster that was read has two peers with the name.
  const s = session([["one", "bridge"], ["two", "bridge"]], new Error("the read timed out"));
  s.hear("from-two", "thread-2", "two", "bridge");
  s.hear("from-three", "thread-3", "three", "bridge");
  const [two, three] = [await s.dm("from-two"), await s.dm("from-three")];
  check("of two peers with the name on the last roster the answer goes to the sender", same(two, { replyTo: "from-two", contextId: "thread-2" }) && s.published.at(-1)?.to === "two", two);
  check("a third one with that name is refused with the failed read", typeof three === "string" && three.includes('cannot verify peer "bridge"') && three.includes("the read timed out") && s.published.length === 1, three);
}
{
  // A role request of this session can come back to it, and its own row can be missing from the roster.
  for (const row of [[["me-id", "me"]], []] as [string, string][][]) {
    const s = session([...row, ["bridge", "bridge"]], undefined, "me-id");
    s.hear("own", "thread-1", "me-id", "me");
    const got = [await s.dm("own", "me"), await s.dm(undefined, "me"), await s.dm("own", "me-id"), await s.dm(undefined, "me-id"), await s.dm(undefined, "me-id", true)];
    check(`a DM by this session's own name or id is refused as this session, ${row.length ? "with" : "without"} its row on the roster`,
      got.every((text) => typeof text === "string" && /^"me(-id)?" is this session/.test(text)) && s.published.length === 0, got);
  }
}
{
  // Another peer has this session's id, or nothing, as its display name.
  for (const [target, listed, refusal] of [["me-id", false, '"me-id" is this session'], ["me-id", true, '"me-id" is this session'], ["", false, 'no peer ""'], [" ", false, 'no peer ""'], ["", true, 'no peer ""']] as const) {
    const s = session(listed ? [["namesake", target]] : [["bridge", "bridge"]], undefined, "me-id");
    s.hear("ask", "thread-1", "namesake", target.trim());
    const got = [await s.dm("ask", target), await s.dm(undefined, target), await s.dm(undefined, target, true)];
    check(`${JSON.stringify(target)} is not read as the name of a peer ${listed ? "on" : "without a row on"} the roster`, got.every((text) => typeof text === "string" && text.includes(refusal)) && s.published.length === 0, got);
  }
}
{
  const s = session([]);
  for (let i = 1; i <= 9; i++) s.hear(`m-${i}`, `c-${i}`, `gone-${i}`, "bridge");
  const [guess, fresh] = [await s.dm(), await s.dm(undefined, "bridge", true)];
  check("a long list of earlier sessions is cut to the newest five",
    typeof guess === "string" && guess.includes("9 known peers") && guess.includes("bridge (gone-9)") && guess.includes("bridge (gone-5) and 4 more") && !guess.includes("gone-4"), guess);
  check("with none of them on the roster a new conversation is refused too, and not offered", typeof fresh === "string" && fresh === guess && !fresh.includes("newConversation"), fresh);
}
finish();
