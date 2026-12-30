/**
 * ACL registry CAS smoke — the commitAcl write discipline, verified against a real KV.
 *
 * Regression for the garbled-row wedge (found by live testing): a row whose bytes readAcl cannot
 * decode reads as `undefined` (DEFER, deliberately), which used to send every commitAcl for that
 * owner down the `create` path against an EXISTING key — five silent conflicts, then an opaque
 * "acl CAS exhausted retries" with the real error discarded. The owner stayed wedged until purge.
 * commitAcl now CAS-overwrites a present-but-garbled row at its raw revision, and the exhausted
 * throw carries the last underlying KV error.
 *
 * Grant edits use `narrowGrantedReads` to cut the existing list or `restoreGrantedReads` to give back
 * reads within the mint-time ceiling. Both use the committed grant and require an accepted write.
 *
 * Run: pnpm smoke:acl-cas   (needs nats-server on PATH; part of smoke:ci)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, headers } from "@nats-io/transport-node";
import { jetstream } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import { isReachable, openAclRegistry, readAcl, commitAcl, reissueAcl, deleteAcl, fenceAcl, aclKey, intersectReadLists, narrowGrantedReads, restoreGrantedReads, provisionAgentDurables, readAclForAlias, AmbiguousAclAlias, EpEnvelopeError, lifecycleBlockedDetail, type DurableProvisioner, type ProvisionDurablesOpts } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const EXPECTED_CELLS = 92;
let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => {
  if (v) { ok++; } else { fail++; console.log("  ✗ FAIL:", n, extra ?? ""); }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ACL rows are lifecycle-keyed `<owner>.<actor>.<uid>` (SPEC §13.1) — one uid per simulated agent.
const U1 = "owner1aaaaaaaaaaaaaaaaaaaaa"; // 26 chars, [a-z0-9]
const UG = "garbledbbbbbbbbbbbbbbbbbbbb";
const UW = "wedgedcccccccccccccccccccc";

const PORT = await pickFreePort();
const sd = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", sd, "-p", String(PORT), "-a", "127.0.0.1"], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, sd);

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(`nats://127.0.0.1:${PORT}`); if (!up) await wait(100); }
  c("broker is reachable", up);
  const nc = await connect({ servers: `nats://127.0.0.1:${PORT}` });
  const kv = await openAclRegistry(nc, "aclcas", { create: true });

  // ── the ordinary paths still hold ──
  const created = await commitAcl(kv, "local.owner1", U1, ["general"]);
  c("fresh create", created.revision === 1 && (await readAcl(kv, "local.owner1", U1))?.record.allowSubscribe[0] === "general");
  const updated = await reissueAcl(kv, "local.owner1", U1, ["general", "review"]);
  c("update bumps revision", updated.revision === 2 && (await readAcl(kv, "local.owner1", U1))?.record.revision === 2);
  await deleteAcl(kv, "local.owner1", U1);
  c("delete purges", (await readAcl(kv, "local.owner1", U1)) === undefined);
  const recreated = await commitAcl(kv, "local.owner1", U1, ["general"]);
  c("recreate after purge", recreated.revision === 1);
  // Plain raise above the mint ceiling is refused — the ceiling is reissue-only.
  let raiseBlocked = false;
  try { await commitAcl(kv, "local.owner1", U1, ["general", "secret"]); }
  catch (e) { raiseBlocked = /cannot raise ACL above mint-time ceiling/i.test((e as Error).message); }
  c("plain commitAcl cannot raise above mint ceiling", raiseBlocked);
  const still = await readAcl(kv, "local.owner1", U1);
  c("refused raise left the row unchanged", !!still && still.record.allowSubscribe.length === 1 && still.record.allowSubscribe[0] === "general");

  // ── the garbled-row wedge (regression; red before the CAS-overwrite fix) ──
  await kv.put(aclKey("local.garbled", UG), new TextEncoder().encode("this-is-not-json"));
  c("garbled row reads as DEFER (undefined)", (await readAcl(kv, "local.garbled", UG)) === undefined);
  const healed = await commitAcl(kv, "local.garbled", UG, ["general"]);
  c("commitAcl OVERWRITES the garbled row instead of wedging",
    healed.revision === 1 && (await readAcl(kv, "local.garbled", UG))?.record.allowSubscribe[0] === "general");
  const healedAgain = await reissueAcl(kv, "local.garbled", UG, ["general", "review"]);
  c("subsequent update proceeds normally", healedAgain.revision === 2);

  // ── exhausted retries carry the underlying cause (fake KV; every write path fails) ──
  const boom = new Error("wrong last sequence: 1");
  const fakeKv = {
    get: async () => null,
    create: async () => { throw boom; },
    update: async () => { throw boom; },
  } as unknown as KV;
  try {
    await commitAcl(fakeKv, "local.wedged", UW, ["general"]);
    c("exhausted retries throw", false);
  } catch (e) {
    const err = e as Error;
    c("exhausted throw names the owner", err.message.includes("local.wedged"), err.message);
    c("exhausted throw carries the last underlying error", err.message.includes("wrong last sequence") && err.cause === boom, err.message);
  }

  // ── two read lists: what both admit ──
  const shared = (name: string, a: string[], b: string[], want: string[], pluginChannelsEnabled?: boolean) => {
    const got = [intersectReadLists(a, b, pluginChannelsEnabled), intersectReadLists(b, a, pluginChannelsEnabled)].map((list) => JSON.stringify([...list].sort()));
    c(`shared reads: ${name}`, got.every((list) => list === JSON.stringify([...want].sort())), got);
  };
  shared("equal lists", ["a.b", "c.>"], ["a.b", "c.>"], ["a.b", "c.>"]);
  shared("nothing in common", ["a.b"], ["a.c", "a"], []);
  shared("an empty list", ["a.b"], [], []);
  shared("a wildcard is cut to what the other names", [">"], ["a.b", "team.*"], ["a.b", "team.*"]);
  shared("one token against a subtree", ["a.*"], ["a.>"], ["a.*"]);
  shared("a subtree does not hold its own root", ["a.>"], ["a"], []);
  shared("patterns that only cross", ["a.*.c", "x.*.>"], ["a.b.*", "x.y"], ["a.b.c"]);
  shared("an entry another one covers is dropped", ["a.>", "a.b"], ["a.>", "a.b"], ["a.>"]);
  shared("a chat wildcard gives no plugin channel", [">", "*.p.room"], ["ext.p.room"], []);
  shared("a plugin channel both name stays", [">", "ext.p.room"], ["ext.p.room"], ["ext.p.room"]);
  shared("a malformed entry gives nothing", ["a.>.b"], ["a.x.b", ">"], []);
  shared("nor when both lists hold it", ["a.>.b", "a.x"], ["a.>.b", "a.x"], ["a.x"]);
  shared("a plugin wildcard is cut to the plugin channel the other names", ["ext.p.>"], ["ext.p.room", "ext.q.room"], ["ext.p.room"]);
  shared("where the plugin route is off, a wildcard holds every name", [">"], ["ext.p.room"], ["ext.p.room"], false);

  // ── an edit narrows the record ──
  const uid = (n: number) => `narrow${String(n).padStart(20, "0")}`;
  const agent = (n: number) => ({ owner: "local", actor: `agent${n}`, lifecycleUid: uid(n) });
  const record = async (n: number) => (await readAcl(kv, `local.agent${n}`, uid(n)))?.record;
  const lists = async (n: number) => { const r = await record(n); return r && JSON.stringify([r.allowSubscribe, r.issuedAllowSubscribe]); };
  const row = (n: number, allowSubscribe: string[]) => async () => ({ ...agent(n), allowSubscribe });
  const issue = (n: number, list: string[], currentReads?: () => Promise<string[]>, on = kv) => reissueAcl(on, `local.agent${n}`, uid(n), list, false, currentReads);

  await issue(1, ["a.one", "a.two", "b.>"]);
  c("a removed channel leaves the record, the ceiling stays",
    await narrowGrantedReads(kv, agent(1), row(1, ["a.one", "b.>"])) === "narrowed" && await lists(1) === JSON.stringify([["a.one", "b.>"], ["a.one", "a.two", "b.>"]]), await lists(1));
  await narrowGrantedReads(kv, agent(1), row(1, ["a.one", "a.two", "b.>"]));
  c("a channel the grant names again stays out", (await record(1))?.allowSubscribe.join() === "a.one,b.>", await lists(1));
  await narrowGrantedReads(kv, agent(1), row(1, ["b.x", "c.new"]));
  c("one edit that takes, gives and splits a wildcard only takes", (await record(1))?.allowSubscribe.join() === "b.x", await lists(1));
  const seen = (await record(1))!.revision;
  await narrowGrantedReads(kv, agent(1), row(1, ["b.x"]));
  c("an edit that takes nothing still moves the row", (await record(1))!.revision === seen + 1 && (await record(1))?.allowSubscribe.join() === "b.x", await lists(1));

  await kv.put(aclKey("local.agent2", uid(2)), JSON.stringify({ allowSubscribe: ["a.one", "z.raised"], issuedAllowSubscribe: ["a.one"], revision: 1, updatedAt: 1 }));
  await narrowGrantedReads(kv, agent(2), row(2, ["a.one", "z.raised"]));
  c("a list past the ceiling is cut to it", await lists(2) === JSON.stringify([["a.one"], ["a.one"]]), await lists(2));

  c("no record: none is created", await narrowGrantedReads(kv, agent(3), row(3, ["a.one"])) === "absent" && await kv.get(aclKey("local.agent3", uid(3))) === null);
  await issue(3, ["a.one"]);
  const marker = async () => { const e = await kv.get(aclKey("local.agent3", uid(3))); return `${e?.operation} ${e?.revision}`; };
  await deleteAcl(kv, "local.agent3", uid(3));
  const purged = await marker();
  c("a removed record is not brought back, and its marker is not written again", await narrowGrantedReads(kv, agent(3), row(3, ["a.one"])) === "absent" && purged.startsWith("PURGE ") && await marker() === purged, purged);
  await kv.delete(aclKey("local.agent3", uid(3)));
  const deleted = await marker();
  c("nor one that was deleted", await narrowGrantedReads(kv, agent(3), row(3, ["a.one"])) === "absent" && deleted.startsWith("DEL ") && await marker() === deleted, deleted);
  await kv.put(aclKey("local.agent13", uid(13)), "this-is-not-json");
  const unreadable = await narrowGrantedReads(kv, agent(13), row(13, ["a.one"])).then((r) => r as string, (e: Error) => e.message);
  c("an unreadable record is unconfirmed, not absent, and stays as it is", /unconfirmed.*unreadable/.test(unreadable) && (await kv.get(aclKey("local.agent13", uid(13))))?.string() === "this-is-not-json", unreadable);
  for (const [n, what, value] of [
    [20, "a ceiling that is no list", { allowSubscribe: ["a.one"], issuedAllowSubscribe: "a.one", revision: 1, updatedAt: 1 }],
    [21, "a list with an entry that is no name", { allowSubscribe: ["a.one", 7], issuedAllowSubscribe: ["a.one"], revision: 1, updatedAt: 1 }],
  ] as const) {
    const at = await kv.put(aclKey(`local.agent${n}`, uid(n)), JSON.stringify(value));
    const said = await narrowGrantedReads(kv, agent(n), row(n, ["a.one"])).then((r) => r as string, (e: Error) => e.message);
    c(`a record with ${what} is unconfirmed, and stays as it is`, /unconfirmed.*unreadable/.test(said) && (await kv.get(aclKey(`local.agent${n}`, uid(n))))?.revision === at, said);
  }
  {
    const h = headers();
    h.set("KV-Operation", "OTHER");
    await jetstream(nc).publish(`$KV.cotal_acl_aclcas.${aclKey("local.agent22", uid(22))}`, JSON.stringify({ allowSubscribe: ["a.one"], issuedAllowSubscribe: ["a.one"], revision: 1, updatedAt: 1 }), { headers: h });
    const said = await narrowGrantedReads(kv, agent(22), row(22, [])).then((r) => r as string, (e: Error) => e.message);
    c("a record under an operation nobody knows is unconfirmed, not absent: readers still see it", /unconfirmed.*unreadable/.test(said) && (await record(22))?.allowSubscribe.join() === "a.one", said);
    const replaced = await issue(22, ["a.two"]).then(() => "returned", (e: Error) => e.message);
    c("and provisioning replaces it", replaced === "returned" && (await record(22))?.allowSubscribe.join() === "a.two", { replaced, lists: await lists(22) });
  }
  await issue(4, ["a.one"]);
  await fenceAcl(kv, "local.agent4", uid(4));
  const fencedRecord = await record(4);
  const narrowedFence = await narrowGrantedReads(kv, agent(4), row(4, ["a.one"]));
  const narrowedRecord = await record(4);
  c("narrowing a fenced record writes and keeps the marker and ceiling",
    narrowedFence === "narrowed" && fencedRecord?.retiring === true && narrowedRecord?.retiring === true
    && narrowedRecord.revision === fencedRecord.revision + 1 && await lists(4) === '[[],["a.one"]]');
  const fencedKey = aclKey("local.agent4", uid(4));
  const beforeSecondFence = await kv.get(fencedKey);
  const fencedAgain = await fenceAcl(kv, "local.agent4", uid(4));
  c("a second fence does not rewrite a marked row", fencedAgain === "fenced" && beforeSecondFence !== null
    && (await kv.get(fencedKey))?.revision === beforeSecondFence.revision);
  for (const [n, write] of [[62, commitAcl], [63, reissueAcl]] as const) {
    // Both calls can give a channel back to an unmarked row with this ceiling.
    await issue(n, ["a.one"]);
    await narrowGrantedReads(kv, agent(n), row(n, []));
    const control = await write(kv, `local.agent${n}`, uid(n), ["a.one"]);
    const before = await kv.get(fencedKey);
    const refusal: unknown = await write(kv, "local.agent4", uid(4), ["a.one"]).then(() => undefined, (e: unknown) => e);
    const after = await kv.get(fencedKey);
    c(`${write.name} refuses to give back a read to a retiring lifecycle without touching the row`,
      control.retiring === undefined && control.allowSubscribe.join() === "a.one"
      && refusal instanceof EpEnvelopeError && refusal.code === "conflict" && refusal.outcome === "not-executed"
      && refusal.message === `lifecycle ${uid(4)} for local.agent4 is being ended, so its reads stay closed; finish ending it, then start it again`
      && JSON.stringify(refusal.details) === JSON.stringify([lifecycleBlockedDetail({ blockedOp: "retirement" })]) && before !== null && after !== null
      && after.revision === before.revision && Buffer.from(after.value).equals(before.value));
  }
  await issue(64, ["a.one"]);
  const liveCommit = await commitAcl(kv, "local.agent64", uid(64), []);
  const emptyFence = await commitAcl(kv, "local.agent4", uid(4), []);
  c("committing an empty list writes to both rows and preserves the retirement marker",
    liveCommit.retiring === undefined && liveCommit.revision === 2 && await lists(64) === '[[],["a.one"]]'
    && narrowedRecord !== undefined && emptyFence.revision === narrowedRecord.revision + 1
    && emptyFence.retiring === true && (await record(4))?.retiring === true && await lists(4) === '[[],["a.one"]]');

  const twin = `twin${"0".repeat(22)}`;
  await issue(14, ["a.one", "a.two"]);
  await reissueAcl(kv, "local.agent14", twin, ["a.one", "a.two"]);
  await narrowGrantedReads(kv, agent(14), row(14, ["a.one"]));
  c("of two live lifecycles of one alias only the named one is narrowed, and the alias stays ambiguous",
    (await record(14))?.allowSubscribe.join() === "a.one" && (await readAcl(kv, "local.agent14", twin))?.record.allowSubscribe.join() === "a.one,a.two"
    && await readAclForAlias(kv, "local.agent14").then(() => false, (e) => e instanceof AmbiguousAclAlias));

  await issue(5, ["a.one", "a.two"]);
  for (const [what, wrong] of [["actor", { actor: "other" }], ["owner", { owner: "other" }], ["lifecycle", { lifecycleUid: uid(6) }]] as const) {
    const said = await narrowGrantedReads(kv, agent(5), async () => ({ ...agent(5), allowSubscribe: ["a.one"], ...wrong })).then(() => "returned", (e: Error) => e.message);
    c(`a grant of another ${what} is refused and nothing is written`, said.includes("belongs to") && (await record(5))?.revision === 1 && await lists(5) === '[["a.one","a.two"],["a.one","a.two"]]', said);
  }

  // ── next to other writers ──
  await issue(7, ["a.one", "a.two", "a.three"]);
  let grant7 = ["a.one", "a.two"], reads7 = 0;
  await narrowGrantedReads(kv, agent(7), async () => {
    const read = { ...agent(7), allowSubscribe: grant7 };
    if (++reads7 === 1) { grant7 = ["a.one"]; await narrowGrantedReads(kv, agent(7), row(7, grant7)); }
    return read;
  });
  c("a second edit wins over the first one's late write", reads7 === 2 && (await record(7))?.allowSubscribe.join() === "a.one", { reads7, lists: await lists(7) });

  await issue(8, ["a.one"]);
  let grant8 = ["a.one", "a.two"], reads8 = 0;
  await issue(8, ["a.one", "a.two"], async () => {
    const read = grant8;
    if (++reads8 === 1) { grant8 = ["a.one"]; await narrowGrantedReads(kv, agent(8), row(8, grant8)); }
    return read;
  });
  c("provisioning that read the grant before an edit does not write the channel back, also when the record never had it",
    reads8 === 2 && await lists(8) === JSON.stringify([["a.one"], ["a.one"]]), { reads8, lists: await lists(8) });
  await issue(8, ["a.one", "a.two"], async () => ["a.one", "a.two"]);
  c("provisioning a channel the grant has opens it", await lists(8) === JSON.stringify([["a.one", "a.two"], ["a.one", "a.two"]]), await lists(8));
  await issue(8, ["a.one"], async () => ["a.one", "a.two"]);
  c("and never more than it was asked for", await lists(8) === JSON.stringify([["a.one"], ["a.one", "a.two"]]), await lists(8));

  // The first provisioning reads the grant twice: before it writes the closed record, and before it replaces it.
  for (const [n, at, want] of [[9, 1, "absent"], [15, 2, "narrowed"]] as const) {
    let grant = ["a.one", "a.two"], reads = 0, found: string | undefined;
    await issue(n, ["a.one", "a.two"], async () => {
      const read = grant;
      if (++reads === at) { grant = ["a.one"]; found = await narrowGrantedReads(kv, agent(n), row(n, grant)); }
      return read;
    });
    c(`an edit at read ${at} of the first provisioning is ${want}, and provisioning ends on the edited grant`,
      found === want && await lists(n) === JSON.stringify([["a.one"], ["a.one"]]), { found, lists: await lists(n) });
  }
  const stops = { get: (key: string) => kv.get(key), create: (key: string, data: Uint8Array) => kv.create(key, data), update: async () => { throw new Error("stopped"); } } as unknown as KV;
  const stopped = await issue(16, ["a.one"], async () => ["a.one"], stops).then(() => "returned", (e: Error) => e.message);
  c("a first provisioning that stops halfway leaves the agent closed", stopped.includes("stopped") && await lists(16) === "[[],[]]", { stopped, lists: await lists(16) });
  await issue(16, ["a.one"], async () => ["a.one"]);
  c("and the next one opens it", await lists(16) === JSON.stringify([["a.one"], ["a.one"]]), await lists(16));
  let refusedCreates = 4;
  const late = { get: (key: string) => kv.get(key), update: (key: string, data: Uint8Array, revision: number) => kv.update(key, data, revision),
    create: async (key: string, data: Uint8Array) => { if (refusedCreates-- > 0) throw new Error("timeout"); return kv.create(key, data); } } as unknown as KV;
  const slow = await issue(17, ["a.one"], async () => ["a.one"], late).then(() => "returned", (e: Error) => e.message);
  c("a closed record that lands only at the last try is still replaced", slow === "returned" && await lists(17) === JSON.stringify([["a.one"], ["a.one"]]), { slow, lists: await lists(17) });
  const gone = await issue(10, ["a.one"], async () => { throw new Error("the grant is gone"); }).then(() => "returned", (e: Error) => e.message);
  c("provisioning without a grant writes nothing", gone === "the grant is gone" && await record(10) === undefined, gone);

  // ── only an accepted write confirms ──
  await issue(11, ["a.one", "a.two"]);
  /** The real bucket, with the answer of the next `lost` writes lost after they landed, or before. */
  const losing = (lost: number, lands: boolean) => ({
    get: (key: string) => kv.get(key),
    update: async (key: string, data: Uint8Array, revision: number) => {
      if (lost-- <= 0) return kv.update(key, data, revision);
      if (lands) await kv.update(key, data, revision);
      throw new Error("timeout");
    },
  }) as unknown as KV;
  c("a lost answer is settled by another write", await narrowGrantedReads(losing(1, true), agent(11), row(11, ["a.one"])) === "narrowed" && (await record(11))?.allowSubscribe.join() === "a.one", await lists(11));
  await issue(12, ["a.one", "a.two"]);
  const unconfirmed = async (lands: boolean) => narrowGrantedReads(losing(Infinity, lands), agent(12), row(12, ["a.one"])).then(() => "returned", (e: Error) => e.message);
  c("writes that never land are unconfirmed", /unconfirmed.*timeout/.test(await unconfirmed(false)) && (await record(12))?.allowSubscribe.join() === "a.one,a.two", await lists(12));
  c("writes that land without an answer are unconfirmed too", /unconfirmed.*timeout/.test(await unconfirmed(true)) && (await record(12))?.allowSubscribe.join() === "a.one", await lists(12));
  c("the same call again confirms it", await narrowGrantedReads(kv, agent(12), row(12, ["a.one"])) === "narrowed" && (await record(12))?.allowSubscribe.join() === "a.one", await lists(12));

  // ── restoring a committed grant within the original ceiling ──
  await issue(50, ["a.one", "a.two"]);
  const original = await lists(50);
  await narrowGrantedReads(kv, agent(50), row(50, ["a.one"]));
  const cut = await lists(50);
  const restored = await restoreGrantedReads(kv, agent(50), row(50, ["a.one", "a.two"]));
  c("a channel given back to the same lifecycle returns without changing its ceiling",
    original === '[["a.one","a.two"],["a.one","a.two"]]' && cut === '[["a.one"],["a.one","a.two"]]'
    && restored === "restored" && await lists(50) === original);

  await issue(51, ["a.one"]);
  await narrowGrantedReads(kv, agent(51), row(51, []));
  const bounded = await restoreGrantedReads(kv, agent(51), row(51, ["a.one", "a.two"]));
  c("restoring a grant opens a channel within the ceiling and leaves one above it out",
    bounded === "restored" && await lists(51) === '[["a.one"],["a.one"]]');

  await issue(52, ["a.one"]);
  const successor = { ...agent(52), lifecycleUid: uid(53) };
  await reissueAcl(kv, "local.agent52", successor.lifecycleUid, ["b.one"]);
  const successorKey = aclKey("local.agent52", successor.lifecycleUid);
  const successorBefore = await kv.get(successorKey);
  const stale = await restoreGrantedReads(kv, agent(52), async () => ({ ...successor, allowSubscribe: ["b.one"] }))
    .then(() => "returned", (e: Error) => e.message);
  c("an old lifecycle refuses the successor's grant and writes neither record",
    stale.includes("belongs to") && successorBefore !== null && successorBefore.string().includes('"b.one"')
    && (await kv.get(successorKey))?.revision === successorBefore.revision && (await record(52))?.revision === 1);

  const damagedKey = aclKey("local.agent54", uid(54));
  const damagedAt = await kv.put(damagedKey, "not JSON");
  const damaged = await restoreGrantedReads(kv, agent(54), row(54, ["a.one"])).then(() => "returned", (e: Error) => e.message);
  const damagedAfter = await kv.get(damagedKey);
  c("a damaged record refuses restoration and keeps the original bytes and revision",
    /unconfirmed.*unreadable/.test(damaged) && damagedAfter?.revision === damagedAt && damagedAfter.string() === "not JSON");

  const missingKey = aclKey("local.agent55", uid(55));
  const missing = await restoreGrantedReads(kv, agent(55), row(55, ["a.one"]));
  c("restoration does not create a missing record", missing === "absent" && await kv.get(missingKey) === null);
  await issue(55, ["a.one"]);
  await deleteAcl(kv, "local.agent55", uid(55));
  const removed = await kv.get(missingKey);
  const absent = await restoreGrantedReads(kv, agent(55), row(55, ["a.one"]));
  c("restoration leaves a removal marker in place",
    absent === "absent" && removed?.operation === "PURGE" && (await kv.get(missingKey))?.revision === removed.revision);

  for (const [n, first, second] of [[56, restoreGrantedReads, narrowGrantedReads], [57, narrowGrantedReads, restoreGrantedReads]] as const) {
    await issue(n, ["a.one", "a.two", "a.three"]);
    await narrowGrantedReads(kv, agent(n), row(n, ["a.one", "a.two"]));
    let grant = ["a.one", "a.two", "a.three"], attempts = 0;
    const firstResult = await first(kv, agent(n), async () => {
      const read = { ...agent(n), allowSubscribe: grant };
      if (++attempts === 1) {
        grant = ["a.one", "a.three"];
        await second(kv, agent(n), row(n, grant));
      }
      return read;
    });
    c(`restoration and narrowing honor the last grant with ${firstResult} finishing last`, attempts === 2
      && await lists(n) === '[["a.one","a.three"],["a.one","a.two","a.three"]]');
  }

  await issue(58, ["a.one"]);
  await narrowGrantedReads(kv, agent(58), row(58, []));
  const restore58 = (on: KV) => restoreGrantedReads(on, agent(58), row(58, ["a.one"]));
  const lost = await restore58(losing(Infinity, true)).then(() => "returned", (e: Error) => e.message);
  const lostRecord = await record(58);
  c("a restored list without an accepted answer is unconfirmed",
    /unconfirmed.*timeout/.test(lost) && lostRecord?.allowSubscribe.join() === "a.one");
  const confirmed = await restore58(losing(1, true));
  c("another accepted write confirms restoration after a lost answer",
    confirmed === "restored" && lostRecord !== undefined && (await record(58))?.revision === lostRecord.revision + 2);

  await issue(59, ["a.one"]);
  await narrowGrantedReads(kv, agent(59), row(59, []));
  const reopened = await restoreGrantedReads(kv, agent(59), row(59, ["a.one"]));
  const liveLists = await lists(59);
  const fenced = await fenceAcl(kv, "local.agent59", uid(59));
  const restoreKey = aclKey("local.agent59", uid(59));
  const beforeFenceCheck = await kv.get(restoreKey);
  let fencedGrantReads = 0;
  const retiring = await restoreGrantedReads(kv, agent(59), async () => {
    fencedGrantReads++;
    return row(59, ["a.one"])();
  });
  const afterFenceCheck = await kv.get(restoreKey);
  c("a live grant restores an unmarked row but cannot change a fenced row",
    reopened === "restored" && liveLists === '[["a.one"],["a.one"]]' && fenced === "fenced"
    && retiring === "retiring" && fencedGrantReads === 0 && (await record(59))?.retiring === true && await lists(59) === '[[],["a.one"]]'
    && beforeFenceCheck !== null && afterFenceCheck !== null && afterFenceCheck.revision === beforeFenceCheck.revision
    && Buffer.from(afterFenceCheck.value).equals(beforeFenceCheck.value));

  for (const [n, shouldFence] of [[60, false], [61, true]] as const) {
    await issue(n, ["a.one"]);
    await narrowGrantedReads(kv, agent(n), row(n, []));
    const empty = await record(n);
    let markRead = () => {};
    const grantRead = new Promise<void>((resolve) => { markRead = resolve; });
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const pending = restoreGrantedReads(kv, agent(n), async () => {
      const current = await row(n, ["a.one"])();
      reads++;
      markRead();
      await released;
      return current;
    });
    await Promise.race([grantRead, pending.then(() => { throw new Error("restore answered before reading the grant"); })]);
    try { if (shouldFence) await fenceAcl(kv, `local.agent${n}`, uid(n)); }
    finally { release(); }
    const answered = await pending;
    const after = await record(n);
    c(`restoration of an empty row ${shouldFence ? "loses to the fence" : "lands without a fence"}`,
      empty !== undefined && after !== undefined && after.revision === empty.revision + 1 && reads === 1
      && (shouldFence ? answered === "retiring" && after.retiring === true && await lists(n) === '[[],["a.one"]]'
        : answered === "restored" && after.retiring === undefined && await lists(n) === '[["a.one"],["a.one"]]'));
  }

  // ── a repeated start of the same lifecycle ──
  await issue(65, ["a.one", "a.two"], async () => ["a.one", "a.two"]);
  await narrowGrantedReads(kv, agent(65), row(65, ["a.one"]));
  await issue(65, ["a.one"], async () => ["a.one"]);
  const repeated = await lists(65);
  await restoreGrantedReads(kv, agent(65), row(65, ["a.one", "a.two"]));
  c("a channel taken away before a repeated start can still be given back",
    repeated === '[["a.one"],["a.one","a.two"]]' && await lists(65) === '[["a.one","a.two"],["a.one","a.two"]]', { repeated, restored: await lists(65) });

  await issue(66, ["a.one", "a.two"], async () => ["a.one"]);
  const firstStart = await lists(66);
  await issue(66, ["a.one", "a.two"], async () => ["a.one", "a.two"]);
  await narrowGrantedReads(kv, agent(66), row(66, ["a.one"]));
  await issue(66, ["a.one", "a.two"], async () => ["a.one"]);
  await restoreGrantedReads(kv, agent(66), row(66, ["a.one"]));
  c("a repeated start opens nothing its grant does not name", await lists(66) === '[["a.one"],["a.one","a.two"]]', await lists(66));
  c("and the first start is given what its grant allows", firstStart === '[["a.one"],["a.one"]]', firstStart);

  await issue(67, ["a.one", "b.>"], async () => ["a.one", "b.>"]);
  await issue(67, ["b.x", "c.new"], async () => ["b.x", "c.new"]);
  c("a repeated start adds a channel its grant gained, and none an entry already covers",
    await lists(67) === '[["b.x","c.new"],["a.one","b.>","c.new"]]', await lists(67));
  await issue(67, ["b.x"]);
  c("a reissue that reads no grant replaces the whole record", await lists(67) === '[["b.x"],["b.x"]]', await lists(67));

  await issue(68, ["a.one"], async () => ["a.one"]);
  await fenceAcl(kv, "local.agent68", uid(68));
  await issue(68, ["a.one"], async () => []);
  c("a repeated start of a retiring lifecycle stays closed and marked, with its ceiling",
    (await record(68))?.retiring === true && await lists(68) === '[[],["a.one"]]', await lists(68));

  for (const [n, what, value, want] of [
    [69, "a record without a ceiling counts what it allows as one", { allowSubscribe: ["a.one", "a.two"], revision: 1, updatedAt: 1 }, '[["a.one"],["a.one","a.two"]]'],
    [70, "a ceiling that is no list is replaced", { allowSubscribe: ["a.one", "a.two"], issuedAllowSubscribe: "a.two", revision: 1, updatedAt: 1 }, '[["a.one"],["a.one"]]'],
  ] as const) {
    await kv.put(aclKey(`local.agent${n}`, uid(n)), JSON.stringify(value));
    await issue(n, ["a.one"], async () => ["a.one"]);
    c(`at a repeated start ${what}`, await lists(n) === want, await lists(n));
  }

  // ── provisioning on a committed grant: the record, the consumer and the boot list agree ──
  /** A provisioner over the real bucket that notes what it was asked for. `recording` leaves the grant out, as an older one does. */
  const provisioner = (recording: "with the grant" | "alone" = "with the grant") => {
    const did: string[] = [];
    const p: DurableProvisioner = {
      provisionDmInbox: async () => { did.push("dm"); }, provisionDlvInbox: async () => { did.push("dlv"); }, provisionTaskQueue: async () => { did.push("task"); },
      commitAcl: async () => { did.push("commit"); },
      reissueAcl: async (principal, lifecycle, allow, currentReads, pluginChannelsEnabled) => {
        did.push("acl");
        if (recording === "with the grant") return (await reissueAcl(kv, principal, lifecycle, allow, pluginChannelsEnabled, currentReads)).allowSubscribe;
        await currentReads?.();
        await reissueAcl(kv, principal, lifecycle, allow);
      },
    };
    return { did, p };
  };
  const provision = (n: number, on: { p: DurableProvisioner }, opts: ProvisionDurablesOpts) => provisionAgentDurables(on.p, agent(n), opts).then((list) => JSON.stringify(list), (e: Error) => e.message);
  {
    const on = provisioner(), said = await provision(30, on, { allowSubscribe: ["a.one", "a.two"], currentReads: async () => ["a.one"] });
    c("the list returned is the one recorded", said === '["a.one"]' && await lists(30) === '[["a.one"],["a.one"]]' && on.did.join() === "dm,acl,dlv", { said, did: on.did });
  }
  {
    const on = provisioner("alone"), said = await provision(31, on, { allowSubscribe: ["a.one", "a.two"], currentReads: async () => ["a.one"] });
    c("a provisioner that reads the grant but does not say what it recorded is refused", /does not return the read list it recorded/.test(said) && !on.did.includes("dlv"), { said, did: on.did, lists: await lists(31) });
  }
  {
    const on = provisioner(), said = await provision(32, on, { allowSubscribe: ["a.one"], currentReads: async () => [] });
    c("a grant without channels gets a closed record and no channel consumer", said === "[]" && await lists(32) === "[[],[]]" && on.did.join() === "dm,acl", { said, did: on.did });
  }
  {
    const on = provisioner(), said = await provision(33, on, { subscribe: ["a.two"], allowSubscribe: ["a.one", "a.two"], currentReads: async () => ["a.one"] });
    c("a boot channel the grant no longer has is refused before anything is provisioned", said === 'subscribe "a.two" is not within allowSubscribe [a.one]' && on.did.length === 0 && await record(33) === undefined, { said, did: on.did });
    let reads = 0;
    const during = await provision(33, on, { subscribe: ["a.two"], allowSubscribe: ["a.one", "a.two"], currentReads: async () => (++reads === 1 ? ["a.one", "a.two"] : ["a.one"]) });
    c("and when it goes during provisioning the record has the edited list, and there is no channel consumer",
      during === 'subscribe "a.two" is not within allowSubscribe [a.one]' && await lists(33) === '[["a.one"],["a.one"]]' && !on.did.includes("dlv"), { during, did: on.did, lists: await lists(33) });
  }
  {
    const on = provisioner(), said = await provision(34, on, { allowSubscribe: ["a.one", "a.two"], durableMembership: false, currentReads: async () => ["a.one"] });
    c("a live-only agent gets no record, and the list returned is limited to its grant", said === '["a.one"]' && await record(34) === undefined, { said, did: on.did });
  }
  for (const [n, pluginChannelsEnabled, want] of [[35, false, '["ext.p.room"]'], [36, true, "[]"], [37, undefined, "[]"]] as const) {
    const said = await provision(n, provisioner(), { allowSubscribe: [">"], pluginChannelsEnabled, currentReads: async () => ["ext.p.room"] });
    await issue(n + 10, [">"]);
    await narrowGrantedReads(kv, agent(n + 10), row(n + 10, ["ext.p.room"]), { pluginChannelsEnabled });
    c(`a wildcard against a plugin channel, plugin route ${pluginChannelsEnabled === undefined ? "not named" : pluginChannelsEnabled ? "on" : "off"}: provisioning and narrowing agree`,
      said === want && JSON.stringify((await record(n + 10))?.allowSubscribe) === want, { said, narrowed: await lists(n + 10) });
  }

  await nc.drain().catch(() => {});
  const complete = ok + fail === EXPECTED_CELLS;
  if (!complete) console.error(`expected ${EXPECTED_CELLS} cells, ran ${ok + fail}`);
  console.log(`\nACL CAS SMOKE ${fail === 0 && complete ? "OK ✅" : "FAILED ❌"}  (${ok} passed, ${fail} failed)`);
  if (fail > 0 || !complete) process.exitCode = 1;
} catch (e) {
  console.error("  ✗ scenario threw:", e);
  process.exitCode = 1;
} finally {
  if (broker.pid) { try { process.kill(broker.pid, "SIGKILL"); } catch { /* gone */ } }
  await wait(200);
  rmSync(sd, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
  process.exit(process.exitCode ?? 0);
}
