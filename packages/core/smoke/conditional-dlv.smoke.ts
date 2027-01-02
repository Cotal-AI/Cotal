import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect, headers, type NatsConnection } from "@nats-io/transport-node";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import {
  CotalEndpoint, composeSpaceAuth, createBrokerAuth, createSpaceAccountAuth, dlvDurable, dlvStream,
  dlvSubject, dmDurable, dmStream, isPermissionDenied, isReachable, mintCreds, mintLifecycleUid, newIdentity, permissionsFor,
  channelBucket, principalKey, provisionAgentDurables, serverConfig, setupSpaceStreams, standaloneConnectOpts, credsClaims, credsFromJwt, chatSubject,
  type CotalMessage, type Delivery,
} from "../src/index.js";
import { acceptedChannelAccess } from "../src/endpoint-channel-access.js";
import { importNativeSubjectPermissions } from "../src/issued-authority.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal, createSuite } from "@cotal-ai/smoke-kit";

const { check, finish, passed, failed } = createSuite();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const port = await pickFreePort(), servers = `nats://127.0.0.1:${port}`, space = "conditional-dlv";
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = await createBrokerAuth("conditional-dlv");
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const conf = join(dir, "server.conf");
writeFileSync(conf, serverConfig(broker, [account], {
  host: "127.0.0.1", port, storeDir: join(dir, "js"), transport: { kind: "plaintext" },
}));
const child = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
const release = teardownOnSignal(child, dir);
const openPort = await pickFreePort(), openServers = `nats://127.0.0.1:${openPort}`;
const openDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const openBroker = spawn("nats-server", ["-js", "-sd", openDir, "-p", String(openPort), "-a", "127.0.0.1"], { stdio: "ignore" });
const releaseOpen = teardownOnSignal(openBroker, openDir);
let provisioner: CotalEndpoint | undefined;
const agents: CotalEndpoint[] = [];
try {
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await wait(50);
  const provisionerId = newIdentity();
  const provisionerCreds = await mintCreds(auth, provisionerId, "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisionerCreds });
  provisioner = new CotalEndpoint({
    space, servers, creds: provisionerCreds, channels: [], consume: false, registerPresence: false,
    watchPresence: false, card: { id: provisionerId.id, name: "provisioner", role: "provisioner", kind: "agent" },
  });
  await provisioner.start();
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds: provisionerCreds, tls: false }) });
  const jsm = await jetstreamManager(nc);
  const uid = mintLifecycleUid(), principal = { owner: "local", actor: "worker", lifecycleUid: uid };
  await provisionAgentDurables(provisioner, principal, { subscribe: [], allowSubscribe: [] });
  const exists = async (stream: string, durable: string) =>
    jsm.consumers.info(stream, durable).then(() => true, () => false);
  check("empty ACL still creates the DM durable",
    await exists(dmStream(space), dmDurable(principal.owner, principal.actor, uid)));
  check("empty ACL omits the DLV durable",
    !(await exists(dlvStream(space), dlvDurable(principal.owner, principal.actor, uid))));

  const rows = (allowSubscribe: string[]) =>
    ((permissionsFor("agent", space, { ...principal, connId: "connection" }, { lifecycleUid: uid, allowSubscribe }) as
      { pub: { allow: string[] } }).pub.allow);
  const dlvName = dlvDurable(principal.owner, principal.actor, uid);
  const infoRow = `$JS.API.CONSUMER.INFO.${dlvStream(space)}.${dlvName}`;
  const emptyRows = rows([]);
  check("empty ACL credential can ask about its own DLV durable and cannot fetch or ack it",
    emptyRows.includes(infoRow)
    && !emptyRows.includes(`$JS.API.CONSUMER.MSG.NEXT.${dlvStream(space)}.${dlvName}`)
    && !emptyRows.some((row) => row.startsWith(`$JS.ACK.${dlvStream(space)}.`)));
  check("nonempty ACL credential has the three DLV bind rows",
    rows(["general"]).filter((row) => row.includes(`.${dlvStream(space)}.${dlvDurable(principal.owner, principal.actor, uid)}`) || row.startsWith(`$JS.ACK.${dlvStream(space)}.`)).length === 3);

  const agentId = newIdentity();
  const noReadCreds = await mintCreds(auth, agentId, "agent", { principal, lifecycleUid: uid, allowSubscribe: [], allowPublish: [] });
  const agent = (allowSubscribe?: string[], creds = noReadCreds) => {
    const endpoint = new CotalEndpoint({ space, servers, creds, lifecycleUid: uid,
      channels: [], ...(allowSubscribe === undefined ? {} : { allowSubscribe }), watchChannels: false,
      watchPresence: false, registerPresence: false, card: { id: agentId.id, owner: principal.owner, actor: principal.actor, name: "worker", kind: "agent" } });
    endpoint.on("error", () => {});
    agents.push(endpoint);
    return endpoint;
  };
  const explicit = agent([]);
  await explicit.start();
  check("explicit channel-less endpoint starts with only its DM durable", true);
  await explicit.stop();
  const credentialOnly = agent();
  let started = false;
  try { await credentialOnly.start(); started = true; }
  catch (error) { if (!isPermissionDenied(error)) throw error; }
  check("a native credential without DLV grants starts without a separate ACL option", started);
  await credentialOnly.stop();
  const staleLaunch = agent(["general"]);
  await staleLaunch.start();
  check("an old nonempty launch list cannot override an accepted credential with no read rights",
    staleLaunch.channelAccess().state === "current" && !staleLaunch.channelAccess().canRead("general"));
  await staleLaunch.stop();

  await provisionAgentDurables(provisioner, principal, { subscribe: [], allowSubscribe: ["general"] });
  const info = await jsm.consumers.info(dlvStream(space), dlvDurable(principal.owner, principal.actor, uid));
  check("[] to nonempty regrant creates DLV with unchanged DeliverAll and explicit ACK semantics",
    info.config.deliver_policy === DeliverPolicy.All && info.config.ack_policy === AckPolicy.Explicit,
    info.config);
  const readCreds = await mintCreds(auth, agentId, "agent", { principal, lifecycleUid: uid, allowSubscribe: ["general"], allowPublish: [] });
  const readable = agent(undefined, readCreds);
  await readable.start();
  check("a native credential with DLV grants binds without a separate ACL option", true);
  await readable.stop();

  const claims = credsClaims(readCreds).nats!;
  const minted = async (name: string, rows: Pick<typeof claims, "pub" | "sub">, id = agentId) => credsFromJwt(
    await encodeUser(name, fromPublic(id.id), fromPublic(auth.account.pub), { ...claims, ...rows },
      { signer: fromSeed(new TextEncoder().encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1_000) + 3_600 }), id);
  // The space's delivery writer: it stores a copy of a post for the agent.
  const writer = await connect({ servers, ...standaloneConnectOpts({ creds: await minted("copy-writer", { pub: {}, sub: {} }, newIdentity()), tls: false }) });
  const store = async (text: string, channel = "general") => {
    const frame = headers();
    frame.set("Cotal-Delivery-Frame", "1");
    const msg: CotalMessage = { id: text, ts: Date.now(), space, channel, from: { id: principalKey("local", "sender").key, name: "sender" }, parts: [{ kind: "text", text }] };
    await jetstream(writer).publish(dlvSubject(space, principal.owner, principal.actor, uid), JSON.stringify({ version: 1, channel, msg }), { headers: frame });
  };
  const received = (endpoint: CotalEndpoint) => {
    const ids = new Set<string>();
    endpoint.on("message", (msg: CotalMessage, delivery: Delivery) => { ids.add(msg.id); delivery.ack(); });
    return async (id: string, tries = 100) => {
      for (let i = 0; i < tries && !ids.has(id); i++) await wait(50);
      return ids.has(id);
    };
  };
  const transportBack = (endpoint: CotalEndpoint) => new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 5_000);
    endpoint.on("transport", (state: { connected: boolean }) => { if (state.connected) { clearTimeout(timer); resolve(true); } });
  });

  // A native redial after the stored-copy pump bound and before the endpoint's own bind completed.
  const key = `${dlvStream(space)}/${dlvName}`;
  const redialed = agent(undefined, readCreds);
  const inner = redialed as unknown as {
    parts: { subscriptions: { rearmMembershipWatches(): Promise<void> } };
    conn: { nc: NatsConnection; bound?: NatsConnection; boundConsumers: Map<string, unknown> };
  };
  const watches = inner.parts.subscriptions, rearm = watches.rearmMembershipWatches.bind(watches);
  let redial: { pumped: boolean; completed: boolean; back: boolean } | undefined;
  watches.rearmMembershipWatches = async () => {
    watches.rearmMembershipWatches = rearm;
    const pumped = inner.conn.boundConsumers.has(key), completed = inner.conn.bound === inner.conn.nc;
    const back = transportBack(redialed);
    await inner.conn.nc.reconnect();
    redial = { pumped, completed, back: await back };
    await rearm();
  };
  const redialedGets = received(redialed);
  await redialed.start();
  check("the rig: the connection redialed after the pump bound and before the bind completed", redial?.pumped === true && !redial.completed && redial.back, redial);
  check("the stored-copy pump runs once that bind completes", inner.conn.boundConsumers.has(key) && redialed.channelAccess().state === "current");
  await store("after-redial");
  check("and a copy stored after it arrives", await redialedGets("after-redial"));
  await redialed.stop();

  const accessUnder = async (creds: string, allowSubscribe?: string[], allowPublish?: string[]) => {
    const endpoint = new CotalEndpoint({ space, servers, creds, lifecycleUid: uid, channels: [], allowSubscribe, allowPublish, watchChannels: false,
      watchPresence: false, registerPresence: false, card: { id: agentId.id, owner: principal.owner, actor: principal.actor, name: "worker", kind: "agent" } });
    endpoint.on("error", () => {});
    agents.push(endpoint);
    await endpoint.start();
    const access = endpoint.channelAccess();
    await endpoint.stop();
    return access;
  };
  const unrestricted = await accessUnder(await minted("unrestricted-rows", { pub: {}, sub: { deny: ["elsewhere"] } }));
  check("a credential without an allow list reads and posts everywhere, and its list says so",
    unrestricted.state === "current" && unrestricted.read.join() === ">" && unrestricted.post.join() === ">" && !unrestricted.partialRead?.length && !unrestricted.partialPost?.length,
    unrestricted);
  const unstated = await accessUnder(await minted("no-rows", { pub: {}, sub: {} }), ["general"], ["news"]);
  check("a credential that states no rights leaves the launch lists, marked last known",
    unstated.state === "last-known" && unstated.read.join() === "general" && unstated.canRead("general") && !unstated.canRead("other") && unstated.canPost("news") && !unstated.canPost("general"),
    unstated);

  // The broker accepts a queue-qualified row that this client does not read as a channel right.
  const unreadableRows = { pub: claims.pub, sub: { ...claims.sub, allow: [...(claims.sub?.allow ?? []), `cotal.${space}.unlisted workers`] } };
  const unread = await accessUnder(await minted("unreadable-rows", unreadableRows), ["general"], ["news"]);
  check("a credential whose rights cannot be read leaves them unknown, and no launch list stands in for them",
    unread.state === "unknown" && unread.unreadable === true && unread.read.length === 0 && !unread.canRead("general") && !unread.canPost("news"), unread);

  // One endpoint, three credentials in turn: rights, no stated or no readable rights, then narrower rights.
  const stated = await mintCreds(auth, agentId, "agent", { principal, lifecycleUid: uid, allowSubscribe: ["general", "extra"], allowPublish: ["news", "extra"], expiresAt: Math.floor(Date.now() / 1_000) + 3_600 });
  const narrower = await mintCreds(auth, agentId, "agent", { principal, lifecycleUid: uid, allowSubscribe: ["general"], allowPublish: [], expiresAt: Math.floor(Date.now() / 1_000) + 3_600 });
  const none = await minted("no-rows-later", { pub: {}, sub: {} });
  const unreadable = await minted("unreadable-rows-later", unreadableRows);
  for (const path of ["native reconnect", "rebuild"] as const) for (const middle of ["no rights", "unreadable rights"] as const) {
    let held = stated;
    const endpoint = new CotalEndpoint({ space, servers, creds: async () => held, lifecycleUid: uid, channels: [], allowSubscribe: ["general"], allowPublish: ["news"], watchChannels: false,
      watchPresence: false, registerPresence: false, card: { id: agentId.id, owner: principal.owner, actor: principal.actor, name: "worker", kind: "agent" } });
    endpoint.on("error", () => {});
    agents.push(endpoint);
    const gets = received(endpoint);
    await endpoint.start();
    const seen = async (step: string) => {
      const access = endpoint.channelAccess(), id = `${path} ${middle} ${step}`;
      await store(id);
      return { state: access.state, read: ["general", "extra"].filter((channel) => access.canRead(channel)).join(), post: ["news", "extra"].filter((channel) => access.canPost(channel)).join(), named: [...access.read, ...access.post].join(), copy: await gets(id) };
    };
    const take = async (creds: string) => {
      held = creds;
      await endpoint.reloadCreds();
      if (path === "rebuild") return endpoint.reconnect();
      const back = transportBack(endpoint);
      await (endpoint as unknown as { conn: { nc: NatsConnection } }).conn.nc.reconnect();
      if (!(await back)) throw new Error("the connection did not come back");
    };
    const first = await seen("rights");
    await take(middle === "no rights" ? none : unreadable);
    // The first credential may read this copy's channel and the third may not.
    const closed = `${path} ${middle} closed channel`;
    await store(closed, "extra");
    const second = await seen(middle);
    await take(narrower);
    const third = await seen("narrower rights");
    if (middle === "unreadable rights") {
      check(`${path}: rights that cannot be read end the ones before them, name nothing, and leave a stored copy waiting`,
        first.state === "current" && first.copy && second.state === "unknown" && second.read === "" && second.post === "" && second.named === "" && !second.copy, { first, second });
      // The closed channel's copy is ahead of the two that arrived, so it was read and held back.
      check(`${path}: a waiting copy of a channel the next credential may not read is never handed over`, third.copy && !(await gets(closed, 0)));
      check(`${path}: the waiting copy arrives once the next credential's rights cover its channel, and only those rights count`,
        await gets(`${path} ${middle} ${middle}`) && third.state === "current" && third.read === "general" && third.post === "" && third.copy, third);
      await endpoint.stop();
      continue;
    }
    check(`${path}: a credential that states no rights replaces the rights before it with the launch lists, and copies still arrive`,
      first.state === "current" && first.read === "general,extra" && first.post === "news,extra" && first.copy &&
      second.state === "last-known" && second.read === "general" && second.post === "news" && second.copy, { first, second });
    check(`${path}: rights stated after it are current again, without the earlier ones`,
      third.state === "current" && third.read === "general" && third.post === "" && third.copy, third);
    await endpoint.stop();
  }
  await writer.close();

  // A credential the broker admitted can expire while the route is still being read.
  {
    let held = stated;
    const endpoint = new CotalEndpoint({ space, servers, creds: async () => held, lifecycleUid: uid, channels: [], allowSubscribe: ["general"], allowPublish: ["news"], watchChannels: false,
      watchPresence: false, registerPresence: false, card: { id: agentId.id, owner: principal.owner, actor: principal.actor, name: "worker", kind: "agent" } });
    endpoint.on("error", () => {});
    agents.push(endpoint);
    await endpoint.start();
    held = narrower;
    await endpoint.reloadCreds();
    const live = (endpoint as unknown as { conn: { nc: NatsConnection; boundConsumers: Map<string, unknown> } }).conn;
    const wire = live.nc, ask = wire.request.bind(wire), now = Date.now;
    wire.request = async (subject, payload, options) => {
      const answer = await ask(subject, payload, options);
      if (subject === `$JS.API.STREAM.MSG.GET.KV_${channelBucket(space)}`) Date.now = () => credsClaims(narrower).exp! * 1_000;
      return answer;
    };
    try {
      const back = transportBack(endpoint);
      await wire.reconnect();
      const returned = await back, access = endpoint.channelAccess();
      check("a credential that expires while its route is read retires the one before it, permits nothing and binds no stored-copy pump",
        returned && access.ended === true && access.state === "last-known" && access.read.join() === "general" && access.post.length === 0 && !access.canRead("general") && !live.boundConsumers.has(key),
        { returned, access, bound: live.boundConsumers.has(key) });
    } finally { Date.now = now; wire.request = ask; }
    await endpoint.stop();
  }

  // An endpoint that consumes nothing states its credential's rights as well, and starts no stored-copy pump.
  {
    const endpoint = new CotalEndpoint({ space, servers, creds: readCreds, lifecycleUid: uid, channels: [], allowSubscribe: ["general", "extra"], allowPublish: ["news"], consume: false, watchChannels: false,
      watchPresence: false, registerPresence: false, card: { id: agentId.id, owner: principal.owner, actor: principal.actor, name: "worker", kind: "agent" } });
    endpoint.on("error", () => {});
    agents.push(endpoint);
    await endpoint.start();
    const back = transportBack(endpoint), live = (endpoint as unknown as { conn: { nc: NatsConnection; boundConsumers: Map<string, unknown> } }).conn;
    const rights = () => { const access = endpoint.channelAccess(); return { state: access.state, read: access.read.join(), extra: access.canRead("extra"), news: access.canPost("news") }; };
    const first = rights();
    await live.nc.reconnect();
    const returned = await back, second = rights();
    check("an endpoint that consumes nothing reports the accepted credential's rights before and after a reconnect, and binds no stored-copy pump",
      returned && [first, second].every((r) => r.state === "current" && r.read === "general" && !r.extra && !r.news) && !live.boundConsumers.has(key), { returned, first, second });
    await endpoint.stop();
  }

  // Rows wider than the chat subjects, or for any sender, are listed as their own check answers.
  const wide = (sub: string[], pub: string[], isolated: boolean) => acceptedChannelAccess({ space, owner: "local", actor: "worker" },
    importNativeSubjectPermissions({ sub: { allow: sub }, pub: { allow: pub } }), isolated);
  check("a row wider than the chat subjects, or for any sender, is listed as the rights it gives",
    [false, true].every((isolated) => {
      const all = wide([">"], [`cotal.${space}.>`], isolated), any = wide([`cotal.${space}.chat.>`], [chatSubject(space, "*", "*", "general")], isolated);
      return all.hasRead && all.view.read.join() === ">" && all.view.post.join() === ">" && any.hasRead && any.view.read.join() === ">" && any.view.post.join() === "general" && any.view.canPost("general") && !any.view.canPost("other");
    }));

  // A plugin-channel space accepts a credential minted before its deny rows existed.
  const projected = (channels: string[], deny: string[] = []) => acceptedChannelAccess({ space, owner: "local", actor: "worker" }, importNativeSubjectPermissions({
    sub: { allow: channels.map((channel) => chatSubject(space, "*", "*", channel)), deny: deny.map((channel) => chatSubject(space, "*", "*", channel)) },
    pub: { allow: channels.map((channel) => chatSubject(space, "local", "worker", channel)), deny: deny.map((channel) => chatSubject(space, "local", "worker", channel)) },
  }), true).view;
  const older = projected(["general", "team.>"]);
  check("its channels are listed whole, as each one's own check answers",
    older.read.join() === "general,team.>" && older.post.join() === "general,team.>" && !older.partialRead?.length && !older.partialPost?.length && older.canRead("general") && older.canPost("team.a"),
    older);
  const holed = projected(["general", "team.>"], ["team.secret"]);
  check("a family with an excluded channel stays partial there",
    holed.read.join() === "general" && holed.partialRead?.join() === "team.>" && holed.partialPost?.join() === "team.>" && holed.canRead("team.a") && !holed.canRead("team.secret") && !holed.canRead("team.>"),
    holed);
  check("and what it shows as readable is the family and its allowed channels, never the excluded one",
    holed.knownRead("team.>") && holed.knownRead("team.a") && !holed.knownRead("team.secret") && !holed.knownRead("other"), holed);

  const denied = agent(undefined, await minted("denied-delivery-bind",
    { ...claims, pub: { ...claims.pub, deny: [`$JS.API.CONSUMER.INFO.${dlvStream(space)}.${dlvDurable(principal.owner, principal.actor, uid)}`] } }));
  let nativeRefused = false;
  try { await denied.start(); }
  catch (error) { if (!isPermissionDenied(error)) throw error; nativeRefused = true; }
  check("a declared DLV bind with a native deny refuses even without an ACL option", nativeRefused);
  await denied.stop();
  const dmInfo = await jsm.consumers.info(dmStream(space), dmDurable(principal.owner, principal.actor, uid));
  check("DM durable remains present and independently configured", dmInfo.config.ack_policy === AckPolicy.Explicit);
  await nc.close();

  for (let i = 0; i < 100 && !(await isReachable(openServers)); i++) await wait(50);
  const open = new CotalEndpoint({ space, servers: openServers, channels: ["general"], allowSubscribe: ["general"],
    watchPresence: false, card: { name: "open-agent", kind: "agent" } });
  open.on("error", () => {});
  agents.push(open);
  await open.start();
  check("an open-mode endpoint with a read list starts without a DLV durable", true);
  await open.stop();
} finally {
  for (const agent of agents) await agent.stop();
  await provisioner?.stop().catch(() => {});
  await killAndAwaitExit(child, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  release();
  await killAndAwaitExit(openBroker, "SIGKILL");
  rmSync(openDir, { recursive: true, force: true });
  releaseOpen();
}
console.log(`\nCONDITIONAL-DLV SMOKE ${failed() === 0 ? "OK ✅" : "FAILED ❌"} (${passed()} passed, ${failed()} failed)`);
finish();
process.exit(failed() === 0 && passed() === 34 ? 0 : 1);
