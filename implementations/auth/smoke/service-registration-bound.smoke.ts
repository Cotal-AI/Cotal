/** The public registration's artifact count and the approved replay's exact effect-credential fit. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mock } from "node:test";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic } from "@nats-io/nkeys";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import {
  MAX_MINTED_JWT_BYTES, SERVICE_CALLER_PAYLOAD_FLOOR,
  buildClusterArtifacts, buildClusterDocument, canonicalJson, contractArtifactCanonicalBytes,
  compileContract, contractDigest, contractRefToHex, contractStoreContext, epAuthBucket, fetchContractArtifact,
  mintCreds, nativeNkeySigner, newIdentity, parseServiceAuthorityRequest, parseServiceAuthorityResult,
  serviceContractTable, setupSpaceStreams, type ContractStoreContext, type ServiceAuthorityRequest,
  type ServiceRegistration,
} from "@cotal-ai/core";
import { privateUserHome } from "@cotal-ai/smoke-kit";
import { openAuthorityClient, serviceHostEffectGrants, serviceHostEffectLabel } from "../src/authority-client.js";
import { deriveOwnerForIdpSubject } from "../src/derive.js";
import { grantActor } from "../src/ledger.js";
import { postRemoteServiceAuthority } from "../src/service-authority-client.js";
import { mintServiceCallerPayloadObserverCreds } from "../src/service-caller-payload-bootstrap.js";
import { serviceAuthorityEngineRequestId } from "../src/service-endpoint-authority.js";
import { assignmentKey, intentIndexKey, intentKey, opKey, serviceHostOperationId } from "../src/service-host-kernel.js";
import { serviceHostScopeKeys, type ServiceHostScopeTarget } from "../src/service-host-ops.js";
import { startAuthService, type AuthServiceHandle } from "../src/service-host.js";
import { ensurePinnedIdp, loadOwnerSecret } from "../src/store.js";
import { startHostedAuthFixture, type HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { checks } from "./_service-custody-fixture.js";

privateUserHome();
const c = checks();
const rid = () => randomBytes(16).toString("hex");
const COUNT_REFUSAL = "service-endpoint authority: contractArtifacts must be a bounded nonempty array";
const SCHEMA_MARKER = "registration-bound-fixture";
type Register = Extract<ServiceAuthorityRequest, { operation: "register" }>;
type WireReply = { status: number; bytes: number; body: Record<string, unknown> };

function makeContract(endpoint: string, schemas: number, commandsPerCluster: number[], schemaBase: number): ServiceRegistration {
  const shape = (n: number) => ({ type: "string", minLength: 1, maxLength: 1000 + schemaBase + n, $comment: SCHEMA_MARKER });
  const rows = [];
  const clusters = [];
  let command = 0;
  for (const count of commandsPerCluster) {
    const group = Array.from({ length: count }, () => {
      const current = command++;
      return { name: `read${String(current).padStart(3, "0")}`, targeted: false, capability: "read",
        input: shape((2 * current) % schemas), output: shape((2 * current + 1) % schemas) };
    });
    rows.push(...group);
    clusters.push(buildClusterArtifacts(buildClusterDocument(`${endpoint}.c${clusters.length}`, 1, group)));
  }
  const schemaArtifacts = serviceContractTable(rows).artifactValues();
  assert.equal(schemaArtifacts.length, 2 * schemas, "fixture declares every distinct schema");
  return { clusterDigests: clusters.map((cluster) => cluster.closureDigest),
    contractArtifacts: [...clusters.flatMap(({ manifest, document }) => [manifest, document]), ...schemaArtifacts] };
}

/** Ask the installed parser for the count to print on this run. Other shape checks must pass. */
function parserLimit(request: Register): number {
  const clusters = request.registration.clusterDigests.length;
  let low = 1, high = Math.max(65 * clusters, 2 * clusters + 512) + 1;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    const contractArtifacts = Array.from({ length: mid }, (_, fixture) => ({ fixture }));
    try { parseServiceAuthorityRequest({ ...request, registration: { ...request.registration, contractArtifacts } }); low = mid; }
    catch (error) {
      assert.equal((error as Error).message, COUNT_REFUSAL, "only the count may reject the parser probe");
      high = mid;
    }
  }
  return low;
}

function refusal(reply: WireReply): string {
  return String(reply.body.error ?? reply.body.message ?? reply.body.detail ?? reply.body.reason ?? "");
}

function printCell(label: string, schemas: number, request: Register, allowed: number, reply: WireReply, extra = ""): void {
  console.log(`REGBOUND ${label} schemas=${schemas} artifacts=${request.registration.contractArtifacts.length} allowed=${allowed}`
    + ` bytes=${reply.bytes} status=${reply.status} state=${String(reply.body.state)} refusal=${JSON.stringify(refusal(reply))}${extra}`);
}

function operationId(request: Register, owner: string): string {
  const engineId = serviceAuthorityEngineRequestId(request, owner, request, request.operation, request.requestId);
  return serviceHostOperationId(request.space, engineId);
}

/** Measure a real encoded fixture JWT with the approved registration's exact permission shape. */
async function effectSize(request: Register, owner: string, signingSeed: string): Promise<{ jwtBytes: number; permissionBytes: number }> {
  const { space, accountPublicKey, endpoint, instanceId } = request;
  const contract = request.registration.contractArtifacts.map((value) => contractRefToHex(contractDigest(value)));
  const target: ServiceHostScopeTarget = { operation: "serve", serve: "register", operationId: operationId(request, owner),
    owner, endpoint, instanceId, proposalId: null, lifecycleUid: null, contract };
  const keys = serviceHostScopeKeys({ space, accountPublicKey }, target);
  const conn = newIdentity();
  const grants = serviceHostEffectGrants(space, conn.id, keys, { records: keys.records, contract });
  const permissions = { pub: { allow: grants.publish }, sub: { allow: grants.subscribe } };
  const signer = nativeNkeySigner(new TextEncoder().encode(signingSeed));
  try {
    const jwt = await encodeUser(serviceHostEffectLabel(space), fromPublic(conn.id), fromPublic(accountPublicKey), permissions,
      { signer, exp: Math.floor(Date.now() / 1000) + 60 });
    return { jwtBytes: Buffer.byteLength(jwt), permissionBytes: Buffer.byteLength(JSON.stringify(permissions)) };
  } finally { signer.clear(); }
}

type SizedRegistration = Awaited<ReturnType<typeof effectSize>> & { request: Register; schemas: number };
async function boundaryPair(make: (schemas: number) => Register, owner: string, signingSeed: string): Promise<[SizedRegistration, SizedRegistration]> {
  const measure = async (schemas: number) => {
    const request = make(schemas);
    return { request, schemas, ...await effectSize(request, owner, signingSeed) };
  };
  let under = await measure(1), over = await measure(128);
  assert(under.jwtBytes <= MAX_MINTED_JWT_BYTES && over.jwtBytes > MAX_MINTED_JWT_BYTES, "fixture brackets the mint limit");
  while (over.schemas - under.schemas > 1) {
    const next = await measure(Math.floor((over.schemas + under.schemas) / 2));
    if (next.jwtBytes <= MAX_MINTED_JWT_BYTES) under = next;
    else over = next;
  }
  return [under, over];
}

/** Count the schema compiler's real meta-validation calls for our fixture schemas. */
function watchCompilation() {
  const requireCore = createRequire(import.meta.resolve("@cotal-ai/core"));
  type MetaValidator = { validateSchema(schema: unknown, throwOrLogError?: boolean): unknown };
  const { Ajv2020 } = requireCore("ajv/dist/2020.js") as { Ajv2020: { prototype: MetaValidator } };
  const proto = Ajv2020.prototype, original = proto.validateSchema;
  assert.equal(typeof original, "function", "installed Ajv has its real meta-validation method");
  let calls = 0;
  const observer = mock.method(proto, "validateSchema", function (this: MetaValidator, schema: unknown, throwOrLogError?: boolean) {
    if ((schema as { $comment?: string } | null)?.$comment === SCHEMA_MARKER) calls++;
    return original.call(this, schema, throwOrLogError);
  });
  return { count: () => calls, restore: () => observer.mock.restore() };
}

async function requestRegister(base: string, token: string, request: Register): Promise<WireReply> {
  const body = JSON.stringify({ request, proof: { kind: "idp", token } });
  const response = await fetch(`${base}/service-endpoint-authority`, {
    method: "POST", headers: { "content-type": "application/json" }, body,
  });
  return { status: response.status, bytes: Buffer.byteLength(body), body: await response.json() as WireReply["body"] };
}

async function approve(host: NonNullable<AuthServiceHandle["serviceEndpointHost"]>, owner: string, endpoint: string, proposalId: string): Promise<void> {
  const common = { v: 1, kind: "service-endpoint-host" } as const;
  const operator = { kind: "operator", auditId: "fixture-operator" } as const;
  const binding = await host({ ...common, requestId: rid(), operation: "name-bind", granter: operator,
    input: { endpoint, owner, expectedRevision: 0, claimReference: "fixture-verified-namespace" } });
  assert(binding.state === "bound", `fixture name bind: ${JSON.stringify(binding)}`);
  const proposal = await host({ ...common, requestId: rid(), operation: "proposal-read", granter: operator, input: { proposalId } });
  assert(proposal.state === "present", `fixture proposal read: ${JSON.stringify(proposal)}`);
  const approval = await host({ ...common, requestId: rid(), operation: "decide", granter: { kind: "owner", owner },
    input: { proposalId, expectedProposalRevision: proposal.record.revision, expectedNameRevision: binding.binding.revision,
      decision: "approve", callerCeiling: [] } });
  assert(approval.state === "approved", `fixture owner approval: ${JSON.stringify(approval)}`);
}

async function completeRegistration(on: AuthServiceHandle, store: ContractStoreContext, owner: string, token: string, request: Register, first: WireReply) {
  if (first.status !== 202 || first.body.state !== "approval-required" || typeof first.body.proposalId !== "string")
    return { reply: first, phase: "proposal", parsed: false, readBack: 0, ok: false };
  await approve(on.serviceEndpointHost!, owner, request.endpoint, first.body.proposalId);
  const reply = await requestRegister(on.publicUrl!, token, request);
  if (reply.status !== 200 || reply.body.state !== "registered") return { reply, phase: "replay", parsed: false, readBack: 0, ok: false };
  const expected = request.registration.contractArtifacts;
  const artifacts = await Promise.all(expected.map(async (value) => {
    const bytes = await fetchContractArtifact(store, contractRefToHex(contractDigest(value)), { lastOnly: true });
    return bytes !== undefined && Buffer.from(bytes).equals(contractArtifactCanonicalBytes(value));
  }));
  const readBack = artifacts.filter(Boolean).length;
  try {
    const parsed = parseServiceAuthorityResult(reply.body, request);
    return { reply, phase: "replay", parsed: true, readBack, ok: parsed.state === "registered"
      && parsed.witness.registrationRequestId === request.requestId
      && canonicalJson(parsed.snapshot.contractArtifacts) === canonicalJson(expected) && readBack === expected.length };
  } catch (error) {
    return { reply, phase: "replay", parsed: false, readBack, ok: false, parseError: (error as Error).message };
  }
}

async function absentRegistration(jsm: JetStreamManager, request: Register, owner: string): Promise<boolean> {
  const id = operationId(request, owner);
  const bucket = epAuthBucket(request.space);
  const keys = [opKey(id), intentKey(id), intentIndexKey(request.endpoint, request.instanceId), assignmentKey(request.endpoint, request.instanceId)];
  const entries = await Promise.all(keys.map((key) =>
    jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` })));
  return entries.every((entry) => entry === null);
}

const signing = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(signing.publicKey), kid: "regbound-idp" };
const idp = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/auth/jwks") return void res.end(JSON.stringify({ keys: [jwk] }));
  res.writeHead(404); res.end("{}");
});
let fixture: HostedAuthFixture | undefined, auth: AuthServiceHandle | undefined;
let harness: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
try {
  await new Promise<void>((resolve, reject) => {
    idp.once("error", reject);
    idp.listen(0, "127.0.0.1", resolve);
  });
  const address = idp.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const idpUrl = `${origin}/api/auth`;
  // Long enough to reach the fit boundary with small, self-contained schemas on the stock broker.
  fixture = await startHostedAuthFixture(`regbound-${"x".repeat(66)}`, 1, { maxPayload: SERVICE_CALLER_PAYLOAD_FLOOR, idpUrl });
  const [account] = fixture.accounts;
  const { space, accountPublicKey, stateDir, store: secretStore } = account;
  const { servers } = fixture;
  await setupSpaceStreams({ servers, space, creds: await mintCreds(account.auth, newIdentity(), "provisioner") });
  const signingSeed = account.auth.account.signingSeed!;
  ensurePinnedIdp(stateDir, idpUrl);
  const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(secretStore, space))!, origin, "user-a");
  grantActor(stateDir, { owner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
  const on = auth = await startAuthService({ context: { accountPublicKey, lifecycleUid: "life-0" }, space, servers,
    store: secretStore, storeIdentity: secretStore.identity, stateDir, publicFace: { port: 0, trustedProxy: false },
    serviceEndpoints: { startup: { kind: "normal" }, callerPayload: {
      observerCreds: () => mintServiceCallerPayloadObserverCreds({ pub: account.auth.sys.pub, signingSeed: account.auth.sys.signingSeed! }),
    } } });
  harness = await openAuthorityClient({ server: servers, space, dataAccount: { pub: accountPublicKey, signingSeed },
    label: `harness:${space}`, grants: (id) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
  const jsm = await jetstreamManager(harness.nc);
  const artifactStore = await contractStoreContext(harness.nc, space);
  const token = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin)
    .setSubject("user-a").setIssuedAt().setExpirationTime("5m").sign(signing.privateKey);

  const make = (name: string, schemas: number, commands: number[], schemaBase: number): Register => {
    const endpoint = `org.example.${name}`;
    return { v: 1, kind: "service-endpoint-authority", operation: "register", requestId: rid(), space, accountPublicKey,
      endpoint, instanceId: rid(), expected: { state: "unregistered" }, registration: makeContract(endpoint, schemas, commands, schemaBase) };
  };
  const submit = (request: Register) => requestRegister(on.publicUrl!, token, request);
  const finish = (request: Register, first: WireReply) => completeRegistration(on, artifactStore, owner, token, request, first);

  const a = make("a", 32, [16], 0), allowed = parserLimit(a);
  const proposal = await submit(a);
  printCell("a", 32, a, allowed, proposal);
  c.check("a: 32 schemas in one cluster are admitted to a proposal", proposal.status === 202 && proposal.body.state === "approval-required");

  const b = make("b", 40, [44], 100);
  assert((await effectSize(b, owner, signingSeed)).jwtBytes <= MAX_MINTED_JWT_BYTES, "the reported contract fits the fixture broker");
  const full = await finish(b, await submit(b));
  printCell("b", 40, b, allowed, full.reply, ` phase=${full.phase} parsed=${full.parsed} readBack=${full.readBack}`);
  c.check("b: 44 commands and 40 schemas in one cluster finish with a parsed reply and every artifact stored", full.ok, full.parseError);

  const [under, over] = await boundaryPair((schemas) => make("c", schemas, [Math.ceil(schemas / 2)], 200), owner, signingSeed);
  assert(under.jwtBytes <= MAX_MINTED_JWT_BYTES && over.jwtBytes > MAX_MINTED_JWT_BYTES);
  assert.equal(over.request.registration.contractArtifacts.length, under.request.registration.contractArtifacts.length + 2);
  const watch = watchCompilation();
  const size = (cell: SizedRegistration) => ` permissionsBytes=${cell.permissionBytes} jwtFits=${cell.jwtBytes <= MAX_MINTED_JWT_BYTES} jwtLimit=${MAX_MINTED_JWT_BYTES}`;
  try {
    compileContract({ root: { type: "string", $comment: SCHEMA_MARKER } });
    assert(watch.count() > 0, "the observer sees the installed core compiler");
    const beforeUnder = watch.count();
    const first = await submit(under.request), compiledUnder = watch.count() - beforeUnder;
    const fitted = await finish(under.request, first);
    printCell("c-under", under.schemas, under.request, allowed, fitted.reply, size(under)
      + ` phase=${fitted.phase} parsed=${fitted.parsed} readBack=${fitted.readBack} compiled=${compiledUnder}`);
    c.check("c-under: the largest fitting registration finishes and the schema observer sees the compiler", fitted.ok && compiledUnder > 0, fitted.parseError);

    const before = watch.count();
    const refused = await submit(over.request), compiledOver = watch.count() - before;
    const absent = await absentRegistration(jsm, over.request, owner);
    const freshToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin)
      .setSubject("user-a").setJti(rid()).setIssuedAt().setExpirationTime("5m").sign(signing.privateKey);
    let clientDenied = false;
    let clientError: string | undefined;
    try {
      const result = await postRemoteServiceAuthority(on.publicUrl!, { request: over.request, proof: { kind: "idp", token: freshToken } });
      clientDenied = result.state === "denied" && result.reason === "registration-too-large";
    } catch (error) { clientError = (error as Error).message; }
    const stillAbsent = await absentRegistration(jsm, over.request, owner), compiledAfter = watch.count() - before;
    printCell("c-over", over.schemas, over.request, allowed, refused, size(over)
      + ` absent=${absent && stillAbsent} compiled=${compiledAfter} clientDenied=${clientDenied}`);
    c.check("c-over: the next registration is refused before approval, compilation and any operation write",
      refused.status === 422 && refused.body.state === "denied" && refused.body.reason === "registration-too-large"
      && !Object.hasOwn(refused.body, "proposalId") && absent && compiledOver === 0 && clientDenied && stillAbsent && compiledAfter === 0, clientError);
  } finally { watch.restore(); }

  const stray = make("d-stray", 1, [1], 400);
  stray.registration.contractArtifacts.push({ fixture: "unclaimed" });
  const invalid = await submit(stray);
  printCell("d-stray", 1, stray, allowed, invalid);
  c.check("d-stray: an unclaimed artifact is refused as closure-invalid",
    invalid.status === 422 && invalid.body.state === "denied" && invalid.body.reason === "closure-invalid");

  const excess = make("d-count", 1, [1], 500);
  const overCount = Math.max(65, 2 + 512) + 1;
  while (excess.registration.contractArtifacts.length < overCount) {
    excess.registration.contractArtifacts.push({ fixture: excess.registration.contractArtifacts.length });
  }
  const bounded = await submit(excess);
  printCell("d-count", 1, excess, allowed, bounded);
  c.check("d-count: one entry over the new count is still refused by the parser", bounded.status === 400 && refusal(bounded) === COUNT_REFUSAL);

  const e = make("e", 40, [22, 22], 600), several = await finish(e, await submit(e));
  printCell("e", 40, e, parserLimit(e), several.reply, ` phase=${several.phase} parsed=${several.parsed} readBack=${several.readBack}`);
  c.check("e: a two-cluster registration within today's count still finishes with a parsed reply and every artifact stored", several.ok, several.parseError);
  assert.equal(await absentRegistration(jsm, e, owner), false, "the completed registration is present");
  const unsent = make("unsent", 1, [1], 700);
  assert.equal(await absentRegistration(jsm, unsent, owner), true, "the unsent registration is absent");
} finally {
  await Promise.allSettled([harness?.close(), auth?.close()]);
  await fixture?.close();
  idp.closeAllConnections();
  await new Promise<void>((resolve) => idp.close(() => resolve()));
}

c.finish();
if (c.failed) process.exitCode = 1;
