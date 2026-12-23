/**
 * Access lowering cells (SPEC 15.4, live channel rows): the rows a principal's rules compile to, and
 * what the broker does with them.
 *
 *  A0  every (subject, action, name) of one fixture agrees between the compiled rows and evaluateAccess
 *  Y2  an author who holds proj.a.> inside a rule on proj.> gets the narrower pattern row and no wider one
 *  L1  a post forbid is a publish deny, and the post is refused
 *  L2  a read forbid is a subscribe deny: literal refused, wildcard admitted and filtered
 *  L3  an empty allow list is no channel access
 *  L4  with the plugin route on, a `>` read lowers to chat subjects only
 *  L5  a read forbid on an event channel denies its payload rail and drops the wide rows it overlaps
 *  L5b only an exact grant of an event channel reads a foreign payload rail
 *  B1  an exact read compiles to payload rows only for a principal with payload authority (N1-N6 refuse, P1-P3 confer)
 *  F1x a wildcard-first read forbid denies the payload rail of an exact grant it covers
 *  F1o a wildcard-first read forbid replaces the wide own-owner payload row
 *  F2  a non-agent profile refuses each of the five channel policy inputs
 *  L6  a channel-side tag condition and `same` give one literal row per matching name
 *  L6b a channel's existence changes no row
 *  L7  with no policy, every credential path mints the object it minted before, key by key against the recorded digests
 *  K1  an allowed concrete-filter history read and its fetch succeed on the broker (_access-history-live.ts)
 *  H2  no stream-wide DIRECT.GET or STREAM.MSG.GET on CHAT or the event payload stream: the broker refuses each
 *  G2  an observer and an admin minted with no governed input are the stock credential
 *  H1, F3-F6, D1, H4, G1, P4  the history, delivery-bind and governed rows (_access-history-cells.ts)
 *  H3  a governed observer's stream reads, refused by the broker (_access-history-live.ts)
 *  C1, C2, C3, C4  the call forbid lowering: rows, the profiles that carry request rows, the refusals, and the broker's own refusals (_access-call-cells.ts)
 *  X1  every signed credential that carries an endpoint request row is minted through permissionsFor or is on a named list, read from the syntax tree, and every file naming a request builder or subject function is classified (_access-call-census.ts)
 *  cell 88 to cell 90c  the rows under a forbid, through rule chains and with the plugin route on, each checked against evaluateAccess; cell 91 and cell 91b  sourcesAt for a principal outside the holders (_access-compile-cells.ts)
 *
 * Run: pnpm smoke:access-lowering   (needs nats-server on PATH for L1 and L2)
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, PermissionViolationError, type NatsConnection } from "@nats-io/transport-node";
import {
  channelCeiling, channelInAllow, channelRoute, chatSubject, chatStream, chatWildcard, createSpaceAuth, credsClaims, DEV_OWNER, eventPayloadStream, eventPayloadSubject,
  grantOverreach, historyReaderConsumer, HISTORY_READERS, isReachable, mintCreds, mintLifecycleUid, mintPublicUserJwt, newIdentity,
  permissionsFor, serverConfig, spacePrefix, type EpCaller, type MintOpts, type MintPrincipal,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { PROFILE_MINTS, SWEEP_SPACE } from "../../../packages/core/smoke/_profile-permissions.js";
import { historyRowCells } from "./_access-history-cells.js";
import { historyLiveCells } from "./_access-history-live.js";
import { callLiveCells, callRowCells } from "./_access-call-cells.js";
import { censusCell } from "./_access-call-census.js";
import { compileCells } from "./_access-compile-cells.js";
import { cutEffectCells } from "./_cut-effect-cells.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import {
  NON_AGENT_MINTS, a0Space, accessInput, addAgent, addAgentFrom, addPerson, addRule, addTag, agent, agentId, agentObject, aliceRule, channelId, channelObject,
  channelPattern, channelTags, completeRows, compileInput, emptyFixture, launch, mini, person, personId, standing,
  type Fixture, type Mini,
} from "./_access-lowering-fixture.js";
import { L7_RECORDED, keyedDiff } from "./_access-l7-recorded.js";
import {
  compileChannelRows, evaluateAccess, type AccessAction, type AccessPrincipal, type AccessQuery, type AccessTarget, type ChannelRows, type ChannelRowSet,
} from "../src/access-evaluator.js";
import { calloutPermissions, type SessionVerifier } from "../src/permissions.js";
import type { UserTokenActor, ValidatedUserToken } from "../src/token.js";

const { check, finish } = createSuite();
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const enc = (text: string) => new TextEncoder().encode(text);
const firstLine = (error: unknown): string => (error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error));

type Rows = { readonly pub: { readonly allow: string[]; readonly deny: string[] }; readonly sub: { readonly allow: string[]; readonly deny: string[] } };

function list(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) throw new Error("expected a list of strings");
  return value;
}

function rowsOf(permissions: Record<string, unknown>): Rows {
  const side = (key: string) => {
    const value = permissions[key];
    if (typeof value !== "object" || value === null) throw new Error(`permissions carry no ${key}`);
    return { allow: list(Reflect.get(value, "allow")), deny: list(Reflect.get(value, "deny")) };
  };
  return { pub: side("pub"), sub: side("sub") };
}

/** Assertions of one cell, counted and printed with the cell. */
type Ck = { eq(label: string, actual: unknown, expected: unknown): void; ok(label: string, condition: boolean): void };

async function cell(name: string, body: (ck: Ck) => Promise<void> | void): Promise<void> {
  let checked = 0;
  const ck: Ck = {
    eq(label, actual, expected) { checked++; assert.deepStrictEqual(actual, expected, label); },
    ok(label, condition) { checked++; assert.ok(condition, label); },
  };
  try {
    await body(ck);
    check(`${name}: ${checked} assertions`, true);
  } catch (error) {
    check(`${name}: failed after ${checked} assertions: ${firstLine(error)}`, false);
  }
}

const SPACE = "lowering";
const UID = "u".repeat(26);
const PR: MintPrincipal = { owner: DEV_OWNER, actor: "worker", connId: "conn0123456789abcdef", lifecycleUid: UID };

/** What the issuer hands the mint: the compiled rows as the plain MintOpts lists. */
function optsFor(rows: ChannelRows, plugin = false): MintOpts {
  return {
    ...(plugin ? { pluginChannelsEnabled: true } : {}),
    allowSubscribe: [...rows.read.exact], literalSubscribe: [...rows.read.literals, ...rows.read.patterns], denySubscribe: [...rows.read.deny],
    allowPublish: [...rows.post.exact], literalPublish: [...rows.post.literals, ...rows.post.patterns], denyPublish: [...rows.post.deny],
    eventActors: [...rows.eventActors],
  };
}

const compileFor = (m: Mini, ownerActors: readonly string[] = [], existing?: readonly string[]): ChannelRows =>
  completeRows(compileInput(m.f, ownerActors, existing), agent(m.self));

const sorted = (items: readonly string[]): string[] => [...items].sort();
const chatRows = (rows: readonly string[], space = SPACE): string[] => rows.filter(row => row.startsWith(`${spacePrefix(space)}.chat.`));

/** The rails are kept apart as the evaluator keeps them: with the plugin route on, a chat pattern matches no plugin channel. */
function rowAllows(set: ChannelRowSet, name: string, plugin: boolean): boolean {
  const covered = [...set.exact, ...set.literals].includes(name) || channelInAllow(set.patterns, name, plugin);
  return covered && !channelInAllow(set.deny, name, plugin);
}

// ---- A0 ----------------------------------------------------------------------------------------

await cell("A0 agreement with evaluateAccess", ck => {
  const { f, subjects, names } = a0Space();
  const actions = ["read", "post"] as const satisfies readonly AccessAction[];
  const queries: AccessQuery[] = [];
  for (const s of subjects) for (const action of actions) for (const name of names) queries.push({ subject: agent(s.agentUid), action, object: channelObject(name) });
  const decisions = evaluateAccess(accessInput(f, queries));
  ck.eq("one decision per query", decisions.length, queries.length);
  const breaches: string[] = [], denied: string[] = [], kinds = new Set<string>();
  let allowedBoth = 0, deniedBoth = 0, i = 0;
  for (const s of subjects) {
    kinds.add(compileChannelRows(compileInput(f), agent(s.agentUid)).kind);
    const rows = completeRows(compileInput(f), agent(s.agentUid));
    for (const action of actions) for (const name of names) {
      const decision = decisions[i++];
      assert.ok(decision !== undefined, "decision present");
      const compiled = rowAllows(rows[action], name, f.plugin);
      const label = `${s.label} ${action} ${name}`;
      if (compiled && !decision.allowed) breaches.push(`${label} (evaluateAccess: ${decision.reason})`);
      else if (!compiled && decision.allowed) denied.push(label);
      else if (compiled) allowedBoth++;
      else deniedBoth++;
    }
  }
  console.log(`    A0 checked ${queries.length} (subject, action, name): ${allowedBoth} allowed by both, ${deniedBoth} denied by both, ${denied.length} rows-deny only, ${breaches.length} breaches`);
  ck.eq("every subject compiles complete", [...kinds], ["complete"]);
  ck.eq("(i) no name the rows allow that evaluateAccess denies", breaches, []);
  ck.eq("(ii) no name the rows deny that evaluateAccess allows", denied, []);
  ck.ok("both outcomes occur", allowedBoth > 0 && deniedBoth > 0);
  const y1 = subjects.find(s => s.label === "y1");
  assert.ok(y1 !== undefined, "y1 is in the fixture");
  ck.eq("y1, whose author holds two sub-patterns of team.>, gets both", completeRows(compileInput(f), agent(y1.agentUid)).read.patterns, ["team.a.>", "team.b.>"]);
});

// ---- Y2 ----------------------------------------------------------------------------------------

const N1_NAMES = ["proj.a.x", "proj.a.ghost", "proj.a.b.c", "proj.a", "proj.b.x", "proj.b.a.y", "proj.x", "proj.b"];

await cell("Y2 an author who holds proj.a.> inside a rule on proj.> gets the narrower row", ck => {
  const { f, subjects } = a0Space();
  const y2 = subjects.find(s => s.label === "y2");
  assert.ok(y2 !== undefined, "y2 is in the fixture");
  ck.eq("the compile is complete", compileChannelRows(compileInput(f), agent(y2.agentUid)).kind, "complete");
  const rows = completeRows(compileInput(f), agent(y2.agentUid));
  ck.eq("the one read pattern is the narrower one", rows.read.patterns, ["proj.a.>"]);
  ck.ok("no read row is the wider pattern", ![...rows.read.patterns, ...rows.read.literals, ...rows.read.exact].includes("proj.>"));
  ck.eq("no exact, literal or deny read row, and no post row", [rows.read.exact, rows.read.literals, rows.read.deny, rows.post], [[], [], [], { exact: [], literals: [], patterns: [], deny: [] }]);
  const queries: AccessQuery[] = N1_NAMES.map(name => ({ subject: agent(y2.agentUid), action: "read", object: channelObject(name) }));
  const decisions = evaluateAccess(accessInput(f, queries));
  ck.eq("one decision per name", decisions.length, N1_NAMES.length);
  const disagree: string[] = [];
  let allowed = 0;
  decisions.forEach((decision, i) => {
    const name = N1_NAMES[i] ?? "";
    if (rowAllows(rows.read, name, f.plugin) !== decision.allowed) disagree.push(`${name} (evaluateAccess: ${decision.reason})`);
    if (decision.allowed) allowed++;
  });
  console.log(`    N1 checked ${N1_NAMES.length} names under proj.>: ${allowed} allowed by evaluateAccess, ${disagree.length} disagreements`);
  ck.eq("the rows and evaluateAccess agree on every name", disagree, []);
  ck.eq("the allowed names are those under proj.a.>", N1_NAMES.filter((_, i) => decisions[i]?.allowed === true), ["proj.a.x", "proj.a.ghost", "proj.a.b.c"]);
});

// ---- the broker, for L1 and L2 ----------------------------------------------------------------

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const brokerSpace = `lowering-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(brokerSpace);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);
const conns: NatsConnection[] = [];

type Live = { readonly nc: NatsConnection; readonly inboxPrefix: string; readonly violations: { operation: string; subject: string }[] };

async function open(creds: string, id: string): Promise<Live> {
  const inboxPrefix = `_INBOX_${id}`;
  const nc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(creds)), inboxPrefix, maxReconnectAttempts: 0 });
  conns.push(nc);
  const live: Live = { nc, inboxPrefix, violations: [] };
  void (async () => {
    for await (const status of nc.status())
      if (status.type === "error" && status.error instanceof PermissionViolationError) live.violations.push({ operation: status.error.operation, subject: status.error.subject });
  })().catch(() => {});
  return live;
}

const violated = (live: Live, operation: string, subject: string): boolean => live.violations.some(v => v.operation === operation && v.subject === subject);

try {
  await awaitBrokerReady(() => isReachable(SERVERS), { servers: SERVERS, attempts: 50, delayMs: 200 });

  await cell("L1 a post forbid is a publish deny", async ck => {
    const m = mini();
    aliceRule(m, "post", channelPattern("work.>"), "may");
    aliceRule(m, "post", channelId("work.locked"), "may-not");
    const rows = compileFor(m);
    ck.eq("post patterns", rows.post.patterns, ["work.>"]);
    ck.eq("post deny", rows.post.deny, ["work.locked"]);
    const id = newIdentity();
    const creds = await mintCreds(auth, id, "agent", { lifecycleUid: mintLifecycleUid(), ...optsFor(rows) });
    const allowedSubject = chatSubject(brokerSpace, DEV_OWNER, id.id, "work.open");
    const deniedSubject = chatSubject(brokerSpace, DEV_OWNER, id.id, "work.locked");
    ck.ok("the publish deny is the routed subject, scoped to the sender like the allow row", (credsClaims(creds).nats?.pub?.deny ?? []).includes(deniedSubject));
    const live = await open(creds, id.id);
    live.nc.publish(allowedSubject, enc("ok"));
    await live.nc.flush();
    await wait(300);
    ck.ok("the allowed post draws no violation", live.violations.length === 0);
    live.nc.publish(deniedSubject, enc("no"));
    await live.nc.flush().catch(() => {});
    await wait(400);
    ck.ok("the denied post is a permissions violation on its subject", violated(live, "publish", deniedSubject));
    ck.ok("no other subject was refused", live.violations.every(v => v.subject === deniedSubject));
  });

  await cell("L2 a read forbid is a subscribe deny", async ck => {
    const m = mini();
    aliceRule(m, "read", channelPattern("work.>"), "may");
    aliceRule(m, "read", channelId("work.locked"), "may-not");
    const rows = compileFor(m);
    ck.eq("read patterns", rows.read.patterns, ["work.>"]);
    ck.eq("read deny", rows.read.deny, ["work.locked"]);
    const readerId = newIdentity(), posterId = newIdentity();
    const reader = await open(await mintCreds(auth, readerId, "agent", { lifecycleUid: mintLifecycleUid(), ...optsFor(rows) }), readerId.id);
    const poster = await open(await mintCreds(auth, posterId, "operator"), posterId.id);
    const literal = chatSubject(brokerSpace, "*", "*", "work.locked");
    const wildcard = chatSubject(brokerSpace, "*", "*", "work.>");
    const delivered: string[] = [];
    reader.nc.subscribe(literal, { callback: () => {} });
    await reader.nc.flush().catch(() => {});
    await wait(400);
    ck.ok("a literal subscribe to the denied channel is refused", violated(reader, "subscription", literal));
    const refusedBefore = reader.violations.length;
    reader.nc.subscribe(wildcard, { callback: (error, msg) => { if (error === null) delivered.push(msg.subject); } });
    await reader.nc.flush();
    await wait(400);
    ck.eq("a wildcard subscribe over the deny is admitted", reader.violations.length, refusedBefore);
    const lockedSubject = chatSubject(brokerSpace, DEV_OWNER, posterId.id, "work.locked");
    const openSubject = chatSubject(brokerSpace, DEV_OWNER, posterId.id, "work.open");
    poster.nc.publish(lockedSubject, enc("denied"));
    poster.nc.publish(openSubject, enc("allowed"));
    await poster.nc.flush();
    await wait(600);
    console.log(`    L2 delivered ${delivered.length} message(s): ${delivered.join(", ")}`);
    ck.eq("only the allowed message is delivered; the denied one is filtered", delivered, [openSubject]);
  });

  await historyLiveCells({ auth, space: brokerSpace, servers: SERVERS, open, cell });
  await callLiveCells({ auth, space: brokerSpace, servers: SERVERS, open, cell });
} finally {
  for (const nc of conns) await nc.close().catch(() => {});
  await killAndAwaitExit(srv);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}

// ---- L3 ----------------------------------------------------------------------------------------

await cell("L3 an empty allow list is no channel access", ck => {
  const m = mini();
  const rows = compileFor(m);
  const empty: ChannelRowSet = { exact: [], literals: [], patterns: [], deny: [] };
  ck.eq("read rows", rows.read, empty);
  ck.eq("post rows", rows.post, empty);
  const permissions = rowsOf(permissionsFor("agent", SPACE, PR, { ...optsFor(rows), allowSubscribe: [], allowPublish: [], lifecycleUid: UID }));
  ck.eq("no live channel row", chatRows(permissions.sub.allow), []);
  ck.eq("no publish channel row", chatRows(permissions.pub.allow), []);
  ck.eq("no history create row", permissions.pub.allow.filter(row => row.includes(`CONSUMER.CREATE.${chatStream(SPACE)}.`)), []);
  ck.ok("no row is an unrestricted grant", ![...permissions.sub.allow, ...permissions.pub.allow].some(row => row === ">" || row === `${spacePrefix(SPACE)}.chat.>`));
  ck.eq("no subscribe deny", permissions.sub.deny, []);
});

// ---- L4 ----------------------------------------------------------------------------------------

await cell("L4 with the plugin route on, > lowers to chat subjects only", ck => {
  const m = mini(true);
  aliceRule(m, "read", channelPattern(">"), "may");
  aliceRule(m, "read", channelPattern("ext.linear.>"), "may-not");
  const rows = compileFor(m);
  ck.eq("read patterns", rows.read.patterns, [">"]);
  ck.eq("read deny", rows.read.deny, ["ext.linear.>"]);
  const permissions = rowsOf(permissionsFor("agent", SPACE, PR, { ...optsFor(rows, true), lifecycleUid: UID }));
  const extFamily = `${spacePrefix(SPACE)}.ext.`;
  ck.ok("the chat row for > is present", permissions.sub.allow.includes(chatSubject(SPACE, "*", "*", ">")));
  ck.eq("no ext subject in any allow row", [...permissions.sub.allow, ...permissions.pub.allow].filter(row => row.includes(extFamily)), []);
  ck.ok("the ext.linear.> forbid is a subscribe deny on the ext rail", permissions.sub.deny.includes(channelRoute(SPACE, "*", "*", "ext.linear.>", "isolated").subject));
});

// ---- L5 and L5b --------------------------------------------------------------------------------

function eventFixture(): { m: Mini; other: string; ownerActors: string[] } {
  const m = mini();
  return { m, other: addPerson(m.f), ownerActors: ["w1", "w2", "w3"] };
}

const eventName = (owner: string, actor: string): string => `events.${owner}.${actor}`;

function evpCreates(pub: readonly string[], space: string, subject: string): string[] {
  return pub.filter(row => row.startsWith(`$JS.API.CONSUMER.CREATE.${eventPayloadStream(space)}.`) && row.endsWith(`.${subject}`));
}

await cell("L5 a read forbid on an event channel", ck => {
  const { m, other, ownerActors } = eventFixture();
  aliceRule(m, "read", channelId(eventName(other, "a2")), "may");
  aliceRule(m, "read", channelId(eventName(other, "a3")), "may");
  aliceRule(m, "read", channelId(eventName(other, "a2")), "may-not");
  const foreign = compileFor(m, ownerActors);
  const permissions = rowsOf(permissionsFor("agent", SPACE, PR, { ...optsFor(foreign), lifecycleUid: UID }));
  const a2 = eventPayloadSubject(SPACE, other, "a2"), a3 = eventPayloadSubject(SPACE, other, "a3");
  ck.ok("events.<owner>.<actor> denies the payload subject", permissions.sub.deny.includes(a2));
  ck.eq("the denied actor has no payload reader row", [permissions.sub.allow.includes(a2), evpCreates(permissions.pub.allow, SPACE, a2).length], [false, 0]);
  ck.eq("the allowed actor keeps its reader rows", [permissions.sub.allow.includes(a3), evpCreates(permissions.pub.allow, SPACE, a3).length], [true, HISTORY_READERS]);

  const all = mini();
  aliceRule(all, "read", channelPattern("events.>"), "may-not");
  const wide = rowsOf(permissionsFor("agent", SPACE, PR, { ...optsFor(compileFor(all, ownerActors)), lifecycleUid: UID }));
  ck.ok("events.> denies cotal.<space>.evp.>", wide.sub.deny.includes(`${spacePrefix(SPACE)}.evp.>`));

  const star = mini();
  aliceRule(star, "read", channelPattern(`events.${other}.*`), "may-not");
  const starRows = rowsOf(permissionsFor("agent", SPACE, PR, { ...optsFor(compileFor(star, ownerActors)), lifecycleUid: UID }));
  ck.ok("events.<owner>.* denies the evp wildcard of that owner", starRows.sub.deny.includes(eventPayloadSubject(SPACE, other, "*")));

  const own = mini();
  const mine: MintPrincipal = { ...PR, owner: own.alice };
  aliceRule(own, "read", channelId(eventName(own.alice, "w2")), "may-not");
  const ownRows = compileFor(own, ownerActors);
  ck.eq("the compile leaves the other actors open", [...ownRows.eventActors], ["w1", "w3"]);
  const ownPerms = rowsOf(permissionsFor("agent", SPACE, mine, { ...optsFor(ownRows), lifecycleUid: UID }));
  const wideRow = eventPayloadSubject(SPACE, mine.owner, "*");
  ck.eq("the wide own-owner payload row and its creates are omitted", [ownPerms.sub.allow.includes(wideRow), evpCreates(ownPerms.pub.allow, SPACE, wideRow).length], [false, 0]);
  ck.eq("per-actor payload rows are issued for the allowed actors", ["w1", "w3"].map(actor => ownPerms.sub.allow.includes(eventPayloadSubject(SPACE, mine.owner, actor))), [true, true]);
  ck.ok("the denied actor gets none", !ownPerms.sub.allow.includes(eventPayloadSubject(SPACE, mine.owner, "w2")));
  ck.ok("and its payload subject is denied", ownPerms.sub.deny.includes(eventPayloadSubject(SPACE, mine.owner, "w2")));
  const interactive = rowsOf(permissionsFor("agent", SPACE, { ...mine, readerId: "reader0123456789ab" }, { ...optsFor(ownRows), lifecycleUid: UID, ledgerKind: "interactive" }));
  const wideEvents = chatSubject(SPACE, mine.owner, "*", `events.${mine.owner}.*`);
  ck.ok("an interactive row's wide event subscribe is omitted", !interactive.sub.allow.includes(wideEvents));
  ck.eq("and replaced by one row per allowed actor", ["w1", "w3"].map(actor => interactive.sub.allow.includes(chatSubject(SPACE, mine.owner, "*", eventName(mine.owner, actor)))), [true, true]);

  const admin = rowsOf(permissionsFor("admin", SPACE, PR, {}));
  ck.ok("with no policy the admin row is still the wide evp subscribe", admin.sub.allow.includes(`${spacePrefix(SPACE)}.evp.>`));
});

await cell("L5b only an exact grant reads a foreign payload rail", ck => {
  const { m, other } = eventFixture();
  const name = eventName(other, "a2");
  addTag(m.f, channelObject(name), "kind:ev", m.alice);
  addTag(m.f, channelObject(name), "team:x", m.alice);
  addTag(m.f, agentObject(m.self), "team:x", m.alice);
  aliceRule(m, "read", channelTags("kind:ev"), "may");
  aliceRule(m, "read", channelPattern("events.>"), "may", ["team"]);
  aliceRule(m, "read", channelPattern("events.>"), "may");
  const rows = compileFor(m);
  ck.eq("the tag condition and same give the name as literals", [rows.read.exact.length, rows.read.literals.includes(name)], [0, true]);
  ck.ok("the pattern grant is a pattern row", rows.read.patterns.includes("events.>"));
  const evp = eventPayloadSubject(SPACE, other, "a2");
  const lowered = rowsOf(permissionsFor("agent", SPACE, PR, { ...optsFor(rows), lifecycleUid: UID }));
  ck.ok("the chat row for the literal is present", lowered.sub.allow.includes(chatSubject(SPACE, "*", "*", name)));
  ck.eq("no evp subscribe row and no EVP consumer create for it", [lowered.sub.allow.includes(evp), evpCreates(lowered.pub.allow, SPACE, evp).length], [false, 0]);

  const exact = mini();
  aliceRule(exact, "read", channelId(name), "may");
  const exactRows = compileFor(exact);
  ck.eq("an exact grant compiles as exact", [...exactRows.read.exact], [name]);
  const granted = rowsOf(permissionsFor("agent", SPACE, PR, { ...optsFor(exactRows), lifecycleUid: UID }));
  ck.eq("an exact grant gives the evp subscribe row and the EVP creates", [granted.sub.allow.includes(evp), evpCreates(granted.pub.allow, SPACE, evp).length], [true, HISTORY_READERS]);
  ck.eq("the reader names are the connection's", evpCreates(granted.pub.allow, SPACE, evp).map(row => row.split(".")[5]).sort(),
    Array.from({ length: HISTORY_READERS }, (_, i) => historyReaderConsumer(PR.connId, i)).sort());
});

// ---- B1 ----------------------------------------------------------------------------------------

type B1Want = { readonly exact: readonly string[]; readonly literals: readonly string[]; readonly patterns: readonly string[] };

const eventsPattern: AccessTarget = { kind: "channel", pattern: "events.>" };
const exactTarget = (name: string): AccessTarget => ({ kind: "channel", id: name });

/** owner_o, a plain member who reads `events.>`, and the name `events.<owner_o>.bot`. */
function b1Space(): { f: Fixture; owner: string; name: string } {
  const f = emptyFixture();
  const owner = addPerson(f);
  standing(f, person(owner), "read", eventsPattern);
  return { f, owner, name: eventName(owner, "bot") };
}

function b1Check(ck: Ck, label: string, f: Fixture, name: string, subject: AccessPrincipal, credentialOwner: string, want: B1Want): void {
  const [decision] = evaluateAccess(accessInput(f, [{ subject, action: "read", object: channelObject(name) }]));
  ck.eq(`${label}: evaluateAccess allows the read`, [decision?.allowed, decision?.reason], [true, "granted"]);
  const rows = completeRows(compileInput(f), subject);
  ck.eq(`${label}: exact, literal and pattern rows`, [[...rows.read.exact], [...rows.read.literals], [...rows.read.patterns]], [want.exact, want.literals, want.patterns]);
  ck.eq(`${label}: no read deny`, [...rows.read.deny], []);
  const lowered = rowsOf(permissionsFor("agent", SPACE, { ...PR, owner: credentialOwner }, { ...optsFor(rows), lifecycleUid: UID }));
  const evp = eventPayloadSubject(SPACE, name.split(".")[1] ?? "", "bot");
  const payload = want.exact.includes(name);
  ck.ok(`${label}: the chat row for the name is present`, lowered.sub.allow.includes(chatSubject(SPACE, "*", "*", name)));
  ck.eq(`${label}: evp subscribe row and EVP creates`, [lowered.sub.allow.includes(evp), evpCreates(lowered.pub.allow, SPACE, evp).length], [payload, payload ? HISTORY_READERS : 0]);
  console.log(`    ${label} checked ${name}: exact ${JSON.stringify(want.exact)}, literals ${JSON.stringify(want.literals)}, evp row ${payload}`);
}

const refused = (name: string): B1Want => ({ exact: [], literals: [name], patterns: [] });
const conferred = (name: string): B1Want => ({ exact: [name], literals: [], patterns: [] });

await cell("N1 a pattern holder's own exact rule confers no payload read", ck => {
  const { f, name } = b1Space();
  const q = addPerson(f);
  standing(f, person(q), "read", eventsPattern);
  addRule(f, { who: personId(q), action: "read", which: channelId(name), effect: "may", author: person(q), authorOwner: q, reach: "space" });
  b1Check(ck, "N1", f, name, person(q), q, { exact: [], literals: [name], patterns: ["events.>"] });
});

await cell("N2 a pattern holder's exact rule for its agent confers no payload read", ck => {
  const { f, name } = b1Space();
  const q = addPerson(f);
  standing(f, person(q), "read", eventsPattern);
  const x = addAgent(f, q);
  addRule(f, { who: agentId(x), action: "read", which: channelId(name), effect: "may", author: person(q), authorOwner: q });
  b1Check(ck, "N2", f, name, agent(x), q, refused(name));
});

await cell("N3 the represented owner is bounded", ck => {
  const { f, owner, name } = b1Space();
  const r = addPerson(f);
  standing(f, person(r), "read", eventsPattern);
  const y = addAgent(f, r);
  addRule(f, { who: agentId(y), action: "read", which: channelId(name), effect: "may", author: person(owner), authorOwner: owner, reach: "space" });
  b1Check(ck, "N3", f, name, agent(y), r, refused(name));
});

await cell("N4 a launch grant is bounded by its spawner", ck => {
  const { f, name } = b1Space();
  const m = addPerson(f), q = addPerson(f);
  standing(f, person(m), "read", exactTarget(name));
  standing(f, person(q), "read", eventsPattern);
  const s1 = addAgent(f, q);
  standing(f, agent(s1), "read", eventsPattern);
  const l = addAgent(f, m, [s1]);
  launch(f, agent(l), "read", exactTarget(name));
  b1Check(ck, "N4", f, name, agent(l), m, refused(name));
});

await cell("N5 a launch grant is bounded by its represented owner", ck => {
  const { f, name } = b1Space();
  const q = addPerson(f);
  standing(f, person(q), "read", eventsPattern);
  const l2 = addAgentFrom(f, q, [{ kind: "person", id: q }]);
  launch(f, agent(l2), "read", exactTarget(name));
  b1Check(ck, "N5", f, name, agent(l2), q, refused(name));
});

await cell("N6 an exact rule with same confers no payload read", ck => {
  const { f, name } = b1Space();
  const o = addPerson(f, true);
  standing(f, person(o), "read", eventsPattern);
  const a = addAgent(f, o);
  addTag(f, channelObject(name), "team:x", o);
  addTag(f, agentObject(a), "team:x", o);
  addRule(f, { who: agentId(a), action: "read", which: channelId(name), effect: "may", author: person(o), authorOwner: o, same: ["team"] });
  b1Check(ck, "N6", f, name, agent(a), o, refused(name));
});

await cell("P1 a standing exact grant confers the payload read", ck => {
  const { f, name } = b1Space();
  const r = addPerson(f);
  const z = addAgent(f, r);
  standing(f, agent(z), "read", exactTarget(name));
  b1Check(ck, "P1", f, name, agent(z), r, conferred(name));
});

await cell("P2 a rule chain rooted in a standing exact grant confers the payload read", ck => {
  const { f, owner, name } = b1Space();
  const s = addPerson(f);
  standing(f, person(s), "read", exactTarget(name));
  const w = addAgent(f, s);
  addRule(f, { who: agentId(w), action: "read", which: channelId(name), effect: "may", author: person(owner), authorOwner: owner, reach: "space" });
  b1Check(ck, "P2", f, name, agent(w), s, conferred(name));
});

await cell("P3 a launch grant within both bounds confers the payload read", ck => {
  const { f, name } = b1Space();
  const m = addPerson(f);
  standing(f, person(m), "read", exactTarget(name));
  const s2 = addAgent(f, m);
  standing(f, agent(s2), "read", exactTarget(name));
  const l3 = addAgent(f, m, [s2]);
  launch(f, agent(l3), "read", exactTarget(name));
  b1Check(ck, "P3", f, name, agent(l3), m, conferred(name));
});

// ---- F1 ----------------------------------------------------------------------------------------

const evpDenies = (deny: readonly string[]): string[] => deny.filter(row => row.startsWith(`${spacePrefix(SPACE)}.evp.`));

const F1_EXACT: readonly (readonly [string, string])[] = [
  ["*.alice.bot", eventPayloadSubject(SPACE, "alice", "bot")],
  ["*.>", `${spacePrefix(SPACE)}.evp.>`],
  ["*.*.bot", `${spacePrefix(SPACE)}.evp.*.bot`],
];

await cell("F1x a wildcard-first forbid denies the payload rail of an exact grant", ck => {
  const name = eventName("alice", "bot");
  const evp = eventPayloadSubject(SPACE, "alice", "bot");
  const granted = rowsOf(permissionsFor("agent", SPACE, PR, { allowSubscribe: [name], lifecycleUid: UID }));
  ck.eq("control: with no forbid the exact grant has its subscribe row and EVP creates", [granted.sub.allow.includes(evp), evpCreates(granted.pub.allow, SPACE, evp).length], [true, HISTORY_READERS]);
  for (const [forbid, deny] of F1_EXACT) {
    const rows = rowsOf(permissionsFor("agent", SPACE, PR, { allowSubscribe: [name], denySubscribe: [forbid], lifecycleUid: UID }));
    ck.eq(`${forbid} gives the one evp deny`, evpDenies(rows.sub.deny), [deny]);
    ck.eq(`${forbid} omits the exact payload row and its EVP creates`, [rows.sub.allow.includes(evp), evpCreates(rows.pub.allow, SPACE, evp).length], [false, 0]);
  }
  console.log(`    F1x checked ${F1_EXACT.length} wildcard-first forbids against ${name}`);
});

type OwnCase = { readonly forbid: string; readonly actors: readonly string[]; readonly deny: string; readonly open: readonly string[] };

const F1_OWN_OWNER = "owner_a";
const F1_OWN: readonly OwnCase[] = [
  { forbid: `*.${F1_OWN_OWNER}.w2`, actors: ["w1", "w2", "w3"], deny: eventPayloadSubject(SPACE, F1_OWN_OWNER, "w2"), open: ["w1", "w3"] },
  { forbid: "*.>", actors: ["w1", "w2", "w3"], deny: `${spacePrefix(SPACE)}.evp.>`, open: [] },
  { forbid: "*.*.bot", actors: ["w1", "bot", "w3"], deny: `${spacePrefix(SPACE)}.evp.*.bot`, open: ["w1", "w3"] },
];

await cell("F1o a wildcard-first forbid replaces the wide own-owner payload row", ck => {
  const mine: MintPrincipal = { ...PR, owner: F1_OWN_OWNER };
  const wide = eventPayloadSubject(SPACE, F1_OWN_OWNER, "*");
  const control = rowsOf(permissionsFor("agent", SPACE, mine, { eventActors: ["w1", "w2", "w3"], lifecycleUid: UID }));
  ck.eq("control: with no forbid the wide row and its EVP creates are issued", [control.sub.allow.includes(wide), evpCreates(control.pub.allow, SPACE, wide).length], [true, HISTORY_READERS]);
  for (const { forbid, actors, deny, open } of F1_OWN) {
    const rows = rowsOf(permissionsFor("agent", SPACE, mine, { denySubscribe: [forbid], eventActors: [...actors], lifecycleUid: UID }));
    ck.eq(`${forbid} gives the one evp deny`, evpDenies(rows.sub.deny), [deny]);
    ck.eq(`${forbid} omits the wide own-owner row and its EVP creates`, [rows.sub.allow.includes(wide), evpCreates(rows.pub.allow, SPACE, wide).length], [false, 0]);
    for (const actor of actors) {
      const row = eventPayloadSubject(SPACE, F1_OWN_OWNER, actor);
      const kept = open.includes(actor);
      ck.eq(`${forbid}: ${actor} ${kept ? "keeps" : "has no"} payload row and creates`, [rows.sub.allow.includes(row), evpCreates(rows.pub.allow, SPACE, row).length], [kept, kept ? HISTORY_READERS : 0]);
    }
    const interactive = rowsOf(permissionsFor("agent", SPACE, { ...mine, readerId: "reader0123456789ab" }, { denySubscribe: [forbid], eventActors: [...actors], lifecycleUid: UID, ledgerKind: "interactive" }));
    ck.ok(`${forbid}: the interactive wide event subscribe is omitted, as the payload row is`, !interactive.sub.allow.includes(chatSubject(SPACE, F1_OWN_OWNER, "*", `events.${F1_OWN_OWNER}.*`)));
  }
  console.log(`    F1o checked ${F1_OWN.length} wildcard-first forbids against ${wide}`);
});

// ---- F2 ----------------------------------------------------------------------------------------

const F2_INPUTS: readonly (readonly [string, MintOpts])[] = [
  ["denySubscribe", { denySubscribe: ["work.locked"] }],
  ["denyPublish", { denyPublish: ["work.locked"] }],
  ["literalSubscribe", { literalSubscribe: ["work.open"] }],
  ["literalPublish", { literalPublish: ["work.open"] }],
  ["eventActors", { eventActors: ["w1"] }],
];

function throws(make: () => unknown): string | null {
  try {
    make();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

for (const [input, extra] of F2_INPUTS) {
  await cell(`F2 ${input} is refused off the agent profile`, ck => {
    const checked: string[] = [], excluded: string[] = [], unrefused: string[] = [], unnamed: string[] = [];
    for (const [profile, mint] of Object.entries(NON_AGENT_MINTS)) {
      if (throws(() => mint({})) !== null) { excluded.push(profile); continue; }
      checked.push(profile);
      const message = throws(() => mint(extra));
      if (message === null) unrefused.push(profile);
      else if (!message.startsWith("permissionsFor:") || !message.includes(input)) unnamed.push(`${profile}: ${message.split("\n")[0]}`);
    }
    console.log(`    F2 ${input} checked ${checked.length} profiles, excluded [${excluded.join(", ")}]`);
    ck.eq("only endpoint-serve, which never mints through permissionsFor, is excluded", excluded, ["endpoint-serve"]);
    ck.eq("every other non-agent profile is checked", checked.length, Object.keys(NON_AGENT_MINTS).length - 1);
    ck.eq("no checked profile mints with the input", unrefused, []);
    ck.eq("every refusal is a permissionsFor error that names the input", unnamed, []);
    ck.ok("control: the agent profile still mints with it", throws(() => permissionsFor("agent", SPACE, PR, { ...extra, lifecycleUid: UID })) === null);
  });
}

// ---- L6 and L6b --------------------------------------------------------------------------------

function literalFixture(): Mini {
  const m = mini();
  const alice = m.alice;
  addTag(m.f, agentObject(m.self), "project:checkout", alice);
  for (const [name, tag] of [["ops.alpha", "area:ops"], ["ops.beta", "area:ops"], ["c.one", "project:checkout"], ["c.two", "project:checkout"], ["c.three", "project:other"]] as const)
    addTag(m.f, channelObject(name), tag, alice);
  aliceRule(m, "read", channelTags("area:ops"), "may");
  aliceRule(m, "read", channelPattern("c.>"), "may", ["project"]);
  aliceRule(m, "post", channelTags("area:ops"), "may");
  return m;
}

await cell("L6 a channel-side tag condition and same give literal rows", ck => {
  const m = literalFixture();
  const rows = compileFor(m, [], ["ops.alpha", "c.one"]);
  ck.eq("read literals, with or without a channel", sorted(rows.read.literals), ["c.one", "c.two", "ops.alpha", "ops.beta"]);
  ck.eq("post literals", sorted(rows.post.literals), ["ops.alpha", "ops.beta"]);
  ck.eq("no pattern row", [rows.read.patterns, rows.post.patterns], [[], []]);
  ck.eq("no exact row and no deny", [rows.read.exact, rows.read.deny, rows.post.exact, rows.post.deny], [[], [], [], []]);
  const permissions = rowsOf(permissionsFor("agent", SPACE, PR, { ...optsFor(rows), lifecycleUid: UID }));
  ck.eq("one live subscribe row per name", sorted(chatRows(permissions.sub.allow)), sorted(rows.read.literals.map(name => chatSubject(SPACE, "*", "*", name))));
  ck.eq("one publish row per name", sorted(chatRows(permissions.pub.allow)), sorted(rows.post.literals.map(name => chatSubject(SPACE, PR.owner, PR.actor, name))));
  ck.ok("no wildcard channel row", ![...chatRows(permissions.sub.allow), ...chatRows(permissions.pub.allow)].some(row => row.endsWith(".>") || row.endsWith(".*")));
});

await cell("L6b a channel's appearance changes no row", ck => {
  const m = literalFixture();
  const without = compileFor(m, [], ["ops.alpha"]);
  const withFresh = compileFor(m, [], ["ops.alpha", "c.fresh", "ops.fresh"]);
  const none = compileFor(m);
  ck.eq("rows with an extra existing channel are byte-identical", JSON.stringify(withFresh), JSON.stringify(without));
  ck.eq("and with no existing-channel input at all", JSON.stringify(none), JSON.stringify(without));
});

// ---- L7 ----------------------------------------------------------------------------------------

function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canon(Reflect.get(value, key))}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

const sha = (value: unknown): string => createHash("sha256").update(canon(value)).digest("hex");
const natsRows = (nats: unknown): unknown => (typeof nats === "object" && nats !== null ? { pub: Reflect.get(nats, "pub"), sub: Reflect.get(nats, "sub") } : null);
function natsOfJwt(jwt: string): unknown {
  const claims: unknown = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
  return typeof claims === "object" && claims !== null ? Reflect.get(claims, "nats") : null;
}

const L7_OWNER = `u_${"a".repeat(26)}`;
const L7_IID = "i".repeat(26);
const L7_SESSION = "s".repeat(26);
const L7_CALLER: EpCaller = { owner: DEV_OWNER, actor: "workerseat", uid: UID };
const SESSION_END = 4_102_444_800;

function bearer(act: Partial<UserTokenActor>, scope: string[]): ValidatedUserToken {
  return {
    owner: L7_OWNER, space: SPACE, scope: [], ver: 2, exp: Math.floor(Date.now() / 1000) + 3600,
    act: { owner: L7_OWNER, actor: "worker", lifecycleUid: UID, scope, ...act },
  };
}

const verifySession: SessionVerifier = async (_principal, claim) => ({ endpoint: claim.endpoint, sessionId: claim.sessionId, epoch: claim.epoch, exp: SESSION_END });
const callout = calloutPermissions(
  (t) => ({ allowSubscribe: ["general", "ops.>"], allowPublish: ["general"], lifecycleUid: UID, scope: t.act.scope ?? [] }),
  async () => {}, verifySession, undefined, undefined, ({ mint }) => Promise.resolve(mint()),
);
const viaCallout = (act: Partial<UserTokenActor>, scope: string[]) => async (): Promise<unknown> => callout(bearer(act, scope), PR.connId, "reader0123456789ab");

const mintedAuth = await createSpaceAuth("l7space");
const mintedRows = async (): Promise<unknown> => {
  const id = newIdentity();
  const creds = await mintCreds(mintedAuth, id, "agent", { lifecycleUid: UID, principal: { owner: DEV_OWNER, actor: "worker" }, allowSubscribe: ["general"], allowPublish: ["general"] });
  return canon(natsRows(credsClaims(creds).nats)).replaceAll(id.id, "<id>");
};
const publicRows = async (): Promise<unknown> => {
  const id = newIdentity();
  const { jwt } = await mintPublicUserJwt(mintedAuth, id.id, "session-ledger", { principal: { owner: DEV_OWNER, actor: "ledger" }, lifecycleUid: UID, sessionLedger: { instanceId: L7_IID } });
  return canon(natsRows(natsOfJwt(jwt))).replaceAll(id.id, "<id>");
};

const L7_SITES: readonly (readonly [string, () => Promise<unknown>])[] = [
  ["permissions.ts session-caller", viaCallout({ view: "session-caller", session: { endpoint: "manager", sessionId: L7_SESSION, epoch: 7, exp: SESSION_END } }, [])],
  ["permissions.ts transfer-writer", viaCallout({ view: "transfer-writer", transferWriter: { instanceId: L7_IID, hex: "0".repeat(64) } }, ["admin"])],
  ["permissions.ts channel-purger", viaCallout({ view: "channel-purger" }, ["admin"])],
  ["permissions.ts dm-reader", viaCallout({ view: "dm-reader" }, [])],
  ["permissions.ts manager-caller", viaCallout({ view: "manager-caller", managerInstanceId: L7_IID }, ["spawn"])],
  ["permissions.ts view", viaCallout({ view: "admin" }, ["admin"])],
  ["permissions.ts agent", viaCallout({}, [])],
  ["grant-bound.ts grantOverreach", async () => grantOverreach(SPACE, L7_CALLER, channelCeiling(SPACE, L7_CALLER, ["general", "ops.>"], ["general"]),
    { allowSubscribe: ["general", "extra"], allowPublish: ["general"], role: "worker", capabilities: ["spawn"] })],
  ["grant-bound.ts channelCeiling", async () => channelCeiling(SPACE, L7_CALLER, ["general", "ops.>"], ["general"])],
  ["provision-jwt.ts mintCreds", mintedRows],
  ["provision-jwt.ts listing mint rows (a binding on permissionsFor)", async () => permissionsFor("agent", SPACE, PR, { lifecycleUid: UID, allowSubscribe: ["general"], listing: { generation: "a".repeat(32), acceptedToken: "b".repeat(32) } })],
  ["provision-jwt.ts mintPublicUserJwt", publicRows],
  ["workspace endpoint-caller.ts standalone caller", async () => permissionsFor("agent", SPACE, { ...PR, connId: "standaloneid0123" }, { lifecycleUid: UID, capabilities: [], endpointCapabilities: [{ endpoint: "tools", command: "run" }], allowSubscribe: ["general"], allowPublish: ["general"] })],
];

await cell("L7 no policy, byte-identical credentials", async ck => {
  const profiles = Object.entries(PROFILE_MINTS);
  ck.eq("every Profile member has a digest", profiles.length, 52);
  ck.eq("and every call site", L7_SITES.length, 13);
  const digests = new Map<string, string>();
  const put = (key: string, first: string, again: string): void => {
    ck.eq(`${key} mints the same object twice`, again, first);
    ck.ok(`${key} has one digest`, !digests.has(key));
    digests.set(key, first);
  };
  for (const [name, make] of profiles) {
    const first = sha(make().map(mint => ({ name: mint.name, permissions: mint.permissions })));
    put(`profile ${name}`, first, sha(make().map(mint => ({ name: mint.name, permissions: mint.permissions }))));
  }
  for (const [name, mint] of L7_SITES) {
    const first = sha(await mint());
    put(`site ${name}`, first, sha(await mint()));
  }
  const lines = [...digests].map(([key, digest]) => `${key} sha256 ${digest}`);
  for (const line of lines) console.log(`    L7 ${line}`);
  console.log(`    L7 ordered sha256 ${sha(lines)}`);
  console.log(`    L7 checked ${lines.length + 1} digests`);
  ck.eq("52 profiles, 13 sites", lines.length, 65);
  const recorded = new Map(L7_RECORDED.map(({ key, digest }): [string, string] => [key, digest]));
  ck.eq("the recorded table holds 65 distinct keys", recorded.size, 65);
  const diff = keyedDiff(recorded, digests);
  for (const key of diff.different) console.log(`    L7 different: ${key}`);
  ck.eq("no recorded key is missing", diff.missing, []);
  ck.eq("no key is added", diff.extra, []);
  ck.eq("no key mints a different object than the recorded baseline", diff.different, []);
  const probe = new Map(recorded);
  probe.delete("profile agent");
  probe.set("profile extra", "0".repeat(64));
  probe.set("profile observer", "1".repeat(64));
  ck.eq("keyedDiff names a missing, an extra and a different key", keyedDiff(recorded, probe), { missing: ["profile agent"], extra: ["profile extra"], different: ["profile observer"] });
});

// ---- G2 ----------------------------------------------------------------------------------------

await cell("G2 an observer and an admin with no governed input are the stock credential", ck => {
  const chat = chatWildcard(SWEEP_SPACE);
  const chatStreamName = chatStream(SWEEP_SPACE);
  const recorded = new Map(L7_RECORDED.map(({ key, digest }): [string, string] => [key, digest]));
  for (const profile of ["observer", "admin"] as const) {
    const make = PROFILE_MINTS[profile];
    const minted = make().map(mint => ({ name: mint.name, permissions: mint.permissions }));
    ck.eq(`${profile}: one mint`, minted.length, 1);
    ck.eq(`${profile}: the digest is the recorded stock digest`, sha(minted), recorded.get(`profile ${profile}`));
    ck.eq(`${profile}: a second mint is the same object`, sha(make().map(mint => ({ name: mint.name, permissions: mint.permissions }))), sha(minted));
    const rows = rowsOf(minted[0]?.permissions ?? {});
    ck.ok(`${profile}: the wide chat subscribe is present`, rows.sub.allow.includes(chat));
    ck.eq(`${profile}: the bare and wide CHAT consumer creates are present`, [`$JS.API.CONSUMER.CREATE.${chatStreamName}`, `$JS.API.CONSUMER.CREATE.${chatStreamName}.>`].filter(row => rows.pub.allow.includes(row)).length, 2);
    ck.ok(`${profile}: the wide CHAT info and fetch rows are present`, rows.pub.allow.includes(`$JS.API.CONSUMER.INFO.${chatStreamName}.>`) && rows.pub.allow.includes(`$JS.API.CONSUMER.MSG.NEXT.${chatStreamName}.>`));
    ck.eq(`${profile}: no deny rows`, [rows.pub.deny, rows.sub.deny], [[], []]);
  }
  console.log("    G2 checked 2 profiles against the recorded digests and the stock wide rows");
});

await historyRowCells({ space: SPACE, principal: PR, uid: UID, cell, rowsOf, optsFor });
await callRowCells({ space: SPACE, principal: PR, uid: UID, cell, rowsOf, optsFor });
await censusCell(cell);
await compileCells(cell);
await cutEffectCells(cell);

finish();
