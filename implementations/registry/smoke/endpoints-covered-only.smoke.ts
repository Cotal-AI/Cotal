/** Fixture-only smoke for endpoint projection over covered instances and literals (no broker). */
import { randomBytes } from "node:crypto";
import {
  DEV_OWNER,
  VOID_SCHEMA_DIGEST,
  epRequestGrantRows,
  epRequestSubject,
  importNativeSubjectPermissions,
  mintGeneration,
  mintLifecycleUid,
  newIdentity,
  parseEpSubject,
  singleDocumentClosure,
  type EpCaller,
  type IssuedAuthorityRef,
  type IssuedEvidence,
  type ParsedEpRequest,
} from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { answerEndpoints, type RegistryAnswerOptions, type RegistryReads } from "../src/index.js";

const suite = createSuite();
const space = "regcov";
const endpoint = "svc.example";
const coveredInstance = mintLifecycleUid();
const siblingInstance = mintLifecycleUid();
const unprojEndpoint = "unproj.example";
const unprojI1 = mintLifecycleUid();
const unprojI2 = mintLifecycleUid();

const document = {
  urn: "ai.example.svc",
  revision: 1,
  attributes: [],
  events: [],
  commands: [
    { name: "read", class: "ephemeral", capability: "read", inputDigest: VOID_SCHEMA_DIGEST, outputDigest: VOID_SCHEMA_DIGEST, targeted: false },
    { name: "update", class: "ephemeral", capability: "update", inputDigest: VOID_SCHEMA_DIGEST, outputDigest: VOID_SCHEMA_DIGEST, targeted: true, modes: ["owner"] },
  ],
};
const { manifest, closureDigest } = singleDocumentClosure(document);
const unprojDocument = {
  urn: "ai.example.unproj",
  revision: 1,
  attributes: [],
  events: [],
  commands: [
    { name: "poke", class: "ephemeral", capability: "poke", inputDigest: VOID_SCHEMA_DIGEST, outputDigest: VOID_SCHEMA_DIGEST, targeted: false },
  ],
};
const unprojClosure = singleDocumentClosure(unprojDocument);
const artifacts = new Map<string, unknown>([
  [closureDigest.replace(/^sha256:/, ""), manifest],
  [manifest.root.replace(/^sha256:/, ""), document],
  [unprojClosure.closureDigest.replace(/^sha256:/, ""), unprojClosure.manifest],
  [unprojClosure.manifest.root.replace(/^sha256:/, ""), unprojDocument],
]);

const caller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
const exp = Math.floor(Date.now() / 1000) + 3600;
const generation = mintGeneration(exp);
const issued = { ...caller, generation } as EpCaller;
const ref: IssuedAuthorityRef = { space, ...caller, generation };

const excludedOwner = "u_other";
const denyTokens = epRequestSubject(space, {
  route: { mode: "inst", instanceId: coveredInstance },
  endpoint,
  command: "update",
  target: { mode: "owner", tOwner: excludedOwner },
  caller: issued,
  nonce: randomBytes(16).toString("base64url"),
}).split(".");
const denyPattern = [...denyTokens.slice(0, denyTokens.indexOf(excludedOwner) + 1), ">"].join(".");

const allow = [
  ...epRequestGrantRows(space, { endpoint, command: "read", instanceId: coveredInstance, instanceOnly: true }, issued),
  ...epRequestGrantRows(space, { endpoint, command: "update", instanceId: coveredInstance, instanceOnly: true, target: { mode: "owner", tOwner: caller.owner } }, issued),
];
const evidence: IssuedEvidence = {
  version: 1,
  ref,
  sources: [],
  permissions: importNativeSubjectPermissions({ pub: { allow, deny: [denyPattern] } }),
  expiresAt: exp,
};

const unprojCaller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
const unprojGeneration = mintGeneration(exp);
const unprojIssued = { ...unprojCaller, generation: unprojGeneration } as EpCaller;
const unprojRef: IssuedAuthorityRef = { space, ...unprojCaller, generation: unprojGeneration };
const unprojSampleTokens = epRequestSubject(space, {
  route: { mode: "inst", instanceId: unprojI1 },
  endpoint: unprojEndpoint,
  command: "poke",
  caller: unprojIssued,
  nonce: randomBytes(16).toString("base64url"),
}).split(".");
const unprojAllow = unprojSampleTokens
  .map((token, idx) => (token === unprojI1 || idx === unprojSampleTokens.length - 1 ? "*" : token))
  .join(".");
const unprojDenyI2Tokens = epRequestSubject(space, {
  route: { mode: "inst", instanceId: unprojI2 },
  endpoint: unprojEndpoint,
  command: "poke",
  caller: unprojIssued,
  nonce: randomBytes(16).toString("base64url"),
}).split(".");
const unprojDenyI2 = [...unprojDenyI2Tokens.slice(0, unprojDenyI2Tokens.indexOf(unprojI2) + 1), ">"].join(".");
const unprojDeny = [
  ...Array.from({ length: 64 }, () => epRequestSubject(space, {
    route: { mode: "inst", instanceId: mintLifecycleUid() },
    endpoint: unprojEndpoint,
    command: "poke",
    caller: unprojIssued,
    nonce: randomBytes(16).toString("base64url"),
  })),
  unprojDenyI2,
];
const unprojEvidence: IssuedEvidence = {
  version: 1,
  ref: unprojRef,
  sources: [],
  permissions: importNativeSubjectPermissions({ pub: { allow: [unprojAllow], deny: unprojDeny } }),
  expiresAt: exp,
};

const reads: RegistryReads = {
  observe: async (asked) => {
    if (asked.generation === generation) return evidence;
    if (asked.generation === unprojGeneration) return unprojEvidence;
    throw new Error("unknown generation");
  },
  instances: async () => [
    { endpoint, instanceId: coveredInstance },
    { endpoint, instanceId: siblingInstance },
    { endpoint: unprojEndpoint, instanceId: unprojI1 },
    { endpoint: unprojEndpoint, instanceId: unprojI2 },
  ],
  clusterDigests: async (ep, id) => {
    if (ep === endpoint && (id === coveredInstance || id === siblingInstance)) return [closureDigest];
    if (ep === unprojEndpoint && (id === unprojI1 || id === unprojI2)) return [unprojClosure.closureDigest];
    return undefined;
  },
  state: async () => "ready",
  artifact: async (hex) => artifacts.get(hex),
};

const authed: RegistryAnswerOptions = { space, mode: "authed", reads, log: () => {} };
const ctx = {
  subject: parseEpSubject(epRequestSubject(space, {
    route: { mode: "one" },
    endpoint: "registry",
    command: "endpoints",
    caller: issued,
    nonce: randomBytes(16).toString("base64url"),
  })) as ParsedEpRequest,
};

const page = await answerEndpoints(authed, ctx, {});
const row = page.rows.find((r) => r.endpoint === endpoint);

suite.check(
  "a covered instance appears in the endpoint row",
  row !== undefined && row.instances.some((i) => i.instanceId === coveredInstance),
  row?.instances,
);

const uncoveredInstances = (row?.instances ?? []).filter((i) => i.instanceId !== coveredInstance);
const uncoveredInstanceLiterals = [...new Set(
  (row?.commands ?? []).flatMap((c) => c.forms.flatMap((f) => (f.literals.instanceId ?? []).filter((id) => id !== coveredInstance))),
)];
console.log(`uncovered sibling instance ids: instances=${uncoveredInstances.length}, literals=${uncoveredInstanceLiterals.length}`);
suite.check(
  "an endpoint row lists only covered instances",
  row !== undefined && uncoveredInstances.length === 0 && uncoveredInstanceLiterals.length === 0,
  { uncoveredInstances: uncoveredInstances.length, uncoveredInstanceLiterals: uncoveredInstanceLiterals.length },
);

const update = row?.commands.find((c) => c.name === "update");
const uncoveredDenyLiterals = (update?.forms ?? []).flatMap((f) =>
  (f.literals.targetOwner ?? []).filter((owner) => !f.covered.some((c) => c.targetOwner === owner)),
);
console.log(`uncovered deny-pattern literals: count=${uncoveredDenyLiterals.length}`);
suite.check(
  "projected literals include only covered tokens",
  update !== undefined && update.forms.length > 0 && uncoveredDenyLiterals.length === 0,
  { uncoveredDenyLiterals: uncoveredDenyLiterals.length },
);

const unprojCtx = {
  subject: parseEpSubject(epRequestSubject(space, {
    route: { mode: "one" },
    endpoint: "registry",
    command: "endpoints",
    caller: unprojIssued,
    nonce: randomBytes(16).toString("base64url"),
  })) as ParsedEpRequest,
};
const unprojPage = await answerEndpoints(authed, unprojCtx, {});
const unprojRow = unprojPage.rows.find((r) => r.endpoint === unprojEndpoint);
const unprojReplyBytes = JSON.stringify(unprojPage);
const deniedInstancePresent = unprojReplyBytes.includes(unprojI2);
console.log(`unprojected denied instance present: ${deniedInstancePresent}`);
suite.check(
  "past the limit, with a class-wide allow and a deny on i2, i2 appears nowhere in the reply bytes",
  unprojRow !== undefined
    && unprojRow.unprojected?.includes("poke") === true
    && unprojRow.instances.some((i) => i.instanceId === unprojI1)
    && !deniedInstancePresent,
  { unprojected: unprojRow?.unprojected, instances: unprojRow?.instances.length, deniedInstancePresent },
);

suite.finish();
