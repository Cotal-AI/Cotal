import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import type { DecisionCut } from "../src/channel-tag-gates.js";
import { transitionHeader } from "../src/channel-tag-log-records.js";
import type { TagProfile } from "../src/channel-tag-profiles.js";
import { agent, assertRefusedClause, decide, decisionModule, memberKey, operationId, pin, policyModule, refusedDetail, reply, silent, type Creator, type Fixture } from "./_channel-tag-decision-fixture.js";
import { assertReadRefused, observeUnsettled, refusedOutsideRecord } from "./_channel-tag-decision-legacy.js";
import { alice, bob, child, effectFixture, fact, grant, rule, worker } from "./channel-tag-decision-effects.js";
import { gainProfileEffect, memberSchedule, native, nativeAssurance, nativeProof } from "./channel-tag-decision-guarantee.js";

export const emptyGuarantee = (cut: DecisionCut) => ({ position: cut.snapshot.revision, native: [], service: null, window: null });

async function neutral(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const denied of [false, true]) {
    const trace: string[] = [];
    // STAND-IN: stable, ordered prerequisite generations. No path is affected in R23.
    const effects = { ...pathAuthority([]),
      generations: () => { trace.push("generations"); return { authority: "a1", sources: "s1", effect: "e1" }; } };
    const extraEvidence = { gate6: effects, effectiveTags: () => !denied };
    const { f, withVisibility } = await effectFixture(broker, account, {
      rules: [rule("01", { tags: ["team:eng", "missing"] })], guarantee: emptyGuarantee, extraEvidence,
    });
    try {
      const original = await f.register(alice, "7");
      const basis = await pin(f), before = await f.read();
      const seen = await decide(f, original, basis).catch((error: unknown) => error);
      if (denied) {
        const terminal = { kind: "stop", reason: "P", phase: "projected", ceiling: "cap-2", revision: "7",
          at: before.head.now, predecessor: before.position + 1 };
        assert.deepEqual(seen, { kind: "stopped", reason: "P", terminal, application: reply(original.transportId, "P") });
        assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, registrations: {
          [original.key]: { ...before.head.registrations[original.key], terminal },
        } } });
        assert.deepEqual(trace, [], "an earlier gate runs before G6");
      } else {
        assert(seen instanceof Error);
        assert.equal(seen.message, "ChannelTagSaveUnavailable: installed and revalidated registration requires Save");
        assert.deepEqual(seen.cause, { kind: "may-save", key: original.key, attempt: original.attempt, fence: before.head.fence,
          at: before.head.now, predecessor: before.position, revision: "7", ceiling: "cap-2",
          analysis: { overlay: { before: null, after: { v: 1, object: { kind: "channel", id: "build" }, tag: "team:eng",
            writerOwner: alice.id, addedBy: alice, addedAt: null } }, profiles: [], before: withVisibility([]), after: withVisibility([]),
          classification: { kind: "neutral", gains: [], losses: [], addedSupport: [], lostSupport: [], mixedHold: false } },
          assurance: { kind: "assured", native: [], window: null, outsideWindow: null, principalUnits: 0, outsideUnits: 0 },
          controls: [], application: silent });
        assert.deepEqual(await f.read(), before);
        assert.deepEqual(trace, ["generations", "generations"]);
        assert.equal(f.releases(), 0);
        assert.deepEqual(await f.call(alice, "observe", "pending", undefined, "7"), reply("pending", "U"));
        assert.deepEqual(await f.read(), before);
      }
      const after = await f.read();
      assert.deepEqual(after.head.policy, before.head.policy, "no policy, tag or revision change");
      assert.equal((await f.manager.streams.info(f.stream)).state.messages, before.position + 2 * Number(denied), "no audit or charge");
      assert.deepEqual((await f.manager.streams.list().next()).map((entry) => entry.config.name), [f.auditStream, f.stream].sort());
    } finally { await f.close(); }
  }
}

type Right = ReturnType<typeof fact>;
type Control = { kind: "close" | "hold"; profile: string | null; lineage: string | null; placement: string; generation: string; rights: readonly Right[] };
type Operation = { space: string; key: string; attempt: string; owner: string; fence: number };
type Trace = readonly [string, Control?, Operation?];

// STAND-IN: the fixture models intent, ownership, application, and retirement, with foreign or
// unexplained closures distinct from this operation's. It exposes no decision outcome.
export function pathAuthority(trace: Trace[], options: { fail?: string; hidden?: string; changed?: string; profiles?: readonly TagProfile[];
  beforeRetire?: (fence: number) => Promise<void>; state?: { installed: Map<string, Operation>; closed: Set<string> } } = {}) {
  const state = options.state ?? { installed: new Map<string, Operation>(), closed: new Set<string>() };
  const { installed, closed } = state;
  let recorded: { operation: Operation; intents: readonly Control[] } | undefined;
  return {
    generations: () => { trace.push(["generations"]); return { authority: "a1", sources: "s1", effect: "e1" }; },
    register: async (operation: Operation, intents: readonly Control[]) => {
      if (closed.has(operation.attempt)) return false;
      recorded = { operation, intents };
      for (const intent of intents) trace.push(["register", intent, operation]);
      return true;
    },
    acquire: async (operation: Operation, intent: Control) => {
      if (closed.has(operation.attempt)) return false;
      trace.push(["acquire", intent, operation]);
      if (options.fail === intent.placement) return false;
      installed.set(JSON.stringify(intent), operation);
      return true;
    },
    close: async (space: string, key: string, attempt: string) => {
      if ([...installed.values()].some(operation => operation.space === space && operation.key === key && operation.attempt === attempt)) return false;
      closed.add(attempt);
      return true;
    },
    pathGeneration: (_cut: DecisionCut, path: { profile: string | null; placement: string }) => {
      const profile = options.profiles?.find((profile) => profile.id === path.profile);
      return { generation: profile?.paths?.find(({ placement }) => placement === path.placement)?.generation ?? null, lineage: profile?.lineage };
    },
    inspect: (cut: DecisionCut, intent: Control) => {
      assert.equal(cut.snapshot.head.space.length > 0, true);
      trace.push(["inspect", intent]);
      return { generation: options.changed === intent.placement ? "g2" : intent.generation, owner: options.hidden === intent.placement && intent.kind === "hold" ? null
        : installed.get(JSON.stringify(intent)) ?? "absent" as const };
    },
    retire: async (operation: Operation, intent: Control, fenced: number) => {
      trace.push(["retire", intent, operation]);
      assert.equal(fenced, operation.fence + 1);
      await options.beforeRetire?.(fenced);
      assert.deepEqual(installed.get(JSON.stringify(intent)), operation);
      installed.delete(JSON.stringify(intent));
    },
    intents: async (space: string, key: string, attempt: string) => {
      trace.push(["intents"]);
      const owner = recorded?.operation;
      return owner?.space === space && owner.key === key && owner.attempt === attempt ? recorded! : "absent" as const;
    },
  };
}

function operationOf(f: Fixture, original: Creator, before: Awaited<ReturnType<Fixture["read"]>>): Operation {
  return { space: before.head.space, key: original.key, attempt: original.attempt, owner: f.authority.owner, fence: before.head.fence };
}

async function assertNoEdit(f: Fixture, before: Awaited<ReturnType<Fixture["read"]>>, appends: number) {
  assert.deepEqual((await f.read()).head.policy, before.head.policy, "no policy, tag or revision change");
  assert.equal((await f.manager.streams.info(f.stream)).state.messages, before.position + appends, "no audit or charge");
  assert.deepEqual((await f.manager.streams.list().next()).map((entry) => entry.config.name), [f.auditStream, f.stream].sort());
}

export const policyClose = (right: Right): Control => ({ kind: "close", profile: null, lineage: null,
  placement: "policy-reader", generation: "policy-reader-1", rights: [right] });

async function withdrawal(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker);
  const profile: TagProfile = { id: "old", principal: worker, state: "current", lineage: "old-1", placements: ["native"],
    ceiling: [reader], accepted: [reader], controlled: true, paths: [{ placement: "native", kind: "native", generation: "g1",
      controlled: true, downstream: null, rows: [{ fact: reader, subject: "fixture.read.build" }] }] };
  const close = policyClose(reader);
  const nativeClose: Control = { kind: "close", profile: "old", lineage: "old-1", placement: "native", generation: "g1", rights: [reader] };
  for (const variant of ["native", "native-refuses", "mediated"] as const) {
    const trace: Trace[] = [];
    const gate6 = pathAuthority(trace, { fail: variant === "native-refuses" ? "native" : undefined });
    const profiles = variant === "mediated" ? [] : [profile];
    const controls = variant === "mediated" ? [close] : [close, nativeClose];
    const { f, withVisibility } = await effectFixture(broker, account, {
      rules: [rule("01", { tags: [], except: ["team:eng"] })], grants: [grant("owner", owner)], profiles,
      guarantee: emptyGuarantee, extraEvidence: { gate6 },
    });
    try {
      const original = await f.register(alice, "7");
      const basis = await pin(f), before = await f.read();
      const operation = operationOf(f, original, before);
      const seen = await decide(f, original, basis).catch((error: unknown) => error);
      const expectedTrace: Trace[] = [["generations"], ...controls.map((control) => ["register", control, operation] as const),
        ...controls.map((control) => ["acquire", control, operation] as const), ["generations"],
        ...controls.map((control) => ["inspect", control] as const)];
      if (variant === "native-refuses") {
        const terminal = { kind: "stop", reason: "K", phase: "projected", ceiling: "cap-2", revision: "7",
          at: before.head.now, predecessor: before.position + 1 };
        assert.deepEqual(seen, { kind: "stopped", reason: "K", terminal, application: reply(original.transportId, "K") });
        assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, fence: before.head.fence + 1, registrations: {
          [original.key]: { ...before.head.registrations[original.key], terminal },
        } } });
        expectedTrace.push(["retire", close, operation]);
      } else {
        assert(seen instanceof Error);
        assert.equal(seen.message, "ChannelTagSaveUnavailable: installed and revalidated registration requires Save");
        assert.deepEqual(seen.cause, { kind: "may-save", key: original.key, attempt: original.attempt, fence: before.head.fence,
          at: before.head.now, predecessor: before.position, revision: "7", ceiling: "cap-2", controls, application: silent,
          analysis: { overlay: { before: null, after: { v: 1, object: { kind: "channel", id: "build" }, tag: "team:eng",
            writerOwner: alice.id, addedBy: alice, addedAt: null } }, before: withVisibility([owner, reader]), after: withVisibility([owner]),
          profiles: profiles.map((profile) => ({ ...profile, before: [reader], after: [], gained: [], lost: [reader], held: [], affected: true,
            outsideBefore: [], outsideAfter: [], compiledGains: [], compiledLosses: [reader], deferredNative: ["native"] })),
          classification: { kind: "withdrawal-only", gains: [], losses: [reader], addedSupport: [], lostSupport: [], mixedHold: false } },
          assurance: { kind: "assured", native: [], window: null, outsideWindow: null } });
        assert.deepEqual(await f.read(), before);
        assert.equal(f.releases(), 0);
      }
      assert.deepEqual(trace, expectedTrace);
      await assertNoEdit(f, before, 2 * Number(variant === "native-refuses"));
    } finally { await f.close(); }
  }
}

export const stagingCells = [
  ["G6 neutral reaches the private Save seam", neutral],
  ["G6 withdrawal requires installed closes, not native eviction", withdrawal],
  ["G6 mixed holds all new gains and preserves independent rights", mixed],
  ["G6 partial installs fence and clean only owned holds", partialInstalls],
  ["G6 first-use change beats unreadability", firstUse],
  ["G6 revision movement uses the current early gates", revisionMovement],
  ["G6 deciding-slot ledger and fresh ID after W", decidingLedger],
  ["G6 expiry and continuity outrank staged effects", expiryAndContinuity],
  ["G6 relinquishment and recovery keep ownership evidence", recovery],
  ["G6 held-only support revalidates without dispatch", heldOnly],
] as const;

export function mixedInventory() {
  const owner = fact(alice), reader = fact(worker), gain = fact(child), retained = fact(child, "read", "other");
  const profile: TagProfile = { id: "old-ceiling", principal: child, state: "current", lineage: "child-1", placements: ["mediated"],
    ceiling: [gain, retained], accepted: [gain, retained], controlled: true,
    acceptedBlock: { profile: "old-ceiling", lineage: "child-1", bytes: JSON.stringify({
      pub: { allow: ["fixture.fixed"] }, sub: { allow: ["fixture.gain", "fixture.retained"] },
    }) }, paths: [{ placement: "mediated",
      kind: "mediated", generation: "g1", controlled: true, downstream: true,
      rows: [{ fact: gain, subject: "fixture.gain" }, { fact: retained, subject: "fixture.retained" }] }] };
  const rules = [rule("01", { tags: [], except: ["team:eng"] }), rule("02", { who: child })];
  const grants = [grant("owner", owner), grant("independent", retained)];
  const controls: Control[] = [policyClose(reader), { kind: "hold", profile: null, lineage: null,
    placement: "policy-reader", generation: "policy-reader-1", rights: [gain] }, { kind: "hold", profile: profile.id, lineage: profile.lineage,
    placement: "mediated", generation: "g1", rights: [gain] }];
  return { owner, reader, gain, retained, profile, rules, grants, controls };
}

async function mixed(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { owner, reader, gain, retained, profile, rules, grants, controls: mixedControls } = mixedInventory();
  for (const redundancyOnly of [false, true]) {
    const trace: Trace[] = [];
    const gate6 = pathAuthority(trace, { profiles: [profile] });
    const { f, withVisibility } = await effectFixture(broker, account, {
      rules, grants: redundancyOnly ? [...grants, grant("backup", reader)] : grants, removable: redundancyOnly ? ["backup"] : [],
      profiles: [profile], childOwner: alice.id, guarantee: emptyGuarantee, extraEvidence: { gate6 },
    });
    const controls = redundancyOnly ? [] : mixedControls;
    try {
      const original = await f.register(alice, "7");
      const basis = await pin(f), before = await f.read();
      const operation = operationOf(f, original, before);
      const seen = await decide(f, original, basis).catch((error: unknown) => error);
      assert(seen instanceof Error, JSON.stringify(seen));
      assert.equal(seen.message, "ChannelTagSaveUnavailable: installed and revalidated registration requires Save");
      assert.deepEqual(seen.cause, { kind: "may-save", key: original.key, attempt: original.attempt, fence: before.head.fence,
        at: before.head.now, predecessor: before.position, revision: "7", ceiling: "cap-2", controls, application: silent,
        analysis: { overlay: { before: null, after: { v: 1, object: { kind: "channel", id: "build" }, tag: "team:eng",
          writerOwner: alice.id, addedBy: alice, addedAt: null } }, before: withVisibility([owner, reader, retained]),
          after: withVisibility(redundancyOnly ? [owner, reader, gain, retained] : [owner, gain, retained]),
          profiles: [{ ...profile, before: [retained], after: [gain, retained], gained: [gain], lost: [], held: [gain, retained], affected: true,
            outsideBefore: [], outsideAfter: [], compiledGains: [], compiledLosses: [], deferredNative: [] }],
          classification: { kind: redundancyOnly ? "gain" : "mixed", gains: [gain], losses: redundancyOnly ? [] : [reader],
            addedSupport: [], lostSupport: redundancyOnly ? [reader] : [], mixedHold: !redundancyOnly } },
        assurance: { kind: "assured", native: [], window: null, outsideWindow: null, principalUnits: 0, outsideUnits: 0 } });
      assert.deepEqual(trace, [["generations"], ...controls.map((control) => ["register", control, operation]),
        ...controls.map((control) => ["acquire", control, operation]), ["generations"], ...controls.map((control) => ["inspect", control])]);
      assert.deepEqual(await f.read(), before);
      assert.equal(f.releases(), 0);
      await assertNoEdit(f, before, 0);
    } finally { await f.close(); }
  }
}

async function partialInstalls(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { controls, profile, rules, grants } = mixedInventory();
  for (const fail of [true, false]) {
    const trace: Trace[] = [];
    const gate6 = pathAuthority(trace, { ...(fail ? { fail: "mediated" } : { hidden: "mediated" }), beforeRetire: async (fence) => {
      const { head } = await f.read();
      assert.equal(head.fence, fence);
      assert.equal(Object.values(head.registrations)[0]?.terminal?.kind, "stop");
    } });
    const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants,
      childOwner: alice.id, guarantee: emptyGuarantee, extraEvidence: { gate6 } });
    try {
      const original = await f.register(alice, "7");
      const basis = await pin(f), before = await f.read();
      const operation = operationOf(f, original, before);
      const terminal = { kind: "stop", reason: "K", phase: "projected", ceiling: "cap-2", revision: "7",
        at: before.head.now, predecessor: before.position + 1 };
      assert.deepEqual(await decide(f, original, basis), { kind: "stopped", reason: "K", terminal, application: reply(original.transportId, "K") });
      assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, fence: before.head.fence + 1, registrations: {
        [original.key]: { ...before.head.registrations[original.key], terminal },
      } } });
      assert.deepEqual(await f.call(alice, "observe", "retry", undefined, "7"), reply("retry", "K"));
      assert.deepEqual(trace, [["generations"], ...controls.map((control) => ["register", control, operation]),
        ...controls.map((control) => ["acquire", control, operation]), ["generations"], ...controls.map((control) => ["inspect", control]),
        ...controls.slice(0, 2).map((control) => ["retire", control, operation])]);
      await assertNoEdit(f, before, 2);
    } finally { await f.close(); }
  }
}

async function firstUse(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { controls, profile, rules, grants } = mixedInventory();
  for (const variant of ["form", "path", "source", "unknown"] as const) {
    const trace: Trace[] = [];
    const intents = variant === "form" ? controls.slice(0, 1) : controls;
    let staging = false;
    const paths = pathAuthority(trace, { profiles: [profile], changed: variant === "path" ? "mediated" : undefined,
      hidden: variant === "path" ? "policy-reader" : undefined });
    const gate6 = { ...paths, register: async (...args: Parameters<typeof paths.register>) => {
      staging = true;
      return paths.register(...args);
    }, generations: () => {
      const current = paths.generations();
      return staging ? { ...current, authority: null, sources: variant === "source" ? "s2" : current.sources } : current;
    } };
    const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id, guarantee: emptyGuarantee,
      extraEvidence: { gate6, formTags: () => ({ persona: true, global: true, generation: staging && variant === "form" ? "form-2" : "form-1" }) } });
    try {
      const original = await f.register(variant === "form" ? agent : alice, "7");
      const basis = await pin(f), before = await f.read();
      const operation = operationOf(f, original, before);
      const reason = variant === "unknown" ? "K" : "A";
      const terminal = { kind: "stop", reason, phase: "projected", ceiling: "cap-2", revision: "7",
        at: before.head.now, predecessor: before.position + 1 };
      assert.deepEqual(await decide(f, original, basis), { kind: "stopped", reason, terminal, application: reply(original.transportId, reason) });
      assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, fence: before.head.fence + 1, registrations: {
        [original.key]: { ...before.head.registrations[original.key], terminal },
      } } });
      const owned = variant === "path" ? intents.filter((_, index) => index !== 1) : intents;
      assert.deepEqual(trace, [["generations"], ...intents.map((control) => ["register", control, operation]),
        ...intents.map((control) => ["acquire", control, operation]), ["generations"], ...intents.map((control) => ["inspect", control]),
        ...owned.map((control) => ["retire", control, operation])]);
      await assertNoEdit(f, before, 2);
    } finally { await f.close(); }
  }
}

async function revisionMovement(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { controls, profile, rules, grants } = mixedInventory();
  for (const variant of ["stale", "blocker", "unknown", "form"] as const) {
    const trace: Trace[] = [];
    let active = false;
    let moved: Awaited<ReturnType<Fixture["read"]>> | undefined;
    const paths = pathAuthority(trace, { profiles: [profile] });
    const intents = variant === "form" ? controls.slice(0, 1) : controls;
    const gate6 = { ...paths, acquire: async (...args: Parameters<typeof paths.acquire>) => {
      const installed = await paths.acquire(...args);
      if (args[1].placement === intents.at(-1)?.placement && args[1].kind === intents.at(-1)?.kind) {
        active = true;
        await f.editPolicyHere({ revision: variant === "unknown" ? null : "8", rules: [...rules, rule("03")] });
        moved = await f.read();
      }
      return installed;
    } };
    const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id, guarantee: emptyGuarantee,
      extraEvidence: { gate6, formTags: () => ({ persona: !active, global: true, generation: active ? "form-2" : "form-1" }),
        delegationFacts: (row) => ({ recordedSideAuthority: variant !== "blocker" || row.id !== "03", entireReachAuthority: true,
          eligibleFutureReachAuthority: true }) } });
    try {
      const original = await f.register(variant === "form" ? agent : alice, "7");
      const basis = await pin(f), before = await f.read();
      const operation = operationOf(f, original, before);
      const seen = await decide(f, original, basis);
      assert(moved);
      const reason = { stale: "S", blocker: "B", unknown: "K", form: "P" }[variant] as "S" | "B" | "K" | "P";
      const terminal = { kind: "stop", reason, ...(variant === "form" ? { phase: "before-target" } : { phase: "projected", ceiling: "cap-2" }),
        revision: variant === "unknown" ? null : "8", at: moved.head.now, predecessor: moved.position + 1,
        ...(variant === "blocker" ? { blocker: { id: "03", incarnation: "rule-03" } } : {}) };
      const application = reason === "B" ? { kind: "reply", reply: { v: 1, id: original.transportId, ok: false, error: {
        code: "permission-denied", message: "tag edit blocked by rule 03", outcome: "not-executed",
        details: [refusedDetail("15.2"), { kind: "ai.cotal.access.tag-edit-rule", ruleId: "03" }],
      } } } : reply(original.transportId, reason);
      assert.deepEqual(seen, { kind: "stopped", reason, terminal, application });
      assert.deepEqual(await f.read(), { position: moved.position + 2, head: { ...moved.head, fence: moved.head.fence + 1, registrations: {
        [original.key]: { ...moved.head.registrations[original.key], terminal },
      } } });
      assert.deepEqual(trace, [["generations"], ...intents.map((intent) => ["register", intent, operation]),
        ...intents.map((intent) => ["acquire", intent, operation]), ...intents.map((intent) => ["inspect", intent]),
        ...intents.map((intent) => ["retire", intent, operation])]);
      await assertNoEdit(f, moved, 2);
    } finally { await f.close(); }
  }
}

async function decidingLedger(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker);
  const profile = native("worker", worker), proof = await nativeProof(profile);
  const ledger = { revision: "1", start: 0, end: 2, spent: 0, carry: 0, unresolved: false };
  const service = { outstanding: [], windows: [{ at: 9, units: 1, spent: 0, reserved: 0 }], offline: [] };
  for (const variant of ["spent", "unknown", "open"] as const) {
    const trace: Trace[] = [];
    const paths = pathAuthority(trace, { profiles: [profile] });
    let ticked = false;
    const gate6 = { ...paths, beforeRevalidate: async () => {
      if (ticked) return;
      ticked = true;
      await f.editHere((head) => ({ ...head, now: 2100, lastTime: 2100 }));
    } };
    const extraEvidence = { gate6 };
    const { f, withVisibility } = await effectFixture(broker, account, { profiles: [profile], rules: [rule("01")], grants: [grant("owner", owner)],
      schedules: [memberSchedule()], extraEvidence, guarantee: (cut) => {
        const now = cut.snapshot.head.now!;
        const later = now >= 2000, reopened = now >= 4000;
        const active = { ...ledger, start: reopened ? 4 : later ? 2 : 0, end: reopened ? 6 : later ? 4 : 2,
          spent: later && !reopened && variant === "spent" ? 2 : 0 };
        return { position: cut.snapshot.revision, native: [{ ...proof, replacement: { ...proof.replacement, due: 9 } }],
          service, window: later && !reopened && variant === "unknown" ? null : active };
      } });
    const assertReady = async (original: Creator, end: number, before: Awaited<ReturnType<Fixture["read"]>>, advance: boolean) => {
      const seen = await decide(f, original, await pin(f)).catch((error: unknown) => error);
      assert(seen instanceof Error, JSON.stringify(seen));
      assert.equal(seen.message, "ChannelTagSaveUnavailable: installed and revalidated registration requires Save");
      const assurance = nativeAssurance(proof, "fixture.read.build");
      assert.deepEqual(seen.cause, { kind: "may-save", key: original.key, attempt: original.attempt, fence: before.head.fence,
        at: advance ? 2100 : before.head.now, predecessor: before.position + Number(advance), revision: "7", ceiling: "cap-2", controls: [], application: silent,
        analysis: { overlay: { before: null, after: { v: 1, object: { kind: "channel", id: "build" }, tag: "team:eng",
          writerOwner: alice.id, addedBy: alice, addedAt: null } }, before: withVisibility([owner]), after: withVisibility([owner, reader]),
          profiles: [gainProfileEffect(profile)], classification: { kind: "gain", gains: [reader], losses: [], addedSupport: [], lostSupport: [], mixedHold: false } },
        assurance: { ...assurance, window: { ...assurance.window, start: end - 2, end } } });
      assert.deepEqual(await f.read(), advance ? { position: before.position + 1, head: { ...before.head, now: 2100, lastTime: 2100 } } : before);
      await assertNoEdit(f, before, Number(advance));
    };
    try {
      await f.editFixtureHead((head) => ({ ...head, horizon: 5000 }));
      const original = await f.register(alice, "7");
      const before = await f.read();
      if (variant === "open") await assertReady(original, 4, before, true);
      else {
        const reason = variant === "spent" ? "W" : "K";
        const terminal = { kind: "stop", reason, phase: "projected", ceiling: "cap-2", revision: "7", at: 2100, predecessor: before.position + 2,
          ...(reason === "W" ? { windowEnd: 4 } : {}) };
        const stopped = await decide(f, original, await pin(f));
        assert.deepEqual(stopped, { kind: "stopped", reason, terminal, application: reply(original.transportId, reason, 4) });
        assertRefusedClause((stopped as { application: unknown }).application, reason);
        assert.deepEqual(await f.read(), { position: before.position + 3, head: { ...before.head, now: 2100, lastTime: 2100, registrations: {
          [original.key]: { ...before.head.registrations[original.key], terminal },
        } } });
        await assertNoEdit(f, before, 3);
        if (reason === "W") {
          await f.editFixtureHead((head) => ({ ...head, now: 4100, lastTime: 4100 }));
          assert.deepEqual(await f.call(alice, "submit", "old-id", operationId, "7"), reply("old-id", "W", 4));
          const fresh = await f.register(alice, "7", "team:eng", operationId.replace(/1$/, "2"));
          await assertReady(fresh, 6, await f.read(), false);
        }
      }
      assert.deepEqual(trace, Array.from({ length: variant === "spent" ? 4 : 2 }, () => ["generations"]));
    } finally { await f.close(); }
  }
}

async function expiryAndContinuity(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { controls, profile, rules, grants } = mixedInventory();
  for (const variant of ["expire", "both", "lost", "unknown", "clock"] as const) {
    const trace: Trace[] = [];
    let moved: Awaited<ReturnType<Fixture["read"]>> | undefined;
    const expires = variant === "expire" || variant === "both";
    const paths = pathAuthority(trace, { beforeRetire: async (fence) => {
      const { head } = await f.read();
      assert.equal(head.fence, fence);
      if (expires) assert.equal(head.floor, 1001);
    } });
    const gate6 = { ...paths, beforeRevalidate: async () => {
      await f.editHere((head) => ({ ...head,
        ...(expires ? { now: 1100, lastTime: 1100 } : {}), ...(variant === "clock" ? { now: 999 } : {}),
        ...(variant === "lost" || variant === "both" ? { members: { [memberKey]: null } } : {}),
        ...(variant === "unknown" ? { members: {} } : {}),
      }));
      moved = await f.read();
    } };
    const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id, guarantee: emptyGuarantee,
      extraEvidence: { gate6 } });
    try {
      const original = await f.register(alice, "7");
      const basis = await pin(f), before = await f.read();
      const operation = operationOf(f, original, before);
      const seen = await decide(f, original, basis);
      assert(moved);
      const initialTrace = [["generations"], ...controls.map((intent) => ["register", intent, operation]),
        ...controls.map((intent) => ["acquire", intent, operation])];
      if (variant === "clock") {
        assert.deepEqual(seen, { kind: "unresolved", application: reply(original.transportId, "U") });
        assert.deepEqual(await f.read(), moved);
        assert.deepEqual(f.relinquished, [original.attempt]);
        assert.deepEqual(trace, initialTrace);
        await assertNoEdit(f, moved, 0);
      } else {
        const reason = variant === "lost" ? "A" : "K";
        const terminal = { kind: "stop", reason, phase: "continuity", at: moved.head.now, predecessor: moved.position + 1, revision: "7" };
        assert.deepEqual(seen, expires ? { kind: "expired", application: variant === "expire" ? reply(original.transportId, "T") : silent }
          : { kind: "stopped", reason, application: silent, terminal });
        assert.deepEqual(await f.read(), { position: moved.position + (expires ? 1 : 2), head: { ...moved.head, fence: moved.head.fence + 1,
          ...(expires ? { floor: 1001 } : { registrations: { [original.key]: { ...moved.head.registrations[original.key], terminal } } }),
        } });
        assert.deepEqual(trace, [...initialTrace, ...controls.map((intent) => ["inspect", intent]),
          ...controls.map((intent) => ["retire", intent, operation])]);
        await assertNoEdit(f, moved, expires ? 1 : 2);
      }
      assert.deepEqual(f.projections, []);
    } finally { await f.close(); }
  }
}

type Handoff = { f: Fixture; original: Creator; basis: Awaited<ReturnType<typeof pin>>; before: Awaited<ReturnType<Fixture["read"]>>;
  trace: Trace[]; paths: ReturnType<typeof pathAuthority>; controls: readonly Control[]; operation: Operation; decided: unknown };

function handoffProbes({ f, trace, paths, controls }: Pick<Handoff, "f" | "trace" | "paths" | "controls">) {
  const retires = () => trace.filter(([step]) => step === "retire").length;
  let acquired: Control[] = [];
  const owners = async () => {
    const cut = { snapshot: { head: (await f.read()).head } } as unknown as DecisionCut;
    return acquired.map((control) => paths.inspect(cut, control).owner);
  };
  const collect = () => {
    acquired = trace.flatMap(([step, intent]) => step === "acquire" ? [intent!] : []);
    assert.equal(acquired.length, controls.length);
    return acquired;
  };
  return { retires, owners, collect };
}

// A fixture outside record that settles the pending attempt is placed at revalidation and the log reader must refuse it.
// Read from the broker and the store: the record is the stream's last message at the next position with an outside header, reading the
// store rejects with the store's unavailable error, and nothing follows it. Counted on the stand-in: no retire call, and every acquired
// control is still installed and owned by this operation. What decide answers is observed and printed, and only a settling result is excluded.
async function outsideTerminal(handoff: Handoff) {
  const { f, original, basis, before, operation, decided } = handoff;
  const { retires, owners, collect } = handoffProbes(handoff);
  const outcome = await decide(f, original, basis).then((value) => ({ value }), (error: unknown) => ({ error }));
  observeUnsettled("outside-terminal decide", outcome, original.transportId, `; retire calls on the stand-in: ${retires()}`);
  const acquired = collect();
  assert.equal(retires(), 0, "count of retire calls on the stand-in: the refused record authorizes no cleanup");
  assert.deepEqual(await owners(), acquired.map(() => operation), "stand-in: every acquired control is still installed and owned by this operation");
  assert.deepEqual(await f.read(), decided, "read from the broker: the stream's head is the outside record");
  const { state } = await f.manager.streams.info(f.stream);
  assert.deepEqual([state.messages, state.last_seq], [before.position + 1, before.position + 1], "read from the broker: no message after the outside record");
  const edit = await f.manager.streams.getMessage(f.stream, { seq: before.position + 1 });
  assert(edit?.header?.get(transitionHeader)?.startsWith("external:"), "read from the broker: the one new message is the outside record");
  await assertReadRefused(f, "outside-terminal: every read of the store refuses the record");
}

// Retire calls and installed controls are counted on the stand-in; the store and the retained log are read from the broker.
// A second store binding of the same space lands its own prepared terminal, so the stream holds two messages (a prepare marker at
// before.position + 1 and the terminal at before.position + 2) and the ticket's basis is the position the revalidation read, the terminal's.
async function earlierTerminal(handoff: Handoff) {
  const { f, original, basis, before, trace, controls, operation, decided } = handoff;
  const { retires, owners, collect } = handoffProbes(handoff);
  assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") },
    `an earlier terminal found at revalidation is handed off; retire calls on the stand-in: ${retires()}`);
  const acquired = collect();
  assert.equal(retires(), 0, "count of retire calls on the stand-in: this invocation appended nothing, so it cleans nothing");
  assert.deepEqual(await owners(), acquired.map(() => operation), "stand-in: every acquired control is still installed and owned by this operation");
  assert.deepEqual(f.relinquished, [original.attempt]);
  assert.deepEqual(f.abandoned, [{ key: original.key, attempt: original.attempt, basis: before.position + 2 }], "one ticket for this key, attempt and basis");
  assert.deepEqual(await f.read(), decided, "read from the broker: the store holds the other binding's terminal");
  const { state } = await f.manager.streams.info(f.stream);
  assert.deepEqual([state.messages, state.last_seq], [before.position + 2, before.position + 2], "read from the broker: no message after the terminal");
  const kinds = [];
  for (const seq of [before.position + 1, before.position + 2]) {
    kinds.push((await f.manager.streams.getMessage(f.stream, { seq }))?.header?.get(transitionHeader)?.split(":", 1)[0]);
  }
  assert.deepEqual(kinds, ["prepare", "terminal"], "read from the broker: the two new messages are the marker and the terminal");
  await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
  const recover = decisionModule?.recoverStagedChannelTagWrite;
  assert(recover, "the handed-off controls need C7 recovery");
  const mark = trace.length;
  const outcome = await recover(basis!, f.abandoned[0]!);
  const added = trace.slice(mark);
  const left = await owners();
  assert.equal(outcome, "reconciled", "observed: recovery's answer for the emitted ticket");
  assert.deepEqual(added, [["intents"], ...controls.map((intent) => ["inspect", intent]), ...controls.map((intent) => ["retire", intent, operation])],
    "observed: stand-in calls recovery made, in order");
  assert.deepEqual(left, acquired.map(() => "absent"), "observed: stand-in controls still installed after recovery");
  assert.deepEqual(await f.read(), decided, "observed: read from the broker after recovery");
}

async function recovery(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { controls, profile, rules, grants } = mixedInventory();
  const failures: string[] = [];
  for (const variant of ["owner", "ack", "ack-readable", "earlier-terminal", "outside-terminal"] as const) {
    const trace: Trace[] = [];
    const paths = pathAuthority(trace, { hidden: variant.startsWith("ack") ? "mediated" : undefined });
    const gate6 = { ...paths, beforeRevalidate: async () => {
      if (variant === "owner") f.loseOwner();
      else if (variant === "outside-terminal") {
        // The refused record makes the fixture's own read reject; that rejection is asserted here and the hook returns normally,
        // so what decide does next is its own reaction to the refused record.
        await refusedOutsideRecord(() => f.editHere((head, predecessor) => {
          const [key, row] = Object.entries(head.registrations)[0]!;
          return { ...head, fence: head.fence + 1, registrations: { [key]: { ...row,
            terminal: { kind: "stop", phase: "projected", reason: "K", revision: "7", at: head.now!, predecessor, ceiling: "cap-2" },
          } } };
        }), "outside typed terminal");
      } else if (variant === "earlier-terminal") {
        // A second store binding of the same space lands its own prepared terminal: a prepare marker and the terminal.
        const other = await policyModule!.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
        const snapshot = await other.read();
        assert(snapshot && snapshot.head.now !== null);
        const [key, row] = Object.entries(snapshot.head.registrations)[0]!;
        const terminal = { kind: "stop", phase: "projected", reason: "K", revision: "7", at: snapshot.head.now,
          predecessor: snapshot.revision, ceiling: "cap-2" } as const;
        assert.equal(await other.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1, lastTime: snapshot.head.now,
          registrations: { [key]: { ...row, terminal } } }), "landed");
      } else f.loseTerminalAck(variant === "ack-readable");
    } };
    const { f } = await effectFixture(broker, account, { profiles: [profile], rules, grants, childOwner: alice.id, guarantee: emptyGuarantee,
      extraEvidence: { gate6 } });
    try {
      const original = await f.register(alice, "7");
      const basis = await pin(f), before = await f.read();
      const operation = operationOf(f, original, before);
      const installed = [["generations"], ...controls.map((intent) => ["register", intent, operation]),
        ...controls.map((intent) => ["acquire", intent, operation])];
      const selected = variant.startsWith("ack") ? [...installed, ["generations"], ...controls.map((intent) => ["inspect", intent])] : installed;
      const outside = variant === "outside-terminal";
      const terminal = { kind: "stop", revision: "7", at: before.head.now, predecessor: before.position + Number(!outside),
        ...(variant === "owner" ? { phase: "before-target", reason: "A" } : { phase: "projected", ceiling: "cap-2", reason: "K" }) };
      const decided = { position: before.position + (outside ? 1 : 2), head: { ...before.head, fence: before.head.fence + 1,
        ...(variant === "earlier-terminal" ? { lastTime: before.head.now } : {}), registrations: {
          [original.key]: { ...before.head.registrations[original.key], terminal },
        } } };
      if (outside || variant === "earlier-terminal") {
        try { await (outside ? outsideTerminal : earlierTerminal)({ f, original, basis, before, trace, paths, controls, operation, decided }); }
        catch (error) { failures.push(`${variant}: ${error instanceof Error ? error.stack : String(error)}`); }
        continue;
      }
      if (variant === "ack-readable") {
        assert.deepEqual(await decide(f, original, basis), { kind: "stopped", reason: "K", terminal, application: reply(original.transportId, "K") });
        assert.deepEqual(await f.read(), decided);
        assert.deepEqual(trace, [...selected, ...controls.slice(0, 2).map((intent) => ["retire", intent, operation])]);
        await assertNoEdit(f, before, 2);
        continue;
      }
      assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") });
      assert.deepEqual(await f.read(), variant === "ack" ? decided : before);
      assert.deepEqual(trace, selected);
      assert.deepEqual(f.relinquished, [original.attempt]);
      await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
      f.restoreHistory();
      const recover = decisionModule?.recoverStagedChannelTagWrite;
      assert(recover, "abandoned staged controls need C7 recovery");
      // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
      assert.equal(await recover(basis!, f.abandoned[0]!), "owed");
      assert.deepEqual(await f.read(), decided);
      assert.deepEqual(await f.call(alice, "observe", "recovered", undefined, "7"), reply("recovered", variant === "ack" ? "K" : "A"));
      assert.deepEqual(trace, variant === "owner" ? selected : [...selected, ["intents"], ...controls.map((intent) => ["inspect", intent]),
        ...controls.slice(0, 2).map((intent) => ["retire", intent, operation])]);
      await assertNoEdit(f, before, 2);
    } finally { await f.close(); }
  }
  assert.equal(failures.length, 0, `variants that failed:\n${failures.join("\n")}`);
}

async function heldOnly(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const owner = fact(alice), reader = fact(worker), other = fact(bob);
  for (const variant of ["exact", "too-large", "service-unknown", "lineage-changed"] as const) {
    const trace: Trace[] = [];
    let staging = false;
    const path = `fixture.${"a".repeat(65)}${variant === "too-large" ? "a" : ""}`;
    const profile: TagProfile = { ...native("held", worker, "held", path), accepted: [reader],
      acceptedBlock: { profile: "held", lineage: "held-lineage", bytes: JSON.stringify({ pub: { allow: ["fixture.fixed"] }, sub: { allow: [path] } }) } };
    const draft = await nativeProof(profile);
    const proof = { ...draft, replacement: null, limits: { ...draft.limits, outside: 100 } };
    const paths = pathAuthority(trace);
    const gate6 = { ...paths, beforeRevalidate: async () => { staging = true; },
      pathGeneration: (_cut: DecisionCut, placement: { profile: string | null; placement: string }) => {
        assert(staging);
        assert.equal(placement.profile, "held");
        assert.equal(placement.placement, "held");
        trace.push(["path-generation"]);
        return { generation: "g1", lineage: variant === "lineage-changed" ? "new-lineage" : profile.lineage };
      } };
    const extraEvidence = { gate6 };
    const { f, withVisibility } = await effectFixture(broker, account, {
      rules: [rule("01", { author: bob })], workerOwner: bob.id, profiles: [profile], removable: ["retained"],
      grants: [grant("owner", owner), grant("outside-owner", other), grant("retained", reader)],
      sourceOwners: { retained: bob.id }, schedules: [memberSchedule(0)], extraEvidence, guarantee: (cut) => ({
        position: cut.snapshot.revision, native: [proof], window: null,
        service: staging && variant === "service-unknown" ? null : { outstanding: [], windows: [], offline: [] },
      }),
    });
    try {
      const original = await f.register(alice, "7");
      const basis = await pin(f), before = await f.read();
      const seen = await decide(f, original, basis).catch((error: unknown) => error);
      const expectedTrace = variant === "too-large" ? [["generations"]] : [["generations"], ["path-generation"], ["generations"]];
      if (variant !== "exact") {
        const reason = variant === "lineage-changed" ? "A" : "K";
        const terminal = { kind: "stop", reason, phase: "projected", ceiling: "cap-2", revision: "7",
          at: before.head.now, predecessor: before.position + 1 };
        assert.deepEqual(seen, { kind: "stopped", reason, terminal, application: reply(original.transportId, reason) });
        assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, fence: before.head.fence + Number(reason === "A"),
          registrations: { [original.key]: { ...before.head.registrations[original.key], terminal } },
        } });
      } else {
        assert(seen instanceof Error, JSON.stringify(seen));
        assert.equal(seen.message, "ChannelTagSaveUnavailable: installed and revalidated registration requires Save");
        const signed = Math.ceil(4 * (350 + 76 + 16) / 3) + 90;
        assert.deepEqual(seen.cause, { kind: "may-save", key: original.key, attempt: original.attempt, fence: before.head.fence,
          at: before.head.now, predecessor: before.position, revision: "7", ceiling: "cap-2", controls: [], application: silent,
          analysis: { overlay: { before: null, after: { v: 1, object: { kind: "channel", id: "build" }, tag: "team:eng",
            writerOwner: alice.id, addedBy: alice, addedAt: null } }, before: withVisibility([owner, reader, other]), after: withVisibility([owner, reader, other]),
            profiles: [{ ...profile, before: [reader], after: [reader], gained: [], lost: [], held: [reader], affected: true,
              outsideBefore: [reader], outsideAfter: [reader], compiledGains: [], compiledLosses: [], deferredNative: [] }],
            classification: { kind: "support-addition", gains: [], losses: [], addedSupport: [reader], lostSupport: [], mixedHold: false } },
          assurance: { kind: "assured", native: [{ profile: "held", placement: "held", fit: null, outside: 100, priorShare: 100,
            bound: { signed, transport: signed + 128, outside: 100 } }], window: null, outsideWindow: null, principalUnits: 0, outsideUnits: 0 } });
        assert.deepEqual(await f.read(), before);
        assert.equal(f.releases(), 0);
      }
      assert.deepEqual(trace, expectedTrace);
      await assertNoEdit(f, before, 2 * Number(variant !== "exact"));
    } finally { await f.close(); }
  }
}
