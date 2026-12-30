import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { ARTIFACTS_CAPABILITY, mintLifecycleUid, permissionsFor, type KickTarget } from "@cotal-ai/core";
import { makeDeliveryAdminEvictor } from "../src/barrier-evict.js";
import { policyEnforcer, type EnforcementDeps } from "../src/channel-tag-enforcement.js";
import { logTime } from "../src/channel-tag-log-broker.js";
import { changeKey, setForbidMarker } from "../src/channel-tag-policy-head.js";
import { credRowKey, finalizeAgentMint, parseLedgerRow, stageAgentMint } from "../src/credential-ledger.js";
import { makeLedgerScannerOverConnection } from "../src/ledger-scanner.js";
import { openLifecycleRegistry, registryStores } from "../src/lifecycle-registry.js";
import { readPolicyChangeDocument } from "../src/policy-change-document.js";
import { readPolicy, type PolicyHeadStore } from "../src/policy-head-write.js";
import { makeReadRemoval } from "../src/policy-read-steps.js";
import { withBrokerCallout } from "./_policy-release-cells.js";
import { begin, entity, human, managed, type ReleaseWorld, withWorld, write } from "./_policy-release-world.js";
import { hex } from "./_policy-start-fixture.js";
import { preparePolicyCut } from "./_policy-store-cells.js";

export type Worker = ReturnType<typeof policyEnforcer>;
type Broker = Parameters<Parameters<typeof withBrokerCallout>[1]>[0];
type Managed = ReturnType<typeof managed>;
export type Root = { owner: string; actor: string; lifecycleUid: string; credentialId: string; scope: string[] };
export type Evict = EnforcementDeps["evict"];

export const deadlineMs = 2_000;
export const fixtureCell = (run: (fixture: EnforcementFixture) => Promise<void>, { readAccess = false, pluginChannels = false, retires = true, artifacts = false } = {}) => withWorld(async world => {
  const owner = human(world, "enforcement"), other = human(world, "enforcement_control");
  await begin(world, [owner.owner, other.owner]);
  await write(world, setForbidMarker);
  await withBrokerCallout(world, async broker => {
    const f = await openEnforcement(world, broker, owner, other);
    try { await run(f); } finally { await Promise.all(f.workers.map(w => w.close())); }
  }, { actorPerMinute: 600, ownerPerMinute: 1_200, responseDeadlineMs: deadlineMs,
    permissionsFor: readAccess ? (t, connId) => permissionsFor("agent", world.account.space, {
      owner: t.owner, actor: t.act.actor, connId, lifecycleUid: t.act.lifecycleUid,
    }, {
      allowSubscribe: ["general", ...(pluginChannels ? ["ext.notes.read"] : [])], allowPublish: artifacts ? ["general"] : [], pluginChannelsEnabled: pluginChannels,
      ...(artifacts ? { capabilities: [ARTIFACTS_CAPABILITY] } : {}),
    }) : undefined });
}, { retires, pluginChannels });

export type EnforcementFixture = Awaited<ReturnType<typeof openEnforcement>>;
async function openEnforcement(world: ReleaseWorld, broker: Broker, owner: ReturnType<typeof human>, other: ReturnType<typeof human>) {
  const { account, tagged, store, observer } = world, { space } = account, workers: Worker[] = [], logs: string[] = [];
  const registry = await openLifecycleRegistry(tagged.writer.nc, space, makeLedgerScannerOverConnection(tagged.writer.nc, space));
  const { authKv } = registryStores(registry), reader = registryStores(world.registry).authKv;
  const removal = makeReadRemoval({ space, server: world.broker.servers,
    dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! }, log: line => logs.push(line) });
  const realEvict = makeDeliveryAdminEvictor({ space, server: world.broker.servers,
    dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! }, log: line => logs.push(line) });
  const calls: { principal: string; pairs: KickTarget[]; time: number; reply?: Awaited<ReturnType<Evict>> }[] = [];
  const evict: Evict = async (principal, pairs) => {
    assert(pairs?.length && pairs.length <= 256);
    const call: (typeof calls)[number] = { principal, pairs, time: performance.now() };
    calls.push(call);
    return call.reply = await realEvict(principal, pairs);
  };
  const worker = (options?: Partial<EnforcementDeps>) => {
    const runner = policyEnforcer({ registry, store, evict, removal, trustedReader: async () => true,
      responseDeadlineMs: deadlineMs, brokerClockToleranceMs: 0,
      log: line => logs.push(line), ...options });
    workers.push(runner);
    return runner;
  };
  const root = async (grant: Managed | ReturnType<typeof human>): Promise<Root> => ({ ...grant,
    scope: "stored" in grant ? grant.stored.scope : grant.scope, credentialId: await world.plane.mintConnectCredential(grant) });
  const agent = (actor: string) => root(managed(world, owner.owner, actor, `${owner.owner}.${owner.actor}`));
  const dial = async (row: Root) => broker.dial(await broker.issue(row, row.credentialId));
  const row = async (root: Root) => {
    const name = credRowKey(root.lifecycleUid, root.credentialId), value = await reader.get(name);
    return value?.operation === "PUT" ? parseLedgerRow(value.value, name) : undefined;
  };
  const siblingRoot = async (root: Root, sourceChain = ["root"]): Promise<Root> => {
    const credentialId = mintLifecycleUid();
    const staged = await stageAgentMint(registry, { lifecycleUid: root.lifecycleUid, credentialId, holderPrincipal: `${root.owner}.${root.actor}`,
      sourceChain, exp: Date.now() + 60_000 });
    await finalizeAgentMint(registry, staged);
    return { ...root, credentialId };
  };
  const cut = async (n: number, rows: readonly Root[], { at = logTime(store.log), readSteps = false } = {}) => {
    // A change names one lifecycle once, with every root it takes away there.
    const obligations = rows.filter((item, index) => rows.findIndex(other => other.lifecycleUid === item.lifecycleUid) === index).map(item => ({
      lifecycle: item.lifecycleUid, principal: entity(item.owner), replace: false, readSteps,
      superseded: rows.filter(other => other.lifecycleUid === item.lifecycleUid).map(other => other.credentialId) }));
    const commit = await preparePolicyCut(world, n, { obligations, at });
    const result = await commit(store);
    assert.equal(result.status, "landed");
    return hex(n);
  };
  // The witness refuses a read while the worker's own record is on its way, so a cell that looks beside it asks again.
  const snapshot = () => until(async () => {
    const read = await readPolicy(observer);
    return read.status === "read" ? read : undefined;
  }, "a readable policy head", 2_000);
  const document = async (changeId: string) => {
    const { head, documents, position } = await snapshot(), entry = head.cut?.changes[changeKey(changeId)];
    assert(entry);
    const read = readPolicyChangeDocument(documents, entry.document, { changeId, space, incarnation: position.incarnation, kind: entry.kind, revision: entry.revision });
    assert(read.status === "read");
    return read.document;
  };
  return { world, broker, owner, other, registry, authKv, calls, evict, removal, worker, workers, logs, root, agent, dial, row, siblingRoot, cut, snapshot, document };
}

export async function until<T>(probe: () => T | undefined | Promise<T | undefined>, label: string, ms = 12_000): Promise<T> {
  const deadline = performance.now() + ms;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await wait(20);
  } while (performance.now() < deadline);
  throw new Error(`waiting for ${label}`);
}

export async function finished(f: EnforcementFixture, id: string, count = 1) {
  const marks = (await f.document(id)).obligations.map(item => item.mark);
  assert.equal(marks.length, count);
  assert(marks.every(mark => mark.state === "closed"));
  return marks;
}

export const copyStore = (f: EnforcementFixture, patch: Partial<PolicyHeadStore["policy"]>): PolicyHeadStore =>
  ({ ...f.world.store, policy: { ...f.world.store.policy, ...patch } });

export const wrongReply = (principal: string) => ({ principal, scanComplete: false, verifiedGone: false, kicked: 0, remaining: 0 });
