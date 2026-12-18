/**
 * Auth-mode per-channel attention e2e (no test runner) — the open `per-channel-attention.smoke.ts`
 * flow under JWT auth, the real deployment stack. Spins up its OWN JWT-auth nats-server, mints scoped
 * creds for the agent (Otto) and a peer (Pubby), and proves quiet/muted hold for an agent holding ONLY
 * the minted "agent" grants — AND that the per-channel modes + global attention round-trip through
 * presence over the wire so a *separate* peer sees them (the mesh-visibility contract):
 *   - boot seed from the agent's quiet/muted config;
 *   - muted: channel ambient AND @-mentions ack-dropped; a DM still pierces;
 *   - quiet: buffered + readable, not wake-eligible; a quiet @-mention IS wake-eligible;
 *   - precedence: quiet buffers even under global focus;
 *   - recall skips overridden channels (no muted resurface / quiet duplicate);
 *   - presence mirror: Pubby (separate creds) reads Otto's attention + channelModes over the wire;
 *   - reset on restart: a fresh agent seeds from config only.
 * Run: pnpm smoke:channel-attention:auth
 * Add --idle-five-minutes to leave the plugin reader offline past the catch-up threshold.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CotalEndpoint,
  seedChannelRegistry,
  isReachable,
  createSpaceAuth,
  mintCreds,
  provisionAgent,
  mintLifecycleUid,
  serverConfig,
  newIdentity,
  setupSpaceStreams,
  CONTROL_DELIVERY,
  DEV_OWNER,
} from "@cotal-ai/core";
import { MeshAgent } from "../src/agent.js";
import { cotalToolSpecs } from "../src/tool-specs.js";
import type { AgentConfig } from "../src/config.js";
import type { InboxItem } from "../src/agent.js";
import { pickFreePort } from "./_free-port.js";
import { startEnabledPluginSpace } from "../../../packages/core/smoke/fixtures/enabled-plugin-space.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, teardownOnSignal } from "@cotal-ai/smoke-kit";

const PORT = await pickFreePort();
const servers = `nats://127.0.0.1:${PORT}`;
const space = "chanattnsmoke-auth";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const awaitExit = (proc: ReturnType<typeof spawn>, timeoutMs = 3000): Promise<void> =>
  new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", () => resolve());
    setTimeout(resolve, timeoutMs);
  });

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const auth = await createSpaceAuth(space);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);
let pass = 0;
let fail = 0;
// Counting convention (not assert-throw): this suite is graded by mutation-proof through
// connection-status.mutations.json's #445 entry, whose completion marker is a line the suite must
// print whether it passes or fails. A fail-fast check would exit at the first red and never reach it.
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) {
    fail++;
    process.exitCode = 1;
    console.log(`  ✗ FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
    return;
  }
  pass++;
  console.log(`  ✓ ${name}`);
};

const channels = ["normal-ch", "quiet-ch", "muted-ch"];

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });

  // Privileged setup: streams + presence KV, channel registry (replay ON so recall has data to skip),
  // and the two peers' bind-only durables + scoped "agent" creds.
  const mgrCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds: mgrCreds });
  await seedChannelRegistry({ servers, space, creds: mgrCreds, file: { defaults: { replay: true }, channels: { "fx51-durable": { deliveryClass: "durable" }, "fx51fam.dur": { deliveryClass: "durable" }, "fx51star.dur": { deliveryClass: "durable" }, "fx51left.dur": { deliveryClass: "durable" }, "fx51left.sub.dur": { deliveryClass: "durable" } } } });
  const mgr = new CotalEndpoint({ space, servers, creds: mgrCreds, card: { name: "mgr", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  mgr.on("error", () => {});
  await mgr.start();

  const ottoId = newIdentity();
  const pubbyId = newIdentity();
  // Presence/roster entries key by the PRINCIPAL dot-form (`local.<id>` = card.id under the owner+actor grammar).
  const ottoPrincipal = `${DEV_OWNER}.${ottoId.id}`;
  const ottoUid = mintLifecycleUid(); // one lifecycle uid per agent (SPEC §13.1)
  const pubbyUid = mintLifecycleUid();
  const chACL = { subscribe: channels, allowSubscribe: [...channels, "fx51-durable", "fx51fam.>", "fx51star.*"], allowPublish: [...channels, "fx51-durable", "fx51fam.dur", "fx51star.dur"] };
  const ottoCreds = await provisionAgent(mgr, auth, ottoId, { ...chACL, role: "generalist", lifecycleUid: ottoUid });
  const pubbyCreds = await provisionAgent(mgr, auth, pubbyId, { ...chACL, lifecycleUid: pubbyUid });
  // A reader provisioned WITHOUT any durable-read grant: it cannot join fx51-durable's backstop, so
  // its listChannels() row must render the cannot-establish health, never "active" or a bare
  // omission (the #445 undefined-state cell).
  const blindId = newIdentity();
  const blindUid = mintLifecycleUid();
  const blindChans = ["normal-ch"];
  const blindACL = { subscribe: blindChans, allowSubscribe: blindChans, allowPublish: blindChans };
  const blindCreds = await provisionAgent(mgr, auth, blindId, { ...blindACL, lifecycleUid: blindUid, role: "generalist" });

  const cfg: AgentConfig = {
    space,
    name: "Otto",
    role: "generalist",
    servers,
    creds: ottoCreds,
    subscribe: channels,
    allowSubscribe: channels,
    allowPublish: channels,
    quiet: ["quiet-ch"], // operator file default (not an ACL — rides the agent config)
    muted: ["muted-ch"],
    kind: "agent",
    tls: false,
    id: ottoId.id,
    lifecycleUid: ottoUid,
  };

  // ---- #445: deliveryHealth must track the daemon, never its residue ----
  // An in-process delivery endpoint serves ctl.delivery and holds the lease (the boot-retry suite's
  // shape). Otto joins the durable channel, the row reads active while the daemon serves, then the
  // daemon endpoint is stopped WITHOUT any lease release — stop() never releases the delivery lease
  // (#368), so the KV row stays behind ready:true exactly as a SIGKILLed daemon's does, and the
  // ctl.delivery responder is gone. The row must read degraded on the very next listChannels(),
  // never active, while hasDurableMembership still says true (session-local residue).
  const daemon = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "delivery"), channels: [], consume: false, watchPresence: true, registerPresence: false, card: { name: "delivery", role: "delivery", kind: "endpoint" } });
  daemon.on("error", () => {});
  await daemon.start();
  await daemon.startPlane3((owner, lifecycleUid) => daemon.aclForOwner(owner, lifecycleUid));
  const dcfg: AgentConfig = {
    space, name: "Otto", role: "generalist", servers, creds: ottoCreds,
    subscribe: [...channels, "fx51-durable", "fx51fam.>", "fx51star.*"], allowSubscribe: [...channels, "fx51-durable", "fx51fam.>", "fx51star.*"], allowPublish: channels,
    quiet: ["quiet-ch"], muted: ["muted-ch"], kind: "agent", tls: false, id: ottoId.id, lifecycleUid: ottoUid,
  };
  const dagent = new MeshAgent(dcfg);
  dagent.on("error", () => {});
  dagent.start();
  for (let i = 0; i < 50; i++) { if (dagent.connected) break; await sleep(200); }
  let durableUp = false;
  for (let i = 0; i < 20; i++) { if (dagent.ep.hasDurableMembership("fx51-durable")) { durableUp = true; break; } await sleep(500); }
  check("durable membership established (daemon serving)", durableUp);
  const dagentBoot = (dagent.ep as unknown as { bootMemberships: Pick<typeof dagent.ep, "fetchMemberships"> }).bootMemberships;
  const discover = dagentBoot.fetchMemberships.bind(dagentBoot);
  dagentBoot.fetchMemberships = async () => [{ channel: "fx51-durable", generation: 1, activated: true }];
  const originalServers = dcfg.servers;
  try {
    for (const hosted of [false, true]) {
      dcfg.servers = hosted ? "nats://host.example:4222" : originalServers;
      let message = "";
      try { await dagent.leaveChannel("fx51-durable"); } catch (error) { message = (error as Error).message; }
      check(hosted ? "hosted leave names the host update, not cotal up" : "local leave retains the daemon restart remedy",
        hosted ? message.includes("host must update") && !message.includes("cotal up") : message.includes("restart the daemon at this version"));
      check("refused leave preserves the joined durable channel", dagent.joinedChannels().includes("fx51-durable") && dagent.ep.hasDurableMembership("fx51-durable"));
    }
  } finally {
    dcfg.servers = originalServers;
    dagentBoot.fetchMemberships = discover;
  }
  // Otto also follows the family fx51fam.> from boot: its own membership row covers the durable
  // channel fx51fam.dur, which Otto never joins by name (#5404).
  let familyUp = false;
  for (let i = 0; i < 20; i++) { if (dagent.ep.hasDurableMembership("fx51fam.>")) { familyUp = true; break; } await sleep(500); }
  check("the family follow fx51fam.> holds a durable membership from boot", familyUp);
  // The daemon's readiness flip (lease ready:true) can lag the join responder; the active control
  // must wait for it, else it grades a still-binding daemon. In-process daemons acquire + flip the
  // lease themselves (the CLI daemon does this in runStartedDelivery).
  await daemon.acquireDeliveryLease(0).then((rev) => daemon.markDeliveryLeaseReady(0, rev)).catch(() => {});
  // listChannels enumerates retained traffic and cached channel registry rows. Seed an owned
  // retained message so the durable health assertions actually select this channel.
  await dagent.ep.multicast("owned durable health control", { channel: "fx51-durable" });
  await dagent.ep.multicast("owned family health control", { channel: "fx51fam.dur" });
  await dagent.ep.multicast("owned live pattern control", { channel: "fx51star.dur" });
  let leaseReady = false;
  for (let i = 0; i < 30; i++) { if ((await dagent.ep.readDeliveryLease(0))?.ready === true) { leaseReady = true; break; } await sleep(500); }
  check("daemon lease reads ready:true (serving)", leaseReady);
  const liveRows = await dagent.listChannels();
  check("deliveryHealth reads active while the daemon serves", liveRows.find((c) => c.channel === "fx51-durable")?.deliveryHealth === "active", liveRows.find((c) => c.channel === "fx51-durable"));
  const familyRow = liveRows.find((c) => c.channel === "fx51fam.>");
  check("the family follow is a row of its own, joined, with its membership's health active", familyRow?.follow === "family" && familyRow.joined && familyRow.deliveryHealth === "active", familyRow);
  const childRow = liveRows.find((c) => c.channel === "fx51fam.dur");
  check("a durable channel under the family reads active through the family's membership", childRow?.joined === true && childRow.deliveryHealth === "active", childRow);
  // A durable channel Otto reads only through the live pattern fx51star.* has no stored copies to
  // be healthy or not: no delivery health, never the degraded backstop warning.
  const starRow = liveRows.find((c) => c.channel === "fx51star.dur");
  check("a durable channel followed only through a pattern with * carries no delivery health", starRow?.joined === true && starRow.deliveryHealth === undefined, starRow);
  const channelsTool = cotalToolSpecs(dcfg, "smoke").find((t) => t.name === "cotal_channels")!;
  const listed = (await channelsTool.run(dagent, dcfg, {})).text;
  check("cotal_channels does not warn of a backstop on a channel followed only through a pattern with *",
    /#fx51star\.dur \(subscribed, replay on\)\n/.test(listed + "\n") && !/#fx51star\.dur[^\n]*durable backstop/.test(listed), listed);
  check("cotal_channels shows the family follow and its stored copies",
    listed.includes("● #fx51fam.> — family you follow: every channel under fx51fam, stored copies on for its durable channels"), listed);
  await daemon.stop(); // no graceful lease release — the ready:true residue stays
  const leaseAfterStop = await dagent.ep.readDeliveryLease(0);
  check("daemon stopped but its lease row still reads ready:true (residue)", leaseAfterStop?.ready === true, leaseAfterStop);
  const deadRows = await dagent.listChannels();
  const deadRow = deadRows.find((c) => c.channel === "fx51-durable");
  check("daemon gone + lease residue still ready ⇒ deliveryHealth degraded, NEVER active (#445)", deadRow?.deliveryHealth === "degraded", deadRow);
  check("…while hasDurableMembership still true (session-local residue)", dagent.ep.hasDurableMembership("fx51-durable") === true);
  const deadFamily = deadRows.find((c) => c.channel === "fx51fam.>");
  check("daemon gone ⇒ the family row reads degraded, never active", deadFamily?.deliveryHealth === "degraded", deadFamily);

  // The cannot-establish ("unknown") arm, driven through the route the fix actually has: a
  // responder-PRESENT error on fetchMemberships(). Every minted agent profile carries a read of the
  // delivery KV (provision.ts grants DLVKV to any agent), so "a reader without the delivery grant"
  // is not a shape provisionAgent can mint — the grant arm is covered by reading only. What a suite
  // CAN manufacture is a daemon that answers ctl.delivery with an error: a plain endpoint serving
  // the delivery control subject with {ok:false}, exactly as a shard-rechecking (quiesced) daemon's
  // responder does from behind its may-act fence. The agent's fetchMemberships() then throws
  // (responder present, errored) and health cannot be established.
  // First the premise probe: the blind reader's lease read does NOT throw (DLVKV rides every
  // agent profile), so its row can only read degraded/active — never the no-grant throw.
  const blind = new CotalEndpoint({ space, servers, creds: blindCreds, card: { name: "Blind", kind: "agent", id: blindId.id }, channels: [], lifecycleUid: blindUid, watchPresence: false, registerPresence: false });
  blind.on("error", () => {});
  await blind.start();
  let blindLeaseThrew = false;
  try { await blind.readDeliveryLease(0); } catch { blindLeaseThrew = true; }
  await blind.stop();
  check("every minted agent profile reads the delivery KV, so the no-grant premise is unmintable (unknown is covered by reading)", blindLeaseThrew === false, { blindLeaseThrew });

  // A daemon-shaped responder that answers every control op with an error — the wire shape a
  // shard-rechecking daemon presents from behind its may-act fence. The row must render unknown,
  // never active, degraded, or omitted. No startPlane3: the stub is the ONLY member of the
  // delivery queue group (the real daemon is stopped above), so it is guaranteed the request.
  const errdaemon = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "delivery"), channels: [], consume: false, watchPresence: true, registerPresence: false, card: { name: "delivery2", role: "delivery", kind: "endpoint" } });
  errdaemon.on("error", () => {});
  await errdaemon.start();
  const errSub = errdaemon.serveControl(CONTROL_DELIVERY, () => ({ ok: false, error: "delivery: this daemon is not serving this shard (it is re-checking ownership); retry" }), { boundReply: true });
  // The stub's SUB is in flight when serveControl returns; a request published before the broker
  // registers it takes the no-responders outcome (undefined), not the responder-present error this
  // cell is about. Wait until the stub is the member that answers, bounded, before reading the row.
  let membershipsThrew = false;
  for (let i = 0; i < 50 && !membershipsThrew; i++) {
    try { await dagent.ep.fetchMemberships(); await sleep(100); } catch { membershipsThrew = true; }
  }
  const errRows = await dagent.listChannels();
  const errRow = errRows.find((c) => c.channel === "fx51-durable");
  check("a daemon answering errors (responder present, op refused) renders health unknown, never active/degraded/omitted (#445)",
    membershipsThrew && errRow?.deliveryHealth === "unknown", { membershipsThrew, errRow });
  const errFamily = errRows.find((c) => c.channel === "fx51fam.>");
  check("a daemon answering errors renders the family row unknown too", errFamily?.deliveryHealth === "unknown", errFamily);
  try { errSub.unsubscribe(); } catch { /* already gone */ }
  await errdaemon.stop();
  await dagent.stop();

  // ---- #5404: a sub-family held through the family above it, and a family a late refusal forces out ----
  // Fred follows fx51left.> from boot. With no daemon answering he joins fx51left.sub.>, which gets no
  // row of its own, and with a daemon back that sub-family still reads active, because fx51left.>'s
  // row stores its posts too. Then his credential renews onto one without fx51left.>: the broker
  // refuses the family's resubscription, and with the daemon answering errors its tombstone stays
  // pending, so cotal_channels shows a family he no longer follows with its cleanup pending.
  const fredId = newIdentity();
  const fredUid = mintLifecycleUid();
  const fredRead = ["normal-ch", "fx51left.>"];
  const fredWrite = ["normal-ch", "fx51left.dur", "fx51left.sub.dur"];
  await provisionAgent(mgr, auth, fredId, { subscribe: fredRead, allowSubscribe: fredRead, allowPublish: fredWrite, role: "generalist", lifecycleUid: fredUid });
  let fredNarrowed = false;
  const fredNarrow = await mintCreds(auth, fredId, "agent", { allowSubscribe: ["normal-ch"], allowPublish: fredWrite, role: "generalist", lifecycleUid: fredUid, expiresInSeconds: 600 });
  // A standing-renewal source: a fresh 40s credential each time until the switch, then the narrowed one.
  const fredCreds = async () => fredNarrowed
    ? fredNarrow
    : mintCreds(auth, fredId, "agent", { allowSubscribe: fredRead, allowPublish: fredWrite, role: "generalist", lifecycleUid: fredUid, expiresInSeconds: 40 });
  const newDaemon = async (name: string) => {
    const d = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "delivery"), channels: [], consume: false, watchPresence: true, registerPresence: false, card: { name, role: "delivery", kind: "endpoint" } });
    d.on("error", () => {});
    await d.start();
    await d.startPlane3((owner, lifecycleUid) => d.aclForOwner(owner, lifecycleUid));
    await d.acquireDeliveryLease(0).then((rev) => d.markDeliveryLeaseReady(0, rev)).catch(() => {});
    return d;
  };
  const daemonB = await newDaemon("delivery-b");
  const fcfg: AgentConfig = {
    space, name: "Fred", role: "generalist", servers, creds: fredCreds,
    subscribe: fredRead, allowSubscribe: fredRead, allowPublish: fredWrite,
    kind: "agent", tls: false, id: fredId.id, lifecycleUid: fredUid,
  };
  const fred = new MeshAgent(fcfg);
  fred.on("error", () => {});
  fred.start();
  for (let i = 0; i < 50; i++) { if (fred.connected) break; await sleep(200); }
  let fredFamily = false;
  for (let i = 0; i < 20; i++) { if (fred.ep.hasDurableMembership("fx51left.>")) { fredFamily = true; break; } await sleep(500); }
  check("Fred's family fx51left.> holds a durable membership from boot", fredFamily);
  await daemonB.stop();
  const subJoin = await fred.joinChannel("fx51left.sub.>");
  check("with no daemon answering, the sub-family fx51left.sub.> joins live only, with no row of its own",
    subJoin.joined && !subJoin.durable && !fred.ep.hasDurableMembership("fx51left.sub.>"), subJoin);
  const daemonC = await newDaemon("delivery-c");
  let subRow: Awaited<ReturnType<MeshAgent["listChannels"]>>[number] | undefined;
  for (let i = 0; i < 20; i++) {
    subRow = (await fred.listChannels()).find((c) => c.channel === "fx51left.sub.>");
    if (subRow?.deliveryHealth === "active") break;
    await sleep(500);
  }
  check("a sub-family with no row of its own reads active through the family above it, whose row stores its posts",
    subRow?.follow === "family" && subRow.deliveryHealth === "active", subRow);
  await daemonC.stop();
  const errdaemon2 = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "delivery"), channels: [], consume: false, watchPresence: true, registerPresence: false, card: { name: "delivery-err", role: "delivery", kind: "endpoint" } });
  errdaemon2.on("error", () => {});
  await errdaemon2.start();
  const errSub2 = errdaemon2.serveControl(CONTROL_DELIVERY, () => ({ ok: false, error: "delivery: this daemon is not serving this shard (it is re-checking ownership); retry" }), { boundReply: true });
  fredNarrowed = true;
  let leftPending = false;
  for (let i = 0; i < 120; i++) { if (fred.ep.pendingDurableLeaves().includes("fx51left.>")) { leftPending = true; break; } await sleep(500); }
  check("a renewal onto a credential without fx51left.> has the broker refuse it, and its tombstone stays pending while the daemon errs",
    leftPending && !fred.ep.joinedChannels().includes("fx51left.>"), { pending: fred.ep.pendingDurableLeaves(), joined: fred.ep.joinedChannels() });
  const leftRow = (await fred.listChannels()).find((c) => c.channel === "fx51left.>");
  check("the family left with its cleanup pending is still a family row, not followed", leftRow?.follow === "family" && leftRow.joined === false && leftRow.durableUnclosed === true, leftRow);
  const fredChannels = cotalToolSpecs(fcfg, "smoke").find((t) => t.name === "cotal_channels")!;
  const fredListed = (await fredChannels.run(fred, fcfg, {})).text;
  check("cotal_channels shows a family no longer followed with its cleanup pending",
    fredListed.includes("○ #fx51left.> — family you no longer follow · durable cleanup pending (§7 backstop may still deliver — retrying)"), fredListed);
  try { errSub2.unsubscribe(); } catch { /* already gone */ }
  await fred.stop();
  await errdaemon2.stop();

  // ---- boot seed from config (before connecting) ----
  const agent = new MeshAgent(cfg);
  agent.on("error", () => {});
  check("boot seeds quiet/muted from config under auth", agent.channelMode("quiet-ch") === "quiet" && agent.channelMode("muted-ch") === "muted");

  const incoming: InboxItem[] = [];
  const mentionWake: InboxItem[] = [];
  agent.on("incoming", (i: InboxItem) => incoming.push(i));
  agent.on("mention-wake", (i: InboxItem) => mentionWake.push(i));

  const pub = new CotalEndpoint({ space, servers, creds: pubbyCreds, card: { name: "Pubby", kind: "agent", id: pubbyId.id }, channels, lifecycleUid: pubbyUid });
  pub.on("error", () => {});

  await pub.start();
  agent.start();
  for (let i = 0; i < 50; i++) { if (agent.connected) break; await sleep(200); }
  check("agent connected (scoped creds)", agent.connected === true);
  await sleep(300);

  // ---- file-default modes are visible in presence at BOOT over the auth wire, before any toggle ----
  const bootSeen = pub.getRoster().find((p) => p.card.id === ottoPrincipal);
  check("file-default channelModes visible in presence at boot under auth (no toggle yet)",
    bootSeen?.channelModes?.["quiet-ch"] === "quiet" && bootSeen?.channelModes?.["muted-ch"] === "muted");

  // ---- muted: ack-dropped (incl. @mention); DM pierces ----
  await pub.multicast("muted-ambient", { channel: "muted-ch" });
  await pub.multicast("muted-mention", { channel: "muted-ch", mentions: ["otto"] });
  await sleep(450);
  check("muted ambient + @-mention NOT buffered (over the wire, auth)", agent.inboxCount() === 0 && mentionWake.length === 0 && incoming.length === 0);
  await pub.unicast(agent.id, "dm-1");
  await sleep(400);
  check("a DM still pierces (kind=dm)", agent.inboxCount() === 1 && incoming.at(-1)?.kind === "dm");

  // ---- quiet: buffered, not wake-eligible; mention IS ----
  agent.drainInbox();
  incoming.length = 0;
  await pub.multicast("quiet-ambient", { channel: "quiet-ch" });
  await sleep(400);
  check("quiet ambient buffered but NOT wake-eligible", agent.inboxCount() === 1 && agent.pendingWake() === 0);
  await pub.multicast("quiet-mention", { channel: "quiet-ch", mentions: ["otto"] });
  await sleep(400);
  check("quiet @-mention is wake-eligible", agent.inboxCount() === 2 && agent.pendingWake() === 1);

  // ---- precedence: quiet buffers even under global focus; normal/muted drop ----
  agent.drainInbox();
  incoming.length = 0;
  await agent.setAttention("focus");
  await pub.multicast("quiet-focus", { channel: "quiet-ch" });
  await pub.multicast("normal-focus", { channel: "normal-ch" });
  await pub.multicast("muted-focus", { channel: "muted-ch" });
  await sleep(450);
  check("quiet overrides focus (buffered); normal+muted drop", agent.inboxCount() === 1 && incoming.at(-1)?.text === "quiet-focus");

  // ---- recall skips overridden channels (no resurface / duplicate) ----
  const recall = await agent.recallAmbient();
  const rtexts = recall.items.map((i) => i.text);
  check("recall surfaces NORMAL focus-dropped ambient", rtexts.includes("normal-focus"));
  check("recall SKIPS muted + quiet channels", !rtexts.includes("muted-focus") && !rtexts.includes("quiet-focus"));
  await agent.setAttention("open");

  // ---- presence mirror over the wire: a SEPARATE peer sees attention + channelModes ----
  await agent.setAttention("dnd");
  await agent.setChannelMode("normal-ch", "muted"); // runtime override on top of file defaults
  await sleep(500);
  const seen = pub.getRoster().find((p) => p.card.id === ottoPrincipal);
  check("peer reads Otto's global attention from presence (auth wire)", seen?.attention === "dnd");
  check("peer reads Otto's channelModes from presence (auth wire)",
    seen?.channelModes?.["normal-ch"] === "muted" && seen?.channelModes?.["quiet-ch"] === "quiet" && seen?.channelModes?.["muted-ch"] === "muted");
  await agent.setChannelMode("normal-ch", "normal");
  await sleep(400);
  check("clearing a mode removes the key for the peer", pub.getRoster().find((p) => p.card.id === ottoPrincipal)?.channelModes?.["normal-ch"] === undefined);

  // ---- reset on restart ----
  const fresh = new MeshAgent(cfg);
  check("restart drops runtime override, keeps file defaults",
    fresh.channelMode("normal-ch") === undefined && fresh.channelMode("quiet-ch") === "quiet" && fresh.channelMode("muted-ch") === "muted");

  await agent.stop();
  await pub.stop();
  // A reserved-looking name is ordinary chat in a space without an enabled routing key.
  const legacy = "ext.fixture.legacy";
  const identity = newIdentity();
  const uid = mintLifecycleUid();
  const creds = await provisionAgent(mgr, auth, identity, { lifecycleUid: uid, subscribe: [], allowSubscribe: [">"], allowPublish: [">"] });
  const off = new MeshAgent({ name: "legacy-reader", servers, space, kind: "endpoint", tls: false, id: identity.id,
    lifecycleUid: uid, creds, subscribe: [], allowSubscribe: [">"], allowPublish: [">"], quiet: [legacy] });
  off.on("error", () => {});
  try {
    await off.start();
    const tools = cotalToolSpecs(off.config, "smoke");
    const join = await tools.find((t) => t.name === "cotal_join")!.run(off, off.config, { channel: legacy });
    const send = await tools.find((t) => t.name === "cotal_send")!.run(off, off.config, { text: "legacy chat" });
    const modes = (await off.ep.readPresence()).find((p) => p.card.id === off.id)?.channelModes;
    check("a legacy endpoint still joins and posts to a reserved name through a CHAT wildcard",
      off.ep.channelRoutingMode() === "legacy" && !join.isError && !send.isError && send.text.startsWith(`Posted to #${legacy}.`));
    check("a legacy endpoint keeps its ordinary reserved-name presence hint", modes?.[legacy] === "quiet");
  } finally { await off.stop(); }
  await mgr.stop();
} finally {
  srv.kill("SIGKILL");
  await awaitExit(srv);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}
// Both directions matter: a smaller CHAT position repeats old plugin posts, a larger one skips new posts.
for (const offset of [0, 9]) {
  const fixture = await startEnabledPluginSpace();
  const { servers, space, channel, chatChannel } = fixture;
  let seat: MeshAgent | undefined;
  try {
    const reader = await fixture.mintAgent({ read: [channel] });
    const writer = await fixture.mintAgent({ post: [channel, chatChannel] });
    const publisher = fixture.endpoint({ creds: writer.creds, lifecycleUid: writer.lifecycleUid, channels: [],
      consume: false, registerPresence: false, watchPresence: false, card: { name: "thread-writer", kind: "agent" } });
    await publisher.start();
    seat = new MeshAgent({ name: "thread-reader", servers, space, kind: "agent", tls: false, id: reader.actor,
      creds: reader.creds, lifecycleUid: reader.lifecycleUid, subscribe: [channel], allowSubscribe: [channel], allowPublish: [] });
    seat.on("error", () => {});
    await seat.start();
    const old = await publisher.multicast("before focus", { channel });
    for (let i = 0; i < 50 && !seat.inboxCount(); i++) await sleep(100);
    for (let i = 0; i < offset; i++) await publisher.multicast(`chat ${i}`, { channel: chatChannel });
    check(`CHAT ${offset}: the reader drained the prior thread post at EXT 1`,
      seat.drainInbox().some((item) => item.id === old.id) && await seat.ep.chatFrontier() === offset &&
      await seat.ep.channelFrontier(channel) === 1);
    await seat.setAttention("focus");
    const first = await publisher.multicast("first in focus", { channel });
    const second = await publisher.multicast("second in focus", { channel });
    const recall = await seat.recallAmbient();
    check(`CHAT ${offset}: focus returns only the two newer posts on the exact plugin thread`,
      recall.items.length === 2 && recall.items[0]?.id === first.id && recall.items[1]?.id === second.id &&
      !recall.droppedChannels.includes(channel), { texts: recall.items.map((item) => item.text), dropped: recall.droppedChannels });
    if (offset === 9) {
      const config = seat.config;
      const handoff = JSON.parse(JSON.stringify(await seat.suspendForHandoff()));
      seat = new MeshAgent(config, undefined, { handoff });
      seat.on("error", () => {});
      await seat.start();
      // Join replay can put older posts in the pull buffer. Check the fresh post in recall itself.
      const fresh = await publisher.multicast("after handoff", { channel });
      const resumed = await seat.recallAmbient();
      check("the fresh post comes from the restored focus position, outside join replay",
        resumed.items.some((item) => item.id === fresh.id) && !resumed.droppedChannels.includes(channel) &&
        !seat.peekInbox().some((item) => item.id === fresh.id));
      const inbox = cotalToolSpecs(config, "smoke").find((t) => t.name === "cotal_inbox")!;
      const result = await inbox.run(seat, config, { peek: true });
      check("the replacement worker keeps the exact thread's focus position",
        seat.attention === "focus" && !result.isError && !result.text.includes("before focus") &&
        !result.text.includes("could not be recalled completely") &&
        ["first in focus", "second in focus", "after handoff"].every((text) => result.text.split(text).length === 2),
        { buffered: seat.peekInbox().map((item) => item.text), inbox: result.text });
    }
  } finally {
    try { await seat?.stop(); } finally { await fixture.close(); }
  }
}
// A mention has two paths for a subscriber and only the daemon notice for a non-subscriber.
{
  const fixture = await startEnabledPluginSpace();
  const { servers, space, channel } = fixture;
  const seats: MeshAgent[] = [];
  try {
    const daemon = await fixture.startDelivery();
    const writer = await fixture.mintAgent({ post: [channel] });
    const publisher = fixture.endpoint({ creds: writer.creds, lifecycleUid: writer.lifecycleUid, channels: [],
      consume: false, registerPresence: false, watchPresence: false, card: { name: "poster", kind: "agent" } });
    await publisher.start();
    const names = ["following", "addressed", "muted", "narrowed"];
    const notices = new Set<string>();
    const lookups = new Set<string>();
    let refused = false;
    for (const name of names) {
      const grant = await fixture.mintAgent({ read: [channel] });
      const reader = new MeshAgent({ name, servers, space, kind: "agent", tls: false, id: grant.actor,
        creds: grant.creds, lifecycleUid: grant.lifecycleUid, subscribe: name === "following" ? [channel] : [],
        allowSubscribe: [channel], allowPublish: [], muted: name === "muted" ? [channel] : [],
        quiet: name === "addressed" ? [channel] : [] });
      seats.push(reader);
      const lookup = reader.ep.readPluginMentionHistory.bind(reader.ep);
      reader.ep.readPluginMentionHistory = async (pointer) => {
        lookups.add(name);
        // Narrow after delivery but before the daemon rechecks this recipient's live ACL.
        if (name === "narrowed") await fixture.provisioner.commitAcl(grant.principal, grant.lifecycleUid, []);
        try { return await lookup(pointer); }
        catch (error) {
          if (name === "narrowed" && error instanceof Error && error.message.includes("access or delivery binding could not be verified")) refused = true;
          throw error;
        }
      };
      reader.on("error", () => {});
      reader.ep.on("message", (msg, _delivery, meta) => {
        if (meta?.kind === "dm" && msg.from.id === daemon.card.id && msg.id.startsWith("plugin-mention.")) notices.add(name);
      });
      await reader.start();
    }
    const lease = await daemon.acquireDeliveryLease(0);
    await daemon.markDeliveryLeaseReady(0, lease);
    const present = () => seats.every((seat) => daemon.getRoster().some((p) => p.card.id === seat.id));
    for (let i = 0; i < 50 && !present(); i++) await sleep(100);
    if (!present()) throw new Error("mention readers not present");
    const post = await publisher.multicast("addressed plugin post", { channel, mentions: names });
    const [following, addressed, muted, narrowed] = seats;
    const peer = await publisher.unicast(addressed.id, `Read the request in #${channel}`);
    const ready = () => notices.size === names.length && refused && following.inboxCount() && addressed.inboxCount() === 2;
    for (let i = 0; i < 50 && !ready(); i++) await sleep(100);
    check("the daemon sent a directed plugin notice to each named reader", notices.size === names.length);
    check("a muted notice neither requests the body nor wakes the reader", !lookups.has("muted") && !muted.inboxCount());
    check("the daemon rechecks narrowed access and returns neither a post nor a raw DM", refused && !narrowed.inboxCount());
    check("a quiet thread's fresh mention wakes the addressed reader", addressed.peekInbox("automatic").some((item) => item.id === post.id));
    for (const seat of [following, addressed]) {
      const inbox = cotalToolSpecs(seat.config, "smoke").find((t) => t.name === "cotal_inbox")!;
      const buffered = seat.peekInbox();
      const items = buffered.filter((item) => item.id !== peer.id);
      const result = await inbox.run(seat, seat.config, {});
      const next = await inbox.run(seat, seat.config, {});
      if (seat === addressed) check("a separate peer DM naming the thread is delivered once as text",
        buffered.some((item) => item.kind === "dm" && item.id === peer.id) &&
        result.text.split(`Read the request in #${channel}`).length === 2 && !next.text.includes("Read the request"));
      check(`${seat.config.name} receives one channel mention and no raw notice DM`,
        items.length === 1 && items[0]?.kind === "channel" && items[0].id === post.id && items[0].mentionsMe &&
        !result.isError && result.text.split("addressed plugin post").length === 2 && !next.text.includes("addressed plugin post"),
        { classes: items.map((item) => item.kind) });
    }
  } finally {
    try { await Promise.all(seats.map((s) => s.stop())); } finally { await fixture.close(); }
  }
}
// Exercise the public tools with the same grants on both streams and a CHAT-only wildcard.
{
  const fixture = await startEnabledPluginSpace();
  const { servers, space, channel, chatChannel, hiddenChannel } = fixture;
  const seats: MeshAgent[] = [];
  const start = async (name: string, read: string[], post: string[], subscribe: string[], kind: AgentConfig["kind"] = "agent") => {
    const grant = await fixture.mintAgent({ read, post });
    const seat = new MeshAgent({ name, servers, space, kind, id: grant.actor, creds: grant.creds, tls: false,
      lifecycleUid: grant.lifecycleUid, allowSubscribe: read, allowPublish: post, subscribe,
      quiet: kind === "endpoint" ? [channel, chatChannel] : [] });
    seats.push(seat);
    seat.on("error", () => {});
    await seat.start();
    return seat;
  };
  const run = (seat: MeshAgent, name: string, args: Record<string, unknown> = {}) =>
    cotalToolSpecs(seat.config, "smoke").find((t) => t.name === name)!.run(seat, seat.config, args);
  try {
    const daemon = await fixture.startDelivery();
    const lease = await daemon.acquireDeliveryLease(0);
    await daemon.markDeliveryLeaseReady(0, lease);
    const both = await start("both", [channel, chatChannel], [channel, chatChannel], []);
    const mixed = await start("mixed", [channel, chatChannel], [">"], [channel, chatChannel]);
    const chat = await start("chat", [">", channel], [">"], [">"]);
    const limited = await start("limited", [">"], [">"], []);
    const service = await fixture.mintAgent({ read: [channel, chatChannel] });
    const unbound = fixture.endpoint({ creds: service.creds, lifecycleUid: service.lifecycleUid, consume: false,
      card: { name: "no-route", kind: "endpoint" }, channelModes: { [channel]: "quiet", [chatChannel]: "muted" } });
    await unbound.start();
    const unrevealed = (await both.ep.readPresence()).find((p) => p.card.id === unbound.card.id)?.channelModes;
    check("an endpoint without a routing read shares only ordinary attention",
      unbound.channelRoutingMode() === undefined && unrevealed?.[chatChannel] === "muted" && !Object.hasOwn(unrevealed, channel), unrevealed);
    const observer = await start("observer", [channel, chatChannel], [], [], "endpoint");
    const modes = (await both.ep.readPresence()).find((p) => p.card.id === observer.id)?.channelModes;
    check("endpoint cards read the broker route", observer.ep.channelRoutingMode() === "isolated");
    check("boot keeps the plugin preference local and publishes the ordinary preference",
      observer.channelMode(channel) === "quiet" && modes?.[chatChannel] === "quiet" && !Object.hasOwn(modes, channel), modes);
    await observer.setChannelMode(channel, "muted");
    await observer.setChannelMode(chatChannel, "muted");
    const updated = (await both.ep.readPresence()).find((p) => p.card.id === observer.id)?.channelModes;
    check("updates publish only ordinary preferences without changing local attention",
      observer.channelMode(channel) === "muted" && updated?.[chatChannel] === "muted" && !Object.hasOwn(updated, channel), updated);
    const localModes = { [chatChannel]: "quiet", [channel]: "quiet", "bad..name": "muted", "ext": "quiet" } as const;
    await mixed.ep.setChannelModes(localModes);
    const shared = (await both.ep.readPresence()).find((p) => p.card.id === mixed.id)?.channelModes;
    check("the shared mode map excludes invalid keys and the reserved root", shared?.[chatChannel] === "quiet" &&
      Object.keys(shared).length === 1, shared);
    const join = await run(both, "cotal_join", { channel });
    const ordinary = await run(both, "cotal_join", { channel: chatChannel });
    check("plugin join describes retained history without an offline delivery warning",
      !join.isError && join.text.includes("retained in channel history") && !join.text.includes("won't be replayed"), join.text);
    check("ordinary chat still joins and sends", !ordinary.isError &&
      !(await run(both, "cotal_send", { channel: chatChannel, text: "ordinary" })).isError);
    const sent = await run(both, "cotal_send", { channel, text: "plugin post" });
    check("the same send tool reaches a subscribed plugin reader", !sent.isError &&
      (await mixed.ep.channelHistory(channel, { limit: 1 })).some((m) => m.parts.some((p) => p.kind === "text" && p.text === "plugin post")));
    const chosen = await run(mixed, "cotal_send", { text: "choose ordinary chat" });
    check("the default skips a read-only plugin thread despite a CHAT wildcard post grant",
      !chosen.isError && chosen.text.startsWith(`Posted to #${chatChannel}.`), chosen.text);
    const denied = await run(limited, "cotal_send", { channel, text: "not authorized" });
    check("a CHAT wildcard does not offer a plugin send", denied.isError === true && denied.text.includes("outside your post ACL"));
    const deniedJoin = await run(limited, "cotal_join", { channel });
    check("a CHAT wildcard does not offer a plugin join", deniedJoin.isError === true && deniedJoin.text.includes("outside your read ACL"));
    const attention = await run(limited, "cotal_channel_mode", { channel, mode: "quiet" });
    check("a CHAT wildcard does not admit a plugin attention override", attention.isError === true && limited.channelMode(channel) === undefined);
    const list = await run(chat, "cotal_channels", { all: true });
    check("a CHAT wildcard is not a subscription to a separately readable plugin channel",
      list.text.includes(`○ #${channel}`) && !list.text.includes(hiddenChannel), list.text);
    const joined = await run(both, "cotal_channels", { filter: channel });
    check("plugin listings do not report a missing durable backstop",
      joined.text.includes(`● #${channel}`) && !joined.text.includes("durable backstop"), joined.text);
    const family = `${channel.slice(0, channel.lastIndexOf("."))}.>`;
    const follower = await start("family", [family], [], []);
    const familyJoin = await run(follower, "cotal_join", { channel: family });
    const familyList = await run(follower, "cotal_channels", { filter: family });
    check("a plugin family follows history without claiming stored copies",
      !familyJoin.isError && familyList.text.includes(`● #${family}`) && !familyList.text.includes("stored copies"), familyList.text);
    const info = await run(both, "cotal_channel_info", { channel });
    check("plugin info describes the history policy without implying an invented channel",
      !info.isError && info.text.includes("no shared registry entry") && !info.text.includes("invented"), info.text);

    const away = await start("away", [channel], [], [channel]);
    const readerId = away.id;
    await away.stop();
    const missed = await both.ep.multicast("post while away", { channel });
    if (process.argv.includes("--idle-five-minutes")) {
      await sleep(301_000);
      check("the reader stayed offline for more than five minutes after the post", Date.now() - missed.ts > 300_000);
    }
    const back = new MeshAgent(away.config);
    seats.push(back);
    back.on("error", () => {});
    await back.start();
    const caught = back.peekInbox("pull-only").filter((item) => item.id === missed.id);
    check("a returning reader gets the missed plugin post once as history without a wake",
      back.id === readerId && caught.length === 1 && caught[0].historical && caught[0].channel === channel && back.pendingWake() === 0);
    const history = await run(back, "cotal_inbox");
    const drained = await run(back, "cotal_inbox");
    check("the public inbox frames the missed post as history and drains it once",
      !history.isError && history.text.split("\n").some((line) => line.includes("(history)") && line.includes("post while away")) &&
      history.text.split("post while away").length === 2 && !drained.isError && !drained.text.includes("post while away"));
    await back.setChannelMode(channel, "quiet");
    chat.drainInbox();
    const ambient = await both.ep.multicast("quiet live post", { channel });
    const control = await both.ep.multicast("ordinary control", { channel: chatChannel });
    for (let i = 0; i < 50 && (!back.inboxCount() || !chat.inboxCount()); i++) await sleep(100);
    check("a quiet live plugin post remains available without a wake",
      back.peekInbox("pull-only").some((item) => item.id === ambient.id && !item.historical) && back.pendingWake() === 0);
    check("a CHAT wildcard wakes for ordinary chat alone despite a separate plugin read grant",
      chat.inboxCount() === 1 && chat.peekInbox("automatic")[0]?.id === control.id && chat.pendingWake() === 1);
  } finally {
    try { await Promise.all(seats.map((s) => s.stop())); } finally { await fixture.close(); }
  }
}
const EXPECTED_CELLS = process.argv.includes("--idle-five-minutes") ? 76 : 75;
const ran = pass + fail;
console.log(`\n${fail === 0 ? "PASS" : "FAIL"}: ${pass} passed, ${fail} failed`);
console.log(`SUITE COMPLETE: ${ran} cells`);
if (ran !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE: ran ${ran} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  process.exit(1);
}
process.exit(fail === 0 ? 0 : 1);
