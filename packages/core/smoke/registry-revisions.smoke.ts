import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Kvm } from "@nats-io/kv";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  DEV_OWNER, EpEnvelopeError, buildClusterArtifacts, buildClusterDocument, contractArtifactCanonicalBytes,
  contractStoreContext, createEndpointStreams, deriveReplySubject, epIssuedServeFilter, isReachable,
  mintGeneration, mintLifecycleUid, parseEpSubject, publishContractArtifact, resolveService, serviceContractTable,
} from "../src/index.js";
import * as registry from "../src/registry-contract.js";
import * as client from "../src/registry-client.js";

const source = "recorded-ceiling-and-see";
const page = { rows: [], source };
const endpoint = "example.service";
const digest = `sha256:${"a".repeat(64)}`;
const instance = { instanceId: mintLifecycleUid(), state: null, artifacts: "verified", protocol: { v: 1 } };
const declaration = { name: "status", class: "ephemeral", targeted: false, capability: "example.status", inputDigest: digest, outputDigest: digest };
const command = { name: "status", declarations: [declaration] };
const hidden = { endpoint, owner: DEV_OWNER, instances: [instance], commands: [command] };
const visible = { ...hidden, instances: [{ ...instance, clusterDigests: [digest] }], commands: [] };

test("revision 2 is separate and endpoints has a closed source", () => {
  assert.ok(registry.REGISTRY_CONTRACTS_V2, "revision-2 contract is missing");
  assert.equal(registry.registryClusterDocument().revision, 1);
  assert.equal(registry.registryClusterArtifacts().closureDigest, "sha256:8fbeaeeb8032e77f4072fc100f99329d486d4f93209285d982fc43c7190c9c0c");
  assert.deepEqual(Object.keys(registry.REGISTRY_CONTRACTS), ["endpoints"]);
  const legacy = registry.REGISTRY_CONTRACTS.endpoints!;
  const current = registry.REGISTRY_CONTRACTS_V2.endpoints!;
  assert.equal(legacy.input.closureDigest, current.input.closureDigest);
  assert.notEqual(legacy.output.closureDigest, current.output.closureDigest);
  assert.equal(legacy.output.validate(page), false);
  for (const known of [source, "recorded-ceiling", "no-permission-system"])
    assert.equal(current.output.validate({ rows: [], source: known }), true);
  assert.equal(current.output.validate({ rows: [], source: "unknown" }), false);
  assert.equal(registry.registryClusterDocumentV2().revision, 2);
  assert.deepEqual(registry.REGISTRY_RESOLVE_GRANT, { endpoint: "registry", command: "resolve" });
  assert.deepEqual(registry.registryClusterDocumentV2().commands.map(({ name, capability, class: kind, targeted }) =>
    [name, capability, kind, targeted]), [["endpoints", "registry.endpoints", "ephemeral", false], ["resolve", "registry.resolve", "ephemeral", false]]);
});

test("resolve accepts only the closed visibility and reserved row shapes", () => {
  const resolve = registry.REGISTRY_CONTRACTS_V2?.resolve;
  assert.ok(resolve, "revision-2 resolve contract is missing");
  assert.equal(resolve.input.validate({ endpoint }), true);
  assert.equal(resolve.input.validate({ endpoint, after: endpoint }), false);
  for (const bad of ["example..service", "example.-service", "example-.service", "service."])
    assert.equal(resolve.input.validate({ endpoint: bad }), false);
  const answer = (row: unknown) => ({ rows: [row], source });
  const { owner: _owner, ...reserved } = { ...visible, endpoint: "registry" };
  const journal = { ...declaration, class: "journal", targeted: true, modes: ["owner"], effect: "write", action: true,
    admissionCeiling: { maxBytes: 1024, maxDepth: 8, maxItems: 64 }, readinessDeadlineMs: 0 };
  const withDeclaration = (decl: unknown) => ({ ...hidden, commands: [{ ...command, declarations: [decl] }] });
  const withProtocolV2 = { ...withDeclaration(journal), instances: [{ ...instance, protocol: { v: 2 } }] };
  const mixed = { ...withProtocolV2, instances: [instance, { ...withProtocolV2.instances[0]!, instanceId: mintLifecycleUid() }] };
  for (const row of [hidden, visible, reserved, withProtocolV2, mixed, { ...hidden, instances: [], commands: [{ ...command, declarations: [] }] }])
    assert.equal(resolve.output.validate(answer(row)), true, JSON.stringify(row));
  const invalid = [
    { ...hidden, commands: [] },
    { ...hidden, instances: visible.instances },
    { ...hidden, instances: [{ ...instance, protocol: { v: 3 } }] },
    { ...hidden, instances: [{ ...instance, epoch: 0 }] },
    { ...hidden, instances: [{ ...instance, protocol: { v: 1, epoch: 0 } }] },
    { ...hidden, unprojected: [] },
    { ...hidden, commands: [{ ...command, forms: [] }] },
    { ...hidden, commands: [{ ...command, instances: [instance.instanceId] }] },
    withDeclaration({ ...declaration, authorities: ["self"] }),
    withDeclaration({ ...declaration, document: {} }),
    withDeclaration({ ...declaration, inputDigest: "bogus" }),
    withDeclaration({ ...declaration, targeted: true }),
    withDeclaration({ ...declaration, modes: ["owner"] }),
    withDeclaration({ ...declaration, effect: "read" }),
    { ...hidden, instances: [] },
    { ...hidden, instances: [{ ...instance, artifacts: "missing" }] },
    { ...hidden, commands: [{ ...command, declarations: [declaration, declaration] }] },
    { ...hidden, instances: [instance, { ...mixed.instances[1]!, artifacts: "invalid" }], commands: withProtocolV2.commands },
    withDeclaration({ ...journal, admissionCeiling: { ...journal.admissionCeiling, leaked: true } }),
    { ...visible, endpoint: "registry" },
    { ...reserved, instances: [] },
    { ...reserved, endpoint },
    { ...visible, epoch: 0 },
  ];
  for (const row of invalid) assert.equal(resolve.output.validate(answer(row)), false, JSON.stringify(row));
  for (const bad of [{ rows: [], source }, { rows: [hidden, hidden], source }, { ...answer(hidden), next: endpoint }, { rows: [hidden], source: "recorded-ceiling" }])
    assert.equal(resolve.output.validate(bad), false, JSON.stringify(bad));
});

test("registry client uses verified describe digests over a live broker", async (t) => {
  const space = "registry-revisions";
  const port = await freePort(), servers = `nats://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const broker = spawn("nats-server", ["-js", "-sd", dir, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
  const release = teardownOnSignal(broker, dir);
  t.after(async () => { await killAndAwaitExit(broker); rmSync(dir, { recursive: true, force: true }); release(); });
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  const nc = await connect({ servers });
  t.after(() => nc.close());
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), space);
  const store = await contractStoreContext(nc, space);
  const [input, , oldOutput] = registry.registryContractArtifactValues() as [unknown, unknown, { properties: Record<string, unknown> }];
  const newOutput = { ...oldOutput, properties: { ...oldOutput.properties, source: { enum: ["recorded-ceiling", "no-permission-system", source] } } };
  const responder = { instanceId: mintLifecycleUid(), epoch: 0 };
  const caller = { owner: DEV_OWNER, actor: "caller", uid: mintLifecycleUid(), generation: mintGeneration(Math.floor(Date.now() / 1000) + 60) };
  const describe = (deadlineMs: number, signal?: AbortSignal) => resolveService(nc, space, "registry", caller, { deadlineMs, signal });
  const ask = { nc, caller };
  let published = 0;
  async function advertise(document: ReturnType<typeof buildClusterDocument>, artifacts: unknown[], answer?: Record<string, unknown>) {
    const cluster = buildClusterArtifacts(document);
    for (const value of [...artifacts, document, cluster.manifest])
      await publishContractArtifact(store, contractArtifactCanonicalBytes(value));
    const filter = epIssuedServeFilter(space, "one", "registry");
    const sub = nc.subscribe(answer ? filter : filter.replace(/>$/, "describe.>"), { callback: (err, msg) => {
      assert.ifError(err);
      const request = parseEpSubject(msg.subject);
      assert.ok(request?.plane === "request");
      if (request.command !== "describe") published++;
      const body = msg.json<{ id: string }>();
      const reply = request.command === "describe" ? { ok: true, data: { public: true, descriptor: {
        endpoint: "registry", owner: DEV_OWNER, protocol: { v: 1 }, clusters: [{ digest: cluster.closureDigest, commands: document.commands.map(c => c.name) }],
      } } } : answer;
      nc.publish(deriveReplySubject(space, request, responder), JSON.stringify({ v: 1, id: body.id, ...reply }));
    } });
    await nc.flush();
    return sub;
  }
  for (const variant of ["v1", "v2", "unknown-output", "unknown-input"] as const) {
    await t.test(`endpoints: ${variant}`, async () => {
      const output = variant === "v1" ? oldOutput : variant === "unknown-output" ? { ...newOutput, title: "unknown" } : newOutput;
      const row = { name: "endpoints", capability: "registry.endpoints", targeted: false, input: variant === "unknown-input" ? { type: "object" } : input, output };
      const data = variant === "v1" ? { rows: [], source: "recorded-ceiling" } : page;
      const table = serviceContractTable([row]);
      const sub = await advertise(buildClusterDocument("ai.cotal.registry", variant === "v1" ? 1 : 2, [row]), table.artifactValues(), { ok: true, data });
      try {
        const before = published;
        const call = () => client.listRegistryEndpoints(space, describe, ask, {}, { deadlineMs: 2000 });
        if (variant.startsWith("unknown-")) {
          await assert.rejects(call, (e: unknown) => e instanceof EpEnvelopeError && e.code === "contract-mismatch");
          assert.equal(published, before);
        } else {
          const result = await call();
          assert.deepEqual(!result.unbound && result.page, data);
          assert.equal(published, before + 1);
          if (variant === "v1") {
            await assert.rejects(() => client.resolveRegistryEndpoint(space, describe, ask, { endpoint }), { code: "unavailable", outcome: "not-executed" });
            assert.equal(published, before + 1);
          }
        }
      } finally { sub.unsubscribe(); await nc.flush(); }
    });
  }
  const data = { rows: [hidden], source };
  const refusal = { code: "permission-denied", message: "not visible" };
  for (const variant of ["answer", "fixed-refusal", "wrong-endpoint", "extra-field", "wrong-declaration"] as const) {
    await t.test(`resolve: ${variant}`, async () => {
      const answer = variant === "fixed-refusal" ? { ok: false, error: refusal } : { ok: true, data: {
        ...data, rows: [{ ...hidden, ...(variant === "wrong-endpoint" ? { endpoint: "example.other" } : {}),
          ...(variant === "extra-field" ? { clusterDigests: [digest] } : {}),
          ...(variant === "wrong-declaration" ? { commands: [{ ...command, declarations: [{ ...declaration, name: "other" }] }] } : {}) }],
      } };
      const sub = await advertise(registry.registryClusterDocumentV2(), registry.registryContractArtifactValuesV2(), answer);
      try {
        const call = () => client.resolveRegistryEndpoint(space, describe, ask, { endpoint }, { deadlineMs: 2000 });
        if (variant === "wrong-endpoint" || variant === "extra-field" || variant === "wrong-declaration") await assert.rejects(call, { code: "internal" });
        else {
          const result = await call();
          assert.deepEqual(result.resolution, variant === "answer" ? data : undefined);
          if (variant === "fixed-refusal") assert.deepEqual(result.reply.reply.error, refusal);
        }
      } finally { sub.unsubscribe(); await nc.flush(); }
    });
  }
  await t.test("resolve: advertised without a subscriber", async () => {
    const sub = await advertise(registry.registryClusterDocumentV2(), registry.registryContractArtifactValuesV2());
    try {
      await assert.rejects(() => client.resolveRegistryEndpoint(space, describe, ask, { endpoint }), {
        code: "unavailable", outcome: "not-executed", message: /no responder/,
      });
    } finally { sub.unsubscribe(); await nc.flush(); }
  });
});
