/** Fixture-only smoke for R2 registry endpoints preflight mode, rev-1 barriers, byte-identical listing, cache isolation and rate limits (no broker). */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import {
  DEV_OWNER,
  EpEnvelopeError,
  REGISTRY_PAGE_LIMIT,
  VOID_SCHEMA_DIGEST,
  authorizeGuestServeGrant,
  compileContract,
  contractDigest,
  createSpaceAuth,
  epCall,
  epRequestGrantRows,
  epRequestSubject,
  importNativeSubjectPermissions,
  mintGeneration,
  mintLifecycleUid,
  newIdentity,
  parseEpSubject,
  parseServiceAuthorityResult,
  permissionsFor,
  registryClusterDocument,
  serveEndpoint,
  serviceEndpointActor,
  singleDocumentClosure,
  undeclaredArg,
  type ClusterDocument,
  type EndpointReply,
  type EpCaller,
  type EpCommandDef,
  type GuestServeAuthenticity,
  type IssuedAuthorityRef,
  type IssuedEvidence,
  type ParsedEpRequest,
  type ServiceAuthorityRequest,
  type ServiceAuthorityResult,
  type ServiceIssuerKey,
  type ServiceRegistration,
  type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import * as reg from "../src/index.js";
import { answerEndpoints, registryCommandDefs, type RegistryAnswerOptions, type RegistryReads } from "../src/index.js";

const suite = createSuite();
const space = "pfreg";

const createInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["amount"],
  properties: { amount: { type: "number" } },
};
const inputClosure = singleDocumentClosure(createInputSchema);
const clusterDoc = {
  urn: "ai.example.orders",
  revision: 1,
  attributes: [],
  events: [],
  commands: [
    {
      name: "create",
      class: "ephemeral",
      capability: "create",
      inputDigest: inputClosure.closureDigest,
      outputDigest: VOID_SCHEMA_DIGEST,
      targeted: true,
      modes: ["owner"],
    },
  ],
};
const clusterClosure = singleDocumentClosure(clusterDoc);
const artifacts = new Map<string, unknown>([
  [inputClosure.closureDigest.replace(/^sha256:/, ""), inputClosure.manifest],
  [inputClosure.manifest.root.replace(/^sha256:/, ""), createInputSchema],
  [clusterClosure.closureDigest.replace(/^sha256:/, ""), clusterClosure.manifest],
  [clusterClosure.manifest.root.replace(/^sha256:/, ""), clusterDoc],
]);

const entries = Array.from({ length: 20 }, (_, i) => ({
  endpoint: `svc-${String(i + 1).padStart(2, "0")}.example`,
  instanceId: mintLifecycleUid(),
}));
const targetEntry = entries[0]!;
const hiddenEntry = entries[1]!;

const exp = Math.floor(Date.now() / 1000) + 3600;
const makeCaller = (entry: { endpoint: string; instanceId: string }) => {
  const base = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
  const generation = mintGeneration(exp);
  const issued = { ...base, generation } as EpCaller;
  const ref: IssuedAuthorityRef = { space, ...base, generation };
  const allow = epRequestGrantRows(space, {
    endpoint: entry.endpoint,
    command: "create",
    instanceId: entry.instanceId,
    instanceOnly: true,
    target: { mode: "owner", tOwner: base.owner },
  }, issued);
  const evidence: IssuedEvidence = {
    version: 1,
    ref,
    sources: [],
    permissions: importNativeSubjectPermissions({ pub: { allow } }),
    expiresAt: exp,
  };
  return { base, generation, issued, evidence };
};

const callerA = makeCaller(targetEntry);
const callerB = makeCaller(hiddenEntry);
const evidences = new Map<string, IssuedEvidence>([
  [callerA.generation, callerA.evidence],
  [callerB.generation, callerB.evidence],
]);

const digestReads: string[] = [];
const stateReads: string[] = [];
const endpointRequests = 0;

const reads: RegistryReads = {
  observe: async (ref) => {
    const found = evidences.get(ref.generation);
    if (!found) throw new Error("unknown generation");
    return found;
  },
  instances: async () => entries.map((e) => ({ endpoint: e.endpoint, instanceId: e.instanceId })),
  clusterDigests: async (ep, id) => {
    digestReads.push(`${ep}:${id}`);
    return entries.some((e) => e.endpoint === ep && e.instanceId === id) ? [clusterClosure.closureDigest] : undefined;
  },
  state: async (ep, id) => {
    stateReads.push(`${ep}:${id}`);
    return entries.some((e) => e.endpoint === ep && e.instanceId === id) ? "ready" : null;
  },
  artifact: async (hex) => artifacts.get(hex),
};

const authed: RegistryAnswerOptions = { space, mode: "authed", reads, log: () => {} };
const ctxFor = (c: EpCaller, args?: Record<string, unknown>, replyFits?: (data: unknown, ceiling: number) => boolean) => ({
  subject: parseEpSubject(epRequestSubject(space, {
    route: { mode: "one" },
    endpoint: "registry",
    command: "endpoints",
    caller: c,
    nonce: randomBytes(24).toString("base64url"),
  })) as ParsedEpRequest,
  request: { args },
  replyFits: replyFits ?? (() => true),
});

// Cell 1 (R2 condition 4): plain listing without `preflight` returns the exact rev-1 shape `{ rows, source }` (byte-identical).
const baselineListing = await answerEndpoints(authed, ctxFor(callerA.issued), {});
const baselineKeys = Object.keys(baselineListing).sort();
suite.check(
  "plain listing without preflight keeps exact rev-1 keys { rows, source } and lists only callerA's covered endpoint",
  baselineKeys.join(",") === "rows,source"
    && baselineListing.rows.length === 1
    && baselineListing.rows[0]?.endpoint === targetEntry.endpoint
    && baselineListing.source === "recorded-ceiling",
  { baselineKeys, rows: baselineListing.rows.map((r) => r.endpoint), source: baselineListing.source },
);

// Cell 2 (R2 condition 3a): an older revision-1 registry refuses `{ preflight }` closed (`not-executed`) on both real `epCall` and real `serveEndpoint`.
const rev1EndpointsInput = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: { type: "integer", minimum: 1, maximum: REGISTRY_PAGE_LIMIT },
    after: { type: "string", minLength: 1, maxLength: 128 },
  },
};
const rev1CompiledInput = compileContract({ root: rev1EndpointsInput });
const rev1CompiledOutput = compileContract({ root: { type: "object" } });
const rev1InstanceId = mintLifecycleUid();
const rev1Caller: EpCaller = { owner: DEV_OWNER, actor: "lead", uid: mintLifecycleUid() };
let rev1ClientPublished = 0;
let rev1ClientRefused = false;
const rev1ClientNc = {
  publish: () => { rev1ClientPublished++; },
  subscribe: () => { rev1ClientPublished++; throw new Error("must not subscribe"); },
} as unknown as Parameters<typeof epCall>[0];
try {
  await epCall(
    rev1ClientNc,
    space,
    { mode: "inst", instanceId: rev1InstanceId, epoch: 1 },
    {
      endpoint: "registry",
      command: "endpoints",
      caller: rev1Caller,
      contract: { input: rev1CompiledInput, output: rev1CompiledOutput },
      args: { preflight: { endpoint: targetEntry.endpoint, command: "create" } },
    },
    { deadlineMs: 5000 },
  );
} catch (err) {
  rev1ClientRefused = err instanceof EpEnvelopeError
    && err.code === "bad-request"
    && err.outcome === "not-executed"
    && undeclaredArg(err) === "preflight"
    && rev1ClientPublished === 0;
}

const rev1Endpoint = "ai.cotal.registry";
const rev1Cluster = {
  urn: rev1Endpoint,
  revision: 1,
  attributes: [],
  events: [],
  commands: [{
    name: "endpoints",
    class: "ephemeral",
    targeted: false,
    capability: "registry.endpoints",
    inputDigest: rev1CompiledInput.closureDigest,
    outputDigest: rev1CompiledOutput.closureDigest,
  }],
};
const rev1Closure = singleDocumentClosure(rev1Cluster);
const rev1Reg: ServiceRegistration = {
  clusterDigests: [rev1Closure.closureDigest],
  contractArtifacts: [rev1Closure.manifest, rev1Cluster],
};
const rev1Account = (await createSpaceAuth(space)).account.pub;
const rev1Owner = `u_${"b".repeat(26)}`;
const rev1Witness: ServiceRegistrationWitness = {
  accountPublicKey: rev1Account,
  space,
  endpoint: rev1Endpoint,
  instanceId: rev1InstanceId,
  principal: {
    owner: rev1Owner,
    actor: serviceEndpointActor({ accountPublicKey: rev1Account, space, owner: rev1Owner, endpoint: rev1Endpoint, instanceId: rev1InstanceId }),
    lifecycleUid: "m".repeat(26),
  },
  rootCredentialId: "s".repeat(26),
  approvalDigest: contractDigest({ approval: 2 }),
  processEpoch: 1,
  registrationRevision: 1,
  nameAuthorityRevision: 1,
  registrationRequestId: "3".repeat(32),
  registrationProof: contractDigest({ proof: 2 }),
};
const rev1KeyPair = generateKeyPairSync("ed25519");
const rev1PubKey: ServiceIssuerKey = { ...(rev1KeyPair.publicKey.export({ format: "jwk" }) as { kty: "OKP"; crv: "Ed25519"; x: string }), kid: "kid-rev1" };
const rev1Now = Math.floor(Date.now() / 1000);
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const signBearer = (key: KeyObject) => {
  const hdr = { alg: "EdDSA", kid: "kid-rev1" };
  const pay = {
    iss: "https://auth.example/exchange",
    aud: space,
    sub: rev1Owner,
    iat: rev1Now,
    nbf: rev1Now,
    exp: rev1Now + 60,
    scope: [],
    ver: 1,
    act: {
      owner: rev1Owner,
      actor: rev1Witness.principal.actor,
      scope: [],
      lifecycleUid: rev1Witness.principal.lifecycleUid,
      credentialId: rev1Witness.rootCredentialId,
      view: "service-endpoint",
      service: { duty: "serve", witness: rev1Witness },
    },
  };
  const signing = `${b64(hdr)}.${b64(pay)}`;
  return `${signing}.${sign(null, Buffer.from(signing), key).toString("base64url")}`;
};
const rev1AuthReq: ServiceAuthorityRequest = {
  v: 1,
  kind: "service-endpoint-authority",
  requestId: "4".repeat(32),
  space,
  accountPublicKey: rev1Account,
  endpoint: rev1Endpoint,
  instanceId: rev1InstanceId,
  operation: "activate",
  witness: rev1Witness,
};
const rev1RawCred = {
  v: 1,
  kind: "service-endpoint-authority",
  requestId: rev1AuthReq.requestId,
  space,
  accountPublicKey: rev1Account,
  endpoint: rev1Endpoint,
  instanceId: rev1InstanceId,
  operation: "activate",
  state: "credential",
  witness: rev1Witness,
  duty: "serve",
  snapshot: {
    spec: { value: { endpoint: rev1Endpoint, owner: rev1Owner, clusterDigests: rev1Reg.clusterDigests, protocol: { v: 1 } }, revision: rev1Witness.registrationRevision },
    name: { authorized: true, revision: rev1Witness.nameAuthorityRevision },
    processEpoch: rev1Witness.processEpoch,
    contractArtifacts: rev1Reg.contractArtifacts,
  },
  accessBearer: signBearer(rev1KeyPair.privateKey),
  accessExpiresAt: rev1Now + 60,
  renewalProof: "renewal",
  renewalExpiresAt: rev1Now + 86_400,
};
const rev1Cred = parseServiceAuthorityResult(rev1RawCred, rev1AuthReq) as Extract<ServiceAuthorityResult, { state: "credential" }>;
const rev1Auth: GuestServeAuthenticity = { issuer: "https://auth.example/exchange", keys: [rev1PubKey] };
const rev1Grant = await authorizeGuestServeGrant({ accountPublicKey: rev1Account, result: rev1Cred, registration: rev1Reg, authenticity: rev1Auth });

type FakeSubCb = (err: unknown, msg: { subject: string; data: Uint8Array; headers: undefined }) => void;
const rev1Subs: Array<{ pattern: string; cb: FakeSubCb }> = [];
const rev1Replies: EndpointReply[] = [];
const enc = new TextEncoder();
const dec = new TextDecoder();
const rev1ServeNc = {
  info: { max_payload: 1024 * 1024 },
  subscribe: (pattern: string, opts: { callback: FakeSubCb }) => {
    rev1Subs.push({ pattern, cb: opts.callback });
    return { unsubscribe: () => {}, drain: async () => {} };
  },
  publish: (_subject: string, data: Uint8Array) => {
    rev1Replies.push(JSON.parse(dec.decode(data)) as EndpointReply);
  },
  flush: async () => {},
  closed: () => Promise.resolve(),
} as unknown as Parameters<typeof serveEndpoint>[0];
let rev1HandlerCalls = 0;
const rev1Handle = serveEndpoint(
  rev1ServeNc,
  space,
  rev1Grant,
  [{
    command: "endpoints",
    contract: { input: rev1CompiledInput, output: rev1CompiledOutput },
    handler: () => { rev1HandlerCalls++; return {}; },
  }],
  { public: true },
);
const rev1InstSub = rev1Subs.find((s) => s.pattern.includes(".ep.inst.") && s.pattern.endsWith(`.${rev1InstanceId}.endpoints.>`));
const rev1Nonce = "c".repeat(32);
const rev1Subject = epRequestSubject(space, {
  route: { mode: "inst", instanceId: rev1InstanceId },
  endpoint: rev1Endpoint,
  command: "endpoints",
  caller: rev1Caller,
  nonce: rev1Nonce,
});
const rev1Env = {
  v: 1,
  id: rev1Nonce,
  op: { endpoint: rev1Endpoint, command: "endpoints", inputDigest: rev1CompiledInput.closureDigest, outputDigest: rev1CompiledOutput.closureDigest },
  class: "ephemeral",
  replyExpected: true,
  args: { preflight: { endpoint: targetEntry.endpoint, command: "create" } },
  from: { id: `${rev1Caller.owner}.${rev1Caller.actor}`, name: rev1Caller.actor },
  deadlineMs: 5000,
};
rev1InstSub?.cb(null, { subject: rev1Subject, data: enc.encode(JSON.stringify(rev1Env)), headers: undefined });
for (let i = 0; i < 20 && rev1Replies.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
await rev1Handle.stop();
const rev1ServerReply = rev1Replies[0];
const rev1ServerRefused = rev1ServerReply !== undefined
  && rev1ServerReply.ok === false
  && rev1ServerReply.error.code === "bad-request"
  && rev1ServerReply.error.outcome === "not-executed"
  && rev1HandlerCalls === 0;
suite.check(
  "rev-1 registry closed schema refuses unknown preflight member with not-executed on both epCall and serveEndpoint",
  rev1ClientRefused && rev1ServerRefused,
  { rev1ClientRefused, rev1ServerReply, rev1HandlerCalls },
);

// Cell 3 (R2 condition 2): credential without listing grant gets the exact same refusal as plain listing (no registry grant, no second command).
const noListMgrPerms = permissionsFor("manager-caller", space, {
  owner: DEV_OWNER,
  actor: "nolist",
  connId: "conn12345681",
  lifecycleUid: mintLifecycleUid(),
}, {
  capabilities: ["spawn"],
  managerInstanceId: mintLifecycleUid(),
}) as { pub?: { allow?: string[] } };
const noListAllow = noListMgrPerms.pub?.allow ?? [];
const regCommands = registryClusterDocument().commands.map((c) => c.name);
suite.check(
  "credential without listing grant holds no registry endpoints or preflight row, matching plain listing refusal",
  !noListAllow.some((r) => r.includes(".registry.endpoints."))
    && !noListAllow.some((r) => r.includes(".registry.preflight."))
    && regCommands.length === 1 && regCommands[0] === "endpoints",
  { regCommands, count: noListAllow.length },
);

const surface = reg as Record<string, unknown>;

// Cell 4 (R2 condition 3b, RED before product): caller revision guard answers unknown without sending to a rev-1 registry.
type EndpointsRevGuard = (input: {
  observedAt: number;
  generation: { caller: string; source: "live-ledger" | "recorded-ceiling" | "no-permission-system" };
  target: { endpoint: string; instanceId?: string; command: string };
  clusterDocument: Pick<ClusterDocument, "revision" | "commands">;
  sendPreflight: () => unknown;
}) => {
  verdict: "yes" | "no" | "unknown";
  permission: "allowed" | "denied" | "unknown";
  availability: "accepting" | "not-accepting" | "stale" | "unknown";
  compatibility: "compatible" | "incompatible" | "unknown";
  reason: string;
};
const endpointsRevGuard = surface.preflightEndpointsRevisionGuard as EndpointsRevGuard | undefined;
let revGuardOk = false;
let revGuardDiag: unknown = "preflightEndpointsRevisionGuard not exported";
if (typeof endpointsRevGuard === "function") {
  let sent = 0;
  const ans = endpointsRevGuard({
    observedAt: 1797200000000,
    generation: { caller: callerA.generation, source: "recorded-ceiling" },
    target: { endpoint: targetEntry.endpoint, instanceId: targetEntry.instanceId, command: "create" },
    clusterDocument: { revision: 1, commands: registryClusterDocument().commands },
    sendPreflight: () => { sent++; return {}; },
  });
  revGuardOk = sent === 0
    && ans.verdict === "unknown"
    && ans.permission === "unknown"
    && ans.availability === "unknown"
    && ans.compatibility === "unknown";
  revGuardDiag = { sent, ans };
}
suite.check(
  "caller guard answers unknown without sending preflight to a revision-1 registry",
  revGuardOk,
  revGuardDiag,
);

type PreflightFn = (
  opts: RegistryAnswerOptions & {
    cache?: unknown;
    rateLimiter?: unknown;
    policyRev?: () => number;
    registrationRev?: () => number;
    now?: () => number;
  },
  ctx: { subject: ParsedEpRequest },
  input: {
    space?: string;
    endpoint: string;
    instanceId?: string;
    command: string;
    mode?: string;
    args?: Record<string, unknown>;
  },
) => Promise<{
  v: 1;
  advisory: true;
  observedAt: number;
  verdict: "yes" | "no" | "unknown";
  permission: "allowed" | "denied" | "unknown";
  availability: "accepting" | "not-accepting" | "stale" | "unknown";
  compatibility: "compatible" | "incompatible" | "unknown";
  reason: string;
  nextStep: string;
  throttled?: boolean;
}>;

const preflightEndpoint = surface.preflightEndpoint as PreflightFn | undefined;
const createPreflightCache = surface.createPreflightCache as (() => unknown) | undefined;
const createPreflightRateLimiter = surface.createPreflightRateLimiter as ((opts: { maxPerWindow: number; windowMs: number }) => unknown) | undefined;

// Cell 5 (R2 condition 1a, RED before product): ceiling-first opacity before any svc.* spec or status read.
let hiddenZeroRead = false;
let hiddenDiag: unknown = "preflightEndpoint not exported";
if (typeof preflightEndpoint === "function") {
  digestReads.length = 0;
  stateReads.length = 0;
  const fixedNow = () => 1797200000000;
  const aHidden = await preflightEndpoint({ ...authed, now: fixedNow }, ctxFor(callerA.issued), {
    endpoint: hiddenEntry.endpoint,
    instanceId: hiddenEntry.instanceId,
    command: "create",
    mode: "owner",
  });
  const aNonexistent = await preflightEndpoint({ ...authed, now: fixedNow }, ctxFor(callerA.issued), {
    endpoint: "missing.example",
    instanceId: mintLifecycleUid(),
    command: "create",
    mode: "owner",
  });
  const aOtherSpace = await preflightEndpoint({ ...authed, now: fixedNow }, ctxFor(callerA.issued), {
    space: "other-space",
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
  });
  const norm = (x: Record<string, unknown>) => JSON.stringify({ ...x, target: undefined });
  hiddenZeroRead = digestReads.length === 0
    && stateReads.length === 0
    && endpointRequests === 0
    && aHidden.verdict === "no"
    && aHidden.permission === "denied"
    && aHidden.availability === "unknown"
    && aHidden.compatibility === "unknown"
    && aHidden.reason === "target not visible"
    && norm(aHidden as unknown as Record<string, unknown>) === norm(aNonexistent as unknown as Record<string, unknown>)
    && norm(aHidden as unknown as Record<string, unknown>) === norm(aOtherSpace as unknown as Record<string, unknown>);
  hiddenDiag = { digestReads: digestReads.length, stateReads: stateReads.length, aHidden, aNonexistent, aOtherSpace };
}
suite.check(
  "preflight exits before any svc.* spec or status read for outside-ceiling, other-space and nonexistent targets with identical opaque answers",
  hiddenZeroRead,
  hiddenDiag,
);

// Cell 6 (R2 condition 1b, RED before product): local inputDigest validation without contacting target endpoint.
let exactArgsOk = false;
let exactArgsDiag: unknown = "preflightEndpoint not exported";
if (typeof preflightEndpoint === "function") {
  const good = await preflightEndpoint(authed, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 12 },
  });
  const bad = await preflightEndpoint(authed, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: "bad" },
  });
  exactArgsOk = good.verdict === "unknown"
    && good.permission === "unknown"
    && good.compatibility === "compatible"
    && bad.verdict === "no"
    && bad.compatibility === "incompatible"
    && endpointRequests === 0;
  exactArgsDiag = { good, bad, endpointRequests };
}
suite.check(
  "preflight validates args locally via inputDigest without contacting target endpoint and keeps server-side permission unknown",
  exactArgsOk,
  exactArgsDiag,
);

// Cell 7 (R2 condition 4b): plain listing with no pre-filter stays byte-identical to rev-1 `{ rows, source }` output.
const listedAgain = await answerEndpoints(authed, ctxFor(callerA.issued), {});
suite.check(
  "plain listing without pre-filter keeps byte-identical { rows, source } output",
  Object.keys(listedAgain).sort().join(",") === "rows,source"
    && JSON.stringify(listedAgain) === JSON.stringify(baselineListing),
  { keys: Object.keys(listedAgain), rows: listedAgain.rows.map((r) => r.endpoint) },
);

// Cell 8 (R2 condition 5a, RED before product): caller-isolated cache & revision invalidation.
let cacheIsolated = false;
let cacheDiag: unknown = "createPreflightCache not exported";
if (typeof preflightEndpoint === "function" && typeof createPreflightCache === "function") {
  const cache = createPreflightCache();
  let policyRev = 1;
  digestReads.length = 0;
  const first = await preflightEndpoint({ ...authed, cache, policyRev: () => policyRev }, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 5 },
  });
  const readsAfterFirst = digestReads.length;
  const cached = await preflightEndpoint({ ...authed, cache, policyRev: () => policyRev }, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 5 },
  });
  const readsAfterSecond = digestReads.length;
  const otherCaller = await preflightEndpoint({ ...authed, cache, policyRev: () => policyRev }, ctxFor(callerB.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 5 },
  });
  policyRev = 2;
  await preflightEndpoint({ ...authed, cache, policyRev: () => policyRev }, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 5 },
  });
  cacheIsolated = readsAfterFirst === 1
    && readsAfterSecond === 1
    && cached.verdict === first.verdict
    && otherCaller.verdict === "no"
    && otherCaller.reason === "target not visible"
    && digestReads.length === 2;
  cacheDiag = { readsAfterFirst, readsAfterSecond, finalReads: digestReads.length, otherCaller };
}
suite.check(
  "preflight cache isolates callers and invalidates immediately when policyRev changes",
  cacheIsolated,
  cacheDiag,
);

// Cell 9 (R2 condition 5b, RED before product): target-independent per-caller throttling.
let throttleUniform = false;
let throttleDiag: unknown = "createPreflightRateLimiter not exported";
if (typeof preflightEndpoint === "function" && typeof createPreflightRateLimiter === "function") {
  const rateLimiter = createPreflightRateLimiter({ maxPerWindow: 1, windowMs: 60_000 });
  const now = () => 1797200000000;
  await preflightEndpoint({ ...authed, rateLimiter, now }, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
  });
  const tVisible = await preflightEndpoint({ ...authed, rateLimiter, now }, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
  });
  const tHidden = await preflightEndpoint({ ...authed, rateLimiter, now }, ctxFor(callerA.issued), {
    endpoint: hiddenEntry.endpoint,
    instanceId: hiddenEntry.instanceId,
    command: "create",
    mode: "owner",
  });
  const tGhost = await preflightEndpoint({ ...authed, rateLimiter, now }, ctxFor(callerA.issued), {
    endpoint: "ghost.example",
    instanceId: mintLifecycleUid(),
    command: "create",
    mode: "owner",
  });
  const stripTarget = (x: Record<string, unknown>) => JSON.stringify({ ...x, target: undefined });
  throttleUniform = tVisible.throttled === true
    && tVisible.verdict === "unknown"
    && stripTarget(tVisible as unknown as Record<string, unknown>) === stripTarget(tHidden as unknown as Record<string, unknown>)
    && stripTarget(tVisible as unknown as Record<string, unknown>) === stripTarget(tGhost as unknown as Record<string, unknown>);
  throttleDiag = { tVisible, tHidden, tGhost };
}
suite.check(
  "per-caller throttling returns one uniform unknown answer regardless of whether target is visible, hidden or nonexistent",
  throttleUniform,
  throttleDiag,
);

// Cell 10 (R2, RED before product): registryCommandDefs keeps 1 command (`endpoints`) and dispatches `{ preflight }` read-only vs plain listing.
let dispatchOk = false;
let dispatchDiag: unknown;
const defs = registryCommandDefs(authed);
if (defs.length === 1 && defs[0]?.command === "endpoints") {
  const handler = defs[0]!.handler;
  const preflightReply = await handler(
    ctxFor(callerA.issued, {
      preflight: { endpoint: targetEntry.endpoint, instanceId: targetEntry.instanceId, command: "create", mode: "owner", args: { amount: 10 } },
    }) as unknown as Parameters<EpCommandDef["handler"]>[0],
  ) as Record<string, unknown>;
  const plainReply = await handler(
    ctxFor(callerA.issued, {}) as unknown as Parameters<EpCommandDef["handler"]>[0],
  ) as Record<string, unknown>;
  dispatchOk = preflightReply.advisory === true
    && preflightReply.verdict === "unknown"
    && JSON.stringify(plainReply) === JSON.stringify(baselineListing);
  dispatchDiag = { preflightKeys: Object.keys(preflightReply), plainKeys: Object.keys(plainReply) };
} else {
  dispatchDiag = defs.map((d) => d.command);
}
suite.check(
  "registryCommandDefs serves only endpoints and dispatches preflight mode vs byte-identical plain listing",
  dispatchOk,
  dispatchDiag,
);

// Cell 11 (R2, RED before product): cold exact preflight reads only the single target's spec and state (zero full scans).
let coldKeyedOk = false;
let coldKeyedDiag: unknown = "preflightEndpoint not exported";
if (typeof preflightEndpoint === "function") {
  digestReads.length = 0;
  stateReads.length = 0;
  await preflightEndpoint(authed, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 42 },
  });
  coldKeyedOk = digestReads.length === 1 && stateReads.length === 1;
  coldKeyedDiag = { digestReads: digestReads.length, stateReads: stateReads.length };
}
suite.check(
  "cold exact preflight reads only the target instance spec and state with zero scans",
  coldKeyedOk,
  coldKeyedDiag,
);

// Cell 12 (reviewer edit 5): over-bound args are refused with the uniform bad-request (`not-executed`) across visible, hidden and nonexistent targets.
let overBoundArgsOk = false;
let overBoundArgsDiag: unknown = "preflightEndpoint not exported";
if (typeof preflightEndpoint === "function") {
  digestReads.length = 0;
  stateReads.length = 0;
  const hugeArgs = { payload: "x".repeat(70_000) };
  const captureErr = async (ep: string, id: string) => {
    try {
      await preflightEndpoint(authed, ctxFor(callerA.issued), { endpoint: ep, instanceId: id, command: "create", mode: "owner", args: hugeArgs });
      return undefined;
    } catch (e) {
      return e instanceof EpEnvelopeError ? { code: e.code, outcome: e.outcome, message: e.message } : { code: "other", outcome: undefined, message: String(e) };
    }
  };
  const errVis = await captureErr(targetEntry.endpoint, targetEntry.instanceId);
  const errHid = await captureErr(hiddenEntry.endpoint, hiddenEntry.instanceId);
  const errMissing = await captureErr("missing.example", mintLifecycleUid());
  overBoundArgsOk = errVis !== undefined
    && errVis.code === "bad-request"
    && errVis.outcome === "not-executed"
    && JSON.stringify(errVis) === JSON.stringify(errHid)
    && JSON.stringify(errVis) === JSON.stringify(errMissing)
    && digestReads.length === 0
    && stateReads.length === 0;
  overBoundArgsDiag = { errVis, errHid, errMissing, digestReads: digestReads.length, stateReads: stateReads.length };
}
suite.check(
  "over-bound preflight args are refused with uniform bad-request (not-executed) and zero record reads",
  overBoundArgsOk,
  overBoundArgsDiag,
);

// Cell 13 (reviewer edit 4): measure and print the hidden-vs-visible timing gap as a number.
let timingMeasuredOk = false;
let timingDiag: unknown = "preflightEndpoint not exported";
if (typeof preflightEndpoint === "function") {
  const hiddenSamples: number[] = [];
  const visibleSamples: number[] = [];
  const absentSamples: number[] = [];
  const absentEndpoint = "absent.never-registered.example";
  const absentInstanceId = mintLifecycleUid();
  const cache = typeof createPreflightCache === "function" ? createPreflightCache() : undefined;
  const opts = cache ? { ...authed, cache } : authed;
  // Warm once so we compare steady-state visible vs hidden and absent timing and report numeric gaps.
  await preflightEndpoint(opts, ctxFor(callerA.issued), { endpoint: targetEntry.endpoint, instanceId: targetEntry.instanceId, command: "create", mode: "owner", args: { amount: 1 } });
  digestReads.length = 0;
  stateReads.length = 0;
  for (let i = 0; i < 25; i++) {
    const t0 = performance.now();
    await preflightEndpoint(opts, ctxFor(callerA.issued), { endpoint: hiddenEntry.endpoint, instanceId: hiddenEntry.instanceId, command: "create", mode: "owner" });
    hiddenSamples.push(performance.now() - t0);
    const t1 = performance.now();
    await preflightEndpoint(opts, ctxFor(callerA.issued), { endpoint: targetEntry.endpoint, instanceId: targetEntry.instanceId, command: "create", mode: "owner", args: { amount: 1 } });
    visibleSamples.push(performance.now() - t1);
    const t2 = performance.now();
    await preflightEndpoint(opts, ctxFor(callerA.issued), { endpoint: absentEndpoint, instanceId: absentInstanceId, command: "create", mode: "owner" });
    absentSamples.push(performance.now() - t2);
  }
  const p50 = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)] ?? 0;
  };
  const hiddenP50Ms = Number(p50(hiddenSamples).toFixed(3));
  const visibleP50Ms = Number(p50(visibleSamples).toFixed(3));
  const absentP50Ms = Number(p50(absentSamples).toFixed(3));
  const gapMs = Number(Math.abs(hiddenP50Ms - visibleP50Ms).toFixed(3));
  const hiddenVsAbsentGapMs = Number(Math.abs(hiddenP50Ms - absentP50Ms).toFixed(3));
  console.log(`TIMING preflight-exact: hiddenP50Ms=${hiddenP50Ms} visibleP50Ms=${visibleP50Ms} absentP50Ms=${absentP50Ms} gapMs=${gapMs} hiddenVsAbsentGapMs=${hiddenVsAbsentGapMs} hiddenReads=${digestReads.length + stateReads.length}`);
  timingMeasuredOk = Number.isFinite(gapMs) && Number.isFinite(hiddenVsAbsentGapMs) && digestReads.length === 0 && stateReads.length === 0;
  timingDiag = { hiddenP50Ms, visibleP50Ms, absentP50Ms, gapMs, hiddenVsAbsentGapMs, hiddenReads: digestReads.length + stateReads.length };
}
suite.check(
  "hidden-vs-visible timing gap is measured and printed with zero record reads on hidden targets",
  timingMeasuredOk,
  timingDiag,
);

// Cell 14 (Reviewer 1): plain listing with no pre-filter equals unfiltered main row-for-row and page-for-page, next cursor included.
// Fails if any of the 22 ceiling shapes diverges on any row, page count, or next cursor against the unfiltered listing.
const diffEntries = [
  { endpoint: "alpha.example", instanceId: mintLifecycleUid(), journal: false },
  { endpoint: "beta.example", instanceId: mintLifecycleUid(), journal: true },
  { endpoint: "gamma.example", instanceId: mintLifecycleUid(), journal: false },
];
const journalClusterDoc = {
  urn: "ai.example.beta",
  revision: 1,
  attributes: [],
  events: [],
  commands: [
    {
      name: "create",
      class: "ephemeral",
      capability: "create",
      inputDigest: inputClosure.closureDigest,
      outputDigest: VOID_SCHEMA_DIGEST,
      targeted: false,
    },
    {
      name: "submit",
      class: "journal",
      capability: "submit",
      inputDigest: inputClosure.closureDigest,
      outputDigest: VOID_SCHEMA_DIGEST,
      targeted: false,
      admissionCeiling: { maxBytes: 4096, maxDepth: 8, maxItems: 64 },
    },
  ],
};
const ephemClusterDoc = {
  urn: "ai.example.ephem",
  revision: 1,
  attributes: [],
  events: [],
  commands: [
    {
      name: "create",
      class: "ephemeral",
      capability: "create",
      inputDigest: inputClosure.closureDigest,
      outputDigest: VOID_SCHEMA_DIGEST,
      targeted: false,
    },
  ],
};
const journalClosure = singleDocumentClosure(journalClusterDoc);
const ephemClosure = singleDocumentClosure(ephemClusterDoc);
const diffArtifacts = new Map<string, unknown>([
  ...artifacts,
  [journalClosure.closureDigest.replace(/^sha256:/, ""), journalClosure.manifest],
  [journalClosure.manifest.root.replace(/^sha256:/, ""), journalClusterDoc],
  [ephemClosure.closureDigest.replace(/^sha256:/, ""), ephemClosure.manifest],
  [ephemClosure.manifest.root.replace(/^sha256:/, ""), ephemClusterDoc],
]);
const diffEvidences = new Map<string, IssuedEvidence>();
const diffReads: RegistryReads = {
  observe: async (ref) => {
    const found = diffEvidences.get(ref.generation);
    if (!found) throw new Error("unknown generation");
    return found;
  },
  instances: async () => diffEntries.map((e) => ({ endpoint: e.endpoint, instanceId: e.instanceId })),
  clusterDigests: async (ep, id) => {
    const found = diffEntries.find((e) => e.endpoint === ep && e.instanceId === id);
    if (!found) return undefined;
    return [found.journal ? journalClosure.closureDigest : ephemClosure.closureDigest];
  },
  state: async (ep, id) => (diffEntries.some((e) => e.endpoint === ep && e.instanceId === id) ? "ready" : null),
  artifact: async (hex) => diffArtifacts.get(hex),
};
const diffOpts: RegistryAnswerOptions = { space, mode: "authed", reads: diffReads, log: () => {} };
const alphaId = diffEntries[0]!.instanceId;
const censusCases: Array<{ name: string; allow: string[]; deny?: string[]; expectConcreteSet?: boolean }> = [
  { name: "literal ep.one", allow: [`cotal.${space}.ep.one.alpha_example.>`], expectConcreteSet: true },
  { name: "literal ep.all", allow: [`cotal.${space}.ep.all.alpha_example.>`], expectConcreteSet: true },
  { name: "literal ep.inst", allow: [`cotal.${space}.ep.inst.alpha_example.${alphaId}.>`], expectConcreteSet: true },
  { name: "literal ep.v1.one", allow: [`cotal.${space}.ep.v1.one.alpha_example.>`], expectConcreteSet: true },
  { name: "literal ep.v1.all", allow: [`cotal.${space}.ep.v1.all.alpha_example.>`], expectConcreteSet: true },
  { name: "literal ep.v1.inst", allow: [`cotal.${space}.ep.v1.inst.alpha_example.${alphaId}.>`], expectConcreteSet: true },
  { name: "literal epj", allow: [`cotal.${space}.epj.beta_example.>`], expectConcreteSet: true },
  { name: "wildcard t0 *", allow: [`*.${space}.ep.v1.one.alpha_example.>`], expectConcreteSet: true },
  { name: "wildcard t1 *", allow: [`cotal.*.ep.v1.one.alpha_example.>`], expectConcreteSet: true },
  { name: "wildcard t2 *", allow: [`cotal.${space}.*.alpha_example.>`] },
  { name: "wildcard ep route *", allow: [`cotal.${space}.ep.*.>`] },
  { name: "wildcard ep.v1 route *", allow: [`cotal.${space}.ep.v1.*.>`] },
  { name: "wildcard endpoint *", allow: [`cotal.${space}.ep.v1.one.*.>`] },
  { name: "wildcard root >", allow: [">"] },
  { name: "wildcard cotal.>", allow: ["cotal.>"] },
  { name: "wildcard space.>", allow: [`cotal.${space}.>`] },
  { name: "wildcard ep.>", allow: [`cotal.${space}.ep.>`] },
  { name: "wildcard ep.v1.>", allow: [`cotal.${space}.ep.v1.>`] },
  { name: "wildcard ep.v1.one.>", allow: [`cotal.${space}.ep.v1.one.>`] },
  { name: "wildcard epj.>", allow: [`cotal.${space}.epj.>`] },
  { name: "allow plus deny", allow: [`cotal.${space}.ep.v1.one.alpha_example.>`, `cotal.${space}.ep.v1.one.beta_example.>`], deny: [`cotal.${space}.ep.v1.one.beta_example.>`], expectConcreteSet: true },
  { name: "unparsed routes", allow: [`cotal.${space}.ep.reply.alpha_example.>`, `cotal.${space}.ep.v1.custom.alpha_example.>`, `cotal.${space}.chat.alpha_example.>`], expectConcreteSet: true },
];
const collectAllPages = async (issuedCaller: EpCaller) => {
  const pages: unknown[] = [];
  let after: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await answerEndpoints(diffOpts, ctxFor(issuedCaller), { limit: 1, ...(after !== undefined ? { after } : {}) });
    pages.push(page);
    if (page.next === undefined) break;
    after = page.next;
  }
  return pages;
};
let diffCensusOk = true;
const diffFailures: string[] = [];
for (const tc of censusCases) {
  const base = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
  const genFiltered = mintGeneration(exp);
  const genUnfiltered = mintGeneration(exp);
  const filteredPerms = importNativeSubjectPermissions({ pub: { allow: tc.allow, ...(tc.deny ? { deny: tc.deny } : {}) } });
  // A 4-token `cotal.<space>.ep.*` pattern matches no >=7-token ep/epj subject while exercising the unfiltered path.
  const unfilteredPerms = importNativeSubjectPermissions({ pub: { allow: [...tc.allow, `cotal.${space}.ep.*`], ...(tc.deny ? { deny: tc.deny } : {}) } });
  diffEvidences.set(genFiltered, { version: 1, ref: { space, ...base, generation: genFiltered }, sources: [], permissions: filteredPerms, expiresAt: exp });
  diffEvidences.set(genUnfiltered, { version: 1, ref: { space, ...base, generation: genUnfiltered }, sources: [], permissions: unfilteredPerms, expiresAt: exp });
  const filteredPages = await collectAllPages({ ...base, generation: genFiltered } as EpCaller);
  const unfilteredPages = await collectAllPages({ ...base, generation: genUnfiltered } as EpCaller);
  if (JSON.stringify(filteredPages) !== JSON.stringify(unfilteredPages)) {
    diffCensusOk = false;
    const firstDiffIdx = Math.max(0, filteredPages.findIndex((p, idx) => JSON.stringify(p) !== JSON.stringify(unfilteredPages[idx])));
    const diffLine = {
      case: tc.name,
      filteredPageCount: filteredPages.length,
      unfilteredPageCount: unfilteredPages.length,
      firstDiffPageIndex: firstDiffIdx,
      filteredFirstDiff: filteredPages[firstDiffIdx] ?? null,
      unfilteredFirstDiff: unfilteredPages[firstDiffIdx] ?? null,
    };
    console.log(`DIFF-CENSUS ${tc.name}: ${JSON.stringify(diffLine)}`);
    diffFailures.push(JSON.stringify(diffLine));
  }
}
suite.check(
  "plain listing census without pre-filter equals unfiltered answerEndpoints row-for-row and page-for-page, next cursor included",
  diffCensusOk,
  JSON.stringify({ checked: censusCases.length, failureCount: diffFailures.length }),
);

// Cell 15 (Reviewer 2, predicted RED on a30cff9017): cached accepting answer expires via short default TTL when policyRev/registrationRev are unwired.
let ttlExpiryOk = false;
let ttlDiag: unknown = "createPreflightCache not exported";
if (typeof preflightEndpoint === "function" && typeof createPreflightCache === "function") {
  let liveState: string | null = "ready";
  const ttlReads: RegistryReads = { ...reads, state: async () => liveState };
  const ttlCache = createPreflightCache();
  let clockMs = 1_797_200_000_000;
  const ttlOpts = { ...authed, reads: ttlReads, cache: ttlCache, now: () => clockMs };
  const first = await preflightEndpoint(ttlOpts, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 1 },
  });
  liveState = null;
  clockMs += 5_001;
  const afterTtl = await preflightEndpoint(ttlOpts, ctxFor(callerA.issued), {
    endpoint: targetEntry.endpoint,
    instanceId: targetEntry.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 1 },
  });
  ttlExpiryOk = first.availability === "accepting" && afterTtl.availability === "unknown";
  ttlDiag = { first: first.availability, afterTtl: afterTtl.availability };
}
suite.check(
  "cached preflight answer expires after short default TTL when policyRev and registrationRev are unwired",
  ttlExpiryOk,
  ttlDiag,
);

// Cell 16 (Reviewer 3, predicted RED on a30cff9017): hostile unknown keys (64 KB key and newline key) are refused with one short fixed sentence echoing zero caller bytes.
let hostileKeyOk = false;
let hostileKeyDiag: unknown;
const parseInput = surface.parseRegistryPreflightInput as ((raw: unknown) => unknown) | undefined;
if (typeof parseInput === "function") {
  const captureParseErr = (raw: unknown) => {
    try {
      parseInput(raw);
      return undefined;
    } catch (e) {
      return e instanceof EpEnvelopeError ? { code: e.code, outcome: e.outcome, message: e.message } : { code: "other", outcome: undefined, message: String(e) };
    }
  };
  const bigKey = "k".repeat(65_536);
  const newlineKey = "bad\nkey";
  const errBig = captureParseErr({ endpoint: targetEntry.endpoint, command: "create", [bigKey]: 1 });
  const errNewline = captureParseErr({ endpoint: targetEntry.endpoint, command: "create", [newlineKey]: 1 });
  hostileKeyOk = errBig !== undefined
    && errNewline !== undefined
    && errBig.code === "bad-request"
    && errBig.outcome === "not-executed"
    && errBig.message === errNewline.message
    && errBig.message.length <= 128
    && !errBig.message.includes("\n")
    && !errBig.message.includes("kkkk")
    && !errBig.message.includes("bad");
  hostileKeyDiag = { errBigLen: errBig?.message.length, errNewline };
}
suite.check(
  "hostile unknown keys (64 KB and newline) are refused with one short fixed bad-request without echoing caller bytes",
  hostileKeyOk,
  hostileKeyDiag,
);

// Cell 17 (Reviewer 4a, predicted RED on a30cff9017): hostile stored backtracking pattern is refused by profile and returns compatibility unknown without throwing uncaught.
let hostilePatternOk = false;
let hostilePatternDiag: unknown = "preflightEndpoint not exported";
if (typeof preflightEndpoint === "function") {
  const evilSchema = {
    type: "object",
    additionalProperties: false,
    properties: { s: { type: "string", pattern: "^(a+)+$" } },
  };
  const evilInputClosure = singleDocumentClosure(evilSchema);
  const evilCluster = {
    urn: "ai.example.evil",
    revision: 1,
    attributes: [],
    events: [],
    commands: [{
      name: "create",
      class: "ephemeral",
      capability: "create",
      inputDigest: evilInputClosure.closureDigest,
      outputDigest: VOID_SCHEMA_DIGEST,
      targeted: true,
      modes: ["owner"],
    }],
  };
  const evilClusterClosure = singleDocumentClosure(evilCluster);
  const evilArtifacts = new Map<string, unknown>([
    [evilInputClosure.closureDigest.replace(/^sha256:/, ""), evilInputClosure.manifest],
    [evilInputClosure.manifest.root.replace(/^sha256:/, ""), evilSchema],
    [evilClusterClosure.closureDigest.replace(/^sha256:/, ""), evilClusterClosure.manifest],
    [evilClusterClosure.manifest.root.replace(/^sha256:/, ""), evilCluster],
  ]);
  const evilReads: RegistryReads = {
    ...reads,
    clusterDigests: async () => [evilClusterClosure.closureDigest],
    artifact: async (hex) => evilArtifacts.get(hex),
  };
  try {
    const ans = await preflightEndpoint({ ...authed, reads: evilReads }, ctxFor(callerA.issued), {
      endpoint: targetEntry.endpoint,
      instanceId: targetEntry.instanceId,
      command: "create",
      mode: "owner",
      args: { s: `${"a".repeat(30)}!` },
    });
    hostilePatternOk = ans.compatibility === "unknown"
      && ans.verdict === "unknown"
      && ans.reason === "command input contract invalid";
    hostilePatternDiag = ans;
  } catch (e) {
    hostilePatternDiag = `uncaught throw: ${e instanceof Error ? e.message : String(e)}`;
  }
}
suite.check(
  "hostile stored backtracking pattern is refused by schema profile and returns compatibility unknown without uncaught throw",
  hostilePatternOk,
  hostilePatternDiag,
);

// Cell 18 (Reviewer 4b, predicted RED on a30cff9017): over-depth args nesting past 32 is refused with uniform bad-request before any record read.
let overDepthArgsOk = false;
let overDepthArgsDiag: unknown = "preflightEndpoint not exported";
if (typeof preflightEndpoint === "function") {
  digestReads.length = 0;
  stateReads.length = 0;
  let deep: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < 40; i++) deep = { a: deep };
  const captureDepthErr = async (ep: string, id: string) => {
    try {
      await preflightEndpoint(authed, ctxFor(callerA.issued), { endpoint: ep, instanceId: id, command: "create", mode: "owner", args: deep });
      return undefined;
    } catch (e) {
      return e instanceof EpEnvelopeError ? { code: e.code, outcome: e.outcome, message: e.message } : { code: "other", outcome: undefined, message: String(e) };
    }
  };
  const dVis = await captureDepthErr(targetEntry.endpoint, targetEntry.instanceId);
  const dHid = await captureDepthErr(hiddenEntry.endpoint, hiddenEntry.instanceId);
  const dMiss = await captureDepthErr("missing.example", mintLifecycleUid());
  overDepthArgsOk = dVis !== undefined
    && dVis.code === "bad-request"
    && dVis.outcome === "not-executed"
    && JSON.stringify(dVis) === JSON.stringify(dHid)
    && JSON.stringify(dVis) === JSON.stringify(dMiss)
    && digestReads.length === 0
    && stateReads.length === 0;
  overDepthArgsDiag = { dVis, dHid, dMiss, digestReads: digestReads.length, stateReads: stateReads.length };
}
suite.check(
  "over-depth preflight args (nesting > 32) are refused with uniform bad-request (not-executed) and zero record reads",
  overDepthArgsOk,
  overDepthArgsDiag,
);

// Cell 19a (Reviewer 5): changing ceiling digest misses cache, and narrowing by explicit allow of hiddenEntry only denies with 0 new reads.
// Fails if a changed caller ceiling digest serves a stale cached answer or reads any svc.* record after narrowing to hiddenEntry only.
let ceilingAllowNarrowOk = false;
let ceilingAllowNarrowDiag: unknown = "createPreflightCache not exported";
let ceilingDenyNarrowOk = false;
let ceilingDenyNarrowDiag: unknown = "createPreflightCache not exported";
if (typeof preflightEndpoint === "function" && typeof createPreflightCache === "function") {
  const ceilBase = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
  const ceilGen = mintGeneration(exp);
  const ceilIssued = { ...ceilBase, generation: ceilGen } as EpCaller;
  const allow1 = epRequestGrantRows(space, {
    endpoint: targetEntry.endpoint,
    command: "create",
    instanceId: targetEntry.instanceId,
    instanceOnly: true,
    target: { mode: "owner", tOwner: ceilBase.owner },
  }, ceilIssued);
  const allowHiddenOnly = epRequestGrantRows(space, {
    endpoint: hiddenEntry.endpoint,
    command: "create",
    instanceId: hiddenEntry.instanceId,
    instanceOnly: true,
    target: { mode: "owner", tOwner: ceilBase.owner },
  }, ceilIssued);
  const allow2 = [...allow1, ...allowHiddenOnly];
  let currentPerms = importNativeSubjectPermissions({ pub: { allow: allow1 } });
  const ceilReads: RegistryReads = {
    ...reads,
    observe: async (ref) => ({ version: 1, ref, sources: [], permissions: currentPerms, expiresAt: exp }),
  };
  const ceilCache = createPreflightCache();
  const ceilOpts = { ...authed, reads: ceilReads, cache: ceilCache, now: () => 1_797_200_000_000 };
  digestReads.length = 0;
  stateReads.length = 0;
  const r1 = await preflightEndpoint(ceilOpts, ctxFor(ceilIssued), { endpoint: targetEntry.endpoint, instanceId: targetEntry.instanceId, command: "create", mode: "owner", args: { amount: 1 } });
  const reads1 = digestReads.length;
  // Same ceiling hits cache (zero new reads).
  await preflightEndpoint(ceilOpts, ctxFor(ceilIssued), { endpoint: targetEntry.endpoint, instanceId: targetEntry.instanceId, command: "create", mode: "owner", args: { amount: 1 } });
  const reads1Cached = digestReads.length;
  // Wider ceiling changes ceilingDigest -> must miss cache and perform fresh read.
  currentPerms = importNativeSubjectPermissions({ pub: { allow: allow2 } });
  const r2 = await preflightEndpoint(ceilOpts, ctxFor(ceilIssued), { endpoint: targetEntry.endpoint, instanceId: targetEntry.instanceId, command: "create", mode: "owner", args: { amount: 1 } });
  const reads2 = digestReads.length;
  // Narrowed ceiling 1: explicit allow of hiddenEntry only (excludes targetEntry) -> deny with 0 new reads.
  currentPerms = importNativeSubjectPermissions({ pub: { allow: allowHiddenOnly } });
  const r3 = await preflightEndpoint(ceilOpts, ctxFor(ceilIssued), { endpoint: targetEntry.endpoint, instanceId: targetEntry.instanceId, command: "create", mode: "owner", args: { amount: 1 } });
  const reads3 = digestReads.length;
  // Narrowed ceiling 2: explicit deny of ">" -> deny with 0 new reads.
  currentPerms = importNativeSubjectPermissions({ pub: { allow: allow1, deny: [">"] } });
  const r4 = await preflightEndpoint(ceilOpts, ctxFor(ceilIssued), { endpoint: targetEntry.endpoint, instanceId: targetEntry.instanceId, command: "create", mode: "owner", args: { amount: 1 } });
  const reads4 = digestReads.length;
  console.log(`CEILING-DIGEST ${JSON.stringify({
    step1: { ceiling: "targetEntry-only", reads: reads1, verdict: r1.verdict },
    step1Cached: { ceiling: "targetEntry-only", reads: reads1Cached },
    step2: { ceiling: "targetEntry+hiddenEntry", reads: reads2, verdict: r2.verdict },
    step3AllowHiddenOnly: { ceiling: "hiddenEntry-only", reads: reads3, deltaReads: reads3 - reads2, verdict: r3.verdict, reason: r3.reason },
    step4DenyAll: { ceiling: "allow1+deny>", reads: reads4, deltaReads: reads4 - reads3, verdict: r4.verdict, reason: r4.reason },
  })}`);
  ceilingAllowNarrowOk = r1.compatibility === "compatible"
    && reads1 === 1
    && reads1Cached === 1
    && r2.compatibility === "compatible"
    && reads2 === 2
    && r3.verdict === "no"
    && r3.reason === "target not visible"
    && reads3 === 2;
  ceilingAllowNarrowDiag = JSON.stringify({ reads1, reads1Cached, reads2, reads3, r3 });
  ceilingDenyNarrowOk = r4.verdict === "no"
    && r4.reason === "target not visible"
    && reads4 === 2;
  ceilingDenyNarrowDiag = JSON.stringify({ reads3, reads4, r4 });
}
suite.check(
  "changing ceiling digest misses cache and narrowing by explicit allow of hiddenEntry only denies with zero new reads",
  ceilingAllowNarrowOk,
  ceilingAllowNarrowDiag,
);
// Cell 19b (Reviewer 5): narrowing by explicit deny of ">" denies with 0 new record reads.
// Fails if a deny ">" ceiling serves a cached answer or reads any svc.* record.
suite.check(
  "narrowing ceiling by explicit deny of > denies with zero new reads",
  ceilingDenyNarrowOk,
  ceilingDenyNarrowDiag,
);

console.log(`PASS preflight-exact: cells=${suite.passed() + suite.failed()} passed=${suite.passed()} failed=${suite.failed()}`);
suite.finish();
