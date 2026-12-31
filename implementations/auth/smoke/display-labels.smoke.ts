import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { assertOutputValid, buildClusterArtifacts, clearChannel, clearDisplayLabels, DISPLAY_LABEL_CONTRACTS, isReachable, isStreamNotFound, mintLifecycleUid, openDisplayLabelBucket, type DisplayLabelEdit, type EpCaller, type IssuedCaller } from "@cotal-ai/core";
import { awaitBrokerReady, createSuite, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { authClusterDocument } from "../src/auth-service-contract.js";
import { pickFreePort } from "./_free-port.js";
import type { DisplayLabelAccess, DisplayLabelAuthority, DisplayLabelBoundary,
  openDisplayLabels } from "../src/display-labels.js";

const suite = createSuite();
const SPACE = "labels", BUCKET = `cotal_display_labels_${SPACE}`, STREAM = `KV_${BUCKET}`;
const KIND = "channel-display-labels";
const owner = `u_${"a".repeat(26)}`;
const a: IssuedCaller = { owner, actor: "alpha", uid: mintLifecycleUid(), generation: randomBytes(16).toString("hex") };
const b: EpCaller = { owner, actor: "backend", uid: mintLifecycleUid() };
const successor: EpCaller = { owner, actor: a.actor, uid: mintLifecycleUid() };
const ready = { authenticated: true, tags: true, read: { lifecycleUid: a.uid,
  current: [">"], issued: [">"], pluginChannelsEnabled: false } } satisfies DisplayLabelAccess;
const grant = (caller: EpCaller): DisplayLabelAccess => ({ ...ready, read: { ...ready.read, lifecycleUid: caller.uid } });
const target = (channel: string) => ({ kind: "channel", channel });
const add = (tag: string) => ({ kind: "add" as const, tag });
const remove = (tag: string) => ({ kind: "remove" as const, tag });
const set = (tag: string) => ({ kind: "set" as const, tag });
const claim = (tag: string) => ({ kind: "claim" as const, tag });
const result = (kind: string, version: number, labels: string[]) => ({ kind, version, labels });
const taken = (version: number, held: string[]) => ({ kind: "taken", version, held });
const refused = (reason: string) => ({ kind: "refused", reason });
const row = (channel: string, version: number, labels: string[], op: DisplayLabelEdit, caller = b, space = SPACE) =>
  ({ kind: KIND, v: 1, space, channel, version, labels, audit: { operation: op.kind, tag: op.tag, principal: { kind: "endpoint-caller", ...caller } } });

// STAND-IN: the next pass owns real identity-provider, capability, and lifecycle-scoped ACL
// snapshots and their ordering with revocation. Pause before entering this fixture boundary;
// it calls use with one joint snapshot, and never changes it mid-commit.
function standIn() {
  const access = new Map<string, DisplayLabelAccess>([[a.uid, grant(a)], [b.uid, grant(b)]]);
  let hook: ((request: DisplayLabelBoundary) => Promise<void> | void) | undefined;
  const authority: DisplayLabelAuthority = async (request, use) => {
    await hook?.(request);
    const current = access.get(request.caller.uid) ?? { ...grant(request.caller), tags: false };
    return await use(current);
  };
  return { access, authority, hook: (next: typeof hook) => { hook = next; } };
}

async function history(jsm: JetStreamManager, channel: string, bucket = BUCKET): Promise<unknown[]> {
  const rows: unknown[] = [];
  const next_by_subj = `$KV.${bucket}.channel.${channel}`;
  let seq = 1;
  for (;;) {
    // The broker accepts next_by_subj with seq; this client version's MsgRequest omits the filter.
    const request = { seq, next_by_subj };
    const m = await jsm.streams.getMessage(`KV_${bucket}`, request).catch(error => {
      if (!isStreamNotFound(error)) throw error;
      return null;
    });
    if (!m) return rows;
    assert.equal(m.subject, next_by_subj);
    rows.push(m.header?.get("KV-Operation") === "DEL" ? { marker: "DEL" } : m.json());
    seq = m.seq + 1;
  }
}

function fixture(open: typeof openDisplayLabels, nc: NatsConnection, jsm: JetStreamManager) {
  const gates = standIn();
  return {
    ...gates,
    open: (space = SPACE) => open(nc, space, gates.authority),
    cell: async (name: string, actual: unknown, want: unknown, channel: string, audit: unknown[], bucket = BUCKET) => {
      const stored = await history(jsm, channel, bucket);
      suite.check(name, isDeepStrictEqual({ actual, stored }, { actual: want, stored: audit }), { actual, want, stored, audit });
    },
    nc, jsm,
  };
}
type Fixture = ReturnType<typeof fixture>;
type Store = Awaited<ReturnType<typeof openDisplayLabels>>;

async function shared({ cell, open }: Fixture, labels: Store) {
  const t = target("team.general"), c = t.channel;
  const cases = [
    [a, add("status:old"), ["status:old"]],
    [b, add("status:older"), ["status:old", "status:older"]],
    [a, add("status"), ["status", "status:old", "status:older"]],
    [b, add("urgent"), ["status", "status:old", "status:older", "urgent"]],
    [a, remove("urgent"), ["status", "status:old", "status:older"]],
    [b, set("status:new"), ["status", "status:new"]],
  ] as const;
  const audit: unknown[] = [];
  for (const [caller, op, expected] of cases) {
    const version = audit.length + 1;
    audit.push(row(c, version, [...expected], op, caller));
    await cell(`${caller.actor} ${op.kind} ${op.tag}`, await labels.execute(caller, t, op), result("stored", version, [...expected]), c, audit);
  }
  await cell("add twice", await labels.execute(a, t, add("status:new")), result("unchanged", 6, ["status", "status:new"]), c, audit);
  await cell("remove absent", await labels.execute(b, t, remove("not-there")), result("unchanged", 6, ["status", "status:new"]), c, audit);
  await cell("set same single value", await labels.execute(b, t, set("status:new")), result("unchanged", 6, ["status", "status:new"]), c, audit);
  await cell("set refuses bare label", await labels.execute(a, t, set("status")), refused("category-value-required"), c, audit);
  audit.push(row(c, 7, ["status", "status:final"], set("status:final"), a));
  await cell("alpha replaces backend's value", await labels.execute(a, t, set("status:final")), result("stored", 7, ["status", "status:final"]), c, audit);
  audit.push(row(c, 8, ["status:final"], remove("status"), b));
  await cell("backend removes alpha's bare label", await labels.execute(b, t, remove("status")), result("stored", 8, ["status:final"]), c, audit);
  const other = target("other");
  await cell("other channel version starts at one", await labels.execute(b, other, add("other")), result("stored", 1, ["other"]), other.channel,
    [row(other.channel, 1, ["other"], add("other"))]);
  const original = await labels.read(c);
  await cell("another channel does not move original version", typeof original !== "string" && [original.version, original.labels], [8, ["status:final"]], c, audit);
  const otherSpace = await open("other-space");
  const separate = await otherSpace.read(c);
  await cell("same channel name in another space has no labels", typeof separate !== "string" && [separate.version, separate.labels], [0, []], c, [], "cotal_display_labels_other-space");
  await cell("remove last label keeps channel-local version and audit", await labels.execute(a, other, remove("other")), result("stored", 2, []), other.channel,
    [row(other.channel, 1, ["other"], add("other")), row(other.channel, 2, [], remove("other"), a)]);
}

function hold() {
  let markEntered!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  return {
    release,
    pause: () => { markEntered(); return released; },
    expect: (mutation: Promise<unknown>) => Promise.race([entered, mutation.then(value => {
      assert.fail(`mutation returned before its expected commit boundary: ${JSON.stringify(value)}`);
    })]),
  };
}

async function race({ cell, hook, open }: Fixture, labels: Store, first: EpCaller, second: EpCaller) {
  const t = target(`race-${first.actor}`), c = t.channel, gap = hold();
  const peer = await open();
  let attempts = 0;
  hook(r => { if (r.phase === "commit" && r.caller.uid === second.uid && ++attempts === 1) return gap.pause(); });
  const pending = peer.execute(second, t, add("second"));
  await gap.expect(pending);
  const one = row(c, 1, ["first"], add("first"), first);
  try { await cell(`race ${first.actor} wins first`, await labels.execute(first, t, add("first")), result("stored", 1, ["first"]), c, [one]); }
  finally { gap.release(); }
  await cell(`race ${second.actor} re-reads and adds without loss`, [await pending, attempts], [result("stored", 2, ["first", "second"]), 2], c,
    [one, row(c, 2, ["first", "second"], add("second"), second)]);
  hook(undefined);
}

async function purgeFences({ nc, open }: Fixture, labels: Store, servers: string) {
  const otherSpace = await open("other-space");
  const purger = await connect({ servers, reconnect: false });
  const purges = [
    ["purge-labeled", 1, (channel: string) => clearChannel({ servers, space: SPACE, channel })],
    // The label step of the Auth service's purge. A purge without that service writes no row for this name.
    ["purge-never-labeled", 0, async (channel: string) => clearDisplayLabels(await openDisplayLabelBucket(purger, SPACE, true), SPACE, channel, false)],
  ] as const;
  try {
    for (const [channel, initialVersion, purge] of purges) {
      const t = target(channel);
      if (initialVersion) assert.deepEqual(await labels.execute(a, t, add("old")), result("stored", 1, ["old"]));
      assert.deepEqual(await otherSpace.execute(b, t, add("separate")), result("stored", 1, ["separate"]));
      const gap = hold();
      const original = nc.request;
      nc.request = async (subject, data, opts) => {
        if (subject === `$KV.${BUCKET}.channel.${channel}`) await gap.pause();
        return original.call(nc, subject, data, opts);
      };
      const pending = labels.execute(a, t, add("stale"));
      try {
        await gap.expect(pending);
        await purge(channel);
      } finally { nc.request = original; gap.release(); }
      const old = await pending;
      const after = await labels.read(channel);
      suite.check(`${channel}: purge fences an already admitted broker write`, old.kind === "conflict" &&
        typeof after !== "string" && after.version === initialVersion + 1 && after.generation === initialVersion + 1 && after.labels.length === 0, { old, after });
      const separate = await otherSpace.read(channel);
      suite.check(`${channel}: purge leaves the same name in another space alone`,
        typeof separate !== "string" && separate.version === 1 && isDeepStrictEqual(separate.labels, ["separate"]), separate);
    }
  } finally { await purger.close(); }
}

function purgeReplyShape() {
  const { validate } = DISPLAY_LABEL_CONTRACTS["label-purge"].output;
  const verdicts = [
    [{ channel: "c", result: "cleared" }, true], [{ channel: "c", result: "restored-empty" }, true], [{ channel: "c", result: "lost" }, true],
    [{ channel: "c" }, false], [{ channel: "c", result: "removed" }, false], [{ channel: "c", result: "cleared", labelVersion: 1 }, false],
  ].map(([reply, ok]) => {
    let refusal: { code?: string; message?: string } | undefined;
    try { assertOutputValid(validate, reply); } catch (error) { refusal = error as { code?: string; message?: string }; }
    return { reply, ok, refused: refusal?.code === "internal" && !!refusal.message?.startsWith("output does not validate against the pinned output schema") };
  });
  suite.check("the label-purge reply is accepted exactly as {channel, result} and every other shape is refused by the output validator",
    verdicts.length === 6 && verdicts.every(v => v.ok !== v.refused), verdicts);
}

async function setRace({ cell, hook }: Fixture, labels: Store) {
  const t = target("set-race"), c = t.channel, before = hold(), retry = hold();
  const old = row(c, 1, ["state:old"], add("state:old"), a);
  await cell("set race seed", await labels.execute(a, t, add("state:old")), result("stored", 1, ["state:old"]), c, [old]);
  let attempts = 0;
  hook(r => { if (r.phase === "commit" && r.caller.uid === a.uid) return (++attempts === 1 ? before : retry).pause(); });
  const pending = labels.execute(a, t, set("state:new"));
  await before.expect(pending);
  const winner = row(c, 2, ["flag", "state:old"], add("flag"));
  try { await cell("competing add wins over stale set", await labels.execute(b, t, add("flag")), result("stored", 2, ["flag", "state:old"]), c, [old, winner]); }
  finally { before.release(); }
  await retry.expect(pending);
  try { await cell("losing set did not remove the old value or write audit", attempts, 2, c, [old, winner]); }
  finally { retry.release(); }
  await cell("retried set replaces old value in one audit", await pending, result("stored", 3, ["flag", "state:new"]), c,
    [old, winner, row(c, 3, ["flag", "state:new"], set("state:new"), a)]);
  hook(undefined);
}

async function claims({ access, cell, hook }: Fixture, labels: Store) {
  const t = target("claims"), c = t.channel, audit: unknown[] = [];
  const steps: readonly [string, EpCaller, DisplayLabelEdit, string[] | { kind: string }][] = [
    ["seed a bare tag with the category's name", a, add("owner"), ["owner"]],
    ["a claim of a free category is stored beside the bare tag", a, claim("owner:ana"), ["owner", "owner:ana"]],
    ["the same claim again changes nothing", a, claim("owner:ana"), result("unchanged", 2, ["owner", "owner:ana"])],
    ["the same tag from another caller is no refusal", b, claim("owner:ana"), result("unchanged", 2, ["owner", "owner:ana"])],
    ["a claim of a taken category names the tag that holds it", b, claim("owner:ben"), taken(2, ["owner:ana"])],
    ["a claim of another category is stored", b, claim("status:ready"), ["owner", "owner:ana", "status:ready"]],
    ["an add beside the claim is stored", b, add("owner:cy"), ["owner", "owner:ana", "owner:cy", "status:ready"]],
    ["a taken claim names every tag of the category", b, claim("owner:ben"), taken(4, ["owner:ana", "owner:cy"])],
    ["a claim whose own tag is one of several changes nothing", a, claim("owner:ana"), result("unchanged", 4, ["owner", "owner:ana", "owner:cy", "status:ready"])],
    ["the first value is removed", b, remove("owner:ana"), ["owner", "owner:cy", "status:ready"]],
    ["the last value is removed", b, remove("owner:cy"), ["owner", "status:ready"]],
    ["a claim is stored after the category is free again", b, claim("owner:ben"), ["owner", "owner:ben", "status:ready"]],
    ["a claim refuses a bare tag", a, claim("urgent"), refused("category-value-required")],
  ];
  for (const [name, caller, op, expected] of steps) {
    // A stored claim is recorded as an add.
    if (Array.isArray(expected)) audit.push(row(c, audit.length + 1, expected, op.kind === "claim" ? add(op.tag) : op, caller));
    await cell(name, await labels.execute(caller, t, op), Array.isArray(expected) ? result("stored", audit.length, expected) : expected, c, audit);
  }
  hook(r => { if (r.phase === "release") access.set(a.uid, { ...ready, tags: false }); });
  await cell("a caller who lost the right does not learn who holds the category", await labels.execute(a, t, claim("owner:ana")), refused("tags-required"), c, audit);
  hook(undefined);
  access.set(a.uid, ready);
}

/** Alpha's claim waits just before its write while backend changes the same category. */
async function claimRaces({ cell, hook }: Fixture, labels: Store) {
  const stored = (version: number, held: string[]) => result("stored", version, held);
  const races: readonly [string, string[], readonly [DisplayLabelEdit, string[]][], object, number][] = [
    ["another claim", [], [[claim("owner:ben"), ["owner:ben"]]], taken(1, ["owner:ben"]), 1],
    ["a replacement", ["area:docs"], [[set("owner:ben"), ["area:docs", "owner:ben"]]], taken(2, ["owner:ben"]), 1],
    ["a value that came and was removed", [], [[add("owner:ben"), ["owner:ben"]], [remove("owner:ben"), []]], stored(3, ["owner:ana"]), 2],
  ];
  for (const [index, [name, seed, edits, expected, writes]] of races.entries()) {
    const t = target(`claim-race-${index}`), c = t.channel, gap = hold(), audit: unknown[] = [];
    for (const tag of seed) {
      assert.deepEqual(await labels.execute(b, t, add(tag)), stored(audit.length + 1, seed));
      audit.push(row(c, audit.length + 1, seed, add(tag)));
    }
    let attempts = 0;
    hook(r => { if (r.phase === "commit" && r.caller.uid === a.uid && ++attempts === 1) return gap.pause(); });
    const pending = labels.execute(a, t, claim("owner:ana"));
    await gap.expect(pending);
    try {
      for (const [op, after] of edits) {
        assert.deepEqual(await labels.execute(b, t, op), stored(audit.length + 1, after));
        audit.push(row(c, audit.length + 1, after, op.kind === "claim" ? add(op.tag) : op));
      }
    } finally { gap.release(); }
    if (writes === 2) audit.push(row(c, audit.length + 1, ["owner:ana"], add("owner:ana"), a));
    await cell(`a claim against ${name} at the same moment`, [await pending, attempts], [expected, writes], c, audit);
    hook(undefined);
  }
  const t = target("claim-removed"), c = t.channel, first = row(c, 1, ["owner:ana"], add("owner:ana"), a), second = row(c, 2, [], remove("owner:ana"));
  assert.deepEqual(await labels.execute(a, t, claim("owner:ana")), stored(1, ["owner:ana"]));
  let removed: unknown;
  hook(async r => { if (r.phase === "release" && r.caller.uid === a.uid && !removed) removed = await labels.execute(b, t, remove("owner:ana")); });
  await cell("a repeated claim answers for the version it read when the tag is removed at the same moment", [await labels.execute(a, t, claim("owner:ana")), removed],
    [result("unchanged", 1, ["owner:ana"]), stored(2, [])], c, [first, second]);
  hook(undefined);
}

/** The digest that `@cotal-ai/auth` 0.251.0 serves as revision 5. */
const RELEASED_REVISION_5 = "sha256:ce02617d92786ab3a8ff6d18d8a66b269f0dfdca93748bc04cb0a4de50b9da9b";

function releasedRevision() {
  const document = authClusterDocument();
  const { closureDigest } = buildClusterArtifacts({ ...document, revision: 5, commands: document.commands.filter(command => command.name !== "label-claim") });
  suite.check("revision 6 is the released revision 5 and `label-claim`, with nothing else changed", document.revision === 6 &&
    document.commands.length === 8 && closureDigest === RELEASED_REVISION_5, { revision: document.revision, closureDigest });
}

async function exhausted({ cell, hook }: Fixture, labels: Store) {
  const t = target("exhausted"), c = t.channel, audit: unknown[] = [];
  hook(async r => {
    if (r.phase !== "commit" || r.caller.uid !== a.uid) return;
    const n = audit.length + 1, op = add(`winner${n}`);
    const expected = Array.from({ length: n }, (_, i) => `winner${i + 1}`);
    assert.deepEqual(await labels.execute(b, t, op), result("stored", n, expected));
    audit.push(row(c, n, expected, op));
  });
  await cell("bounded compare-and-set conflict", [await labels.execute(a, t, add("loser")), audit.length], [{ kind: "conflict" }, 3], c, audit);
  hook(undefined);
}

async function revoke({ access, cell, hook }: Fixture, labels: Store) {
  const fences = [
    ["tags", (g: typeof ready) => ({ ...g, tags: false }), "tags-required"],
    ["read", (g: typeof ready) => ({ ...g, read: { ...g.read, current: [] } }), "channel-read-required"],
    ["auth", (g: typeof ready) => ({ ...g, authenticated: false }), "authentication-required"],
  ] as const;
  for (const [label, change, reason] of fences) {
    for (const phase of ["commit", "release"] as const) {
      const t = target(`revoke-${label}-${phase}`), c = t.channel, op = add("new");
      const gap = hold();
      hook(r => { if (r.phase === phase && r.caller.uid === a.uid) return gap.pause(); });
      const pending = labels.execute(a, t, op);
      await gap.expect(pending);
      const committed = phase === "commit" ? [] : [row(c, 1, ["new"], op, a)];
      try {
        const observed = await labels.read(c);
        assert.ok(typeof observed !== "string");
        assert.deepEqual([observed.version, observed.labels], phase === "commit" ? [0, []] : [1, ["new"]]);
        access.set(a.uid, change(ready));
      } finally { gap.release(); }
      await cell(`${label} lost at ${phase}`, await pending, refused(reason), c, committed);
      hook(undefined);
      access.set(a.uid, ready);
    }
  }
  const t = target("noop-revoke"), audit = [row(t.channel, 1, ["secret"], add("secret"), a)];
  await cell("no-op revoke seed", await labels.execute(a, t, add("secret")), result("stored", 1, ["secret"]), t.channel, audit);
  hook(r => { if (r.phase === "release") access.set(a.uid, { ...ready, tags: false }); });
  await cell("no-op edit withholds held result on revocation", await labels.execute(a, t, add("secret")), refused("tags-required"), t.channel, audit);
  hook(undefined);
  access.set(a.uid, ready);
}

async function admission({ access, cell }: Fixture, labels: Store) {
  const t = target("admission"), c = t.channel;
  access.set(a.uid, { ...ready, tags: false });
  await cell("no tags permission", await labels.execute(a, t, add("tag")), refused("tags-required"), c, []);
  access.set(a.uid, { ...ready, read: { ...ready.read, issued: [] } });
  await cell("issued ACL must also permit read", await labels.execute(a, t, add("tag")), refused("channel-read-required"), c, []);
  access.set(a.uid, ready);
  await cell("unsupported target kind", await labels.execute(a, { ...t, kind: "agent" }, add("tag")), refused("unsupported-target"), c, []);
  for (const name of ["", "team.*", "team.>", "team..general", "admission ", "#admission"]) {
    await cell(`invalid concrete channel ${JSON.stringify(name)}`, await labels.execute(a, target(name), add("tag")), refused("invalid-channel"), c, []);
  }
  for (const tag of ["UP", "_x", "x:", "x:y:z", "tag\n", "é", "a".repeat(65), `a:${"b".repeat(65)}`]) {
    await cell(`invalid spelling ${JSON.stringify(tag)}`, await labels.execute(a, t, add(tag)), refused("invalid-label"), c, []);
  }
  const exact = `${"a".repeat(64)}:${"b".repeat(64)}`;
  await cell("129-byte spelling is accepted", await labels.execute(a, t, set(exact)), result("stored", 1, [exact]), c,
    [row(c, 1, [exact], set(exact), a)]);
}

async function nameReuse({ access, cell }: Fixture, labels: Store) {
  const t = target("name-reuse"), c = t.channel, op = add("shared");
  const original = row(c, 1, ["shared"], op, a);
  await cell("original holder writes shared label", await labels.execute(a, t, op), result("stored", 1, ["shared"]), c, [original]);
  access.set(a.uid, { ...ready, authenticated: false });
  await cell("predecessor cannot edit after retirement", await labels.execute(a, t, remove("shared")), refused("authentication-required"), c, [original]);
  await cell("successor does not inherit tags", await labels.execute(successor, t, remove("shared")), refused("tags-required"), c, [original]);
  access.set(successor.uid, { ...ready });
  await cell("successor cannot use predecessor ACL", await labels.execute(successor, t, remove("shared")), refused("channel-read-required"), c, [original]);
  access.set(successor.uid, grant(successor));
  await cell("independently authorized successor removes shared label", await labels.execute(successor, t, remove("shared")), result("stored", 2, []), c,
    [original, row(c, 2, [], remove("shared"), successor)]);
  access.set(a.uid, ready);
}

async function bounds({ cell, jsm, nc }: Fixture, labels: Store) {
  const t = target("count-limit"), audit: unknown[] = [], expected: string[] = [];
  for (let i = 0; i < 64; i++) {
    const op = add(`n${String(i).padStart(2, "0")}`);
    expected.push(op.tag);
    audit.push(row(t.channel, i + 1, [...expected], op));
    await cell(`count limit fill ${i + 1}/64`, await labels.execute(b, t, op), result("stored", i + 1, [...expected]), t.channel, audit);
  }
  await cell("65th label refused, past audit retained", await labels.execute(b, t, add("too-many")), refused("label-count-limit"), t.channel, audit);
  await cell("at 64 an existing label still returns unchanged", await labels.execute(a, t, add("n00")), result("unchanged", 64, expected), t.channel, audit);
  const c = "byte-limit", byteAudit: unknown[] = [], long: string[] = [];
  const max = nc.info!.max_payload, streamLimit = (await jsm.streams.info(STREAM)).config.max_msg_size;
  assert.equal(max, 4096);
  assert.equal(streamLimit, 16_384);
  let version = 0;
  let lastFitting = 0;
  for (let i = 0; i < 64; i++) {
    const op = add(`${String(i).padStart(2, "0")}${"a".repeat(62)}:${"b".repeat(64)}`);
    const labelsAfter = [...long, op.tag];
    const next = row(c, version + 1, labelsAfter, op);
    const seq = (await jsm.streams.getMessage(STREAM, { last_by_subj: `$KV.${BUCKET}.channel.${c}` }))?.seq ?? 0;
    const bytes = Buffer.byteLength(JSON.stringify(next));
    const overhead = Buffer.byteLength(`NATS/1.0\r\nNats-Expected-Last-Subject-Sequence: ${seq}\r\n\r\n`);
    const actual = await labels.execute(b, target(c), op);
    if (bytes + overhead > max) {
      assert.ok(version > 0);
      console.log(`  broker max_payload=${max}; stream max_msg_size=${streamLimit}; accepted ${lastFitting} wire bytes, rejected ${bytes} JSON bytes + ${overhead} header bytes, ${version} labels stored`);
      await cell("native value byte limit refuses before the 64 label limit", actual, refused("label-byte-limit"), c, byteAudit);
      return;
    }
    version++;
    long.push(op.tag);
    byteAudit.push(next);
    assert.deepEqual(actual, result("stored", version, long));
    lastFitting = bytes + overhead;
  }
  throw new Error("fixture failed to reach the broker byte limit");
}

async function foreign({ cell, nc }: Fixture, labels: Store) {
  const kv = await new Kvm(nc).open(BUCKET, { allow_direct: false });
  for (const [c, record, reason] of [
    ["foreign", { ...row("foreign", 1, ["x"], add("x")), kind: "access-tag" }, "foreign-record-kind"],
    ["incomplete", { kind: KIND, v: 1, space: SPACE, channel: "incomplete", version: 1, labels: ["x"] }, "invalid-label-record"],
    ["wrong-coordinate", row("wrong-channel", 1, ["x"], add("x")), "invalid-label-record"],
  ] as const) {
    await kv.put(`channel.${c}`, JSON.stringify(record), { previousSeq: 0 });
    await cell(`${c} read refuses`, await labels.read(c), reason, c, [record]);
    await cell(`${c} write refuses`, await labels.execute(a, target(c), add("new")), refused(reason), c, [record]);
  }
  await kv.delete("channel.marker");
  await cell("tombstone is not absence", await labels.execute(a, target("marker"), add("new")), refused("invalid-label-record"), "marker", [{ marker: "DEL" }]);
}

async function unknown({ cell, nc }: Fixture, labels: Store) {
  const t = target("unknown"), c = t.channel, op = add("landed");
  const original = nc.request;
  let writes = 0;
  // Lose the acknowledgement after the actual broker has accepted the write.
  nc.request = async (subject, data, opts) => {
    if (subject !== `$KV.${BUCKET}.channel.${c}`) return original.call(nc, subject, data, opts);
    writes++;
    await original.call(nc, subject, data, opts);
    throw new Error("fixture lost the broker acknowledgement");
  };
  const audit = [row(c, 1, ["landed"], op)];
  try { await cell("unknown outcome is reported and never retried", [await labels.execute(b, t, op), writes], [{ kind: "unknown" }, 1], c, audit); }
  finally { nc.request = original; }
  const stored = await labels.read(c);
  await cell("fresh store read shows current state", typeof stored !== "string" && [stored.version, stored.labels], [1, ["landed"]], c, audit);
}

const port = await pickFreePort();
assert.notEqual(port, 4222);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const conf = join(dir, "server.conf");
writeFileSync(conf, `host: 127.0.0.1\nport: ${port}\nmax_payload: 4096\njetstream { store_dir: ${JSON.stringify(dir)} }\n`);
let output = "";
const broker = spawn("nats-server", ["-c", conf], { stdio: ["ignore", "ignore", "pipe"] });
const cleanup = teardownOnSignal(broker, dir);
broker.stderr.on("data", (part: Buffer) => { output = (output + part.toString()).slice(-4000); });
let nc: NatsConnection | undefined;
try {
  const servers = `nats://127.0.0.1:${port}`;
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 100, delayMs: 100, output: () => output });
  nc = await connect({ servers, reconnect: false });
  console.log(`  owned NATS ${nc.info?.version}, max_payload=${nc.info?.max_payload}`);
  const { openDisplayLabels } = await import("../src/display-labels.js");
  const fx = fixture(openDisplayLabels, nc, await jetstreamManager(nc));
  const labels = await fx.open();
  await shared(fx, labels);
  await race(fx, labels, a, b);
  await race(fx, labels, b, a);
  await setRace(fx, labels);
  await claims(fx, labels);
  await claimRaces(fx, labels);
  await exhausted(fx, labels);
  await revoke(fx, labels);
  await admission(fx, labels);
  await nameReuse(fx, labels);
  await bounds(fx, labels);
  await foreign(fx, labels);
  await unknown(fx, labels);
  await purgeFences(fx, labels, servers);
  purgeReplyShape();
  releasedRevision();
} catch (error) {
  suite.check("display label smoke", false, error);
} finally {
  await nc?.close();
  await killAndAwaitExit(broker);
  cleanup();
  const expected = 156;
  const count = suite.passed() + suite.failed();
  if (count !== expected) suite.check(`cell count: ran ${count}, expected ${expected}`, false);
  suite.finish();
}
process.exit(process.exitCode ?? 0);
