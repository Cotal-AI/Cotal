import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TagProfile } from "../src/channel-tag-profiles.js";
import type { TagSaveWork } from "../src/channel-tag-save-records.js";
import { decide, decisionModule, person, pin, type Fixture } from "./_channel-tag-decision-fixture.js";
import { assignment as seedAssignment, bob, child, effectFixture, fact, grant, rule, worker } from "./channel-tag-decision-effects.js";
import { memberSchedule, native, nativeAssurance, nativeProof } from "./channel-tag-decision-guarantee.js";
import { mixedInventory, pathAuthority, policyClose } from "./channel-tag-decision-staging.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import ts from "typescript";

const none = { member: null, outside: null };
const noEffects = { gains: [], losses: [], controls: [], native: [], charges: none } satisfies TagSaveWork;
const reader = fact(worker), ownerRead = fact(person);
const emptyGuarantee = neutralSave.guarantee;

async function assertSaved(f: Fixture, work: TagSaveWork, enforcement: "pending" | "not-required", replacement: "pending" | "not-required",
  tag = "team:eng",
) {
  const original = await f.register(person, "7", tag);
  const before = await f.read(), basis = await pin(f);
  const object = { kind: "channel", id: "build" } as const;
  const assignment = { object, owner: person.id, tag, record: JSON.stringify({ v: 1, object, tag,
    writerOwner: person.id, addedBy: person, addedAt: 1000 }) };
  const terminal = { kind: "stored", phase: "projected", revision: "7", savedRevision: "8", at: before.head.now,
    predecessor: before.position + 1, ceiling: "cap-2", assignment,
    audit: { v: 1, seq: 1, op: "write", writer: person, at: before.head.now, before: null, after: assignment }, work };
  const application = (id: string) => ({ kind: "reply", reply: { v: 1, id, ok: true, data: { mutation: "stored", enforcement, replacement } } });
  assert.deepEqual(await decide(f, original, basis), { kind: "stored", terminal, application: application(original.transportId) });
  const policy = before.head.policy as { assignments: unknown[] };
  const after = { position: before.position + 2, head: { ...before.head, auditSeq: 1,
    policy: { ...policy, revision: "8", assignments: [...policy.assignments, assignment] },
    registrations: { [original.key]: { ...before.head.registrations[original.key], terminal } },
  } };
  assert.deepEqual(await f.read(), after);
  assert.deepEqual(await f.call(person, "observe", "bound-observe", undefined, "7", "build", tag), application("bound-observe"));
  if (work.controls.length) {
    assert(decisionModule && basis);
    assert.equal(await decisionModule.recoverStagedChannelTagWrite(basis, { key: original.key, attempt: original.attempt, basis: before.position }), "owed");
  }
  assert.deepEqual(await f.read(), after);
}

async function withdrawal(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const profile: TagProfile = { id: "old", principal: worker, state: "current", lineage: "old-1", placements: ["native"],
    ceiling: [reader], accepted: [reader], controlled: true, paths: [{ placement: "native", kind: "native", generation: "g1",
      controlled: true, downstream: null, rows: [{ fact: reader, subject: "fixture.read.build" }] }] };
  const controls = [policyClose(reader), { kind: "close" as const, profile: "old", lineage: "old-1", placement: "native", generation: "g1", rights: [reader] }];
  const trace: Parameters<typeof pathAuthority>[0] = [];
  const gate6 = pathAuthority(trace, { profiles: [profile] });
  const { f } = await effectFixture(broker, account, { privateSave: true, workerOwner: bob.id,
    rules: [rule("01", { author: bob, tags: [], except: ["team:eng"] })],
    grants: [grant("owner", ownerRead), grant("outside-owner", fact(bob))], profiles: [profile], guarantee: emptyGuarantee, extraEvidence: { gate6 } });
  try {
    await assertSaved(f, { ...noEffects, controls, losses: [reader], native: [{ profile: "old", lineage: "old-1", placement: "native",
      generation: "g1", accepted: "unproved", coverage: [], outside: null, priorShare: null, bound: null, replacement: "deferred",
      accounting: { kind: "owed", before: [reader], after: [] } }] }, "pending", "pending");
    assert.deepEqual(trace.filter(([step]) => step === "acquire").map(([, control]) => control), controls);
    assert.equal(trace.some(([step]) => step === "retire"), false);
  } finally { await f.close(); }
}

async function mixed(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { controls, profile, rules, grants, reader, gain, retained } = mixedInventory();
  const trace: Parameters<typeof pathAuthority>[0] = [];
  const gate6 = pathAuthority(trace, { profiles: [profile] });
  const { f } = await effectFixture(broker, account, { privateSave: true, rules, grants, profiles: [profile], childOwner: person.id,
    guarantee: emptyGuarantee, extraEvidence: { gate6 } });
  try {
    await assertSaved(f, { ...noEffects, gains: [gain], losses: [reader], controls }, "pending", "not-required");
    assert.deepEqual(trace.filter(([step]) => step === "acquire").map(([, control]) => control), controls);
    assert(!controls.some(({ rights }) => rights.some(right => right === retained)));
    assert.equal(trace.some(([step]) => step === "retire"), false);
  } finally { await f.close(); }
}

async function nativeGain(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const subject = "fixture.read.build";
  const profile = native("worker", worker), proof = await nativeProof(profile);
  const schedule = JSON.stringify({ ...JSON.parse(memberSchedule(6)), revision: "2", anchor: 1, duration: 3,
    changedAt: 1, previousRevision: "1", previousAnchor: 0, previousDuration: 2 });
  const { native: [measured] } = nativeAssurance(proof, subject);
  const { f } = await effectFixture(broker, account, { privateSave: true, rules: [rule("01")], grants: [grant("owner", ownerRead)], profiles: [profile],
    schedules: [schedule], extraEvidence: { gate6: pathAuthority([], { profiles: [profile] }) },
    guarantee: cut => ({ position: cut.snapshot.revision, native: [proof], window: { revision: "2", start: 1, end: 4, spent: 1, carry: 0,
      unresolved: false, activeBeforeEdit: { revision: "1", start: 0, end: 2, spent: 1, carry: 1 } },
      service: { outstanding: [{ lineage: "worker-lineage", due: 1 }], windows: [{ at: 1, units: 1, spent: 0, reserved: 0 }], offline: [] } }),
  });
  try {
    const { candidate } = proof.replacement;
    await assertSaved(f, { ...noEffects, gains: [reader], charges: { member: { revision: "2", start: 1, end: 4, limit: 6, spent: 2, carry: 1, units: 1 }, outside: null },
      native: [{ profile: "worker", lineage: "worker-lineage", placement: "worker", generation: "g1", accepted: null,
        coverage: [subject], outside: 0, priorShare: 0, bound: measured!.bound, replacement: { due: 1,
          digest: createHash("sha256").update(JSON.stringify(candidate)).digest("hex"), signed: measured!.fit.signed, transports: measured!.fit.transports }, accounting: null }],
    }, "not-required", "pending");
  } finally { await f.close(); }
}

async function heldOnly(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const subject = `fixture.${"a".repeat(65)}`;
  const accepted = { profile: "held", lineage: "held-lineage", bytes: JSON.stringify({ pub: { allow: ["fixture.fixed"] }, sub: { allow: [subject] } }) };
  const profile = { ...native("held", worker, "held", subject), accepted: [reader], acceptedBlock: accepted };
  const draft = await nativeProof(profile);
  const proof = { ...draft, replacement: null, limits: { ...draft.limits, outside: 100 } };
  const { f } = await effectFixture(broker, account, { privateSave: true, rules: [rule("01", { author: bob })], workerOwner: bob.id,
    grants: [grant("owner", ownerRead), grant("outside-owner", fact(bob)), grant("retained", reader)],
    sourceOwners: { retained: bob.id }, removable: ["retained"], profiles: [profile], schedules: [memberSchedule(0)],
    extraEvidence: { gate6: pathAuthority([], { profiles: [profile] }) }, guarantee: cut => ({ position: cut.snapshot.revision,
      native: [proof], window: null, service: { outstanding: [], windows: [], offline: [] } }) });
  try {
    const signed = Math.ceil(4 * (350 + 76 + 16) / 3) + 90;
    await assertSaved(f, { ...noEffects, native: [{ profile: "held", lineage: "held-lineage", placement: "held", generation: "g1", accepted,
      coverage: [subject], outside: 100, priorShare: 100, bound: { signed, transport: signed + 128, outside: 100 }, replacement: null, accounting: null }] },
    "not-required", "not-required");
  } finally { await f.close(); }
}

async function crossOwner(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tag = "project:eng";
  const { f } = await effectFixture(broker, account, { privateSave: true, workerOwner: bob.id,
    assignments: [seedAssignment(worker, tag, bob, bob.id)], grants: [grant("owner", ownerRead), grant("peer-cap", fact(bob))],
    rules: [rule("01", { tags: [{ kind: "value-join", category: "project" }], author: bob, trustedOwners: [person.id, bob.id] })],
    guarantee: emptyGuarantee, extraEvidence: { gate6: pathAuthority([]) } });
  try { await assertSaved(f, { ...noEffects, gains: [reader] }, "not-required", "not-required", tag); }
  finally { await f.close(); }
}

async function controllerAdmission(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const controller = fact(person, "access");
  for (const forbid of [false, true]) {
    const admission = rule("01", { side: "object", who: child });
    const { f } = await effectFixture(broker, account, { privateSave: true, choice6: true, grants: [grant("controller", controller)],
      rules: forbid ? [admission, rule("02", { who: worker, forbid: true, tags: [] })] : [admission],
      guarantee: emptyGuarantee, extraEvidence: { gate6: pathAuthority([]) } });
    try { await assertSaved(f, { ...noEffects, gains: forbid ? [] : [fact(child)] }, "not-required", "not-required"); }
    finally { await f.close(); }
  }
}

function composition() {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };
  assert.deepEqual(Object.keys(manifest.exports).sort(), [".", "./agent-bearer", "./provider"]);
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const files = execFileSync("git", ["--no-pager", "ls-files", "-co", "--exclude-standard", "-z", "--", "*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"],
    { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const references = (file: string) => ts.preProcessFile(readFileSync(join(root, file), "utf8"), true, true).importedFiles
    .map(({ fileName }) => fileName);
  for (const file of files) {
    if (file.startsWith("implementations/auth/smoke/")) continue;
    if (file.startsWith("implementations/auth/src/channel-tag-")) continue;
    const privateImport = references(file).find(path => /(?:^|\/)channel-tag-[^/]+$/.test(path));
    assert.equal(privateImport, undefined, `${file} must not reach the private tag composition`);
  }
}

export const savedEffectCells = [
  ["Saved withdrawal retains controlled containment and deferred native work", withdrawal],
  ["Saved mixed edit retains its precise closes and gain holds", mixed],
  ["Saved native gain keeps original pending deadline and debit (OWNER CHOICE 3)", nativeGain],
  ["Saved held-only coverage retains the exact accepted block and zero charge", heldOnly],
  ["Saved cross-owner support records independently trusted and eligible writers (OWNER CHOICE 4)", crossOwner],
  ["Saved controller admission preserves inherited forbids (OWNER CHOICE 6)", controllerAdmission],
  ["J17 service compositions and package exports cannot reach private Save", async () => composition()],
] as const;
