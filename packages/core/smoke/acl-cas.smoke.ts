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
 * The second half covers `narrowGrantedReads`: after an edit of a grant the record keeps only what its own
 * list, the committed grant and the ceiling share, whatever runs next to it, and only an accepted write
 * counts as confirmed.
 *
 * Run: pnpm smoke:acl-cas   (needs nats-server on PATH; part of smoke:ci)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import type { KV } from "@nats-io/kv";
import { isReachable, openAclRegistry, readAcl, commitAcl, reissueAcl, deleteAcl, fenceAcl, aclKey, intersectReadLists, narrowGrantedReads, readAclForAlias, AmbiguousAclAlias } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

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
  const shared = (name: string, a: string[], b: string[], want: string[]) => {
    const got = [intersectReadLists(a, b), intersectReadLists(b, a)].map((list) => JSON.stringify([...list].sort()));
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

  c("no record: none is created", await narrowGrantedReads(kv, agent(3), row(3, ["a.one"])) === "absent" && await record(3) === undefined);
  await issue(3, ["a.one"]);
  await deleteAcl(kv, "local.agent3", uid(3));
  c("a removed record is not brought back", await narrowGrantedReads(kv, agent(3), row(3, ["a.one"])) === "absent" && (await kv.get(aclKey("local.agent3", uid(3))))?.operation === "PURGE");
  await kv.delete(aclKey("local.agent3", uid(3)));
  c("nor one that was deleted", await narrowGrantedReads(kv, agent(3), row(3, ["a.one"])) === "absent" && (await kv.get(aclKey("local.agent3", uid(3))))?.operation === "DEL");
  await kv.put(aclKey("local.agent13", uid(13)), "this-is-not-json");
  const unreadable = await narrowGrantedReads(kv, agent(13), row(13, ["a.one"])).then((r) => r as string, (e: Error) => e.message);
  c("an unreadable record is unconfirmed, not absent, and stays as it is", /unconfirmed.*unreadable/.test(unreadable) && (await kv.get(aclKey("local.agent13", uid(13))))?.string() === "this-is-not-json", unreadable);
  await issue(4, ["a.one"]);
  await fenceAcl(kv, "local.agent4", uid(4));
  await narrowGrantedReads(kv, agent(4), row(4, ["a.one"]));
  c("a fenced record stays fenced", await lists(4) === JSON.stringify([[], ["a.one"]]), await lists(4));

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
    c(`a grant of another ${what} is refused and nothing is written`, said.includes("belongs to") && (await record(5))?.allowSubscribe.join() === "a.one,a.two", said);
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
  c("and never more than it was asked for", await lists(8) === JSON.stringify([["a.one"], ["a.one"]]), await lists(8));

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

  await nc.drain().catch(() => {});
  console.log(`\nACL CAS SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${ok} passed, ${fail} failed)`);
  if (fail > 0) process.exitCode = 1;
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
