import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TagProfile } from "../src/channel-tag-profiles.js";
import { tagFactKey } from "../src/channel-tag-effect-domain.js";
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
    const stored = Object.values((await f.read()).head.registrations)[0]?.terminal;
    assert(stored?.kind === "stored");
    const kept = tagFactKey(retained);
    assert.notEqual(kept, tagFactKey(gain));
    assert.notEqual(kept, tagFactKey(reader));
    assert.deepEqual(stored.work.controls.flatMap(({ rights }) => rights.map(tagFactKey)).sort(), [tagFactKey(reader), tagFactKey(gain), tagFactKey(gain)].sort());
    assert(!stored.work.controls.some(({ rights }) => rights.some(right => tagFactKey(right) === kept)), "the independently supported right is not touched");
    assert(!trace.some(([step, control]) => step !== "generations" && control?.rights?.some(right => tagFactKey(right) === kept)));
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

// Auth sources that reach the private tag files and do not carry their prefix. They are private too: only a private source may import one.
const privateNames = ["access-rule-policy", "cut-agent-authority", "cut-fence-reads", "cut-standing", "local-policy-command", "local-policy-service", "local-policy-socket",
  "local-policy-witness", "policy-change-document", "policy-document-bounds", "policy-document-lines", "policy-document-pieces", "policy-enforcement-io", "policy-head-room", "policy-head-write",
  "policy-input-document", "policy-lifecycle-run", "policy-read-steps", "policy-reads", "policy-records", "policy-root-reading", "policy-store-broker"];
const privatePath = new RegExp(`(?:^|/)(?:_?channel-tag-[^/]+|(?:${privateNames.join("|")})(?:\\.[^/]+)?)$`);

type Loads = { literals: string[]; computed: string[] };

// Every call that loads a module by name: import(), require(), module.require(), createRequire(...)(), and a name bound to createRequire(...).
function loads(text: string): Loads {
  const source = ts.createSourceFile("scan.ts", text, ts.ScriptTarget.Latest, true);
  const found: Loads = { literals: [], computed: [] };
  const requires = new Set<string>(["require"]);
  const isCreateRequire = (node: ts.Node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "createRequire";
  const loader = (node: ts.CallExpression) => {
    const callee = node.expression;
    return callee.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(callee) && requires.has(callee.text)
      || ts.isPropertyAccessExpression(callee) && callee.name.text === "require" || isCreateRequire(callee);
  };
  ts.forEachChild(source, function bind(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isCreateRequire(node.initializer)) requires.add(node.name.text);
    ts.forEachChild(node, bind);
  });
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && loader(node)) {
      const [target] = node.arguments;
      if (target && ts.isStringLiteralLike(target)) found.literals.push(target.text);
      else found.computed.push(target?.getText(source) ?? "");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const resolved = ["main", "module", "browser", "types", "typings", "exports", "imports", "bin"];

function manifestTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(manifestTargets) : [];
}

const resolvedTargets = (manifest: unknown) => manifestTargets(Object.entries(manifest as Record<string, unknown>).filter(([field]) => resolved.includes(field)).map(([, value]) => value));

// Static imports and re-exports, and every load by name; a computed load is flagged in the auth package, and elsewhere when its argument names a private file.
export function privateReaches(files: readonly string[], read: (file: string) => string, manifests: Readonly<Record<string, unknown>>) {
  const reaches: string[] = [];
  let scanned = 0;
  for (const file of files) {
    if (file.startsWith("implementations/auth/smoke/")) continue;
    const text = read(file), inAuth = file.startsWith("implementations/auth/"), own = file.startsWith("implementations/auth/src/") && privatePath.test(file);
    const { literals, computed } = loads(text);
    if (!own) {
      scanned++;
      const named = new Set([...ts.preProcessFile(text, true, true).importedFiles.map(({ fileName }) => fileName), ...literals]);
      for (const fileName of named) if (privatePath.test(fileName)) reaches.push(`${file} -> ${fileName}`);
    }
    if (computed.some(argument => inAuth || /channel-tag-/.test(argument))) reaches.push(`${file} -> non-literal load`);
  }
  for (const [file, manifest] of Object.entries(manifests)) {
    for (const target of resolvedTargets(manifest)) if (privatePath.test(target)) reaches.push(`${file} -> ${target}`);
  }
  return { scanned, reaches };
}

// The one service that may load a private file. It does so only when its host was given a local policy, which no shipped code does.
const switchedLoad = { file: "implementations/auth/src/service-host.ts", target: "./local-policy-service.js" };

function assertSwitchedLoad(text: string) {
  const { file, target } = switchedLoad, source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  assert.deepEqual(loads(text).literals.filter(name => name === target), [target], "the host loads the private service in one place, at run time");
  assert.match(text, /\n  if \(o\.localPolicy !== undefined\) \{(?:(?!\n  \})[\s\S])*? = await import\("\.\/local-policy-service\.js"\);/, "the load is behind the host's local policy option");
  const named = source.statements.filter(node => (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier?.getText(source) === `"${target}"`);
  assert.deepEqual(named.map(node => node.getText(source)), [`import type { startLocalPolicyService } from "${target}";`], "the host's only static line for that file is a type import");
}

const typeLine = 'import type { startLocalPolicyService } from "./local-policy-service.js";\n';
const loadLine = 'const { startLocalPolicyService } = await import("./local-policy-service.js");\n';
const optionBlock = `async function open(o) {\n  if (o.localPolicy !== undefined) {\n    ${loadLine}  }\n}\n`;
const refusedHosts = [
  ["the host's only static line for that file is a type import", 'import { startLocalPolicyService } from "./local-policy-service.js";\n' + optionBlock],
  ["the load is behind the host's local policy option", `${typeLine}async function open(o) {\n  ${loadLine}}\n`],
  ["the host loads the private service in one place, at run time", `${typeLine}${optionBlock}async function again() {\n  ${loadLine}}\n`],
] as const;

function assertSwitchedLoadSamples() {
  assertSwitchedLoad(typeLine + optionBlock);
  for (const [message, text] of refusedHosts) assert.throws(() => assertSwitchedLoad(text), (error: Error) => error.message.startsWith(message));
}

function composition() {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const tracked = (...patterns: string[]) => execFileSync("git", ["--no-pager", "ls-files", "-co", "--exclude-standard", "-z", "--", ...patterns],
    { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const manifests = Object.fromEntries(tracked("package.json", "**/package.json").map(file => [file, JSON.parse(readFileSync(join(root, file), "utf8")) as unknown]));
  const auth = manifests["implementations/auth/package.json"] as { exports: Record<string, unknown> };
  assert.deepEqual(Object.keys(auth.exports).sort(), [".", "./agent-bearer", "./provider", "./service-adapter"]);
  const files = tracked("*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs");
  assert(files.length > 1000, "the scan sees the repository");
  assert.deepEqual(privateNames.filter(name => !files.includes(`implementations/auth/src/${name}.ts`)), [], "every private name is a source of the auth package");
  const found = privateReaches(files, file => readFileSync(join(root, file), "utf8"), manifests);
  assert(found.scanned > 1000, "the scan reads the repository sources");
  assert(Object.keys(manifests).length > 30, "the scan reads every package manifest");
  assert.deepEqual(found.reaches, [`${switchedLoad.file} -> ${switchedLoad.target}`], "no other service and no package manifest reaches the private tag composition");
  assertSwitchedLoad(readFileSync(join(root, switchedLoad.file), "utf8"));
  assertSwitchedLoadSamples();
  assertSamples();
}

const refused: Record<string, string> = {
  "implementations/auth/src/dynamic.ts": 'export const load = () => import("./x/channel-tag-policy.js");',
  "implementations/auth/src/index.ts": 'export * from "./channel-tag-save-records.js";',
  "implementations/manager/src/legacy.cjs": 'module.exports = require("./channel-tag-entry");',
  "implementations/auth/src/computed.ts": "export const load = (name: string) => import(name);",
  "implementations/auth/src/computed-require.ts": "export const load = (name: string) => require(name);",
  "implementations/auth/src/helper.ts": 'import { fixture } from "../smoke/_channel-tag-decision-fixture.js"; export const f = fixture;',
  "implementations/auth/src/helper-export.ts": 'export { process } from "../smoke/_channel-tag-save-process.js";',
  "implementations/manager/src/helper.ts": 'import "../../auth/smoke/_channel-tag-save-process.js";',
  "implementations/auth/src/created.ts": 'import { createRequire } from "node:module"; export const x = createRequire(import.meta.url)("./channel-tag-policy.js");',
  "implementations/auth/src/created-alias.ts": 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); export const x = load("./channel-tag-entry.js");',
  "implementations/auth/src/created-computed.ts": 'import { createRequire } from "node:module"; export const x = (name: string) => createRequire(import.meta.url)(name);',
  "implementations/auth/src/module-require.ts": 'export const x = module.require("../smoke/_channel-tag-join.js");',
  "implementations/manager/src/computed-private.ts": "export const load = (name: string) => import(`../../auth/src/channel-tag-${name}.js`);",
  "implementations/manager/src/created.ts": 'import { createRequire } from "node:module"; export const x = createRequire(import.meta.url)("../../auth/src/channel-tag-policy.js");',
  "implementations/auth/src/channel-tag-loads.ts": "export const load = (name: string) => import(name);",
  "implementations/auth/src/provider.ts": 'export * from "./cut-fence-reads.js";',
  "implementations/auth/src/agent-bearer.ts": 'export { policyLifecycle } from "./policy-lifecycle-run.js";',
  "implementations/auth/src/service.ts": 'import { widestPolicyHead } from "./policy-head-room.js"; export const size = widestPolicyHead;',
  "implementations/auth/src/commands.ts": 'import { localReadRuleCommand } from "./local-policy-command.js"; export const commands = [localReadRuleCommand];',
};
const passing: Record<string, string> = {
  "implementations/auth/src/clean.ts": 'import { x } from "./store.js"; export const y = x; export const z = import("./store.js");',
  "implementations/auth/src/created-clean.ts": 'import { createRequire } from "node:module"; export const x = createRequire(import.meta.url)("typescript");',
  "implementations/manager/src/computed.ts": "export const load = (name: string) => import(name);",
  "implementations/manager/src/created-computed.ts": 'import { createRequire } from "node:module"; export const x = (name: string) => createRequire(import.meta.url)(name);',
  "implementations/auth/src/channel-tag-own.ts": 'export * from "./channel-tag-policy.js";',
  "implementations/auth/src/channel-tag-own-load.ts": 'export const load = () => import("./channel-tag-policy.js");',
  "implementations/auth/src/cut-fence-reads.ts": 'import { x } from "./channel-tag-policy.js"; export const y = x;',
  "implementations/auth/src/policy-lifecycle-run.ts": 'import type { X } from "./policy-change-document.js"; export type Y = X;',
  "implementations/auth/src/policy-head-room.ts": 'import { policyOf } from "./channel-tag-policy-head.js"; import type { RegistrationHead } from "./channel-tag-store.js";',
  "implementations/auth/smoke/own.smoke.ts": 'import "../src/channel-tag-policy.js"; import "./_channel-tag-join.js";',
};

function assertSamples() {
  const manifests = { "implementations/auth/package.json": { main: "./dist/index.js", exports: { ".": { import: "./dist/index.js" },
    "./provider": { types: "./dist/provider.d.ts", import: "./dist/channel-tag-policy.js" } } },
  "implementations/manager/package.json": { bin: { x: "../auth/dist/channel-tag-entry.js" } },
  "implementations/web/package.json": { main: "./dist/index.js", scripts: { smoke: "tsx smoke/_channel-tag-join.ts" } } };
  assert.deepEqual(privateReaches(Object.keys(refused), file => refused[file]!, manifests), { scanned: 18, reaches: [
    "implementations/auth/src/dynamic.ts -> ./x/channel-tag-policy.js",
    "implementations/auth/src/index.ts -> ./channel-tag-save-records.js",
    "implementations/manager/src/legacy.cjs -> ./channel-tag-entry",
    "implementations/auth/src/computed.ts -> non-literal load",
    "implementations/auth/src/computed-require.ts -> non-literal load",
    "implementations/auth/src/helper.ts -> ../smoke/_channel-tag-decision-fixture.js",
    "implementations/auth/src/helper-export.ts -> ../smoke/_channel-tag-save-process.js",
    "implementations/manager/src/helper.ts -> ../../auth/smoke/_channel-tag-save-process.js",
    "implementations/auth/src/created.ts -> ./channel-tag-policy.js",
    "implementations/auth/src/created-alias.ts -> ./channel-tag-entry.js",
    "implementations/auth/src/created-computed.ts -> non-literal load",
    "implementations/auth/src/module-require.ts -> ../smoke/_channel-tag-join.js",
    "implementations/manager/src/computed-private.ts -> non-literal load",
    "implementations/manager/src/created.ts -> ../../auth/src/channel-tag-policy.js",
    "implementations/auth/src/channel-tag-loads.ts -> non-literal load",
    "implementations/auth/src/provider.ts -> ./cut-fence-reads.js",
    "implementations/auth/src/agent-bearer.ts -> ./policy-lifecycle-run.js",
    "implementations/auth/src/service.ts -> ./policy-head-room.js",
    "implementations/auth/src/commands.ts -> ./local-policy-command.js",
    "implementations/auth/package.json -> ./dist/channel-tag-policy.js",
    "implementations/manager/package.json -> ../auth/dist/channel-tag-entry.js",
  ] });
  assert.deepEqual(privateReaches(Object.keys(passing), file => passing[file]!, { "implementations/web/package.json": manifests["implementations/web/package.json"] }),
    { scanned: 4, reaches: [] });
}

// Forms the text scan does not flag today. Each is a sample that passes, so the list of what the scan cannot see is visible and a change shows.
const notFlagged: Record<string, string> = {
  "(0, require)(x) with a private literal": 'export const x = (0, require)("../../auth/src/channel-tag-policy.js");',
  'module["require"](x) with a private literal': 'export const x = module["require"]("../../auth/src/channel-tag-policy.js");',
  "a name bound to require, then called": 'const load = require; export const x = load("../../auth/src/channel-tag-policy.js");',
  "import.meta.resolve of a private file": 'export const x = import.meta.resolve("../../auth/src/channel-tag-policy.js");',
  "a Worker started on a private file": 'import { Worker } from "node:worker_threads"; export const x = new Worker("../../auth/src/channel-tag-policy.js");',
  "a child process forked on a private file": 'import { fork } from "node:child_process"; export const x = fork("../../auth/src/channel-tag-entry.js");',
  "a computed load outside the auth package whose text does not name a private file": "export const load = (name: string) => import(name);",
};

const notFlaggedCells = Object.entries(notFlagged).map(([form, text]) => [`not flagged: ${form}`, async () => {
  const file = "implementations/manager/src/sample.ts";
  assert.deepEqual(privateReaches([file], () => text, {}), { scanned: 1, reaches: [] });
}] as const);

export const savedEffectCells = [
  ["Saved withdrawal retains controlled containment and deferred native work", withdrawal],
  ["Saved mixed edit retains its precise closes and gain holds", mixed],
  ["Saved native gain keeps original pending deadline and debit (OWNER CHOICE 3)", nativeGain],
  ["Saved held-only coverage retains the exact accepted block and zero charge", heldOnly],
  ["Saved cross-owner support records independently trusted and eligible writers (OWNER CHOICE 4)", crossOwner],
  ["Saved controller admission preserves inherited forbids (OWNER CHOICE 6)", controllerAdmission],
  ["J17 a text scan of the tracked sources and manifests finds no static import, re-export, named load or manifest target reaching the private tag files, except the auth host's switched-off load of the local policy service; loads assembled at run time outside the auth package are not seen", async () => composition()],
  ...notFlaggedCells,
] as const;
