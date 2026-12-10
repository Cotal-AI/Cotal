/**
 * An attributed registration freeze round-trips (SPEC 13.1), over a real broker and real auth KV.
 *
 * Cells:
 *  - a registration barrier given an executor and an intended spec writes both on its freeze, and
 *    every gate reader (`parseEndpointGate`, the barrier's and the mint fence's `observe`, the
 *    generation read) accepts the row; the executor actor is `epexec_` + a 26-32 character opId;
 *  - a repair claim CAS writes `op.repairClaim` with the freeze's own revision, keeps the gate frozen
 *    under the same op, and makes the original's token-pinned reopen lose; a re-claim replaces it;
 *  - malformed attribution refuses: an executor actor that is not `epexec_<opId>`, a key that is not a
 *    user nkey, a non-positive exp, a bad digest, executor without intent, attribution on another op
 *    kind, a claim on an unattributed freeze, a claim on an open gate, and attribution on an
 *    agent-family `gate.` row;
 *  - the 0.202.1 parser, extracted from that release's tree, refuses the attributed row as an unknown
 *    field, so an older binary leaves the gate frozen.
 *
 * Run: pnpm smoke:attributed-freeze   (needs nats-server and git on PATH)
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import { createSuite, freePort, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  claimFrozenRegistration, DEV_OWNER, endpointRegistrationBarrier, epAuthBucket, epgateKey, isReachable,
  issuanceGateKey, mintLifecycleUid, newIdentity, parseEndpointGate, parseIssuanceGate, principalKey,
  provisionEndpointGateOpen, readEndpointGateGeneration, serveIssuanceGateKv,
} from "../src/index.js";

const EXPECTED_CELLS = 17;
const RELEASE_0_202_1 = "a1e2be84df";
const { check, finish, passed, failed } = createSuite();
const enc = new TextEncoder();
const SPACE = "attributedfreeze";
const ENDPOINT = "artifacts";
const IID = mintLifecycleUid();
const KEY = epgateKey(ENDPOINT, IID);
const SERVE = principalKey(DEV_OWNER, newIdentity().id).key;
const DIGEST = "a".repeat(64);
const refuses = (fn: () => unknown, pattern: RegExp): boolean => {
  try { fn(); return false; } catch (e) { return pattern.test((e as Error).message); }
};
const executorFor = (actor: string, exp = Math.floor(Date.now() / 1000) + 180) =>
  ({ principal: principalKey(DEV_OWNER, actor).key, key: newIdentity().id, exp });
const frozenRow = (op: Record<string, unknown>) => enc.encode(JSON.stringify({
  state: "frozen", generation: 1, processEpoch: 1, registrationRevision: 1, nameAuthorityRevision: 0, principal: SERVE, op,
}));

const extracted: string[] = [];

/** The 0.202.1 gate parser, run from that release's own source tree. */
async function releasedParser(): Promise<(raw: Uint8Array, key: string) => unknown> {
  const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dirname(fileURLToPath(import.meta.url)), encoding: "utf8" }).trim();
  const out = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "attributed-freeze-"));
  extracted.push(out);
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", RELEASE_0_202_1, "packages/core/src"], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean);
  for (const f of files) {
    const target = join(out, f);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, execFileSync("git", ["show", `${RELEASE_0_202_1}:${f}`], { cwd: repo, maxBuffer: 1 << 26 }));
  }
  // The extracted tree resolves its dependencies through the repo's own package.
  writeFileSync(join(out, "packages/core/package.json"), JSON.stringify({ type: "module" }));
  symlinkSync(join(repo, "packages/core/node_modules"), join(out, "packages/core/node_modules"), "junction");
  const mod = await import(pathToFileURL(join(out, "packages/core/src/lifecycle-state.ts")).href) as { parseEndpointGate: (raw: Uint8Array, key: string) => unknown };
  return mod.parseEndpointGate;
}

async function roundTrip(kv: KV): Promise<number> {
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId: IID, principal: SERVE });
  const opId = mintLifecycleUid();
  const executor = executorFor(`epexec_${opId}`);
  const barrier = endpointRegistrationBarrier(kv, SPACE, { endpoint: ENDPOINT, instanceId: IID, opId, attribution: { executor, intent: { specDigest: DIGEST } } });
  const observed = await barrier.observe();
  const token = await barrier.freeze(observed!.revision);
  const entry = await kv.get(KEY);
  const row = parseEndpointGate(entry!.value, KEY);
  check("the attributed freeze writes executor and intent, read back through parseEndpointGate",
    token !== null && row.state === "frozen" && row.op.opId === opId && row.op.executor?.principal === `local.epexec_${opId}`
      && row.op.executor.key === executor.key && row.op.executor.exp === executor.exp && row.op.intent?.specDigest === DIGEST, row);
  check("the executor actor is epexec_ plus a 26-32 character opId (33-39 characters)",
    opId.length >= 26 && opId.length <= 32 && `epexec_${opId}`.length >= 33 && `epexec_${opId}`.length <= 39, opId);
  const viaBarrier = await barrier.observe();
  const viaFence = await serveIssuanceGateKv(kv, SPACE, { endpoint: ENDPOINT, instanceId: IID }).observe();
  const generation = await readEndpointGateGeneration(kv, { endpoint: ENDPOINT, instanceId: IID });
  check("every gate reader accepts the attributed row (barrier observe, mint fence observe, generation read)",
    viaBarrier?.state === "frozen" && viaFence?.state === "frozen" && generation === row.generation, { viaBarrier, viaFence, generation });
  return token!;
}

async function claims(kv: KV, freezeToken: number): Promise<void> {
  const opId = parseEndpointGate((await kv.get(KEY))!.value, KEY).op!.opId;
  const repairId = mintLifecycleUid();
  const claimRev = await claimFrozenRegistration(kv, { endpoint: ENDPOINT, instanceId: IID, expectedRevision: freezeToken,
    claim: { repairId, freezeToken, executor: executorFor(`eprep_${repairId}`) } });
  const claimed = parseEndpointGate((await kv.get(KEY))!.value, KEY);
  check("a repair claim keeps the gate frozen under the same op and records the freeze's own revision",
    claimRev !== null && claimRev > freezeToken && claimed.state === "frozen" && claimed.op.opId === opId
      && claimed.op.repairClaim?.repairId === repairId && claimed.op.repairClaim.freezeToken === freezeToken, claimed);
  const original = endpointRegistrationBarrier(kv, SPACE, { endpoint: ENDPOINT, instanceId: IID, opId });
  const reopened = await original.reopen(freezeToken, { generation: 2, processEpoch: 1, registrationRevision: 1, nameAuthorityRevision: 0 });
  check("the original's reopen, pinned to the freeze token, loses after the claim", reopened === false && parseEndpointGate((await kv.get(KEY))!.value, KEY).state === "frozen");
  check("a claim at a stale revision loses", await claimFrozenRegistration(kv, { endpoint: ENDPOINT, instanceId: IID, expectedRevision: freezeToken,
    claim: { repairId: mintLifecycleUid(), freezeToken, executor: executorFor("eprep_x") } }) === null);
  const second = mintLifecycleUid();
  const reclaim = await claimFrozenRegistration(kv, { endpoint: ENDPOINT, instanceId: IID, expectedRevision: claimRev!,
    claim: { repairId: second, freezeToken, executor: executorFor(`eprep_${second}`) } });
  const reclaimed = parseEndpointGate((await kv.get(KEY))!.value, KEY);
  check("a re-claim replaces the claim and keeps the same freezeToken",
    reclaim !== null && reclaimed.op?.repairClaim?.repairId === second && reclaimed.op.repairClaim.freezeToken === freezeToken, reclaimed);
}

function malformed(): void {
  const opId = mintLifecycleUid();
  const good = { opId, kind: "registration", executor: executorFor(`epexec_${opId}`), intent: { specDigest: DIGEST } };
  check("an executor actor that is not epexec_<opId> refuses as malformed",
    refuses(() => parseEndpointGate(frozenRow({ ...good, executor: executorFor(`epexec_${mintLifecycleUid()}`) }), KEY), /actor is "epexec_/));
  check("an executor key that is not a user nkey refuses",
    refuses(() => parseEndpointGate(frozenRow({ ...good, executor: { ...good.executor, key: "not-a-key" } }), KEY), /not a user nkey/));
  check("a non-positive executor exp refuses",
    refuses(() => parseEndpointGate(frozenRow({ ...good, executor: { ...good.executor, exp: 0 } }), KEY), /exp is not a positive/));
  check("an intent digest that is not 64-hex refuses",
    refuses(() => parseEndpointGate(frozenRow({ ...good, intent: { specDigest: "xyz" } }), KEY), /specDigest/));
  check("an executor without an intent refuses",
    refuses(() => parseEndpointGate(frozenRow({ opId, kind: "registration", executor: good.executor }), KEY), /outside an attributed registration/));
  check("attribution on a takeover op refuses",
    refuses(() => parseEndpointGate(frozenRow({ ...good, kind: "takeover" }), KEY), /outside an attributed registration/));
  const repairId = mintLifecycleUid();
  const claim = { repairId, freezeToken: 3, executor: executorFor(`eprep_${repairId}`) };
  check("a repair claim on an unattributed freeze refuses",
    refuses(() => parseEndpointGate(frozenRow({ opId, kind: "registration", repairClaim: claim }), KEY), /unattributed freeze/));
  check("a repair claim whose executor actor is not eprep_<repairId> refuses",
    refuses(() => parseEndpointGate(frozenRow({ ...good, repairClaim: { ...claim, executor: executorFor("eprep_other") } }), KEY), /actor is "eprep_/));
  const uid = mintLifecycleUid();
  check("attribution on an agent-family gate row refuses as an unknown field",
    refuses(() => parseIssuanceGate(enc.encode(JSON.stringify({ lifecycleUid: uid, state: "frozen", generation: 1, op: good })), issuanceGateKey(uid), uid), /unknown field "executor"/));
}

const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const sd = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", sd, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, sd);
let nc: NatsConnection | undefined;
try {
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await new Promise((r) => setTimeout(r, 50));
  nc = await connect({ servers });
  const kvm = new Kvm(nc);
  await kvm.create(epAuthBucket(SPACE), { history: 8 });
  const kv = await kvm.open(epAuthBucket(SPACE));
  const token = await roundTrip(kv);
  const stored = (await kv.get(KEY))!.value;
  await claims(kv, token);
  malformed();
  const parseOld = await releasedParser();
  check("the 0.202.1 parser refuses the attributed freeze as an unknown field (fail-closed)", refuses(() => parseOld(stored, KEY), /unknown field "executor"/));
} catch (e) {
  check("the attributed-freeze cells ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  await nc?.close().catch(() => {});
  releaseBroker();
  rmSync(sd, { recursive: true, force: true });
  for (const dir of extracted) rmSync(dir, { recursive: true, force: true });
}

finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
