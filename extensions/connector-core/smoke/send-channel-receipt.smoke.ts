/**
 * Send-channel receipt (#989).
 *
 * `cotal_send` still publishes to any well-formed name (ad hoc create is allowed).
 * The defect was the SUCCESS LINE: a typo of an existing channel returned the same
 * words as a send into a known room. The discriminating assertion is that a caller
 * can TELL. A cell that only asserts "bogus send fails" would pass against a design
 * that also breaks channel creation.
 *
 * No broker: describeSendChannel is graded through a stub endpoint. closeChannelNames
 * is graded as a pure function. cotal_send / cotal_channel_info are graded through
 * the live tool specs with a stub agent.
 *
 * Run: `pnpm smoke:send-channel-receipt`
 */
import { declaredChannelAccess, MAX_CHANNEL_LENGTH, type ChannelAccess } from "@cotal-ai/core";
import { MeshAgent, type MeshAgent as MeshAgentType } from "../src/agent.js";
import { AgentMessaging, closeChannelNames, type AgentMessagingDeps } from "../src/agent-messaging.js";
import type { LogicPort } from "../src/agent-port.js";
import { holdLogicPort } from "../src/agent-port-held.js";
import { cotalToolSpecs } from "../src/tool-specs.js";
import type { AgentConfig } from "../src/config.js";

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, extra?: unknown): void => {
  if (ok) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? extra : "");
  }
};

check("a one-substitution typo of a known name is a close match", closeChannelNames("lane.ci", ["lane.cj"]).includes("lane.cj"));
check("an unrelated name is not a close match", closeChannelNames("lane.ci", ["ops"]).length === 0);
check("the known name itself is not listed as a suggestion", closeChannelNames("lane.ci", ["lane.ci"]).length === 0);

function stubAgent(opts: {
  joined: string[];
  listed: { channel: string }[];
  access?: ChannelAccess;
  listThrows?: boolean;
  registered?: string[];
  mediatedChannels?: boolean;
  channelRoutingMode?: "legacy" | "isolated";
}): MeshAgentType {
  const registered = new Set(opts.registered ?? []);
  const ep = {
    joinedChannels: () => opts.joined,
    listChannels: async () => {
      if (opts.listThrows) throw new Error("no stream");
      return opts.listed;
    },
    getChannelConfig: (channel: string) => (registered.has(channel) ? { description: "from registry" } : undefined),
  };
  // MeshAgent.describeSendChannel delegates to its messaging member, and cotal_send / cotal_channel_info
  // read channel mediation and routing through the held logic port. The port answers from the endpoint
  // stand-in at each call, so a cell that swaps one of the stand-in's members is read through.
  const port = {
    read: {
      channelConfig: (channel: string) => ep.getChannelConfig(channel),
      joinedChannels: () => ep.joinedChannels(),
      listChannels: () => ep.listChannels(),
      mediatedChannels: () => opts.mediatedChannels === true,
      channelRoutingMode: (): "legacy" | "isolated" | undefined => opts.channelRoutingMode ?? "legacy",
    },
  };
  const agent = {
    ep,
    messaging: new AgentMessaging({ port: () => port } as unknown as AgentMessagingDeps),
    joinedChannels: () => opts.joined,
    settledChannelAccess: async () => opts.access ?? declaredChannelAccess(opts.joined, [], "open"),
    readChannels: async () => {},
    connected: true,
    channelInfo: (channel: string) => ({ replay: true, registered: registered.has(channel) }),
  } as unknown as MeshAgentType;
  holdLogicPort(agent, port as unknown as LogicPort);
  return agent;
}

type Receipt = { known: boolean; hints: string[]; unchecked?: string };
const proto = MeshAgent.prototype as unknown as {
  describeSendChannel: (this: MeshAgentType, c: string) => Promise<Receipt>;
};

{
  const agent = stubAgent({ joined: ["lane.ci"], listed: [{ channel: "lane.ci" }, { channel: "ops" }] });
  const existing = await proto.describeSendChannel.call(agent, "lane.ci");
  const invented = await proto.describeSendChannel.call(agent, "lane.cj");
  check("send to a joined name reports existing", existing.known && existing.hints.length === 0, existing);
  check(
    "send to a one-edit typo reports new and names the close match",
    !invented.known && invented.hints.includes("lane.ci"),
    invented,
  );
  check("a new name under a list read that succeeded carries no unchecked error", !("unchecked" in invented), invented);
}

{
  const agent = stubAgent({ joined: [], listed: [], listThrows: true, registered: ["ops"] });
  const fromRegistry = await proto.describeSendChannel.call(agent, "ops");
  const invented = await proto.describeSendChannel.call(agent, "zzz-typo-probe-4471");
  check("a registry entry still counts as existing when listChannels throws", fromRegistry.known, fromRegistry);
  // #7401: a failed read is not evidence of absence, so the name is not called new; the read's error rides along.
  check(
    "an unknown name under a failed list read is neither known nor new and carries the read's error",
    !invented.known && invented.hints.length === 0 && invented.unchecked === "no stream",
    invented,
  );
}

{
  const cfg = {
    space: "demo",
    name: "alice",
    servers: "nats://127.0.0.1:4222",
    subscribe: ["lane.ci"],
    allowSubscribe: ["lane.ci"],
    allowPublish: ["lane.ci", "lane.cj"],
    kind: "agent",
    tls: false,
  } as AgentConfig;
  const specs = cotalToolSpecs(cfg, "smoke");
  const send = specs.find((s) => s.name === "cotal_send")!;
  const info = specs.find((s) => s.name === "cotal_channel_info")!;
  const agent = stubAgent({ joined: ["lane.ci"], listed: [{ channel: "lane.ci" }] });
  (agent as unknown as { send: MeshAgentType["send"]; describeSendChannel: MeshAgentType["describeSendChannel"]; channelInfo: MeshAgentType["channelInfo"] }).send =
    async (_t, channel, mentions) =>
      ({
        id: "m",
        ts: 1,
        space: "demo",
        from: { id: "a", name: "alice", kind: "agent" },
        channel: channel ?? "lane.ci",
        parts: [],
        ...(mentions?.length ? { mentions } : {}),
      }) as never;
  (agent as unknown as { describeSendChannel: MeshAgentType["describeSendChannel"] }).describeSendChannel = (c) =>
    proto.describeSendChannel.call(agent, c);
  let replays = true;
  (agent as unknown as { channelInfo: MeshAgentType["channelInfo"] }).channelInfo = (channel) => ({
    replay: replays,
    registered: channel === "lane.ci",
  });

  const known = await send.run(agent, cfg, { text: "hi", channel: "lane.ci" });
  const typo = await send.run(agent, cfg, { text: "hi", channel: "lane.cj" });
  const withId = (text: string) => `${text}\nmessage_id: m`;
  check("cotal_send still succeeds on a new name (create is allowed)", !typo.isError, typo.text);
  check("cotal_send on a known name does not say new channel", !known.text.includes("new channel"), known.text);
  check("cotal_send on a typo says new channel so the caller can TELL", typo.text.includes("new channel"), typo.text);
  // #5490: the result says where the post went and the next move, and claims nothing about who woke.
  check(
    "cotal_send on a known channel says who sees it and how to make one act",
    known.text === withId("Posted to #lane.ci. Agents on it see it; mention one to make it act."),
    known.text,
  );
  check(
    "cotal_send on a typo names the close match and tells the sender to point others at it",
    typo.text === withId("Posted to #lane.cj, a new channel. Did you mean #lane.ci? Others see it once they join; tell them where it is."),
    typo.text,
  );
  replays = false;
  const unreplayed = await send.run(agent, cfg, { text: "hi", channel: "lane.cj" });
  replays = true;
  const mentioned = await send.run(agent, cfg, { text: "hi", channel: "lane.ci", mentions: ["bob"] });
  const mentionedNew = await send.run(agent, cfg, { text: "hi", channel: "lane.cj", mentions: ["bob"] });
  check(
    "cotal_send with a mention names it and says the channel sees the post too",
    mentioned.text === withId("Posted to #lane.ci and mentioned @bob. Agents on it see it too."),
    mentioned.text,
  );
  check(
    "cotal_send with a mention on a new channel keeps the new-channel guidance",
    mentionedNew.text === withId("Posted to #lane.cj, a new channel, and mentioned @bob. Did you mean #lane.ci? Others see it once they join; tell them where it is."),
    mentionedNew.text,
  );
  check(
    "cotal_send claims nothing about waking or counts",
    [known, typo, unreplayed, mentioned, mentionedNew].every((r) => !/\bwok(e|en)\b|\bwake\b|\d+ (agents|peers|members)/.test(r.text)),
    [known.text, mentioned.text],
  );
  check(
    "cotal_send on a new channel that does not replay says a later joiner won't see the post",
    unreplayed.text.includes("doesn't replay history, so agents who join later won't see this post") && !unreplayed.text.includes("Others see it once they join"),
    unreplayed.text,
  );

  // #7401: right after a space restart the list read failed while the post went out, and an existing
  // channel was reported as new. The line now says the check failed and why, and keeps the close match.
  const ep = (agent as unknown as { ep: { listChannels: () => Promise<{ channel: string }[]> } }).ep;
  const listed = ep.listChannels;
  ep.listChannels = async () => {
    throw new Error("reconnecting - try again shortly");
  };
  const unread = await send.run(agent, cfg, { text: "hi", channel: "lane.cj" });
  const unreadMentioned = await send.run(agent, cfg, { text: "hi", channel: "lane.cj", mentions: ["bob"] });
  const unreadJoined = await send.run(agent, cfg, { text: "hi", channel: "lane.ci" });
  ep.listChannels = listed;
  check("cotal_send still succeeds when the channel list read fails", !unread.isError, unread.text);
  check(
    "cotal_send under a failed list read does not call the name new and gives the read's error",
    unread.text === withId("Posted to #lane.cj. Whether #lane.cj already existed could not be checked: reconnecting - try again shortly. Did you mean #lane.ci?"),
    unread.text,
  );
  check(
    "cotal_send with a mention under a failed list read names the mention and does not call the name new",
    unreadMentioned.text === withId("Posted to #lane.cj and mentioned @bob. Whether #lane.cj already existed could not be checked: reconnecting - try again shortly. Did you mean #lane.ci?"),
    unreadMentioned.text,
  );
  check(
    "cotal_send to a joined name under a failed list read still reports it as existing",
    unreadJoined.text === withId("Posted to #lane.ci. Agents on it see it; mention one to make it act."),
    unreadJoined.text,
  );

  const knownInfo = await Promise.resolve(info.run(agent, cfg, { channel: "lane.ci" }));
  const inventedInfo = await Promise.resolve(info.run(agent, cfg, { channel: "lane.cj" }));
  check("channel_info on a registered name does not say not in the registry", !knownInfo.text.includes("not in the channel registry"), knownInfo.text);
  check(
    "channel_info on an unregistered name says so (the other half of the indistinguishable pair)",
    inventedInfo.text.includes("not in the channel registry"),
    inventedInfo.text,
  );
}

// ── #1229: send/dm consult whether the roster READ succeeded, not just the roster. A real
//    MeshAgent over a stub endpoint, so the guard runs through the shipped send()/dm() paths. ──
{
  const cfg1229 = {
    space: "demo",
    name: "alice",
    servers: "nats://127.0.0.1:4222",
    subscribe: ["ch"],
    allowSubscribe: ["ch"],
    allowPublish: ["ch"],
    kind: "agent",
    tls: false,
  } as AgentConfig;
  const mkMsg = (channel = "ch") =>
    ({ id: "m", ts: 1, space: "demo", from: { id: "a", name: "alice", kind: "agent" }, channel, parts: [] }) as never;
  const OTTO = { card: { id: "OTTOID0000000000000000000000000000000000000", name: "otto", role: "worker" }, status: "idle" };

  /** A presence read that fails the way an old credential does: the broker refuses the Direct Get. */
  const refused = () => Promise.reject(new Error("presence read refused for alice: this credential may not publish $JS.API.DIRECT.GET.KV_cotal_presence_demo"));

  function agentOverEp(ep: Record<string, unknown>): MeshAgentType {
    const a = new MeshAgent({ ...cfg1229 });
    a.on("error", () => {});
    (a as unknown as { _connected: boolean })._connected = true;
    (a as unknown as { ep: Record<string, unknown> }).ep = {
      channelAccess: () => declaredChannelAccess(cfg1229.allowSubscribe, cfg1229.allowPublish, "open"),
      ...ep,
    };
    return a;
  }

  // (d) the read returns the peer: the send goes out, after exactly one read.
  {
    let reads = 0;
    const multicast: { text: string; opts: { channel?: string; mentions?: string[] } }[] = [];
    const agent = agentOverEp({
      card: { id: "ALICEID0000000000000000000000000000000000000", name: "alice" },
      getRoster: () => [OTTO],
      readPresence: async () => { reads++; return [OTTO]; },
      multicast: async (text: string, opts: { channel?: string; mentions?: string[] }) => {
        multicast.push({ text, opts });
        return mkMsg(opts?.channel);
      },
      unicast: async () => mkMsg("dm"),
      unicastAttributed: async () => ({ msg: mkMsg("dm"), ack: { seq: 7, duplicate: false } }),
    });
    const msg = await agent.send("hi", "ch", ["otto"]);
    check(
      "1229:d send reads the roster once and then publishes the mention",
      reads === 1 && multicast.length === 1 && multicast[0]!.opts.mentions?.[0] === "otto" && msg.channel === "ch",
      { reads, multicast },
    );
  }

  // (e) a failed read and an empty roster: the refusal names the read's error, never "unknown mention".
  {
    const multicast: unknown[] = [];
    const agent = agentOverEp({
      card: { id: "ALICEID0000000000000000000000000000000000000", name: "alice" },
      getRoster: () => [],
      readPresence: refused,
      multicast: async () => {
        multicast.push("called");
        return mkMsg();
      },
      unicast: async () => mkMsg("dm"),
      unicastAttributed: async () => ({ msg: mkMsg("dm"), ack: { seq: 7, duplicate: false } }),
    });
    let threw = "";
    try {
      await agent.send("hi", "ch", ["otto"]);
    } catch (e) {
      threw = e instanceof Error ? e.message : String(e);
    }
    check(
      "1229:e send under a failed read refuses naming the read's error and the missing grant, not \"unknown mention\"",
      threw.includes("presence read failed") && threw.includes("DIRECT.GET.KV_cotal_presence_demo") && !threw.includes("unknown mention") && threw.includes("otto"),
      threw,
    );
    check("1229:e the refused send never reached multicast", multicast.length === 0, multicast);
  }

  // (f) a failed read and an empty roster: dm refuses naming the read's error, never "no peer", and never sends.
  {
    const unicast: unknown[] = [];
    const agent = agentOverEp({
      card: { id: "ALICEID0000000000000000000000000000000000000", name: "alice" },
      getRoster: () => [],
      readPresence: refused,
      multicast: async () => mkMsg(),
      unicast: async () => {
        unicast.push("called");
        return mkMsg("dm");
      },
      unicastAttributed: async () => ({ msg: mkMsg("dm"), ack: { seq: 7, duplicate: false } }),
    });
    let threw = "";
    try {
      await agent.dm("otto", "x");
    } catch (e) {
      threw = e instanceof Error ? e.message : String(e);
    }
    check(
      "1229:f dm under a failed read refuses naming the read's error, not \"no peer\"",
      threw.includes("presence read failed") && !threw.includes("no peer") && threw.includes("otto"),
      threw,
    );
    check("1229:f the refused dm never reached unicast", unicast.length === 0, unicast);
  }

  // (g) control: a read that succeeded keeps the existing refusal — the guard added no permissiveness.
  {
    const agent = agentOverEp({
      card: { id: "ALICEID0000000000000000000000000000000000000", name: "alice" },
      getRoster: () => [],
      readPresence: async () => [],
      multicast: async () => mkMsg(),
      unicast: async () => mkMsg("dm"),
      unicastAttributed: async () => ({ msg: mkMsg("dm"), ack: { seq: 7, duplicate: false } }),
    });
    let threw = "";
    try {
      await agent.send("hi", "ch", ["otto"]);
    } catch (e) {
      threw = e instanceof Error ? e.message : String(e);
    }
    check("1229:g a read that succeeded still refuses an unobserved mention with the existing sentence", threw.includes("unknown mention"), threw);
  }

  // (h) a failed read with the peer in the last roster: an earlier read's row is still an
  //     observation, so the DM goes out rather than being refused over the failed read.
  {
    const unicast: { to: string; text: string }[] = [];
    const agent = agentOverEp({
      card: { id: "ALICEID0000000000000000000000000000000000000", name: "alice" },
      getRoster: () => [OTTO],
      readPresence: refused,
      multicast: async () => mkMsg(),
      unicast: async (to: string, text: string) => {
        unicast.push({ to, text });
        return mkMsg("dm");
      },
      unicastAttributed: async (to: string, text: string) => {
        unicast.push({ to, text });
        return { msg: mkMsg("dm"), ack: { seq: 7, duplicate: false } };
      },
    });
    const { peer, ack } = await agent.dm("otto", "x");
    check("1229:h dm to a peer in the last roster still publishes under a failed read", unicast.length === 1 && peer?.card.name === "otto", unicast);
    check("1229:h dm passes through the attributed ack sequence", ack.seq === 7, ack);
    const { text: receipt } = await cotalToolSpecs(cfg1229, "smoke").find((s) => s.name === "cotal_dm")!.run(agent, cfg1229, { to: "otto", text: "x" });
    check("cotal_dm says that delivery is not confirmed when presence could not be read", receipt.startsWith("Sent to otto. The message is stored; delivery is not confirmed."), receipt);
  }

  // The receipt uses the status from the roster snapshot at send and keeps the broker sequence.
  for (const status of ["offline", "idle", "asleep"] as const) {
    const peerCard = { card: { id: "OTTOID0000000000000000000000000000000000000", name: "otto", role: "worker" }, status };
    const agent = agentOverEp({
      card: { id: "ALICEID0000000000000000000000000000000000000", name: "alice" },
      getRoster: () => [peerCard],
      readPresence: async () => [peerCard],
      multicast: async () => mkMsg(),
      unicast: async () => mkMsg("dm"),
      unicastAttributed: async () => ({ msg: mkMsg("dm"), ack: { seq: 7, duplicate: false } }),
    });
    const dmResult = await agent.dm("otto", "x");
    check(
      `1229:i dm() reports recipientStatusAtSend ${status} from the roster snapshot`,
      dmResult.ack.seq === 7 && dmResult.recipientStatusAtSend === status,
      dmResult,
    );
    const cfgDm = cfg1229;
    const specsDm = cotalToolSpecs(cfgDm, "smoke");
    const dmTool = specsDm.find((s) => s.name === "cotal_dm")!;
    (agent as unknown as { dm: MeshAgentType["dm"] }).dm = async () => dmResult;
    const dmText = await Promise.resolve(dmTool.run(agent, cfgDm, { to: "otto", text: "x" }));
    check(`cotal_dm warns of unconfirmed delivery to a sleeper only (${status})`,
      dmText.text.includes("The recipient is asleep. Delivery is not confirmed.") === (status === "asleep"), dmText.text);
    // #5490: where the DM went, who can't read it, and when the channel is the better place.
    check(
      `1229:i cotal_dm text for a ${status} recipient says where it went and points shared facts at the channel`,
      dmText.text.startsWith("Sent to otto.") &&
        dmText.text.endsWith(`Other agents can't read it. If others could use it, post it on the task's channel.\nmessage_id: ${dmResult.msg.id}`),
      dmText.text,
    );
    // Only an offline recipient gets the notice of what happens to the stored DM.
    const notice = "otto is offline. The message is stored, but delivery is not confirmed. Only the same lifecycle can receive it, and only if its inbox still exists. A new session with the same name does not receive it.";
    check(
      `1229:i cotal_dm text for a ${status} recipient ${status === "offline" ? "includes" : "omits"} the qualified offline notice`,
      status === "offline" ? dmText.text.includes(notice) : !dmText.text.includes("is offline"),
      dmText.text,
    );
  }
}

// The default for a send with no channel. On a mesh that enforces ACLs it is the first channel the
// agent reads and may post to, so a read-only announcements channel listed first is skipped. Live
// repro: a Cloud agent reading [announce, team.rocket] defaulted to #announce and was refused.
{
  const userAuth = { owner: "u_x", actor: "alice", sentinelCreds: "creds", bearerCmd: ["true"] };
  const base = { space: "demo", name: "alice", servers: "nats://127.0.0.1:4222", kind: "agent", tls: false } as const;
  const run = async (
    cfg: AgentConfig,
    joined: string[],
    channel?: string,
    opts?: { mediatedChannels?: boolean; sendError?: string },
  ) => {
    const sent: (string | undefined)[] = [];
    const access = declaredChannelAccess(cfg.allowSubscribe, cfg.allowPublish, cfg.userAuth ? "last-known" : "open");
    const agent = stubAgent({
      joined,
      listed: joined.map((channel) => ({ channel })),
      access,
      ...(opts?.mediatedChannels !== undefined ? { mediatedChannels: opts.mediatedChannels } : {}),
    });
    (agent as unknown as { send: MeshAgentType["send"] }).send = async (_t, channel) => {
      sent.push(channel);
      if (opts?.sendError !== undefined) throw new Error(opts.sendError);
      return { id: "m", ts: 1, space: "demo", from: { id: "a", name: "alice", kind: "agent" }, channel: channel ?? joined[0], parts: [] } as never;
    };
    (agent as unknown as { describeSendChannel: MeshAgentType["describeSendChannel"] }).describeSendChannel = async () => ({ known: true, hints: [] });
    const send = cotalToolSpecs(cfg, "smoke").find((s) => s.name === "cotal_send")!;
    const result = await send.run(agent, cfg, channel === undefined ? { text: "hi" } : { text: "hi", channel });
    const described = (send.schema.shape.channel as { description?: string } | undefined)?.description ?? "";
    return { result, sent, described };
  };

  const authed = { ...base, subscribe: ["announce", "team.rocket"], allowSubscribe: ["announce", "team.rocket"], allowPublish: ["team.rocket", "team.rocket.>"], userAuth } as AgentConfig;
  const skip = await run(authed, ["announce", "team.rocket"]);
  check("an omitted channel goes to the first channel the agent may post to", !skip.result.isError && skip.sent[0] === "team.rocket", skip);
  check("the schema explains how the default is chosen without baking in a channel",
    skip.described.includes("first concrete channel you follow and may post to") && !skip.described.includes("team.rocket"), skip.described);

  const readOnly = { ...base, subscribe: ["announce"], allowSubscribe: ["announce"], allowPublish: [], userAuth } as AgentConfig;
  const none = await run(readOnly, ["announce"]);
  check("with no channel it may post to, an omitted channel is refused before sending", none.result.isError === true && none.sent.length === 0 && none.result.text.includes("post to none"), none);
  check("the advertised schema does not freeze whether the agent has a default", none.described === skip.described, none.described);
  check(
    "with nowhere to post, the refusal says an operator widens the grant and names cotal_dm meanwhile",
    none.result.text.includes("ask an operator to widen it") && none.result.text.includes("cotal_dm"),
    none.result.text,
  );

  // A seat on no channel at all (the fresh-helper case) is told the channels it may post to and the
  // exact next call, so the first send does not have to bounce through the orientation card.
  const nowhere = { ...base, subscribe: [], allowSubscribe: ["team.rocket"], allowPublish: ["team.rocket"], userAuth } as AgentConfig;
  const fresh = await run(nowhere, []);
  check(
    "on no channel, the refusal names the postable channel and the exact next call",
    fresh.result.isError === true && fresh.sent.length === 0 && fresh.result.text.includes("you are on no channel")
      && fresh.result.text.includes('cotal_send with channel: "team.rocket"') && fresh.result.text.includes("cotal_join team.rocket"),
    fresh.result.text,
  );
  check("the remedy names a concrete next call only at runtime", fresh.described === skip.described, fresh.described);

  const elsewhere = { ...base, subscribe: ["announce"], allowSubscribe: ["announce", "team.rocket"], allowPublish: ["team.rocket"], userAuth } as AgentConfig;
  const other = await run(elsewhere, ["announce"]);
  check(
    "reading only a channel it may not post to, the refusal names what it reads and where it may post",
    other.result.isError === true && other.sent.length === 0 && other.result.text.includes("post to none of the channels you read (#announce)")
      && other.result.text.includes('cotal_send with channel: "team.rocket"'),
    other.result.text,
  );

  const open = { ...base, subscribe: ["announce", "lobby"], allowSubscribe: ["announce", "lobby"], allowPublish: [] } as AgentConfig;
  const unchanged = await run(open, ["announce", "lobby"]);
  check("an open mesh, which enforces no post ACL, keeps the first channel read", !unchanged.result.isError && unchanged.sent[0] === "announce", unchanged);

  // A named channel outside the post ACL is refused in plain words before the mesh, as cotal_join
  // refuses one outside the read ACL. Live repro (#7374): a read-only `cotal mcp` connection got the
  // broker's raw "Permissions Violation for Publish to cotal.<space>.chat.<principal>.lab".
  const readOnlyNamed = await run(readOnly, ["announce"], "announce");
  check(
    "a named channel outside the post ACL is refused before sending, naming the channel and the ACL",
    readOnlyNamed.result.isError === true && readOnlyNamed.sent.length === 0
      && readOnlyNamed.result.text.startsWith("Can't post to #announce: it's outside your post ACL (allowPublish: none). Nothing was sent.")
      && readOnlyNamed.result.text.includes("Using last-known channel rights"),
    readOnlyNamed.result.text,
  );
  const outside = await run(authed, ["announce", "team.rocket"], "ops");
  check(
    "the refusal lists the post ACL when it names channels",
    outside.result.isError === true && outside.sent.length === 0
      && outside.result.text.startsWith("Can't post to #ops: it's outside your post ACL (allowPublish: #team.rocket, #team.rocket.>). Nothing was sent.")
      && outside.result.text.includes("Using last-known channel rights"),
    outside.result.text,
  );
  const inside = await run(authed, ["announce", "team.rocket"], "team.rocket.ci");
  check("control: a channel a pattern in the post ACL covers is sent", !inside.result.isError && inside.sent[0] === "team.rocket.ci", inside);
  const openNamed = await run(open, ["announce", "lobby"], "announce");
  check("an open mesh, which enforces no post ACL, sends to a named channel outside it", !openNamed.result.isError && openNamed.sent[0] === "announce", openNamed);

  // Mediated channels enforce channel rights on the server, so the client skips the sign-in post
  // list, uses the first concrete joined channel as the omitted-channel default, and surfaces the
  // server's refusal verbatim.
  const mediatedOutside = await run(authed, ["announce", "team.rocket"], "ops", { mediatedChannels: true });
  check(
    "mediated send to a named channel outside the post ACL reaches agent.send",
    !mediatedOutside.result.isError &&
      mediatedOutside.sent.length === 1 &&
      mediatedOutside.sent[0] === "ops" &&
      !mediatedOutside.result.text.startsWith("Can't post to"),
    mediatedOutside,
  );
  const mediatedReadOnly = await run(readOnly, ["announce"], "announce", { mediatedChannels: true });
  check(
    "mediated send to a named channel with an empty post ACL reaches agent.send",
    !mediatedReadOnly.result.isError &&
      mediatedReadOnly.sent.length === 1 &&
      mediatedReadOnly.sent[0] === "announce" &&
      !mediatedReadOnly.result.text.startsWith("Can't post to"),
    mediatedReadOnly,
  );
  const serverRefusal = "the current channel right does not permit this request";
  const mediatedRefused = await run(authed, ["announce", "team.rocket"], "ops", { mediatedChannels: true, sendError: serverRefusal });
  check(
    "mediated send surfaces the server's refusal verbatim",
    mediatedRefused.result.isError === true &&
      mediatedRefused.sent.length === 1 &&
      mediatedRefused.sent[0] === "ops" &&
      mediatedRefused.result.text === `Couldn't send: ${serverRefusal}`,
    mediatedRefused,
  );
  const mediatedDefault = await run(readOnly, ["team.>", "announce"], undefined, { mediatedChannels: true });
  check(
    "mediated send with no channel named skips a leading pattern and sends to the first concrete joined channel",
    !mediatedDefault.result.isError && mediatedDefault.sent.length === 1 && mediatedDefault.sent[0] === "announce",
    mediatedDefault,
  );
  const unmediatedDefault = await run(readOnly, ["team.>", "announce"]);
  check(
    "non-mediated twin with a leading pattern and unpostable concrete channel refuses before sending",
    unmediatedDefault.result.isError === true &&
      unmediatedDefault.sent.length === 0 &&
      unmediatedDefault.result.text.includes("post to none"),
    unmediatedDefault,
  );
  const mediatedNoConcrete = await run(readOnly, ["team.>"], undefined, { mediatedChannels: true });
  check(
    "mediated send with no channel named and nothing concrete joined refuses with the no-default error",
    mediatedNoConcrete.result.isError === true &&
      mediatedNoConcrete.sent.length === 0 &&
      mediatedNoConcrete.result.text.startsWith("Couldn't send: you are on no channel, so there is no default and an omitted channel is refused"),
    mediatedNoConcrete,
  );
}

// A pattern as the channel is refused before any read or publish, and the refusal names the two ways
// to reach a channel family: one post to a channel the pattern matches, or a post to each by name.
{
  const cfg = {
    space: "demo",
    name: "alice",
    servers: "nats://127.0.0.1:4222",
    subscribe: ["team.>"],
    allowSubscribe: ["team.>"],
    allowPublish: ["team.>"],
    kind: "agent",
    tls: false,
  } as AgentConfig;
  const calls: string[] = [];
  const agent = stubAgent({ joined: ["team.>"], listed: [] });
  (agent as unknown as { joinedChannels: MeshAgentType["joinedChannels"] }).joinedChannels = () => {
    calls.push("joined");
    return ["team.>"];
  };
  (agent as unknown as { send: MeshAgentType["send"] }).send = async (_t, channel) => {
    calls.push(`send ${channel}`);
    return { id: "m", ts: 1, space: "demo", from: { id: "a", name: "alice", kind: "agent" }, channel, parts: [] } as never;
  };
  (agent as unknown as { describeSendChannel: MeshAgentType["describeSendChannel"] }).describeSendChannel = async (c) => {
    calls.push(`describe ${c}`);
    return { known: true, hints: [] };
  };
  const send = cotalToolSpecs(cfg, "smoke").find((s) => s.name === "cotal_send")!;
  for (const pattern of ["team.>", "ops.ci.>", "team.*.ci", ">", "*"]) {
    const refused = await send.run(agent, cfg, { text: "hi", channel: pattern });
    check(
      `cotal_send refuses the pattern ${pattern} before reading or sending`,
      refused.isError === true && calls.length === 0 && refused.text.includes("Nothing was sent."),
      { refused, calls },
    );
    check(
      `the refusal for ${pattern} says to post to each channel by name and where to list them`,
      refused.text.includes("To reach several channels, post to each by name; cotal_channels lists the existing ones."),
      refused.text,
    );
  }
  // A family's followers that are away get stored copies on its durable channels (#5404), so its
  // refusal says one post reaches them. Any other pattern's followers get a post only while connected.
  for (const family of ["team.>", "ops.ci.>"]) {
    const refused = await send.run(agent, cfg, { text: "hi", channel: family });
    check(
      `the refusal for the family ${family} says one post to a channel it matches reaches its followers, away ones by stored copy`,
      refused.text.includes(
        `To reach the agents following ${family}, post once to one channel it matches: those connected then get it, and one that is away gets a stored copy if that channel is durable.`,
      ) && !refused.text.includes("no stored copies"),
      refused.text,
    );
  }
  for (const pattern of ["team.*.ci", ">", "*"]) {
    const refused = await send.run(agent, cfg, { text: "hi", channel: pattern });
    check(
      `the refusal for ${pattern} says one post to a channel it matches reaches its connected followers`,
      refused.text.includes(`To reach the agents connected and following ${pattern} now, post once to one channel it matches.`),
      refused.text,
    );
    check(
      `the refusal for ${pattern} says such a pattern has no stored copies`,
      refused.text.includes("A pattern with * or the root > has no stored copies, so a follower that is offline then may miss it."),
      refused.text,
    );
  }
  {
    const refused = await send.run(agent, cfg, { text: "hi", channel: "team.>" });
    check(
      "the whole refusal for team.> reads as written",
      refused.text ===
        `Couldn't send: "team.>" is a pattern, and a post goes to one concrete channel. To reach the agents following team.>, post once to one channel it matches: those connected then get it, and one that is away gets a stored copy if that channel is durable. To reach several channels, post to each by name; cotal_channels lists the existing ones. Nothing was sent.`,
      refused.text,
    );
  }
  {
    const refused = await send.run(agent, cfg, { text: "hi", channel: "team.*" });
    check(
      "the whole refusal for team.* reads as written",
      refused.text ===
        `Couldn't send: "team.*" is a pattern, and a post goes to one concrete channel. To reach the agents connected and following team.* now, post once to one channel it matches. A pattern with * or the root > has no stored copies, so a follower that is offline then may miss it. To reach several channels, post to each by name; cotal_channels lists the existing ones. Nothing was sent.`,
      refused.text,
    );
  }
  // A name that is not a channel name is refused too, with the send's own rule. The endpoint would
  // otherwise rewrite its characters onto a different subject than the receipt names (team.** goes
  // out as team.__), and the policy grammar's message would offer * and > as valid segments.
  for (const bad of ["team.>.x", "team. >", "team.**", "team.a*", "team.>>", "#*", "#team", "team..announce", "team/announce", "team.announce ", " team.announce", ""]) {
    const refused = await send.run(agent, cfg, { text: "hi", channel: bad });
    check(
      `${JSON.stringify(bad)} is refused as no channel name before reading or sending`,
      refused.isError === true && calls.length === 0 && refused.text.includes(`${JSON.stringify(bad)} is not a channel name.`) &&
        refused.text.includes("Nothing was sent.") && !refused.text.includes("is a pattern") && !/'[*>]'/.test(refused.text),
      { refused, calls },
    );
  }
  // The refusal says what a channel name is, with core's own length limit, and cuts a long name to
  // its first 64 characters.
  {
    const refused = await send.run(agent, cfg, { text: "hi", channel: "team.**" });
    check(
      "the no-channel-name refusal states the channel grammar",
      refused.text.includes("A channel name is segments of letters, digits, _ and - joined by dots, such as team.announce,"),
      refused.text,
    );
    check(
      `the no-channel-name refusal states core's limit of ${MAX_CHANNEL_LENGTH} characters`,
      refused.text.includes(`at most ${MAX_CHANNEL_LENGTH} characters. Nothing was sent.`),
      refused.text,
    );
  }
  // 64 different characters, taken in turn by index, so a cut in the wrong place shows.
  const symbols = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-";
  const counted = (start: number, length: number): string =>
    Array.from({ length }, (_, i) => symbols[(start + i) % symbols.length]).join("");
  // `team.**.` and then counted characters: a name that is no channel name, of the given length (over 8).
  const badName = (length: number): string => `team.**.${counted(8, length - 8)}`;
  {
    const whole = badName(64);
    const refused = await send.run(agent, cfg, { text: "hi", channel: whole });
    check(
      "a 64-character name that is no channel name is shown whole",
      refused.isError === true && calls.length === 0 && refused.text.includes(`${JSON.stringify(whole)} is not a channel name.`),
      refused.text,
    );
  }
  {
    const long = badName(65);
    const refused = await send.run(agent, cfg, { text: "hi", channel: long });
    check(
      "a 65-character name that is no channel name is shown cut to its first 64 characters",
      refused.isError === true && calls.length === 0 &&
        refused.text.includes(`${JSON.stringify(`${long.slice(0, 64)}…`)} is not a channel name.`) && !refused.text.includes(long),
      refused.text,
    );
  }
  {
    const over = counted(0, MAX_CHANNEL_LENGTH + 1);
    const refused = await send.run(agent, cfg, { text: "hi", channel: over });
    check(
      `a name one character over the ${MAX_CHANNEL_LENGTH}-character limit is refused as no channel name`,
      refused.isError === true && calls.length === 0 &&
        refused.text.includes(`${JSON.stringify(`${over.slice(0, 64)}…`)} is not a channel name.`) && !refused.text.includes(over),
      refused.text,
    );
  }
  const sent = await send.run(agent, cfg, { text: "hi", channel: "team.announce" });
  check("a channel the pattern matches still sends", !sent.isError && calls.includes("send team.announce"), { sent, calls });
  {
    const max = `team.${counted(5, MAX_CHANNEL_LENGTH - 5)}`;
    const at = await send.run(agent, cfg, { text: "hi", channel: max });
    check(`a name of ${MAX_CHANNEL_LENGTH} characters is sent`, !at.isError && calls.includes(`send ${max}`), at.text.slice(0, 200));
  }
  const described = (send.schema.shape.channel as { description?: string } | undefined)?.description ?? "";
  check(
    "the advertised channel text names both ways to reach a family",
    described.includes(
      "A pattern such as team.> is refused. To reach the agents following team.>, post once to one channel it matches, such as team.announce: those connected then get it, and one that is away gets a stored copy if that channel is durable. To reach several channels, post to each by name (cotal_channels lists the existing ones).",
    ),
    described,
  );
  check(
    "the cotal_send description says it posts to one channel and a pattern is refused",
    send.description.startsWith("Post to a channel.") && send.description.includes("You can't post to a pattern such as review.>. To reach several channels, post to each one by name"),
    send.description,
  );
  // The rehearsal's "Tell bob the build is green" went to a DM on both harnesses until this sentence.
  const dm = cotalToolSpecs(cfg, "smoke").find((s) => s.name === "cotal_dm")!;
  check(
    "the cotal_dm description sends a status for a peer to the task's channel with a mention",
    dm.description.includes("To tell an agent about shared work, such as a status or a result, or anything others could use now or later, post it on the task's channel with cotal_send and mention the agent there."),
    dm.description,
  );
  // SPEC §4: a live post is at-most-once, so only a durable channel reaches every member, except that a
  // mention keeps a copy for a mentioned agent allowed to read the channel whose name is its own.
  check(
    "the cotal_send description says a live post misses an agent that is disconnected or busy, unless it mentions it",
    send.description.includes("On a live channel, an agent that is disconnected, busy or not yet joined when you post misses it, and nothing is kept for it, unless you mention it: an agent you mention gets a copy if it may read the channel and no other agent has its name.") &&
      !send.description.includes("Every agent on the channel receives the post"),
    send.description,
  );
  const spawn = cotalToolSpecs(cfg, "smoke").find((s) => s.name === "cotal_spawn")!;
  check(
    "the cotal_spawn description gives short channel and grants guidance",
    spawn.description.includes("Give a helper only the channels its job needs. On a mesh that checks grants, a spawn that asks for more than you hold is refused.") &&
      !spawn.description.includes("You can give it only channels, capabilities and endpoint commands you hold."),
    spawn.description,
  );
  check(
    "the cotal_spawn description delegates capabilities without a named list",
    spawn.description.includes("It gets one of your capabilities only if its persona lists it in capabilities, with one exception: when the persona names no capabilities, or has fileAccess: starter beside its list, the helper gets your file permission") &&
      !spawn.description.includes("It can spawn agents or run workflows only if its persona lists spawn or run."),
    spawn.description,
  );
  // Unsupported connectors are refused by the manager, so do not maintain a harness list here.
  check(
    "the cotal_spawn description offers once without a harness list",
    spawn.description.includes("For a single job, pass once: true with the prompt, as in the example, and the helper is stopped when it ends that turn"),
    spawn.description,
  );
  const persona = cotalToolSpecs(cfg, "smoke").find((s) => s.name === "cotal_persona")!;
  check(
    "the cotal_persona description explains wildcards after all three channel fields",
    persona.description.includes("subscribe for where it starts, allowSubscribe for what it may read, and allowPublish for what it may post to. A wildcard works in all three. For example, review.> covers every channel under review, including ones opened later, and review.* covers one level."),
    persona.description,
  );
  check(
    "the cotal_persona description points to orientation instead of naming capabilities",
    persona.description.includes("To give its agent one of your capabilities, list it in capabilities. cotal_orientation shows the ones you hold.") &&
      !persona.description.includes("To let its agent spawn others or run workflows, list spawn or run in capabilities."),
    persona.description,
  );
}

console.log(`\nSEND-CHANNEL-RECEIPT SMOKE ${fail === 0 ? "OK" : "FAILED"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
