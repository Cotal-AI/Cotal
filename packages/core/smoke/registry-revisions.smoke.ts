import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Kvm } from "@nats-io/kv";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  CotalEndpoint, DEV_OWNER, EP_BIND_REFUSED, EpEnvelopeError, EpReplyCurrencyError, acceptedBucket, buildClusterArtifacts, buildClusterDocument, contractArtifactCanonicalBytes,
  contractStoreContext, createEndpointStreams, deriveReplySubject, describeEndpoint, ensureIssuedStores,
  epInstanceServeFilter, epIssuedInstanceServeFilter, epIssuedServeFilter, epRequestGrantRows, epServeFilter, importNativeSubjectPermissions, invokeCommand, isReachable,
  listingAcceptedToken, mintGeneration, mintLifecycleUid, parseEpSubject, publishContractArtifact, resolveService,
  serviceContractTable, unansweredRequest, writeAcceptedRow,
} from "../src/index.js";
import type { NatsConnection } from "@nats-io/transport-node";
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

test("endpoint discovery after a broker-refused class describe", async (t) => {
  const space = "registry-fallback";
  const responder = { instanceId: mintLifecycleUid(), epoch: 5 };
  const other = { instanceId: mintLifecycleUid(), epoch: 7 };
  const port = await freePort(), servers = `nats://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const classRail = epIssuedServeFilter(space, "one", endpoint);
  const registryRail = epIssuedServeFilter(space, "one", "registry");
  const deniedClass = [classRail, epServeFilter(space, "one", endpoint), epIssuedServeFilter(space, "one", "manager")];
  const deniedInstanceDescribe = `cotal.${space}.ep.inst.example_service.*.describe.>`;
  const classInspect = epServeFilter(space, "one", endpoint).replace(/>$/, "inspect.>");
  const pinnedInspect = epInstanceServeFilter(space, endpoint, responder.instanceId).replace(/>$/, "inspect.owner.allowed.>");
  const deniedCache = [epServeFilter(space, "one", endpoint).replace(/>$/, "describe.>"),
    epInstanceServeFilter(space, endpoint, responder.instanceId).replace(/>$/, "inspect.owner.another.>")];
  const config = join(dir, "nats.conf");
  writeFileSync(config, `authorization { users: [
    {user: server, password: server},
    {user: caller, password: caller, permissions: {publish: {deny: ${JSON.stringify([
      ...deniedClass,
      epIssuedInstanceServeFilter(space, endpoint, other.instanceId), epInstanceServeFilter(space, endpoint, other.instanceId),
    ])}}}},
    {user: old, password: old, permissions: {publish: {deny: ${JSON.stringify([...deniedClass, registryRail.replace(/>$/, "resolve.>")])}}}}
    {user: classonly, password: classonly, permissions: {publish: {deny: ${JSON.stringify([epServeFilter(space, "one", endpoint).replace(/>$/, "describe.>"), deniedInstanceDescribe])}}}},
    {user: cached, password: cached, permissions: {publish: {deny: ${JSON.stringify(deniedCache)}}}}
  ] }`);
  const broker = spawn("nats-server", ["-c", config, "-js", "-sd", dir, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
  const release = teardownOnSignal(broker, dir);
  t.after(async () => { await killAndAwaitExit(broker); rmSync(dir, { recursive: true, force: true }); release(); });
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  const nc = await connect({ servers, user: "server", pass: "server" });
  const callerNc = await connect({ servers, user: "caller", pass: "caller" });
  t.after(async () => { await callerNc.close(); await nc.close(); });
  const jsm = await jetstreamManager(nc), kvm = new Kvm(nc);
  await createEndpointStreams(jsm, kvm, space);
  await ensureIssuedStores(jsm, kvm, space);
  const store = await contractStoreContext(nc, space);
  const triple = { owner: DEV_OWNER, actor: "caller", uid: mintLifecycleUid() };
  const endpointClient = new CotalEndpoint({ space, servers, lifecycleUid: triple.uid, card: { id: triple.actor, name: triple.actor, kind: "agent" } });
  const state = endpointClient as unknown as { identity: { connId: string; acceptedToken?: string }; cred: { presentedExp?: number }; conn: {
    issuedGeneration?: string;
    nc?: NatsConnection; watchDeletePermissions: WeakMap<object, () => ReturnType<typeof importNativeSubjectPermissions>["publish"]>;
  } };
  const listing = { connId: state.identity.connId, exp: Math.floor(Date.now() / 1000) + 60 };
  // Attach the fixture's authenticated transport without provisioning an unrelated agent profile.
  state.conn.nc = callerNc;
  state.cred.presentedExp = listing.exp;
  const caller = { ...triple, generation: mintGeneration(listing.exp) };
  const resolveRows = epRequestGrantRows(space, registry.REGISTRY_RESOLVE_GRANT, caller);
  const presentedPublish = importNativeSubjectPermissions({ pub: { deny: deniedClass } }).publish;
  const withoutResolve = importNativeSubjectPermissions({ pub: { deny: resolveRows } }).publish;
  state.conn.watchDeletePermissions.set(callerNc, () => presentedPublish);
  await writeAcceptedRow(await kvm.open(acceptedBucket(space)), listingAcceptedToken(listing.connId, listing.exp), { space, ...caller });
  const status = { name: "status", capability: "example.status", targeted: false, input: { type: "null" }, output: { type: "null" } };
  const run = { ...status, name: "run", capability: "example.run" };
  const targeted = { ...status, name: "inspect", capability: "example.inspect", targeted: true, modes: ["self", "owner"] as const };
  const serviceDoc = buildClusterDocument("example.service", 1, [status, run, targeted]);
  const registryDoc = registry.registryClusterDocumentV2();
  async function publish(document: typeof serviceDoc, artifacts: unknown[]) {
    const cluster = buildClusterArtifacts(document);
    for (const value of [...artifacts, document, cluster.manifest])
      await publishContractArtifact(store, contractArtifactCanonicalBytes(value));
    return [{ digest: cluster.closureDigest, commands: document.commands.map(c => c.name) }];
  }
  const serviceClusters = await publish(serviceDoc, serviceContractTable([status, run, targeted]).artifactValues());
  const registryClusters = await publish(registryDoc, registry.registryContractArtifactValuesV2());
  const registryResponder = { instanceId: mintLifecycleUid(), epoch: 11 };
  let currencyReplica: { from: typeof responder; transport: NatsConnection } | undefined;
  let repairCurrencySplit = false;
  const attempts = { classDescribe: 0, registryDescribe: 0, resolve: 0, pinned: [] as string[], calls: 0 };
  type RequestBody = { id: string; args?: { answeredBy?: string }; bind?: typeof responder };
  function serve(filter: string, from: typeof responder, answer: (command: string, body: RequestBody) => object | undefined,
    routeReply?: (body: RequestBody) => { from: typeof responder; transport: NatsConnection }) {
    return nc.subscribe(filter, { callback: (err, msg) => {
      assert.ifError(err);
      const request = parseEpSubject(msg.subject);
      assert.ok(request?.plane === "request");
      const body = msg.json<RequestBody>();
      const route = routeReply?.(body) ?? { from, transport: nc };
      const reply = answer(request.command, body);
      if (reply !== undefined) route.transport.publish(deriveReplySubject(space, request, route.from), JSON.stringify({ v: 1, id: body.id, ...reply }));
    } });
  }
  const describe = (name: string, clusters: typeof serviceClusters) => ({ ok: true, data: { public: true, descriptor: {
    endpoint: name, owner: DEV_OWNER, protocol: { v: 1 }, clusters,
  } } });
  const classSub = serve(classRail, responder, () => { attempts.classDescribe++; return describe(endpoint, serviceClusters); });
  const refusingEndpoint = "example.refusing";
  serve(epIssuedServeFilter(space, "one", refusingEndpoint), responder, () => ({
    ok: false, error: { code: "permission-denied", message: "responder refusal", outcome: "not-executed" },
  }));
  function registryDescribe(command: string) {
    assert.equal(command, "describe");
    attempts.registryDescribe++;
    return describe("registry", registryClusters);
  }
  const registryDescribeSub = serve(registryRail.replace(/>$/, "describe.>"), registryResponder, registryDescribe);
  serve(epServeFilter(space, "one", "registry"), registryResponder, registryDescribe,
    () => (repairCurrencySplit ? currencyReplica : undefined) ?? { from: registryResponder, transport: nc });
  function instanceCommand(command: string) {
    if (command === "describe") { attempts.pinned.push(responder.instanceId); return describe(endpoint, serviceClusters); }
    assert.ok(command === "status" || command === "inspect");
    attempts.calls++;
    return { ok: true, data: null };
  }
  serve(epIssuedInstanceServeFilter(space, endpoint, responder.instanceId), responder, instanceCommand);
  serve(epInstanceServeFilter(space, endpoint, responder.instanceId), responder, instanceCommand);
  serve(epIssuedInstanceServeFilter(space, endpoint, other.instanceId), other, () => {
    attempts.pinned.push(other.instanceId);
    return describe(endpoint, serviceClusters);
  });
  const instances = [other, responder].map(({ instanceId }): registry.RegistryResolveInstance =>
    ({ instanceId, state: null, artifacts: "verified", protocol: { v: 1 } }));
  const hiddenRow: registry.RegistryResolveHiddenRow = { endpoint, owner: DEV_OWNER, instances, commands: [{ name: "status", declarations: [serviceDoc.commands[0]!] }] };
  const visibleRow: registry.RegistryResolveVisibleRow = { endpoint, owner: DEV_OWNER, instances: instances.map(value => ({
    ...value, artifacts: "verified", protocol: { v: 1 }, clusterDigests: serviceClusters.map(cluster => cluster.digest),
  })), commands: [] };
  const resolveData = (row: typeof hiddenRow | typeof visibleRow) => ({ ok: true, data: { rows: [row], source } });
  let answer = resolveData(hiddenRow) as object;
  let currencyAnswer: object | undefined;
  let silenceCurrencyRead = false;
  const answeredBy: (string | undefined)[] = [];
  const resolveSub = serve(registryRail.replace(/>$/, "resolve.>"), registryResponder, (_command, body) => {
    attempts.resolve++;
    answeredBy.push(body.args?.answeredBy);
    if (currencyReplica && body.args?.answeredBy !== undefined) {
      const { from } = currencyReplica;
      if (!repairCurrencySplit) {
        repairCurrencySplit = true;
        assert.deepEqual(body.bind, registryResponder);
        return { ok: false, error: { code: "failed-precondition", message: "registry bind split", outcome: "not-executed",
          details: [{ kind: EP_BIND_REFUSED, endpoint: "registry", command: "resolve", boundTo: body.bind, servedBy: from }] } };
      }
      assert.deepEqual(body.bind, from);
      currencyReplica = undefined;
      repairCurrencySplit = false;
    }
    if (silenceCurrencyRead && body.args?.answeredBy !== undefined) return undefined;
    return body.args?.answeredBy === undefined ? answer : currencyAnswer ?? answer;
  }, body => (body.args?.answeredBy !== undefined ? currencyReplica : undefined) ?? { from: registryResponder, transport: nc });
  await nc.flush();
  const resolve = (name = endpoint, opts = {}) => resolveService(callerNc, space, name, caller, { deadlineMs: 2000, presentedPublish, ...opts });
  async function withUnansweredDescribe(run: () => Promise<void>) {
    const abort = new AbortController();
    const endpoint = "example.silent";
    let entered!: () => void;
    const published = new Promise<void>(resolve => { entered = resolve; });
    const sub = nc.subscribe(epIssuedServeFilter(space, "one", endpoint), { callback: () => entered() });
    await nc.flush();
    const pending = assert.rejects(() => describeEndpoint(callerNc, space, endpoint, caller, { signal: abort.signal, deadlineMs: 5000 }), { name: "AbortError" });
    try {
      await Promise.race([published, pending.then(() => assert.fail("the silent describe ended before it published"))]);
      await run();
    } finally {
      abort.abort();
      sub.unsubscribe();
      await pending;
    }
  }
  const brokerDenials: string[] = [];
  const statuses = callerNc.status();
  void (async () => {
    for await (const event of statuses)
      if (event.type === "error" && event.error && "subject" in event.error) brokerDenials.push(String(event.error.subject));
  })();

  await t.test("RB4: hidden row resolves only status and calls the authorized instance", async () => {
    const svc = await resolve();
    assert.deepEqual([...svc.commands.keys()], ["status"]);
    assert.equal(svc.pinnedInstanceId, responder.instanceId);
    assert.deepEqual(svc.responder, responder);
    assert.equal((await invokeCommand(callerNc, space, svc, "status", undefined, {})).reply.ok, true);
    assert.equal(attempts.calls, 1);
    assert.equal(attempts.resolve, 1);
    assert.deepEqual(attempts.pinned, [responder.instanceId]);
  });
  await t.test("visible row preserves discovery and projects the pinned invocation surface", async () => {
    const form: registry.RegistryForm = { rail: "ep.v1", route: "inst", literals: { instanceId: [responder.instanceId] },
      covered: [{ instanceId: responder.instanceId, nonce: "*" }] };
    const entry: registry.RegistryCommand = { name: "status", class: "ephemeral", instances: [responder.instanceId], forms: [form] };
    for (const bad of [
      { ...form, rail: "ep" as const }, { ...form, route: "all" as const },
      { ...form, covered: [{ instanceId: other.instanceId, nonce: "*" }] }, { ...form, mode: "self" },
    ]) {
      answer = resolveData({ ...visibleRow, commands: [{ ...entry, forms: [bad] }] });
      assert.deepEqual([...(await resolve()).commands.keys()], []);
    }
    answer = resolveData({ ...visibleRow, commands: [entry, { ...entry, name: "inspect", forms: [{ ...form, mode: "owner",
      literals: { ...form.literals, targetOwner: ["blocked"] }, covered: [{ instanceId: responder.instanceId, targetOwner: null, nonce: "*" }],
    }] }] });
    const discovered = await describeEndpoint(callerNc, space, endpoint, caller, { presentedPublish });
    assert.deepEqual(discovered.answer.descriptor.clusters[0]?.commands, ["status", "run", "inspect"]);
    const svc = await resolve();
    assert.equal(svc.pinnedInstanceId, responder.instanceId);
    assert.deepEqual([...svc.commands.keys()], ["status", "inspect"]);
    const before = attempts.calls;
    const callTarget = (owner: string) => ({ mode: "owner" as const, owner, actor: "caller", lifecycleUid: triple.uid });
    await assert.rejects(() => invokeCommand(callerNc, space, svc, "inspect", undefined, { target: { mode: "self" } }), { code: "permission-denied", outcome: "not-executed" });
    await assert.rejects(() => invokeCommand(callerNc, space, svc, "inspect", undefined, { target: callTarget("blocked") }), { code: "permission-denied", outcome: "not-executed" });
    assert.equal(attempts.calls, before);
    assert.equal((await invokeCommand(callerNc, space, svc, "inspect", undefined, { target: callTarget("allowed") })).reply.ok, true);
    assert.equal(attempts.calls, before + 1);
    answer = resolveData({ ...visibleRow, commands: [{ ...entry, forms: [{ ...form,
      literals: { ...form.literals, nonce: ["pinnednonce1234567890"] },
      covered: [{ instanceId: responder.instanceId, nonce: "pinnednonce1234567890" }],
    }] }] });
    const nonceRestricted = await resolve();
    await assert.rejects(() => invokeCommand(callerNc, space, nonceRestricted, "status", undefined, {}), { code: "permission-denied", outcome: "not-executed" });
    assert.equal(attempts.calls, before + 1);
  });
  await t.test("an unsupported instance protocol cannot produce a handle", async () => {
    answer = resolveData({ ...hiddenRow, instances: instances.map(value => ({ ...value, protocol: { v: 2 } })) });
    const before = attempts.pinned.length;
    await assert.rejects(() => resolve(), { code: "unsupported-version", outcome: "not-executed" });
    assert.equal(attempts.pinned.length, before);
  });
  await t.test("visible resolution checks instance protocol before sending a pinned describe", async () => {
    const unsupportedId = mintLifecycleUid();
    const deadId = mintLifecycleUid();
    const live = visibleRow.instances[1]!;
    const unsupported = { ...live, instanceId: unsupportedId, protocol: { v: 2 as const } };
    let unsupportedSends = 0;
    const sub = serve(epIssuedInstanceServeFilter(space, endpoint, unsupportedId), { instanceId: unsupportedId, epoch: 19 }, () => {
      unsupportedSends++;
      return describe(endpoint, serviceClusters);
    });
    await nc.flush();
    const before = attempts.pinned.length;
    try {
      answer = resolveData({ ...visibleRow, instances: [unsupported, live] });
      assert.equal((await resolve()).pinnedInstanceId, live.instanceId);
      for (const rows of [[unsupported, { ...live, instanceId: deadId }], [{ ...live, instanceId: deadId }, unsupported]]) {
        answer = resolveData({ ...visibleRow, instances: rows });
        await assert.rejects(() => resolve(), { code: "unavailable", outcome: "not-executed", message: `no describe responder for ${endpoint}` });
      }
      answer = resolveData({ ...visibleRow, instances: [unsupported] });
      await assert.rejects(() => resolve(), { code: "unsupported-version", outcome: "not-executed" });
      await nc.flush();
      assert.equal(unsupportedSends, 0);
      assert.deepEqual(attempts.pinned.slice(before), [live.instanceId]);
    } finally { sub.unsubscribe(); }
  });
  await t.test("a concurrent unanswered describe does not stop failover past a dead instance", async () => {
    const dead = { ...instances[0]!, instanceId: mintLifecycleUid() };
    answer = resolveData({ ...hiddenRow, instances: [dead, instances[1]!] });
    assert.equal((await resolve()).pinnedInstanceId, responder.instanceId);
    await withUnansweredDescribe(async () => {
      const before = brokerDenials.length;
      assert.equal((await resolve()).pinnedInstanceId, responder.instanceId);
      assert.equal(brokerDenials.length, before + 1);
    });
  });
  await t.test("registry discovery reads visible and hidden declarations without a pinned describe", async () => {
    const before = attempts.pinned.length;
    answer = resolveData(visibleRow);
    const visible = await endpointClient.discoverService(endpoint);
    assert.deepEqual([...visible.commands.keys()], ["status", "run", "inspect"]);
    assert.equal(visible.responder, undefined);
    answer = resolveData(hiddenRow);
    const hidden = await endpointClient.discoverService(endpoint);
    assert.deepEqual([...hidden.commands.keys()], ["status"]);
    assert.equal(hidden.responder, undefined);
    assert.equal(attempts.pinned.length, before);
  });
  await t.test("an empty projected invocation handle does not hide discoverable metadata", async () => {
    answer = resolveData(visibleRow);
    const fresh = await endpointClient.discoverService(endpoint, { refresh: true });
    assert.deepEqual([...fresh.commands.keys()], ["status", "run", "inspect"]);
    const projected = await endpointClient.describeService(endpoint);
    assert.equal(projected.commands.size, 0);
    assert.equal(await endpointClient.describeService(endpoint), projected);
    const metadata = (surface: typeof fresh) => [...surface.commands.values()].map(({ contract, ...command }) => ({
      ...command, input: contract.input.closureDigest, output: contract.output.closureDigest,
    }));
    const afterCachedResolve = await endpointClient.discoverService(endpoint);
    assert.deepEqual(metadata(afterCachedResolve), metadata(fresh));
    const refreshed = await endpointClient.discoverService(endpoint, { refresh: true });
    assert.deepEqual(metadata(refreshed), metadata(fresh));
  });
  await t.test("a hidden class-only call remains refused without an instance epoch", async () => {
    const classOnly = await connect({ servers, user: "classonly", pass: "classonly" });
    t.after(() => classOnly.close());
    state.conn.nc = classOnly;
    state.conn.watchDeletePermissions.set(classOnly, () => presentedPublish);
    answer = resolveData(hiddenRow);
    const before = attempts.calls;
    try {
      assert.deepEqual([...(await endpointClient.discoverService(endpoint, { refresh: true })).commands.keys()], ["status"]);
      await assert.rejects(() => endpointClient.invokeService(endpoint, "status"), { code: "permission-denied", outcome: "not-executed" });
      assert.equal(attempts.calls, before);
    } finally { state.conn.nc = callerNc; }
  });
  await t.test("class-only invocation makes one logical post-reply registry read", async () => {
    const classOnly = await connect({ servers, user: "classonly", pass: "classonly" });
    t.after(() => classOnly.close());
    const replica = await connect({ servers, user: "server", pass: "server" });
    t.after(() => replica.close());
    let commandReply = { ok: true, data: null } as object;
    const callSub = serve(epServeFilter(space, "one", endpoint).replace(/>$/, "status.>"), responder, (_command, body) => {
      assert.equal(body.bind, undefined);
      attempts.calls++;
      return commandReply;
    });
    const presented = importNativeSubjectPermissions({ pub: { deny: [
      epServeFilter(space, "one", endpoint).replace(/>$/, "describe.>"), deniedInstanceDescribe,
      epInstanceServeFilter(space, endpoint, responder.instanceId), epInstanceServeFilter(space, endpoint, other.instanceId),
    ] } }).publish;
    state.conn.nc = classOnly;
    state.conn.watchDeletePermissions.set(classOnly, () => presented);
    const ready = { ...instances[1]!, state: "ready", epoch: responder.epoch };
    answer = resolveData({ ...hiddenRow, instances: [ready] });
    const before = attempts.resolve;
    try {
      await nc.flush();
      const call = () => endpointClient.invokeService(endpoint, "status");
      assert.equal((await call()).reply.ok, true);
      assert.equal(attempts.resolve, before + 2);
      assert.deepEqual(answeredBy.slice(-2), [undefined, responder.instanceId]);
      currencyAnswer = resolveData({ ...hiddenRow, instances: [{ ...ready, epoch: ready.epoch + 1 }] });
      await assert.rejects(call, { code: "expired", outcome: "executed", details: [{ kind: "ai.cotal.ep.unbound-responder",
        endpoint, command: "status", answeredBy: responder.instanceId, answeredEpoch: ready.epoch, heldEpoch: ready.epoch + 1,
        reference: "registry", pinned: false }] });
      currencyAnswer = resolveData({ ...hiddenRow, instances: [{ ...ready, state: "exited" }] });
      commandReply = { ok: false, error: { code: "expired", message: "refused", outcome: "not-executed" } };
      await assert.rejects(call, { code: "failed-precondition", outcome: "not-executed" });
      currencyAnswer = { ok: false, error: { code: "permission-denied", message: "not visible", outcome: "not-executed" } };
      commandReply = { ok: true, data: null };
      const beforeRefused = attempts.calls;
      await assert.rejects(call, { code: "failed-precondition", outcome: "executed" });
      assert.equal(attempts.calls, beforeRefused + 1);
      assert.equal(attempts.resolve, before + 8);
      currencyAnswer = undefined;
      currencyReplica = { from: { instanceId: mintLifecycleUid(), epoch: 1 }, transport: replica };
      const beforeSplit = attempts.calls;
      assert.equal((await call()).reply.ok, true);
      assert.equal(attempts.calls, beforeSplit + 1);
      assert.equal(attempts.resolve, before + 11);
      assert.deepEqual(answeredBy.slice(-3), [undefined, responder.instanceId, responder.instanceId]);
      silenceCurrencyRead = true;
      for (const outcome of ["executed", "not-executed"] as const) {
        if (outcome === "not-executed") commandReply = { ok: false, error: { code: "expired", message: "refused", outcome } };
        const beforeDeadline = attempts.calls;
        await assert.rejects(() => endpointClient.invokeService(endpoint, "status", undefined, { deadlineMs: 400 }),
          (error: unknown) => error instanceof EpReplyCurrencyError && error.code === "deadline-exceeded"
            && error.outcome === outcome && !unansweredRequest(error));
        assert.equal(attempts.calls, beforeDeadline + 1);
      }
      assert.deepEqual(answeredBy.slice(-2), [undefined, responder.instanceId]);
      const calls = attempts.calls;
      await assert.rejects(() => endpointClient.invokeService(endpoint, "status", undefined, { follow: true }),
        { code: "failed-precondition", outcome: "not-executed" });
      assert.equal(attempts.calls, calls);
    } finally {
      currencyReplica = undefined;
      repairCurrencySplit = false;
      silenceCurrencyRead = false;
      currencyAnswer = undefined;
      callSub.unsubscribe();
      state.conn.nc = callerNc;
    }
  });
  await t.test("a cached registry pin is reused only for the current target", async () => {
    const cacheNc = await connect({ servers, user: "cached", pass: "cached" });
    t.after(() => cacheNc.close());
    const pinnedDescribe = epInstanceServeFilter(space, endpoint, responder.instanceId).replace(/>$/, "describe.>");
    const presented = importNativeSubjectPermissions({ pub: { allow: [classInspect, pinnedInspect, pinnedDescribe, ...resolveRows] } }).publish;
    const classSub = serve(classInspect, responder, (_command, body) => {
      assert.equal(body.bind, undefined);
      return { ok: true, data: null };
    });
    state.conn.nc = cacheNc;
    state.conn.watchDeletePermissions.set(cacheNc, () => presented);
    answer = resolveData({ ...hiddenRow, instances: [{ ...instances[1]!, state: "ready", epoch: responder.epoch }],
      commands: [{ name: "inspect", declarations: [serviceDoc.commands.find(command => command.name === "inspect")!] }] });
    const call = (owner: string) => endpointClient.invokeService(endpoint, "inspect", undefined,
      { target: { mode: "owner", owner, actor: "caller", lifecycleUid: triple.uid } });
    try {
      await nc.flush();
      const full = await endpointClient.describeService(endpoint, { refresh: true });
      assert.equal(full.pinnedInstanceId, responder.instanceId);
      const before = attempts.resolve;
      assert.equal((await call("allowed")).reply.ok, true);
      assert.equal(attempts.resolve, before);
      assert.equal((await call("another")).reply.ok, true);
      assert.deepEqual(answeredBy.slice(-2), [undefined, responder.instanceId]);
      await endpointClient.discoverService(endpoint, { refresh: true });
      assert.equal((await call("allowed")).reply.ok, true);
      const cached = attempts.resolve;
      assert.equal((await call("allowed")).reply.ok, true);
      assert.equal(attempts.resolve, cached);
      assert.equal((await call("another")).reply.ok, true);
      assert.equal(attempts.resolve, cached + 2);
    } finally {
      classSub.unsubscribe();
      state.conn.nc = callerNc;
      await endpointClient.discoverService(endpoint, { refresh: true });
    }
  });
  await t.test("visible class calls check forms, protocol, declarations and reached readiness in order", async () => {
    const classOnly = await connect({ servers, user: "classonly", pass: "classonly" });
    t.after(() => classOnly.close());
    const filter = epServeFilter(space, "one", endpoint);
    const presented = importNativeSubjectPermissions({ pub: { allow: [filter, ...resolveRows] } }).publish;
    const form: registry.RegistryForm = { rail: "ep", route: "one", literals: { nonce: [] }, covered: [{ nonce: "*" }] };
    const live = { ...visibleRow.instances[1]!, state: "ready", epoch: responder.epoch };
    const sibling = { ...visibleRow.instances[0]!, state: "ready", epoch: other.epoch };
    const entry: registry.RegistryCommand = { name: "status", class: "ephemeral", forms: [form], instances: [live.instanceId] };
    const projected = { ...visibleRow, instances: [live, sibling], commands: [entry] };
    const callSub = serve(filter.replace(/>$/, "status.>"), responder, instanceCommand);
    state.conn.nc = classOnly;
    state.conn.watchDeletePermissions.set(classOnly, () => presented);
    try {
      const before = attempts.calls;
      const call = () => endpointClient.invokeService(endpoint, "status");
      const badDigest = `sha256:${"b".repeat(64)}`;
      const unsupported = { ...sibling, protocol: { v: 2 as const }, clusterDigests: [badDigest] };
      const conflict = { ...status, capability: "example.conflict" };
      const conflictingClusters = await publish(buildClusterDocument("example.conflict", 1, [conflict]), []);
      await nc.flush();
      const cases: [registry.RegistryResolveVisibleRow, string][] = [
        [{ ...projected, instances: [], commands: [] }, "unavailable"],
        [{ ...projected, instances: [live, unsupported], commands: [] }, "not-found"],
        [{ ...projected, instances: [live, unsupported] }, "unsupported-version"],
        [{ ...projected, instances: [{ ...live, state: "exited" }, sibling] }, "unavailable"],
        [{ ...projected, instances: [live, { ...sibling, state: "retired", clusterDigests: conflictingClusters.map(cluster => cluster.digest) }] }, "contract-mismatch"],
        [{ ...projected, commands: [{ ...entry, forms: [{ ...form, literals: { nonce: ["a".repeat(22)] }, covered: [{ nonce: "a".repeat(22) }] }] }] }, "permission-denied"],
      ];
      for (const [row, code] of cases) {
        answer = resolveData(row);
        await assert.rejects(call, { code, outcome: "not-executed" });
        assert.equal(attempts.calls, before);
      }
      answer = resolveData(projected);
      assert.equal((await call()).reply.ok, true);
      assert.equal(attempts.calls, before + 1);
    } finally { callSub.unsubscribe(); state.conn.nc = callerNc; }
  });
  await t.test("hidden and visible rows skip responsive instances with unverified artifacts", async () => {
    const unverified = { instanceId: mintLifecycleUid(), epoch: 33 };
    let unverifiedDescribes = 0;
    const sub = serve(epIssuedInstanceServeFilter(space, endpoint, unverified.instanceId), unverified, () => {
      unverifiedDescribes++;
      return describe(endpoint, serviceClusters);
    });
    await nc.flush();
    try {
      for (const artifacts of ["missing", "invalid"] as const) {
        const row = { instanceId: unverified.instanceId, state: null, artifacts, protocol: { v: 1 as const } };
        answer = resolveData({ ...hiddenRow, instances: [row, instances[1]!] });
        assert.equal((await resolve()).pinnedInstanceId, responder.instanceId);
        answer = resolveData({ ...visibleRow, instances: [{ ...row, clusterDigests: serviceClusters.map(cluster => cluster.digest) }, visibleRow.instances[1]!] });
        assert.equal((await resolve()).pinnedInstanceId, responder.instanceId);
      }
      assert.equal(unverifiedDescribes, 0);
    } finally { sub.unsubscribe(); }
  });
  await t.test("agent describe and invoke use the listing generation and keep the service rail", async () => {
    answer = resolveData(hiddenRow);
    const raw = await describeEndpoint(callerNc, space, endpoint, triple, { listing, presentedPublish });
    assert.equal(raw.pinnedInstanceId, responder.instanceId);
    assert.deepEqual(raw.declarations?.map(command => command.name), ["status"]);
    assert.deepEqual(raw.answer.descriptor.clusters, []);
    const svc = await endpointClient.describeService(endpoint);
    assert.deepEqual(svc.caller, triple);
    assert.deepEqual([...svc.commands.keys()], ["status"]);
    assert.equal((await endpointClient.invokeService(endpoint, "status")).reply.ok, true);
    await assert.rejects(() => endpointClient.invokeService(endpoint, "run"), { code: "not-found" });
  });
  await t.test("RB3: fixed refusal is surfaced without any pinned describe", async () => {
    answer = { ok: false, error: { code: "permission-denied", message: "not visible" } };
    const before = attempts.pinned.length;
    await assert.rejects(() => resolve(), { code: "permission-denied", message: "not visible" });
    await assert.rejects(() => endpointClient.invokeService(endpoint, "run"), { code: "permission-denied", message: "not visible" });
    assert.equal(attempts.pinned.length, before);
  });
  await t.test("RB6: no resolve subscriber is distinct and never retries class describe", async () => {
    resolveSub.unsubscribe();
    await nc.flush();
    const before = brokerDenials.length;
    await assert.rejects(() => resolve(), { code: "unavailable", outcome: "not-executed", message: "resolution not open yet" });
    assert.equal(brokerDenials.length, before + 1);
    assert.match(brokerDenials.at(-1)!, /\.one\..+\.describe\./);
    const beforeInvoke = brokerDenials.length;
    await assert.rejects(() => endpointClient.invokeService(endpoint, "run"), { code: "unavailable", message: "resolution not open yet" });
    assert.equal(brokerDenials.length, beforeInvoke + 1);
  });
  await t.test("RB6 distinguishes credentials with and without resolve while the registry is closed", async () => {
    registryDescribeSub.unsubscribe();
    await nc.flush();
    const before = brokerDenials.length;
    await assert.rejects(() => resolve(), { code: "unavailable", outcome: "not-executed", message: "resolution not open yet" });
    assert.equal(brokerDenials.length, before + 1);
    await withUnansweredDescribe(async () => {
      await assert.rejects(() => resolve(), { code: "unavailable", outcome: "not-executed", message: "resolution not open yet" });
      assert.equal(brokerDenials.length, before + 2);
    });
    await assert.rejects(() => resolve(endpoint, { presentedPublish: withoutResolve }), { code: "permission-denied", outcome: "not-executed", message: /REFUSED BY THE BROKER/ });
    assert.equal(brokerDenials.length, before + 3);
    const granted = await connect({ servers, user: "server", pass: "server" });
    const old = await connect({ servers, user: "old", pass: "old" });
    t.after(async () => { await old.close(); await granted.close(); });
    classSub.unsubscribe();
    const replacement = serve(classRail, responder, command => command === "describe"
      ? describe(endpoint, serviceClusters) : { ok: true, data: null });
    await nc.flush();
    state.identity.acceptedToken = "fixture";
    state.conn.issuedGeneration = caller.generation;
    await assert.rejects(() => endpointClient.discoverService(endpoint, { refresh: true }), { code: "unavailable", message: "resolution not open yet" });
    let reconnects = 0;
    const reconnect = endpointClient.reconnect;
    endpointClient.reconnect = async () => { reconnects++; state.conn.nc = granted; };
    try {
      await assert.rejects(() => endpointClient.invokeService(endpoint, "inspect"), { code: "unavailable", message: "resolution not open yet" });
      assert.equal(reconnects, 0);
      state.conn.nc = old;
      state.conn.watchDeletePermissions.set(old, () => withoutResolve);
      assert.equal((await endpointClient.invokeService(endpoint, "status")).reply.ok, true);
      assert.equal(reconnects, 1);
    } finally {
      endpointClient.reconnect = reconnect;
      state.conn.nc = callerNc;
      state.identity.acceptedToken = undefined;
      state.conn.issuedGeneration = undefined;
      state.conn.watchDeletePermissions.set(callerNc, () => presentedPublish);
      replacement.unsubscribe();
    }
  });
  await t.test("explicit pins, reserved names and responder refusals do not ask the registry", async () => {
    const before = attempts.registryDescribe;
    const pinned = await resolve(endpoint, { instanceId: responder.instanceId });
    assert.deepEqual([...pinned.commands.keys()], ["status", "run", "inspect"]);
    await assert.rejects(() => resolve(endpoint, { instanceId: other.instanceId }), { code: "permission-denied", message: /instance rail/ });
    await assert.rejects(() => resolve(endpoint, { classInstanceId: responder.instanceId }), { code: "permission-denied", message: /REFUSED BY THE BROKER/ });
    await assert.rejects(() => resolve("manager"), { code: "permission-denied", message: /REFUSED BY THE BROKER/ });
    await assert.rejects(() => resolve(refusingEndpoint), { code: "permission-denied", message: `describe(${refusingEndpoint}) failed: responder refusal` });
    assert.equal(attempts.registryDescribe, before);
  });
  assert.equal(attempts.classDescribe, 0);
});

test("registry budget exhaustion before publish stays a deadline refusal", async (t) => {
  const contract = registry.REGISTRY_CONTRACTS_V2.resolve!;
  const caller = { owner: DEV_OWNER, actor: "caller", uid: mintLifecycleUid(), generation: mintGeneration(Math.floor(Date.now() / 1000) + 60) };
  const service = { endpoint: "registry", owner: DEV_OWNER, caller, responder: { instanceId: mintLifecycleUid(), epoch: 1 }, commands: new Map([["resolve", {
    command: "resolve", contract, class: "ephemeral", targeted: false, capability: "registry.resolve", modes: [],
  }]]) };
  const transport = new Proxy({}, { get: () => assert.fail("expired registry budget touched the transport") });
  await assert.rejects(() => client.resolveRegistryEndpoint("test", async () => {
    await new Promise(resolve => setTimeout(resolve, 40));
    return service;
  }, { nc: transport as NatsConnection, caller }, { endpoint }, { deadlineMs: 20 }), { code: "deadline-exceeded", outcome: "not-executed" });
  const invoke = (deadlineMs: number) => invokeCommand(transport as NatsConnection, "test", service, "resolve", { endpoint }, { deadlineMs });
  await assert.rejects(() => invoke(0), { code: "bad-request" });
  let now = 0;
  const clock = t.mock.method(performance, "now", () => now++);
  try {
    await assert.rejects(() => invoke(1), (error: unknown) => error instanceof EpEnvelopeError
      && error.code === "deadline-exceeded" && error.outcome === "not-executed" && !unansweredRequest(error));
  } finally { clock.mock.restore(); }
});

test("resolve accepts only the closed visibility and reserved row shapes", () => {
  const resolve = registry.REGISTRY_CONTRACTS_V2?.resolve;
  assert.ok(resolve, "revision-2 resolve contract is missing");
  assert.equal(resolve.input.validate({ endpoint }), true);
  assert.equal(resolve.input.validate({ endpoint, answeredBy: instance.instanceId }), true);
  assert.equal(resolve.input.validate({ endpoint, answeredBy: "*" }), false);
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
  const withEpoch = { ...hidden, instances: [{ ...instance, epoch: 0 }] };
  for (const row of [hidden, visible, reserved, withEpoch, withProtocolV2, mixed, { ...hidden, instances: [], commands: [{ ...command, declarations: [] }] }])
    assert.equal(resolve.output.validate(answer(row)), true, JSON.stringify(row));
  const invalid = [
    { ...hidden, commands: [] },
    { ...hidden, instances: visible.instances },
    { ...hidden, instances: [{ ...instance, protocol: { v: 3 } }] },
    { ...hidden, instances: [{ ...instance, epoch: -1 }] },
    { ...hidden, instances: [{ ...instance, epoch: Number.MAX_SAFE_INTEGER + 1 }] },
    { ...reserved, instances: [{ ...reserved.instances[0], epoch: 0 }] },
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
