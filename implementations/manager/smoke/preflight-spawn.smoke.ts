/** Fixture-only smoke for Manager check-only spawn preflight, rev-65 wire barriers, strict-subset parity and privacy (no broker). */
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  authorizeGuestServeGrant,
  compileContract,
  contractDigest,
  createSpaceAuth,
  DEV_OWNER,
  epCall,
  EpEnvelopeError,
  epRequestSubject,
  mintLifecycleUid,
  parseEpSubject,
  parseServiceAuthorityResult,
  serveEndpoint,
  serviceEndpointActor,
  singleDocumentClosure,
  SPAWN_INPUT_SCHEMA,
  SPAWN_OUTPUT_SCHEMA,
  undeclaredArg,
  type ClusterDocument,
  type EndpointReply,
  type EpServeContext,
  type GuestServeAuthenticity,
  type ServiceAuthorityRequest,
  type ServiceAuthorityResult,
  type ServiceIssuerKey,
  type ServiceRegistration,
  type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import * as mgr from "../src/index.js";
import * as mgrPreflight from "../src/preflight-spawn.js";

const suite = createSuite();

// Build exact revision-65 (without checkOnly) and revision-66 (with checkOnly) compiled schemas
// so all three old-Manager barriers execute against real core `epCall` and `serveEndpoint`.
const rev65Properties = Object.fromEntries(
  Object.entries(SPAWN_INPUT_SCHEMA.properties).filter(([k]) => k !== "checkOnly"),
);
const rev65SpawnInput = {
  ...SPAWN_INPUT_SCHEMA,
  properties: rev65Properties,
};
const rev66SpawnInput = {
  ...SPAWN_INPUT_SCHEMA,
  properties: { ...rev65Properties, checkOnly: { type: "boolean" } },
};
const rev65CompiledInput = compileContract({ root: rev65SpawnInput });
const rev66CompiledInput = compileContract({ root: rev66SpawnInput });
const rev65CompiledOutput = compileContract({ root: SPAWN_OUTPUT_SCHEMA });

const barrierSpace = "pfb";
const rev65InstanceId = mintLifecycleUid();
const caller = { owner: DEV_OWNER, actor: "lead", uid: mintLifecycleUid() };

// Barrier 1 (real client epCall / buildRequest): rev-65 closed schema refuses checkOnly before publish.
let clientPublished = 0;
let barrier1Ok = false;
let barrier1Diag: unknown;
const clientFakeNc = {
  publish: () => { clientPublished++; },
  subscribe: () => { clientPublished++; throw new Error("must not subscribe"); },
} as unknown as Parameters<typeof epCall>[0];
try {
  await epCall(
    clientFakeNc,
    barrierSpace,
    { mode: "inst", instanceId: rev65InstanceId, epoch: 1 },
    {
      endpoint: "manager",
      command: "spawn",
      caller,
      contract: { input: rev65CompiledInput, output: rev65CompiledOutput },
      args: { name: "worker", checkOnly: true },
    },
    { deadlineMs: 5000 },
  );
  barrier1Diag = "epCall did not throw";
} catch (err) {
  barrier1Ok = err instanceof EpEnvelopeError
    && err.code === "bad-request"
    && err.outcome === "not-executed"
    && undeclaredArg(err) === "checkOnly"
    && clientPublished === 0;
  barrier1Diag = { code: err instanceof EpEnvelopeError ? err.code : String(err), outcome: err instanceof EpEnvelopeError ? err.outcome : undefined, undeclared: undeclaredArg(err), clientPublished };
}
suite.check(
  "rev-65 barrier 1 (real epCall/buildRequest): refuses checkOnly closed (not-executed) with zero publish and zero launches",
  barrier1Ok,
  barrier1Diag,
);

// Build a real in-memory rev-65 serveEndpoint responder via authorizeGuestServeGrant (no broker).
const rev65Endpoint = "ai.cotal.manager";
const rev65Cluster = {
  urn: rev65Endpoint,
  revision: 65,
  attributes: [],
  events: [],
  commands: [{
    name: "spawn",
    class: "ephemeral",
    targeted: false,
    capability: "manager.spawn",
    inputDigest: rev65CompiledInput.closureDigest,
    outputDigest: rev65CompiledOutput.closureDigest,
  }],
};
const rev65Closure = singleDocumentClosure(rev65Cluster);
const rev65Registration: ServiceRegistration = {
  clusterDigests: [rev65Closure.closureDigest],
  contractArtifacts: [rev65Closure.manifest, rev65Cluster],
};
const account = (await createSpaceAuth(barrierSpace)).account.pub;
const owner = `u_${"a".repeat(26)}`;
const witness: ServiceRegistrationWitness = {
  accountPublicKey: account,
  space: barrierSpace,
  endpoint: rev65Endpoint,
  instanceId: rev65InstanceId,
  principal: {
    owner,
    actor: serviceEndpointActor({ accountPublicKey: account, space: barrierSpace, owner, endpoint: rev65Endpoint, instanceId: rev65InstanceId }),
    lifecycleUid: "l".repeat(26),
  },
  rootCredentialId: "r".repeat(26),
  approvalDigest: contractDigest({ approval: 1 }),
  processEpoch: 1,
  registrationRevision: 1,
  nameAuthorityRevision: 1,
  registrationRequestId: "1".repeat(32),
  registrationProof: contractDigest({ proof: 1 }),
};
const keyPair = generateKeyPairSync("ed25519");
const publishedKey: ServiceIssuerKey = { ...(keyPair.publicKey.export({ format: "jwk" }) as { kty: "OKP"; crv: "Ed25519"; x: string }), kid: "kid-rev65" };
const nowSec = Math.floor(Date.now() / 1000);
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const signBearer = (key: KeyObject) => {
  const header = { alg: "EdDSA", kid: "kid-rev65" };
  const payload = {
    iss: "https://auth.example/exchange",
    aud: barrierSpace,
    sub: owner,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + 60,
    scope: [],
    ver: 1,
    act: {
      owner,
      actor: witness.principal.actor,
      scope: [],
      lifecycleUid: witness.principal.lifecycleUid,
      credentialId: witness.rootCredentialId,
      view: "service-endpoint",
      service: { duty: "serve", witness },
    },
  };
  const signing = `${b64(header)}.${b64(payload)}`;
  return `${signing}.${sign(null, Buffer.from(signing), key).toString("base64url")}`;
};
const authReq: ServiceAuthorityRequest = {
  v: 1,
  kind: "service-endpoint-authority",
  requestId: "2".repeat(32),
  space: barrierSpace,
  accountPublicKey: account,
  endpoint: rev65Endpoint,
  instanceId: rev65InstanceId,
  operation: "activate",
  witness,
};
const rawCred = {
  v: 1,
  kind: "service-endpoint-authority",
  requestId: authReq.requestId,
  space: barrierSpace,
  accountPublicKey: account,
  endpoint: rev65Endpoint,
  instanceId: rev65InstanceId,
  operation: "activate",
  state: "credential",
  witness,
  duty: "serve",
  snapshot: {
    spec: { value: { endpoint: rev65Endpoint, owner, clusterDigests: rev65Registration.clusterDigests, protocol: { v: 1 } }, revision: witness.registrationRevision },
    name: { authorized: true, revision: witness.nameAuthorityRevision },
    processEpoch: witness.processEpoch,
    contractArtifacts: rev65Registration.contractArtifacts,
  },
  accessBearer: signBearer(keyPair.privateKey),
  accessExpiresAt: nowSec + 60,
  renewalProof: "renewal",
  renewalExpiresAt: nowSec + 86_400,
};
const parsedCred = parseServiceAuthorityResult(rawCred, authReq) as Extract<ServiceAuthorityResult, { state: "credential" }>;
const authenticity: GuestServeAuthenticity = { issuer: "https://auth.example/exchange", keys: [publishedKey] };
const rev65Grant = await authorizeGuestServeGrant({
  accountPublicKey: account,
  result: parsedCred,
  registration: rev65Registration,
  authenticity,
});

type FakeSubCb = (err: unknown, msg: { subject: string; data: Uint8Array; headers: undefined }) => void;
const subs: Array<{ pattern: string; cb: FakeSubCb }> = [];
const replies: Array<{ subject: string; reply: EndpointReply }> = [];
const enc = new TextEncoder();
const dec = new TextDecoder();
const serveFakeNc = {
  info: { max_payload: 1024 * 1024 },
  subscribe: (pattern: string, opts: { callback: FakeSubCb }) => {
    subs.push({ pattern, cb: opts.callback });
    return { unsubscribe: () => {}, drain: async () => {} };
  },
  publish: (subject: string, data: Uint8Array) => {
    replies.push({ subject, reply: JSON.parse(dec.decode(data)) as EndpointReply });
  },
  flush: async () => {},
  closed: () => Promise.resolve(),
} as unknown as Parameters<typeof serveEndpoint>[0];

let serveHandlerCalls = 0;
const serveHandle = serveEndpoint(
  serveFakeNc,
  barrierSpace,
  rev65Grant,
  [{
    command: "spawn",
    contract: { input: rev65CompiledInput, output: rev65CompiledOutput },
    handler: () => { serveHandlerCalls++; return {}; },
  }],
  { public: true },
);

const instSub = subs.find((s) => s.pattern.includes(".ep.inst.") && s.pattern.endsWith(`.${rev65InstanceId}.spawn.>`));
const deliverToRev65 = async (inputDigest: string, outputDigest: string, nonceChar: string): Promise<EndpointReply | undefined> => {
  const before = replies.length;
  const nonce = nonceChar.repeat(32);
  const subject = epRequestSubject(barrierSpace, {
    route: { mode: "inst", instanceId: rev65InstanceId },
    endpoint: rev65Endpoint,
    command: "spawn",
    caller,
    nonce,
  });
  const env = {
    v: 1,
    id: nonce,
    op: { endpoint: rev65Endpoint, command: "spawn", inputDigest, outputDigest },
    class: "ephemeral",
    replyExpected: true,
    args: { name: "worker", checkOnly: true },
    from: { id: `${caller.owner}.${caller.actor}`, name: caller.actor },
    deadlineMs: 5000,
  };
  instSub?.cb(null, { subject, data: enc.encode(JSON.stringify(env)), headers: undefined });
  for (let i = 0; i < 20 && replies.length === before; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return replies[before]?.reply;
};

// Barrier 2 (real serveEndpoint bindContract digest fence): rev-66 digest on rev-65 responder -> contract-mismatch, not-executed, 0 launches.
const barrier2Reply = await deliverToRev65(rev66CompiledInput.closureDigest, rev65CompiledOutput.closureDigest, "a");
suite.check(
  "rev-65 barrier 2 (real serveEndpoint bindContract): refuses mismatched rev-66 digest with contract-mismatch (not-executed) and zero launches",
  barrier2Reply !== undefined
    && barrier2Reply.ok === false
    && barrier2Reply.error.code === "contract-mismatch"
    && barrier2Reply.error.outcome === "not-executed"
    && serveHandlerCalls === 0,
  { barrier2Reply, serveHandlerCalls },
);

// Barrier 3 (real serveEndpoint assertArgsValid closed-schema fence): rev-65 digest + unknown checkOnly -> bad-request, not-executed, 0 launches.
const barrier3Reply = await deliverToRev65(rev65CompiledInput.closureDigest, rev65CompiledOutput.closureDigest, "b");
suite.check(
  "rev-65 barrier 3 (real serveEndpoint assertArgsValid): refuses unknown checkOnly under rev-65 digest with bad-request (not-executed) and zero launches",
  barrier3Reply !== undefined
    && barrier3Reply.ok === false
    && barrier3Reply.error.code === "bad-request"
    && barrier3Reply.error.outcome === "not-executed"
    && serveHandlerCalls === 0,
  { barrier3Reply, serveHandlerCalls },
);
await serveHandle.stop();

// Cell 1d (caller guard): caller reads Manager revision before sending checkOnly and answers unknown without sending spawn to rev 65.
type CheckOnlyCallerGuard = (input: {
  observedAt: number;
  generation: { caller: string; source: "live-ledger" | "recorded-ceiling" | "no-permission-system" };
  managerInstanceId: string;
  clusterDocument: Pick<ClusterDocument, "revision" | "commands">;
  spawnInputSchema?: { properties?: Record<string, unknown> };
  sendSpawn: () => unknown;
}) => {
  verdict: "yes" | "no" | "unknown";
  permission: "allowed" | "denied" | "unknown";
  availability: "accepting" | "not-accepting" | "stale" | "unknown";
  compatibility: "compatible" | "incompatible" | "unknown";
  reason: string;
  nextStep: string;
};

const surface = mgrPreflight as Record<string, unknown>;
const guardOldManager = surface.preflightSpawnCheckOnlyGuard as CheckOnlyCallerGuard | undefined;
let oldManagerGuardOk = false;
let oldManagerGuardDiag: unknown = "preflightSpawnCheckOnlyGuard not exported";
if (typeof guardOldManager === "function") {
  let sent = 0;
  const rev65Doc: Pick<ClusterDocument, "revision" | "commands"> = {
    revision: 65,
    commands: mgr.managerClusterArtifacts().document.commands,
  };
  const ans = guardOldManager({
    observedAt: 1797200000000,
    generation: { caller: "g1", source: "live-ledger" },
    managerInstanceId: rev65InstanceId,
    clusterDocument: rev65Doc,
    spawnInputSchema: rev65SpawnInput,
    sendSpawn: () => { sent++; return {}; },
  });
  oldManagerGuardOk = sent === 0
    && ans.verdict === "unknown"
    && ans.availability === "unknown"
    && ans.compatibility === "unknown";
  oldManagerGuardDiag = { sent, ans };
}
suite.check(
  "caller guard checks Manager revision before checkOnly and answers unknown without sending spawn to rev 65",
  oldManagerGuardOk,
  oldManagerGuardDiag,
);

// Cell 2: Choice B contract shape — no added command row, checkOnly on closed spawn input, revision 66.
const cluster = mgr.managerClusterArtifacts().document;
const names = cluster.commands.map((c) => c.name);
const spawnContractInput = compileContract({ root: SPAWN_INPUT_SCHEMA });
const spawnContractOutput = compileContract({ root: SPAWN_OUTPUT_SCHEMA });
const samplePreflightOutput = {
  v: 1,
  advisory: true,
  observedAt: 1797200000000,
  generation: { caller: "g1", source: "live-ledger" },
  action: "manager.spawn",
  target: { endpoint: "manager", instanceId: "m_01", command: "spawn" },
  verdict: "yes",
  permission: "allowed",
  availability: "accepting",
  compatibility: "compatible",
  scope: "instance=m_01",
  reason: "accepting",
  nextStep: "",
};
suite.check(
  "Choice B keeps 48 commands without preflight-spawn, advances to revision 66, and adds checkOnly to closed spawn schema",
  !names.includes("preflight-spawn")
    && names.includes("spawn")
    && cluster.revision === 66
    && spawnContractInput.validate({ name: "worker", checkOnly: true }) === true
    && spawnContractInput.validate({ name: "worker", checkOnly: true, undeclared: 1 }) === false
    && spawnContractOutput.validate(samplePreflightOutput) === true,
  { revision: cluster.revision, hasPreflightSpawn: names.includes("preflight-spawn"), inputOk: spawnContractInput.validate({ name: "worker", checkOnly: true }), outputOk: spawnContractOutput.validate(samplePreflightOutput) },
);

type EvalPreflightSpawn = (input: {
  observedAt: number;
  generation: { caller: string; source: "live-ledger" | "recorded-ceiling" | "no-permission-system" };
  managerInstanceId: string;
  callerOwner: string;
  callerHasSpawn?: boolean;
  managerVisible?: boolean;
  execution: "runtime" | "none";
  maintenance: "active" | "draining" | "preserving" | "preserved";
  resumeRequired: boolean;
  stopping: boolean;
  serviceAdmissionHeld?: boolean;
  maxAgents: number;
  usedSlots: number;
  ownerSeats: number;
  ownerSeatCap: number;
  sharedManager: boolean;
  persona: { name: string; visibility: "shared" | "own" | "foreign-private" | "missing"; role?: string; roleAllowed?: boolean; connectorReady: boolean; runtimeReady: boolean; modelAllowed: boolean; cwdOk: boolean };
  counters: {
    lifecycles: number;
    goals: number;
    reservations: number;
    processes: number;
    journalEntries?: number;
    ledgerWrites?: number;
    auditRows?: number;
    presenceWrites?: number;
    capacityChanges: number;
    modelTurns: number;
  };
}) => {
  verdict: "yes" | "no" | "unknown";
  permission: "allowed" | "denied" | "unknown";
  availability: "accepting" | "not-accepting" | "stale" | "unknown";
  compatibility: "compatible" | "incompatible" | "unknown";
  reason: string;
  nextStep: string;
  ownerSeats?: { used: number; cap: number };
};

const evalPreflight = surface.evaluatePreflightSpawn as EvalPreflightSpawn | undefined;

// Cell 3: Check-only never launches, writes nothing, reserves no occupancy, and hides foreign load on a shared Manager.
let foreignLoadHidden = false;
let foreignLoadDiag: unknown = "evaluatePreflightSpawn not exported";
if (typeof evalPreflight === "function") {
  const counters = { lifecycles: 0, goals: 0, reservations: 0, processes: 0, capacityChanges: 0, modelTurns: 0 };
  const sharedBase = {
    observedAt: 1797200000000,
    generation: { caller: "g1", source: "live-ledger" as const },
    managerInstanceId: "m_shared1",
    callerOwner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    execution: "runtime" as const,
    maintenance: "active" as const,
    resumeRequired: false,
    stopping: false,
    ownerSeats: 1,
    ownerSeatCap: 4,
    sharedManager: true,
    persona: { name: "worker", visibility: "shared" as const, connectorReady: true, runtimeReady: true, modelAllowed: true, cwdOk: true },
    counters,
  };
  const resHigh = evalPreflight({ ...sharedBase, maxAgents: 74, usedSlots: 74 });
  const resLow = evalPreflight({ ...sharedBase, maxAgents: 10, usedSlots: 10 });
  const body = JSON.stringify(Object.fromEntries(Object.entries(resHigh).filter(([k]) => k !== "observedAt")));
  foreignLoadHidden = resHigh.availability === "not-accepting"
    && resHigh.verdict === "no"
    && resHigh.ownerSeats === undefined
    && JSON.stringify(resHigh) === JSON.stringify(resLow)
    && !body.includes("maxAgents")
    && !body.includes("usedSlots")
    && !body.includes("slotLimit")
    && !body.includes("73")
    && !body.includes("74")
    && counters.lifecycles === 0 && counters.goals === 0 && counters.reservations === 0
    && counters.processes === 0 && counters.capacityChanges === 0 && counters.modelTurns === 0;
  foreignLoadDiag = { resHigh, resLow, counters };
}
suite.check(
  "check-only never launches, writes nothing, reserves no occupancy, and hides foreign load on a shared Manager",
  foreignLoadHidden,
  foreignLoadDiag,
);

// Cell 4: Strict-subset refusal parity word-for-word against real spawn refusal sentences,
// with foreign counts, config paths, hostnames and owner tokens absent.
let strictSubsetOk = false;
let strictSubsetDiag: unknown = "evaluatePreflightSpawn not exported";
if (typeof evalPreflight === "function") {
  const counters = { lifecycles: 0, goals: 0, reservations: 0, processes: 0, capacityChanges: 0, modelTurns: 0 };
  const base = {
    observedAt: 1797200000000,
    generation: { caller: "g1", source: "live-ledger" as const },
    managerInstanceId: "m_01",
    callerOwner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    execution: "runtime" as const,
    maintenance: "active" as const,
    resumeRequired: false,
    stopping: false,
    maxAgents: 8,
    usedSlots: 1,
    ownerSeats: 1,
    ownerSeatCap: 4,
    sharedManager: false,
    persona: { name: "worker", visibility: "shared" as const, connectorReady: true, runtimeReady: true, modelAllowed: true, cwdOk: true },
    counters,
  };
  const execNone = evalPreflight({ ...base, execution: "none" });
  const stopping = evalPreflight({ ...base, stopping: true });
  const held = evalPreflight({ ...base, serviceAdmissionHeld: true });
  const resumeReq = evalPreflight({ ...base, resumeRequired: true });
  const draining = evalPreflight({ ...base, maintenance: "draining" });
  const atCap = evalPreflight({ ...base, usedSlots: 8, maxAgents: 8, sharedManager: true });
  const seatCap = evalPreflight({ ...base, ownerSeats: 4, ownerSeatCap: 4 });
  const badCwd = evalPreflight({ ...base, persona: { ...base.persona, cwdOk: false } });
  const roleOverreach = evalPreflight({ ...base, persona: { ...base.persona, role: "reader", roleAllowed: false } });

  strictSubsetOk = execNone.verdict === "no"
    && execNone.reason === "execution: none forbids seat launch, workflow hosting, model inspection and caller-driven writes on this control instance; select the participant Manager with an instance-pinned manager-caller view"
    && stopping.verdict === "no"
    && stopping.reason === "manager is stopping; new lifecycle/control work is fenced"
    && held.verdict === "no"
    && held.reason === "background service controls are in progress; new lifecycle work is fenced"
    && resumeReq.verdict === "no"
    && resumeReq.reason === "manager is waiting for resume; ordinary lifecycle/control work is fenced"
    && draining.verdict === "no"
    && draining.reason === "manager is in draining mode; new lifecycle/control work is fenced"
    && atCap.verdict === "no"
    && atCap.reason === "at capacity"
    && !atCap.reason.includes("8")
    && seatCap.verdict === "no"
    && seatCap.reason.includes("admits per owner")
    && !seatCap.reason.includes("u_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    && badCwd.verdict === "no"
    && badCwd.reason === "spawn: cwd does not resolve on this host; the seat was not launched"
    && roleOverreach.verdict === "no"
    && roleOverreach.permission === "denied"
    && roleOverreach.reason === 'role "reader" beyond scope'
    && !roleOverreach.reason.includes("u_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    && counters.lifecycles === 0 && counters.goals === 0 && counters.reservations === 0
    && counters.processes === 0 && counters.capacityChanges === 0 && counters.modelTurns === 0;
  strictSubsetDiag = {
    execNone: execNone.reason,
    stopping: stopping.reason,
    held: held.reason,
    resumeReq: resumeReq.reason,
    draining: draining.reason,
    atCap: atCap.reason,
    seatCap: seatCap.reason,
    badCwd: badCwd.reason,
    roleOverreach: roleOverreach.reason,
  };
}
suite.check(
  "check-only refusal wording is a strict subset of real spawn refusals without foreign counts, paths, hostnames or owner tokens",
  strictSubsetOk,
  strictSubsetDiag,
);

// Cell 5: Hidden or private Manager and foreign private persona answer identically to an absent one.
let opacityOk = false;
let opacityDiag: unknown = "evaluatePreflightSpawn not exported";
if (typeof evalPreflight === "function") {
  const counters = { lifecycles: 0, goals: 0, reservations: 0, processes: 0, capacityChanges: 0, modelTurns: 0 };
  const base = {
    observedAt: 1797200000000,
    generation: { caller: "g1", source: "live-ledger" as const },
    managerInstanceId: "m_shared1",
    callerOwner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    execution: "runtime" as const,
    maintenance: "active" as const,
    resumeRequired: false,
    stopping: false,
    maxAgents: 8,
    usedSlots: 1,
    ownerSeats: 1,
    ownerSeatCap: 4,
    sharedManager: true,
    counters,
  };
  const privPersona = evalPreflight({ ...base, persona: { name: "secret", visibility: "foreign-private", connectorReady: true, runtimeReady: true, modelAllowed: true, cwdOk: true } });
  const missPersona = evalPreflight({ ...base, persona: { name: "secret", visibility: "missing", connectorReady: true, runtimeReady: true, modelAllowed: true, cwdOk: true } });
  const hiddenMgr = evalPreflight({ ...base, managerVisible: false, persona: { name: "worker", visibility: "shared", connectorReady: true, runtimeReady: true, modelAllowed: true, cwdOk: true } });
  const absentMgr = evalPreflight({ ...base, managerVisible: false, persona: { name: "missing", visibility: "missing", connectorReady: true, runtimeReady: true, modelAllowed: true, cwdOk: true } });
  opacityOk = privPersona.verdict === "no" && privPersona.reason === "target not visible"
    && JSON.stringify(privPersona) === JSON.stringify(missPersona)
    && hiddenMgr.verdict === "no" && hiddenMgr.reason === "target not visible"
    && JSON.stringify(hiddenMgr) === JSON.stringify(absentMgr);
  opacityDiag = { privPersona, missPersona, hiddenMgr, absentMgr };
}
suite.check(
  "hidden or private Manager and foreign private persona answer identically to an absent one",
  opacityOk,
  opacityDiag,
);

// Cell 6: Credential without spawn gets the same refusal as real spawn.
let noSpawnRefusalOk = false;
let noSpawnRefusalDiag: unknown = "evaluatePreflightSpawn not exported";
if (typeof evalPreflight === "function") {
  const counters = { lifecycles: 0, goals: 0, reservations: 0, processes: 0, capacityChanges: 0, modelTurns: 0 };
  const res = evalPreflight({
    observedAt: 1797200000000,
    generation: { caller: "g1", source: "live-ledger" as const },
    managerInstanceId: "m_01",
    callerOwner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    callerHasSpawn: false,
    execution: "runtime" as const,
    maintenance: "active" as const,
    resumeRequired: false,
    stopping: false,
    maxAgents: 8,
    usedSlots: 1,
    ownerSeats: 1,
    ownerSeatCap: 4,
    sharedManager: false,
    persona: { name: "worker", visibility: "shared" as const, connectorReady: true, runtimeReady: true, modelAllowed: true, cwdOk: true },
    counters,
  });
  noSpawnRefusalOk = res.verdict === "no"
    && res.permission === "denied"
    && res.reason === "missing spawn capability"
    && counters.lifecycles === 0 && counters.goals === 0 && counters.reservations === 0 && counters.processes === 0;
  noSpawnRefusalDiag = { res, counters };
}
suite.check(
  "credential without spawn gets the same refusal as a real spawn",
  noSpawnRefusalOk,
  noSpawnRefusalDiag,
);

// Cell 7: A real spawn after a prior check-only yes is authorized on its own, never by the prior check.
let independentAuthOk = false;
let independentAuthDiag: unknown = "evaluatePreflightSpawn not exported";
if (typeof evalPreflight === "function") {
  const counters = { lifecycles: 0, goals: 0, reservations: 0, processes: 0, capacityChanges: 0, modelTurns: 0 };
  const base = {
    observedAt: 1797200000000,
    generation: { caller: "g1", source: "live-ledger" as const },
    managerInstanceId: "m_01",
    callerOwner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    execution: "runtime" as const,
    maintenance: "active" as const,
    resumeRequired: false,
    stopping: false,
    maxAgents: 8,
    usedSlots: 1,
    ownerSeats: 1,
    ownerSeatCap: 4,
    sharedManager: false,
    persona: { name: "worker", visibility: "shared" as const, connectorReady: true, runtimeReady: true, modelAllowed: true, cwdOk: true },
    counters,
  };
  const priorYes = evalPreflight({ ...base, callerHasSpawn: true });
  const afterRevoke = evalPreflight({ ...base, callerHasSpawn: false });
  const afterDrain = evalPreflight({ ...base, callerHasSpawn: true, maintenance: "draining" });
  independentAuthOk = priorYes.verdict === "yes"
    && afterRevoke.verdict === "no" && afterRevoke.permission === "denied"
    && afterDrain.verdict === "no" && afterDrain.availability === "not-accepting"
    && counters.lifecycles === 0 && counters.goals === 0 && counters.reservations === 0 && counters.processes === 0;
  independentAuthDiag = { priorYes, afterRevoke, afterDrain, counters };
}
suite.check(
  "a later real spawn is authorized on its own, never by a prior check-only yes",
  independentAuthOk,
  independentAuthDiag,
);

// Cell 8 (reviewer edit 1): check-only writes zero durable state (goals, journal, ledger, audit rows, presence).
let noDurableWriteOk = false;
let noDurableWriteDiag: unknown = "evaluatePreflightSpawn not exported";
if (typeof evalPreflight === "function") {
  const before = { lifecycles: 0, goals: 0, reservations: 0, processes: 0, journalEntries: 0, ledgerWrites: 0, auditRows: 0, presenceWrites: 0, capacityChanges: 0, modelTurns: 0 };
  const durable = { ...before };
  const base = {
    observedAt: 1797200000000,
    generation: { caller: "g1", source: "live-ledger" as const },
    managerInstanceId: "m_01",
    callerOwner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    execution: "runtime" as const,
    maintenance: "active" as const,
    resumeRequired: false,
    stopping: false,
    maxAgents: 8,
    usedSlots: 1,
    ownerSeats: 1,
    ownerSeatCap: 4,
    sharedManager: false,
    persona: { name: "worker", visibility: "shared" as const, connectorReady: true, runtimeReady: true, modelAllowed: true, cwdOk: true },
    counters: durable,
  };
  const aYes = evalPreflight(base);
  const aNo = evalPreflight({ ...base, maintenance: "draining" });
  const aHidden = evalPreflight({ ...base, managerVisible: false });
  noDurableWriteOk = aYes.verdict === "yes"
    && aNo.verdict === "no"
    && aHidden.reason === "target not visible"
    && JSON.stringify(durable) === JSON.stringify(before);
  noDurableWriteDiag = { before, after: durable, verdicts: [aYes.verdict, aNo.verdict, aHidden.verdict] };
}
suite.check(
  "check-only writes zero durable state across goals, journal entries, ledger records, audit rows and presence",
  noDurableWriteOk,
  noDurableWriteDiag,
);

// Cell 9 (live CommandDispatch zero-side-effect proof on real Manager/NamesCapacity, predicted RED at cfd9e2dc1b):
// Counts protected managerStatusData (the path into connectorInventory.refreshConnectors -> servePlane.syncClassSpawn),
// wraps public namesCapacity.coolingCount (the prune on cooling), and counts beginLifecycle with zero any/never casts.
class ProbeManager extends mgr.Manager {
  statusDataCalls = 0;
  coolingPruneCalls = 0;
  beginLifecycleCalls = 0;

  constructor(workspaceRoot: string) {
    super({ space: barrierSpace, workspaceRoot, servers: "nats://127.0.0.1:4222", runtime: "pty" });
    const origCoolingCount = this.namesCapacity.coolingCount.bind(this.namesCapacity);
    this.namesCapacity.coolingCount = () => {
      this.coolingPruneCalls++;
      return origCoolingCount();
    };
  }

  protected override managerStatusData(...args: Parameters<mgr.Manager["managerStatusData"]>) {
    this.statusDataCalls++;
    return super.managerStatusData(...args);
  }

  protected override beginLifecycle(resumeOperation?: boolean) {
    this.beginLifecycleCalls++;
    return super.beginLifecycle(resumeOperation);
  }

  async runCheckOnlySpawn(ctx: EpServeContext) {
    const spawnDef = this.managerServiceDefs().find((d) => d.command === "spawn");
    if (!spawnDef) throw new Error("spawn command def missing");
    return await spawnDef.handler(ctx);
  }

  pendingCounts() {
    return this.pendingWork();
  }
}

const probeDir = mkdtempSync(join(tmpdir(), "cotal-pf-mgr-probe-"));
let liveCheckOnlyClean = false;
let liveCheckOnlyDiag: unknown;
try {
  const probe = new ProbeManager(probeDir);
  const probeSubject = epRequestSubject(barrierSpace, {
    route: { mode: "inst", instanceId: rev65InstanceId },
    endpoint: "manager",
    command: "spawn",
    caller,
    nonce: "d".repeat(32),
  });
  const parsedProbe = parseEpSubject(probeSubject);
  if (!parsedProbe || parsedProbe.plane !== "request") throw new Error("expected request subject");
  const probeCtx: EpServeContext = {
    identity: { endpoint: "manager", instanceId: rev65InstanceId, epoch: 1 },
    subject: parsedProbe,
    requestSubject: probeSubject,
    request: {
      v: 1,
      id: "d".repeat(32),
      op: { endpoint: "manager", command: "spawn" },
      class: "ephemeral",
      replyExpected: true,
      args: { name: "worker", checkOnly: true },
      from: { id: `${caller.owner}.${caller.actor}`, name: caller.actor },
      deadlineMs: 5000,
    },
    receivedAtMonotonicMs: 0,
    replyFits: () => true,
  };
  const reply = await probe.runCheckOnlySpawn(probeCtx) as { advisory?: unknown; verdict?: unknown };
  const pending = probe.pendingCounts();
  liveCheckOnlyClean = reply.advisory === true
    && reply.verdict === "no"
    && probe.statusDataCalls === 0
    && probe.coolingPruneCalls === 0
    && probe.beginLifecycleCalls === 0
    && pending.lifecycleInFlight === 0
    && pending.reservedLaunches === 0;
  liveCheckOnlyDiag = {
    statusDataCalls: probe.statusDataCalls,
    coolingPruneCalls: probe.coolingPruneCalls,
    beginLifecycleCalls: probe.beginLifecycleCalls,
    pending,
    reply,
  };
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}
suite.check(
  "real CommandDispatch check-only spawn calls managerStatusData/refreshConnectors 0 times, coolingCount 0 times, and beginLifecycle 0 times",
  liveCheckOnlyClean,
  liveCheckOnlyDiag,
);

console.log(`PASS preflight-spawn: cells=${suite.passed() + suite.failed()} passed=${suite.passed()} failed=${suite.failed()}`);
suite.finish();
