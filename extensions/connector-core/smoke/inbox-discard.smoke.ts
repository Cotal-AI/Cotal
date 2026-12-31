/**
 * `cotal_inbox` with `discard: "history"` clears the old channel posts a session has waiting without showing them, and
 * nothing else: not a message that counts as mail, not a post whose age only its sender claims, and not a post that
 * arrives after the call.
 *
 * The cells drive the tool's own `run` against a real MeshAgent that dials no broker. `smoke:channels` checks on a
 * broker which posts carry the mark.
 *
 * Run: pnpm smoke:inbox-discard
 */
import type { CotalMessage, Delivery, MessageMeta } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { MeshAgent as BaseMeshAgent } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";
import { buildOrientation, renderOrientation } from "../src/orientation.js";
import { cotalToolSpecs, type ToolResult } from "../src/tool-specs.js";

const { check, finish } = createSuite();

class MeshAgent extends BaseMeshAgent {
  constructor(config: AgentConfig) {
    super(config);
    Object.assign(this as unknown as object, { _connected: true, _transportConnected: true });
    this.on("error", () => {});
  }
}

const cfg: AgentConfig = {
  space: "inboxdiscard", name: "Otto", role: "reviewer", servers: "nats://127.0.0.1:1", subscribe: ["general", "builds"],
  allowSubscribe: ["general", "builds"], allowPublish: ["general"], kind: "agent", tls: false, id: "otto_agent",
};
const spec = cotalToolSpecs(cfg).find((s) => s.name === "cotal_inbox")!;
const call = async (agent: MeshAgent, args: object, signal?: AbortSignal): Promise<{ text: string; isError: boolean }> => {
  const r = await spec.run(agent, cfg, args, signal ? { signal } : undefined) as ToolResult | string;
  return typeof r === "string" ? { text: r, isError: false } : { text: r.text, isError: r.isError === true };
};

const HOUR = 3_600_000;
const acked: string[] = [];
const refused = new Set<string>();
/** As the endpoint hands it over: a replayed post has nothing to acknowledge, so only a stored copy's `ack` reaches the server. */
const delivery = (id: string, durable = true): Delivery => ({ ack: () => { if (refused.has(id)) throw new Error("connection closed"); if (durable) acked.push(id); }, nak: () => {}, durable });
const message = (id: string, over: Partial<CotalMessage> = {}): CotalMessage => ({
  id, ts: Date.now(), space: cfg.space, from: { id: "peer", name: "Ada" }, channel: "general", parts: [{ kind: "text", text: `body of ${id}` }], ...over,
} as CotalMessage);
const send = (agent: MeshAgent, msg: CotalMessage, meta: Partial<MessageMeta>, durable = true): void =>
  void agent.ep.emit("message", msg, delivery(msg.id, durable), { historical: false, kind: "channel", ...meta } as MessageMeta);
const replayed = (agent: MeshAgent, id: string, over: Partial<CotalMessage> = {}): void => send(agent, message(id, { ts: Date.now() - HOUR, ...over }), { historical: true, backlog: true }, false);
const waiting = (agent: MeshAgent): string => agent.inboxPending().map((i) => i.id).sort().join();
const mention = { mentions: ["otto"] };

/** One of everything: mail, a current post, and old posts of two channels, one of which names the session. */
const everything = (): MeshAgent => {
  const agent = new MeshAgent(cfg);
  send(agent, message("dm", { channel: undefined, to: cfg.name } as Partial<CotalMessage>), { kind: "dm" });
  send(agent, message("role", { channel: undefined, toService: "reviewer" } as Partial<CotalMessage>), { kind: "anycast" });
  send(agent, message("now"), {});
  send(agent, message("now-mention", mention), {});
  for (const id of ["old-1", "old-2"]) replayed(agent, id);
  replayed(agent, "old-mention", { channel: "builds", ...mention });
  send(agent, message("stored-old", { ts: Date.now() - HOUR }), { backlog: true });
  send(agent, message("claims-old", { ts: Date.now() - HOUR }), {});
  return agent;
};

{
  const agent = everything();
  check("the inbox holds one of everything", waiting(agent) === "claims-old,dm,now,now-mention,old-1,old-2,old-mention,role,stored-old", waiting(agent));
  const card = renderOrientation(buildOrientation(agent, cfg, [{ name: "cotal_inbox", title: "" }] as never, Date.now(), { roster: [] } as never));
  check("the start card counts old posts apart from new messages and names the way to clear them",
    card.includes('unread: 5 new, 4 history (cotal_inbox with discard: "history" clears those from your inbox without showing them)'), card.split("\n").filter((l) => l.includes("unread")));
  const { text, isError } = await call(agent, { discard: "history" });
  check("a discard clears the old channel posts and nothing else", !isError && waiting(agent) === "claims-old,dm,now,now-mention,role", { text, left: waiting(agent) });
  check("a post stays whose age only its sender claims", agent.inboxPending().some((i) => i.id === "claims-old" && i.historical));
  check("the reply counts them by channel, and those that name the session apart",
    text.startsWith("Cleared 4 old channel posts from your inbox without showing them: 1 from #builds (1 mentions you), 3 from #general."), text);
  check("the reply says that the posts stay in the channel's history, and what is still waiting",
    text.includes("They stay in the channel's history as long as the channel keeps them.") && text.endsWith("Still waiting: 1 direct message, 1 role request, 3 channel posts."), text);
  check("the reply shows no body and never says that anything was deleted", !/body of|delet/i.test(text), text);
  check("a stored copy is acknowledged, and nothing that stays is", acked.join() === "stored-old", acked);
  const rest = await call(agent, {});
  check("the next read hands over all that stayed", ["dm", "role", "now", "now-mention", "claims-old"].every((id) => rest.text.includes(`body of ${id}`)) && !rest.text.includes("body of old") && agent.inboxCount() === 0, rest.text);
}

{
  const agent = everything();
  const { text } = await call(agent, { discard: "history", channel: "builds" });
  check("a channel limits the discard to its own old posts", text.startsWith("Cleared 1 old channel post from your inbox without showing it: 1 from #builds (1 mentions you).") && waiting(agent) === "claims-old,dm,now,now-mention,old-1,old-2,role,stored-old", { text, left: waiting(agent) });
  check("...and the reply names the old posts that wait elsewhere", text.endsWith("Still waiting: 1 direct message, 1 role request, 3 channel posts, 3 old channel posts."), text);
  const answers = await Promise.all(["builds", "no-such-channel", "not-joined"].map(async (channel) => (await call(agent, { discard: "history", channel })).text.replaceAll(channel, "NAME")));
  check("a channel with nothing old, one the session is not in and one that does not exist get the same answer", new Set(answers).size === 1 && answers[0]!.startsWith("Cleared 0 old channel posts from your inbox for #NAME."), answers);
}

{
  const agent = new MeshAgent(cfg);
  send(agent, message("held-old-time", { ts: Date.now() - HOUR }), { backlog: true });
  send(agent, message("held-new-time"), { backlog: true });
  const wakes = agent.inboxPending("automatic").map((i) => i.id).join();
  const { text } = await call(agent, { discard: "history" });
  check("a stored copy with an old sender time goes, and one with a fresh sender time stays", text.startsWith("Cleared 1 old channel post ") && waiting(agent) === "held-new-time", { text, left: waiting(agent) });
  check("...and the one that stays waits where messages wake the session, before the discard and after it",
    wakes === "held-new-time" && agent.inboxPending("automatic").map((i) => i.id).join() === "held-new-time", { wakes });
}

{
  const agent = everything();
  const reading = call(agent, { peek: true }), clearing = call(agent, { discard: "history" });
  replayed(agent, "arrives-later");
  await reading;
  const { text } = await clearing;
  check("an old post that arrives while the call waits for a read before it stays", text.startsWith("Cleared 4 ") && waiting(agent) === "arrives-later,claims-old,dm,now,now-mention,role", { text, left: waiting(agent) });
  check("...and the reply says that it is there", text.includes("1 old channel post."), text);
}

{
  const agent = everything();
  refused.add("stored-old");
  const { text } = await call(agent, { discard: "history" });
  check("a post whose acknowledgement failed is counted", text.includes("Cleared 4 ") && text.includes("The server did not confirm 1 of them, so it may come back."), text);
  refused.clear();
  send(agent, message("stored-old", { ts: Date.now() - HOUR }), { backlog: true });
  check("...and the copy the server sends again does not show up as new mail", !agent.inboxPending().some((i) => i.id === "stored-old" && !i.backlog), waiting(agent));
}

{
  const agent = everything();
  agent.ep.emit("stored-copies-full", { limit: 1000 });
  const { text } = await call(agent, { discard: "history" });
  const next = await call(agent, {});
  check("the notice about dropped posts waits for the next read", !text.includes("may have been dropped") && next.text.includes("may have been dropped"), { text, next: next.text.slice(0, 300) });
}

{
  const agent = everything(), before = waiting(agent);
  const both = await call(agent, { peek: true, discard: "history" }), alone = await call(agent, { channel: "builds" });
  check("peek with discard, and a channel without discard, are refused and clear nothing", both.isError && alone.isError && waiting(agent) === before, { both, alone });
  const caller = new AbortController(), clearing = call(agent, { discard: "history" }, caller.signal);
  caller.abort();
  const { text } = await clearing;
  check("a caller that goes while the call waits clears nothing", text === "Nothing was cleared, because the caller had gone." && waiting(agent) === before, { text, left: waiting(agent) });
  const refusal = await call(agent, { discard: "history" }, caller.signal).then(() => "none", (e: Error) => e.name);
  check("a call whose caller has already gone is refused and clears nothing", refusal === "AbortError" && waiting(agent) === before, { refusal, left: waiting(agent) });
}

{
  const agent = new MeshAgent(cfg);
  replayed(agent, "large", { parts: [{ kind: "text", text: "z".repeat(60_000) }] } as Partial<CotalMessage>);
  await call(agent, {});
  const { text } = await call(agent, { discard: "history" });
  const after = await call(agent, {});
  check("an old post that was read in part can be cleared, and the next read starts clean", text.startsWith("Cleared 1 old channel post ") && text.endsWith("Nothing else is waiting.") && !after.text.includes("zzz") && agent.inboxCount() === 0, { text, after: after.text.slice(0, 200) });
}

finish();
process.exit();
