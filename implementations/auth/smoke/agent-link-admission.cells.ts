import { randomBytes } from "node:crypto";
import type { NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import {
  agentIdentityKey, canonicalJson, contractDigest, createEndpointStreams, epAuthBucket, EpEnvelopeError, eventChannel, mintAgentUid, mintLifecycleUid,
  parseAgentIdentityRecord,
} from "@cotal-ai/core";
import { linkCustody } from "../src/agent-link-rows.js";
import { finalizeAgentMint, stageAgentMint } from "../src/credential-ledger.js";
import {
  activateLifecycle, beginHeadRetirementWithinBarrier, completeHeadRetirementWithinBarrier, freezeGate, observeGate,
  openLifecycleRegistry, readLifecycleHeadForOperation, registryStores, retireGate, setCurrentRootCredential,
  type LifecycleRegistry,
} from "../src/lifecycle-registry.js";
import { ensureRootCredential } from "../src/root-credential.js";
import * as linkAuthority from "../src/agent-link-authority.js";

type Run = { owner: string; actor: string; lifecycleUid: string };
type Built = {
  commitAgentLinkAtRootMint?: (reg: LifecycleRegistry, run: Run, now: number) => Promise<unknown>;
  readAgentLinkSwitch?: (reg: LifecycleRegistry) => Promise<{ enabled: boolean; revision: number }>;
};
/** A subject this build does not have yet: its cell is NOT REACHED, never a counted failure. */
class NotBuilt extends Error {}
// Resolved by name so each cell reports its own result before the admission writer exists.
const built = linkAuthority as unknown as Built;
const commit = (reg: LifecycleRegistry, run: Run, now: number) => {
  if (!built.commitAgentLinkAtRootMint) throw new NotBuilt("commitAgentLinkAtRootMint");
  return built.commitAgentLinkAtRootMint(reg, run, now);
};
const readSwitch = (reg: LifecycleRegistry) => {
  if (!built.readAgentLinkSwitch) throw new NotBuilt("readAgentLinkSwitch");
  return built.readAgentLinkSwitch(reg);
};

const dec = new TextDecoder();
const enc = new TextEncoder();

export async function checkAgentLinkAdmission(
  nc: NatsConnection,
  check: (name: string, value: boolean, extra?: unknown) => void,
  notReached: (name: string, why: string) => void,
): Promise<void> {
  // Its own space: these cells retire and damage lifecycles that other suites must not scan.
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), "link-admission");
  const reg = await openLifecycleRegistry(nc, "link-admission");
  const owner = `u_${"c".repeat(26)}`, managerInstance = "fixture-manager";
  const { authKv } = registryStores(reg);
  const now = () => Date.now();

  // An authority refusal prints its code only: its sentence can name credential identifiers.
  const describe = (e: unknown) => e instanceof EpEnvelopeError ? `code ${e.code}` : e instanceof Error ? e.message : String(e);
  const cell = async (name: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) {
      if (e instanceof NotBuilt) notReached(name, "producer not built");
      else check(name, false, `threw: ${describe(e)}`);
    }
  };
  // A refusal counts only as an authority envelope with an expected code.
  const refuses = async (name: string, fn: () => Promise<unknown>, codes: string[]) => {
    try {
      const value = await fn();
      // Report only that something came back: a returned value can be credential material.
      check(name, false, { returned: value !== undefined });
    } catch (e) {
      if (e instanceof NotBuilt) throw e;
      check(name, e instanceof EpEnvelopeError && codes.includes(e.code), describe(e));
    }
  };
  const json = async (key: string, kv: KV = authKv) => {
    const found = await kv.get(key);
    return found?.operation === "PUT" ? { value: JSON.parse(dec.decode(found.value)) as Record<string, unknown>, revision: found.revision } : undefined;
  };
  const identity = async (agentUid: string, kv: KV = authKv) => {
    const found = await json(agentIdentityKey(agentUid), kv);
    return found && { record: parseAgentIdentityRecord(agentIdentityKey(agentUid), found.value), revision: found.revision };
  };

  /** A lifecycle whose exact link journal is reserved and bound, as an admission producer leaves it. */
  const bound = async (actor: string, agentUid: string, expectedIdentityRevision: number, linkSeq: number, at: LifecycleRegistry = reg, extra?: { allowSubscribe: string[] }) => {
    const { mapping: { lifecycleUid } } = await activateLifecycle(at, { owner, actor, managerInstance });
    const operationId = randomBytes(16).toString("hex");
    const target = { space: at.space, agentUid, operationId, owner, actor, lifecycleUid };
    const authorization = {
      kind: "owner" as const, principalRef: "fixture-installation", requestDigest: contractDigest(target),
      proofDigest: contractDigest(["fixture-proof", operationId]),
    };
    const custody = { incarnation: mintLifecycleUid(), custodianId: "fixture-custodian", managerInstance,
      originalDelegation: { kind: "independent" as const } };
    await linkAuthority.reserveAgentLinkJournal(at, { ...target, authorization, custody, expectedIdentityRevision, linkSeq, ...extra });
    await linkAuthority.bindAgentLinkIncarnation(at, target, authorization.proofDigest, custody);
    return { target, run: { owner, actor, lifecycleUid } };
  };
  /** The durable state a crash right after the head stamp leaves: no bearer was signed yet. */
  const stamped = async (run: Run, at: LifecycleRegistry = reg) => {
    const credentialId = mintLifecycleUid();
    const staged = await stageAgentMint(at, { lifecycleUid: run.lifecycleUid, credentialId,
      holderPrincipal: `${run.owner}.${run.actor}`, sourceChain: ["root"], exp: now() + 60_000 });
    await finalizeAgentMint(at, staged);
    await setCurrentRootCredential(at, { ...run, credentialId });
    return credentialId;
  };
  /** Drive the retirement barrier's own head and gate transitions; `complete` reaches terminal. */
  const retire = async (run: Run, complete: boolean) => {
    const opId = mintLifecycleUid();
    const gate = (await observeGate(reg, run.lifecycleUid))!;
    const frozen = await freezeGate(reg, { lifecycleUid: run.lifecycleUid, revision: gate.revision, op: { opId, kind: "retirement" } });
    await beginHeadRetirementWithinBarrier(reg, { ...run, opId });
    if (!complete) return;
    await retireGate(reg, { lifecycleUid: run.lifecycleUid, revision: frozen.revision, opId });
    await completeHeadRetirementWithinBarrier(reg, { ...run, opId });
  };
  /** A committed first link, the predecessor for the successor cells. */
  const linked = async (actor: string) => {
    const agentUid = mintAgentUid();
    const first = await bound(actor, agentUid, 0, 1);
    await stamped(first.run);
    await commit(reg, first.run, now());
    const committed = await identity(agentUid);
    if (!committed) throw new Error("the first link wrote no identity record");
    return { agentUid, first, committed };
  };

  // 1. The admission writer commits the record and the winner for a bound, stamped lifecycle.
  await cell("admission commits agentid v1 and the winner for the exact bound lifecycle", async () => {
    const agentUid = mintAgentUid();
    const { target, run } = await bound("admita", agentUid, 0, 1);
    await stamped(run);
    await commit(reg, run, now());
    const id = await identity(agentUid);
    const winner = await json(`agentlinkwinner.${agentUid}`);
    const journal = await linkAuthority.readAgentLinkJournal(reg, target);
    check("admission commits agentid v1 and the winner for the exact bound lifecycle",
      id?.record.linkSeq === 1 && id.record.state === "active" && id.record.owner === owner && id.record.current.via === "owner" &&
      id.record.current.lifecycleUid === run.lifecycleUid && id.record.current.actor === run.actor &&
      winner?.value.operationId === target.operationId && journal?.row.stage === "release-prepared",
      { linkSeq: id?.record.linkSeq, state: id?.record.state, winner: winner !== undefined, stage: journal?.row.stage });
  });

  await cell("an owner link records identity without creating a managed channel grant", async () => {
    const channel = eventChannel({ owner: `u_${"z".repeat(26)}`, actor: "speaker" });
    const { target, run } = await bound("linkevent", mintAgentUid(), 0, 1, reg, { allowSubscribe: [channel] });
    await stamped(run);
    await commit(reg, run, now());
    const journal = await linkAuthority.readAgentLinkJournal(reg, target);
    const committed = await identity(target.agentUid);
    check("an owner link records identity without carrying requested channel reads",
      committed?.record.current.actor === run.actor && journal !== undefined &&
      !Object.hasOwn(journal.row, "allowSubscribe") && !Object.hasOwn(committed.record, "allowSubscribe"));
  });

  // 2. A crash after the head stamp cannot let the fast path return the credential unlinked.
  await cell("a stamped bound lifecycle gets its credential back only with its link", async () => {
    const agentUid = mintAgentUid(), { run } = await bound("admitb", agentUid, 0, 1);
    const credentialId = await stamped(run);
    check("the stamped lifecycle has no link yet", await identity(agentUid) === undefined);
    const released = await ensureRootCredential(reg, { ...run, managerInstance });
    check("a stamped bound lifecycle gets its credential back only with its link", released === credentialId &&
      (await identity(agentUid))?.record.current.lifecycleUid === run.lifecycleUid && await json(`agentlinkwinner.${agentUid}`) !== undefined);
  });

  // The link was committed and the run ended afterwards: the committed winner releases nothing.
  await cell("a committed link of an ended run releases nothing", async () => {
    const { first } = await linked("admitended");
    const gate = (await observeGate(reg, first.run.lifecycleUid))!;
    await commit(reg, first.run, now());
    await freezeGate(reg, { lifecycleUid: first.run.lifecycleUid, revision: gate.revision, op: { opId: mintLifecycleUid(), kind: "retirement" } });
    await refuses("a committed link of an ended run releases nothing", () => commit(reg, first.run, now()), ["failed-precondition"]);
  });
  await cell("a committed link with an expired root releases nothing", async () => {
    const { first } = await linked("admitexpired");
    await refuses("a committed link with an expired root releases nothing", () => commit(reg, first.run, now() + 3_600_000), ["failed-precondition"]);
    check("the control: before it expires the same link commits again", await commit(reg, first.run, now()) !== undefined);
  });

  // 3. Two authorities racing the same exact commit converge on one record and one winner.
  await cell("concurrent exact commits converge on one identity revision and one winner", async () => {
    const agentUid = mintAgentUid();
    const { run } = await bound("admitc", agentUid, 0, 1);
    await stamped(run);
    const other = await openLifecycleRegistry(nc, reg.space);
    const [a, b] = await Promise.all([commit(reg, run, now()), commit(other, run, now())]);
    const id = await identity(agentUid);
    check("concurrent exact commits converge on one identity revision and one winner",
      JSON.stringify(a) === JSON.stringify(b) && id?.record.linkSeq === 1 && id.record.current.lifecycleUid === run.lifecycleUid,
      { same: JSON.stringify(a) === JSON.stringify(b), linkSeq: id?.record.linkSeq });
  });

  // 4. A live predecessor holds the ID: the successor gets a conflict and the record is unchanged.
  await cell("a live predecessor makes a successor link a conflict", async () => {
    const { agentUid, committed } = await linked("admitd1");
    const successor = await bound("admitd2", agentUid, committed.revision, 2);
    await stamped(successor.run);
    await refuses("a live predecessor makes a successor link a conflict", () => commit(reg, successor.run, now()), ["conflict"]);
    check("a refused successor leaves the identity record unchanged", (await identity(agentUid))?.revision === committed.revision);
  });

  // 5. The switch decides whether an ID is drawn, never whether a drawn one counts.
  await cell("switch absent: a bound lifecycle gets its first root with its link", async () => {
    const agentUid = mintAgentUid(), { run } = await bound("admite", agentUid, 0, 1);
    const credentialId = await ensureRootCredential(reg, { ...run, managerInstance });
    const head = await readLifecycleHeadForOperation(reg, owner, run.actor);
    check("switch absent: a bound lifecycle gets its first root with its link",
      head?.mapping.currentCredentialId === credentialId && (await identity(agentUid))?.record.current.lifecycleUid === run.lifecycleUid,
      { stamped: head?.mapping.currentCredentialId === credentialId });
  });

  // 6. Unknown settlement holds: a retiring or unreadable predecessor never yields a new link.
  await cell("a retiring predecessor holds the successor link", async () => {
    const { agentUid, first, committed } = await linked("admitf1");
    await retire(first.run, false);
    const successor = await bound("admitf2", agentUid, committed.revision, 2);
    await stamped(successor.run);
    await refuses("a retiring predecessor holds the successor link", () => commit(reg, successor.run, now()), ["unavailable"]);
    check("a held successor leaves the identity record unchanged", (await identity(agentUid))?.revision === committed.revision);
  });
  await cell("an unreadable predecessor gate holds the successor link", async () => {
    const { agentUid, first, committed } = await linked("admitg1");
    await authKv.delete(`gate.${first.run.lifecycleUid}`);
    const successor = await bound("admitg2", agentUid, committed.revision, 2);
    await stamped(successor.run);
    await refuses("an unreadable predecessor gate holds the successor link", () => commit(reg, successor.run, now()),
      ["unavailable", "failed-precondition"]);
    check("an unreadable predecessor leaves the identity record unchanged", (await identity(agentUid))?.revision === committed.revision);
  });

  // 7. An already retired predecessor (head and gate) lets the successor take linkSeq + 1.
  await cell("a retired predecessor lets the successor commit linkSeq 2", async () => {
    const { agentUid, first, committed } = await linked("admith1");
    await retire(first.run, true);
    const successor = await bound("admith2", agentUid, committed.revision, 2);
    await stamped(successor.run);
    await commit(reg, successor.run, now());
    const id = await identity(agentUid);
    const winner = await json(`agentlinkwinner.${agentUid}`);
    check("a retired predecessor lets the successor commit linkSeq 2",
      id?.record.linkSeq === 2 && id.record.current.lifecycleUid === successor.run.lifecycleUid &&
      winner?.value.operationId === successor.target.operationId,
      { linkSeq: id?.record.linkSeq, successor: id?.record.current.lifecycleUid === successor.run.lifecycleUid, winner: winner !== undefined });
  });

  // 8. An unbound lifecycle mints exactly as before and writes no link rows.
  await cell("an unbound lifecycle mints as before and writes no link rows", async () => {
    const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner, actor: "admiti", managerInstance });
    const credentialId = await ensureRootCredential(reg, { owner, actor: "admiti", lifecycleUid, managerInstance });
    const head = await readLifecycleHeadForOperation(reg, owner, "admiti");
    check("an unbound lifecycle mints as before and writes no link rows",
      head?.mapping.currentCredentialId === credentialId && await json(`agentlinkbinding.${lifecycleUid}`) === undefined,
      { stamped: head?.mapping.currentCredentialId === credentialId });
  });

  // A deletion marker is never absence: an unbound lifecycle with one on its binding key refuses.
  await cell("a deletion marker on an unbound lifecycle's binding key refuses", async () => {
    const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner, actor: "admitj", managerInstance });
    await authKv.delete(`agentlinkbinding.${lifecycleUid}`);
    await refuses("a deletion marker on an unbound lifecycle's binding key refuses",
      () => ensureRootCredential(reg, { owner, actor: "admitj", lifecycleUid, managerInstance }), ["failed-precondition"]);
  });

  // Runs unchanged on main as the baseline: an unreadable auth store refused an unbound mint
  // there too, so the binding read adds no new refusal for a lifecycle that never needed it.
  await cell("an unbound lifecycle with an unreadable auth store refuses as main does", async () => {
    const space = "link-unreadable";
    const jsm = await jetstreamManager(nc);
    await createEndpointStreams(jsm, new Kvm(nc), space);
    const lost = await openLifecycleRegistry(nc, space);
    const { mapping: { lifecycleUid } } = await activateLifecycle(lost, { owner, actor: "admitk", managerInstance });
    await jsm.streams.delete(`KV_${epAuthBucket(space)}`);
    let returned = false;
    try {
      await ensureRootCredential(lost, { owner, actor: "admitk", lifecycleUid, managerInstance });
      returned = true;
    } catch { /* The refusal itself is the expected outcome on both builds. */ }
    const head = await readLifecycleHeadForOperation(lost, owner, "admitk");
    check("an unbound lifecycle with an unreadable auth store refuses as main does",
      !returned && head?.mapping.state === "active" && head.mapping.currentCredentialId === undefined,
      { returned, stamped: head?.mapping.currentCredentialId !== undefined });
  });

  // The switch: absent means off, on and off read at their revision, and an unknown shape throws.
  // Each shape is its own check so a later red names the shape that broke.
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), "link-switch");
  const own = await openLifecycleRegistry(nc, "link-switch");
  const switchKv = registryStores(own).authKv;
  const putSwitch = (value: unknown) => switchKv.put("agentlink.enable", enc.encode(JSON.stringify(value)));
  await cell("an absent agent link switch reads as off", async () => {
    const off = await readSwitch(own);
    check("an absent agent link switch reads as off", off.enabled === false && off.revision === 0, off);
  });
  await cell("a stored off agent link switch reads as off at its revision", async () => {
    const written = await putSwitch({ v: 1, enabled: false });
    const stored = await readSwitch(own);
    check("a stored off agent link switch reads as off at its revision", stored.enabled === false && stored.revision === written, stored);
  });
  await cell("a stored on agent link switch reads as on at its revision", async () => {
    const written = await putSwitch({ v: 1, enabled: true });
    const stored = await readSwitch(own);
    check("a stored on agent link switch reads as on at its revision", stored.enabled === true && stored.revision === written, stored);
  });
  await cell("an unknown agent link switch shape refuses", async () => {
    await putSwitch({ v: 2, enabled: false });
    await refuses("an unknown agent link switch shape refuses", () => readSwitch(own), ["failed-precondition"]);
  });

  // Switch on: its own space, so the cells above keep reading a space where it is absent.
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), "link-enabled");
  const on = await openLifecycleRegistry(nc, "link-enabled");
  const onKv = registryStores(on).authKv;
  await onKv.put("agentlink.enable", enc.encode(JSON.stringify({ v: 1, enabled: true })));
  const linkRows = async () => {
    const keys: string[] = [];
    for await (const key of await onKv.keys()) if ((key.startsWith("agentlink") && key !== "agentlink.enable") || key.startsWith("agentid.")) keys.push(key);
    return keys.sort();
  };

  // The custody's managerInstance accepts the opaque reference and "auth-service:<space>" (the access
  // reviewer's ruling); custodianId and launcherRegistrationId stay opaque references.
  const custodyOf = (fields: Record<string, unknown>) => ({ incarnation: mintLifecycleUid(), custodianId: "fixture-custodian",
    managerInstance, originalDelegation: { kind: "independent" }, ...fields });
  const parses = (fields: Record<string, unknown>) => { try { linkCustody(custodyOf(fields)); return true; } catch { return false; } };
  await cell("custody parse: auth-service:<space> is accepted as a managerInstance", async () => {
    check("custody parse: auth-service:<space> is accepted as a managerInstance", parses({ managerInstance: `auth-service:${on.space}` }));
  });
  await cell("custody parse: an empty space, a doubled colon and trailing whitespace are refused", async () => {
    const shapes = { empty: "auth-service:", doubled: `auth-service::${on.space}`, trailing: `auth-service:${on.space} ` };
    const accepted = Object.entries(shapes).filter(([, value]) => parses({ managerInstance: value })).map(([shape]) => shape);
    check("custody parse: an empty space, a doubled colon and trailing whitespace are refused", accepted.length === 0, { accepted: accepted.join(",") });
  });
  await cell("custody parse: a colon in custodianId or launcherRegistrationId is still refused", async () => {
    const accepted = [parses({ custodianId: `auth-service:${on.space}` }), parses({ launcherRegistrationId: `auth-service:${on.space}` })];
    check("custody parse: a colon in custodianId or launcherRegistrationId is still refused", !accepted.includes(true),
      { custodianId: accepted[0]!, launcherRegistrationId: accepted[1]! });
  });

  await cell("switch on: an unbound lifecycle mints as before and writes no link rows", async () => {
    const before = await linkRows();
    const { mapping: { lifecycleUid } } = await activateLifecycle(on, { owner, actor: "enabledb", managerInstance });
    const credentialId = await ensureRootCredential(on, { owner, actor: "enabledb", lifecycleUid, managerInstance });
    const head = await readLifecycleHeadForOperation(on, owner, "enabledb");
    const after = await linkRows();
    check("switch on: an unbound lifecycle mints as before and writes no link rows",
      head?.mapping.currentCredentialId === credentialId && canonicalJson(after) === canonicalJson(before),
      { stamped: head?.mapping.currentCredentialId === credentialId, linkRows: after.length - before.length });
  });
}
