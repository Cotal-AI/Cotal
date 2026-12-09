/**
 * The Manager's admissible mint and its takeover plan (SPEC 13.1), with no broker: a fake clock drives
 * `admitMint`, and `managerBrokerPlan` runs over hand-built ledger rows on a root on disk.
 *
 *  - same second (2u): a cutoff at the current second waits one second, and the minted iat is past it;
 *  - boundary (2v): `E = now + 5` waits and mints once; `E = now + 6` mints at once without waiting;
 *  - clock step back (2w a): the first JWT, iat <= E, is never returned, and the second one is past E;
 *  - step beyond the budget (2w b): exactly two mints, the line logged once with both iat values and E;
 *  - the wait never exceeds the 6 s budget on the monotonic clock, and no lock is held while it waits;
 *  - the plan: persisted keys at the takeover cutoff with raise, a row 4 s ahead raises it, a row 30 s ahead is
 *    capped at now and reported uncovered, a single-use key at its expiry, an unkeyed row evicted by holder, an
 *    expired one skipped, and a foreign instance's keyed standing rows never in the keys (2i).
 *
 * Run: tsx packages/workspace/smoke/manager-mint-admissible.smoke.ts
 */
import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpaceAuth, credsClaims, DEV_OWNER, mintCreds, newIdentity, principalKey, type EpServeLedgerRow } from "@cotal-ai/core";
import { admitMint, type MintClock } from "../src/manager-mint-admissible.js";
import { brokerRevocationForManager, managerBrokerPlan } from "../src/manager-broker-revocation.js";
import { createManagerInstanceIdentity, claimManagerSiblingIdentities } from "../src/auth-identity.js";
import { recordSingleUseKey } from "../src/broker-revocation.js";
import { workspaceSecretStore } from "../src/secret-store-fs.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const auth = await createSpaceAuth("mgrmint");

/** A credential whose iat is `iat`: the JWT library stamps iat from Date.now(), so the clock is set for the call. */
async function jwtAt(iat: number): Promise<string> {
  const real = Date.now;
  Date.now = () => iat * 1000 + 100;
  try { return await mintCreds(auth, newIdentity(), "goal-writer", { goalWriter: { endpoint: "manager" } }); }
  finally { Date.now = real; }
}

let held = false;

/** A clock whose wall time can be stepped apart from its monotonic time. */
function fakeClock(startSec: number) {
  let wall = startSec * 1000 + 100, mono = 0;
  const slept: number[] = [];
  const clock: MintClock = { now: () => wall, monotonic: () => mono, sleep: async (ms) => { assert.equal(held, false, "no lock is held while waiting"); slept.push(ms); wall += ms; mono += ms; } };
  return { clock, slept, step: (ms: number) => { wall += ms; }, sec: () => Math.floor(wall / 1000) };
}

const withLock = async <T>(fn: () => Promise<T>) => { assert.equal(held, false, "the lock is not re-entered"); held = true; try { return await fn(); } finally { held = false; } };

async function run(cutoff: number | undefined, c: ReturnType<typeof fakeClock>, onMint: () => void = () => {}) {
  const mints: number[] = [], lines: string[] = [];
  const creds = await admitMint({
    key: "UKEY", clock: c.clock, log: (l) => lines.push(l), withLock,
    readCutoff: async () => cutoff,
    mint: async () => { assert.equal(held, true, "a mint runs under the lock"); onMint(); const iat = c.sec(); mints.push(iat); return jwtAt(iat); },
  });
  return { creds, mints, lines };
}

const now0 = 1_900_000_000;
{
  const c = fakeClock(now0);
  const r = await run(now0, c);
  assert.deepEqual(r.mints, [now0 + 1], "2u: a cutoff in the current second waits one second, and the one mint is past it");
  assert.ok(r.lines.some((l) => /^manager startup: waiting 1s/.test(l)), "2u: the wait is logged before it starts");
}
{
  const c = fakeClock(now0);
  const r = await run(now0 + 5, c);
  assert.deepEqual(r.mints, [now0 + 6], "2v: E = now + 5 waits to E + 1 and mints once");
  assert.ok(c.slept.reduce((a, b) => a + b, 0) <= 6000, "2v: the wait stays within 6 s");
}
{
  const c = fakeClock(now0);
  const r = await run(now0 + 6, c);
  assert.deepEqual([r.mints, c.slept], [[now0], []], "2v/2w c: E = now + 6 mints once at once, with no wait and no re-mint");
  assert.ok(r.lines.some((l) => /more than 5s ahead/.test(l)), "2v: the cutoff past the cap is logged");
}
{
  const c = fakeClock(now0);
  let first = true;
  const r = await run(now0 + 2, c, () => { if (first) { first = false; c.step(-2000); } });
  assert.equal(r.mints.length, 2, "2w a: a first JWT at or before E is followed by exactly one more mint");
  assert.ok(r.mints[0]! <= now0 + 2 && r.mints[1]! > now0 + 2, "2w a: the second JWT is past E", );
  assert.equal(credsClaims(r.creds).iat, r.mints[1], "2w a: the returned JWT is the second");
  assert.equal(r.lines.filter((l) => /clock moved backwards/.test(l)).length, 0, "2w a: nothing is logged when the second mint is admitted");
}
{
  const c = fakeClock(now0);
  let first = true;
  const r = await run(now0 + 2, c, () => { if (first) { first = false; c.step(-60_000); } });
  assert.equal(r.mints.length, 2, "2w b: exactly two mints, never a third");
  const line = r.lines.filter((l) => /clock moved backwards/.test(l));
  assert.equal(line.length, 1, "2w b: the backward step is logged once");
  assert.ok(line[0]!.includes(String(r.mints[0])) && line[0]!.includes(String(r.mints[1])) && line[0]!.includes(String(now0 + 2)), "2w b: the line names both iat values and E");
  assert.ok(c.clock.monotonic() <= 6000, "2w b: the whole wait stays within the 6 s monotonic budget");
}
{
  const c = fakeClock(now0);
  const r = await run(undefined, c);
  assert.deepEqual([r.mints, c.slept], [[now0], []], "no cutoff on the key: one mint, no wait");
}

// One hold of the lock reads E and mints on every branch that does not wait, so a push between two holds cannot be
// missed. The lock below serializes holds and lets a concurrent push land between them.
{
  let holds = 0;
  let cutoff: number | undefined;
  const c = fakeClock(now0);
  const between = async () => { cutoff = c.sec(); };
  const tracked = async <T>(fn: () => Promise<T>) => { holds++; const r = await withLock(fn); if (holds === 1) await between(); return r; };
  const mints: number[] = [];
  const creds = await admitMint({
    key: "UKEY", clock: c.clock, log: () => {}, withLock: tracked,
    readCutoff: async () => cutoff,
    mint: async () => { const iat = c.sec(); mints.push(iat); return jwtAt(iat); },
  });
  assert.deepEqual([holds, mints.length], [1, 1], "no cutoff: one hold reads E and mints, with nothing between the read and the mint");
  assert.equal(credsClaims(creds).iat, now0, "the mint is the one made under that hold");
}
{
  // The same with a cutoff already past: no wait, one hold.
  let holds = 0;
  const c = fakeClock(now0);
  const tracked = async <T>(fn: () => Promise<T>) => { holds++; return withLock(fn); };
  await admitMint({ key: "UKEY", clock: c.clock, log: () => {}, withLock: tracked, readCutoff: async () => now0 - 5, mint: async () => jwtAt(c.sec()) });
  assert.equal(holds, 1, "a cutoff already passed: one hold, no wait");
  // And with a cutoff past the cap.
  holds = 0;
  await admitMint({ key: "UKEY", clock: c.clock, log: () => {}, withLock: tracked, readCutoff: async () => c.sec() + 600, mint: async () => jwtAt(c.sec()) });
  assert.equal(holds, 1, "a cutoff past the cap: one hold, no wait");
}
{
  // A push lands while the mint waits: the hold after the wait reads the new E, and the mint is past it.
  const c = fakeClock(now0);
  let cutoff = now0;
  let pushed = false;
  // One push, during the first wait, of a cutoff one second later than the one being waited past.
  const clock: MintClock = { ...c.clock, sleep: async (ms) => { if (!pushed) { pushed = true; cutoff = now0 + 1; } await c.clock.sleep(ms); } };
  const mints: number[] = [];
  await admitMint({ key: "UKEY", clock, log: () => {}, withLock, readCutoff: async () => cutoff, mint: async () => { const iat = c.sec(); mints.push(iat); return jwtAt(iat); } });
  assert.ok(pushed && mints.at(-1)! > cutoff, "a cutoff raised during the wait is read again under the lock, and the returned mint is past it");
}

// The takeover plan over a family on a root on disk.
const root = mkdtempSync(join(tmpdir(), "mgr-plan-"));
try {
  mkdirSync(join(root, ".cotal"), { recursive: true });
  const space = "mgrplan";
  const own = createManagerInstanceIdentity(root, space, () => ({ instanceId: "i".repeat(26), serveIdentity: newIdentity() }));
  const sib = claimManagerSiblingIdentities(root, space);
  const store = workspaceSecretStore(root);
  const now = Math.floor(Date.now() / 1000);
  const p = (id: string) => principalKey(DEV_OWNER, id).key;
  const row = (credentialId: string, holder: string, extra: Partial<EpServeLedgerRow>): EpServeLedgerRow => ({
    credentialId, credentialKey: "", holderPrincipal: holder, endpoint: "manager", lifecycleUid: own.instanceId, sourceChain: ["root"], state: "active",
    exp: now + 3600, generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0, ...extra,
  } as EpServeLedgerRow);
  const session = newIdentity(), legacyHolder = newIdentity(), expiredHolder = newIdentity();
  await recordSingleUseKey(store, space, session.id, now + 300);
  const family = [
    row("serve1", p(own.serveIdentity.id), { credentialKey: own.serveIdentity.id, iat: now - 100 }),
    row("serve2", p(own.serveIdentity.id), { credentialKey: own.serveIdentity.id, iat: now + 4 }),
    row("gw1", p(sib.goalWriter.id), { credentialKey: sib.goalWriter.id, iat: now + 30 }),
    row("sl-legacy", p(sib.sessionLedger.id), {}),
    row("sess", p(session.id), { credentialKey: session.id, iat: now - 10, exp: now + 300 }),
    row("legacy", p(legacyHolder.id), {}),
    row("old", p(expiredHolder.id), { exp: now - 3600 }),
  ];
  const lines: string[] = [];
  const t = { space, servers: "nats://127.0.0.1:1", root, instanceId: own.instanceId, log: (l: string) => lines.push(l) };
  const plan = await managerBrokerPlan(t, store, family, [own.serveIdentity.id, sib.goalWriter.id, sib.sessionLedger.id]);
  const at = (k: string) => plan.keys.find((x) => x.key === k);
  assert.ok(at(own.serveIdentity.id)!.at >= now + 4 && at(own.serveIdentity.id)!.at <= now + 5 && at(own.serveIdentity.id)!.raise === true, "a persisted key is cut at its latest iat within the cap, raised");
  assert.ok(at(sib.goalWriter.id)!.at < now + 30 && plan.uncovered.some((u) => u.credentialId === "gw1"), "a row 30 s ahead is capped at now and reported uncovered");
  assert.ok(at(sib.sessionLedger.id) !== undefined && plan.evictByHolder.includes(p(sib.sessionLedger.id)), "an unkeyed row on a persisted principal revokes the key and is also swept by holder");
  assert.ok(at(session.id)!.at >= now + 300 && at(session.id)!.raise === undefined, "a single-use key is revoked at its expiry");
  assert.ok(plan.evictByHolder.includes(p(legacyHolder.id)) && !plan.evictByHolder.includes(p(expiredHolder.id)), "an unkeyed unexpired row is evicted by holder; an expired one is skipped");
  assert.equal(new Set(plan.keys.map((k) => k.key)).size, plan.keys.length, "no key is named twice");

  // 2i: another instance's keyed standing rows, on its own persisted keys, never enter the claim.
  const foreignServe = newIdentity(), foreignGw = newIdentity();
  const foreign = [
    row("fs", p(foreignServe.id), { credentialKey: foreignServe.id, iat: now - 5 }),
    row("fg", p(foreignGw.id), { credentialKey: foreignGw.id, iat: now - 5 }),
  ];
  const foreignPlan = await managerBrokerPlan({ ...t, instanceId: "j".repeat(26) }, store, foreign, []);
  assert.deepEqual(foreignPlan.keys, [], "2i: a foreign instance's reusable keys are not put in the claim");
  assert.deepEqual(foreignPlan.evictByHolder, [p(foreignGw.id), p(foreignServe.id)].sort(), "2i: both foreign holders are evicted by holder");
  assert.ok(lines.some((l) => /keys are not recorded/.test(l)), "2i: the foreign residual is logged");
  // 2m: a remote-authority Manager's own root holds no trust record: no step, holder-only, the residual logged once.
  const remoteRoot = mkdtempSync(join(tmpdir(), "mgr-remote-"));
  try {
    const remoteLines: string[] = [];
    const remote = { instanceId: "r".repeat(26), serve: newIdentity().id, goalWriter: newIdentity().id, sessionLedger: newIdentity().id, supervisor: newIdentity().id, executor: newIdentity().id };
    const rt = { space, servers: t.servers, root: remoteRoot, instanceId: remote.instanceId, remote, log: (l: string) => remoteLines.push(l) };
    const composed = await brokerRevocationForManager(rt, workspaceSecretStore(remoteRoot));
    await brokerRevocationForManager(rt, workspaceSecretStore(remoteRoot));
    assert.deepEqual(Object.keys(composed).sort(), ["cursorMode", "log"], "2m: a remote-authority own root composes no step and keeps the holder-only cursor");
    assert.equal(remoteLines.length, 1, "2m: the residual is logged once");
    assert.match(remoteLines[0]!, /supervisor and executor credentials are neither evicted nor revoked/, "2m: the line names the supervisor and executor");
    assert.doesNotMatch(remoteLines[0]!, /[A-Z]{3,}-\d+/, "2m: the line names no tracker id");
    // 2l: a repair on a root with no trust record refuses, naming it. (A Manager start there passes no trust, so
    // `managerBrokerStep` composes nothing and the start runs as before.)
    await assert.rejects(brokerRevocationForManager({ ...rt, instanceId: "q".repeat(26) }, workspaceSecretStore(remoteRoot)), /no trust record/,
      "2l: a repair on a root with no trust record refuses, naming it");
  } finally {
    rmSync(remoteRoot, { recursive: true, force: true });
  }
  console.log("manager mint admissible: same-second, boundary, clock-step, plan and remote-authority cells passed");
  emitSentinel({ passed: counted.cells(), failed: 0 });
} finally {
  rmSync(root, { recursive: true, force: true });
}
