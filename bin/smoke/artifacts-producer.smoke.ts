/**
 * A service that answers its caller with a file (docs/artifacts.mdx, "Returning a file from an endpoint"): the
 * one flow every producer and every consumer of a file uses, on a real nats-server with the real delivery
 * daemon, on the default store and on the reference direct store.
 *
 * The producer is an endpoint of its own, with nothing in it that knows about artifacts beyond the core API: it
 * is registered as `cotal endpoint` registers one, and its handler hands the bytes to `giveArtifact` for the
 * caller its request names and returns the part. The consumer is an agent session with the shipped tools:
 * `cotal_invoke`, then `cotal_artifact_fetch` with the digest and the ref of the answer.
 *
 * Run: pnpm smoke:artifacts-producer
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NatsConnection } from "@nats-io/transport-node";
import { cotalToolSpecs, MeshAgent, type AgentConfig, type ToolResult } from "@cotal-ai/connector-core";
import {
  ARTIFACT_PART_SCHEMA, ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, composeSpaceAuth, CotalEndpoint, createBrokerAuth, createSpaceAccountAuth, giveArtifact, isArtifactPart, isReachable,
  listArtifacts, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, provisionAgent, serveEndpoint, serverConfig, setupSpaceStreams,
  unshareArtifact, type ArtifactPart, type EpServeContext, type EpServeHandle, type Identity, type SecretStore,
} from "@cotal-ai/core";
import { startDeliveryService, type DeliveryServiceHandle } from "@cotal-ai/delivery";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey, parseEndpointContract,
} from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { ExecEndpointInput } from "../../implementations/cli/src/exec-endpoint/definition.js";
import { ExecEndpointRegistration } from "../../implementations/cli/src/exec-endpoint/registration.js";
import { pickFreePort } from "../../implementations/delivery/smoke/_free-port.js";
import { bindReference, referenceServer, stopReferenceServers } from "../../implementations/delivery/smoke/_reference-bind.js";
import { withRequestAccount } from "../../implementations/delivery/smoke/_request-account.js";

const EXPECTED_CELLS = 16;
const { check, finish, passed, failed } = createSuite();

class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  constructor(readonly identity: { kind: "injected"; coordinate: string }) {}
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}

/** The row count for which the service shares with an earlier run of its caller, as when the caller is started again meanwhile. */
const TOO_LATE = 7;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

const SERVICE = "com.example.reports", EXPORT = "export";
const contract = parseEndpointContract(JSON.stringify({
  schemaVersion: 1, endpoint: SERVICE,
  cluster: {
    urn: SERVICE, revision: 1, attributes: [], events: [],
    commands: [{
      name: EXPORT, class: "ephemeral", targeted: false, capability: "export",
      input: { root: { type: "object", additionalProperties: false, required: ["rows"], properties: { rows: { type: "integer", minimum: 0, maximum: 100_000 } } } },
      output: { root: { type: "object", additionalProperties: false, required: ["report", "expiresAt"], properties: { report: ARTIFACT_PART_SCHEMA, expiresAt: { type: "integer", minimum: 0 } } } },
    }],
  },
}));
const csvOf = (rows: number) => Array.from({ length: rows }, (_, i) => `${i},${i * i}\n`).join("");

const work = mkdtempSync(join(tmpdir(), "artifacts-producer-"));
const settings = { root: join(work, "store"), port: await pickFreePort() };
await referenceServer(settings);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-producer");
const KINDS = ["the default store", "a direct store"] as const;
const spaces = await Promise.all(KINDS.map(async (kind, i) => {
  const space = `artprod-${i}-${Date.now()}`, account = await createSpaceAccountAuth(broker, space);
  return { kind, space, account, requests: await withRequestAccount(broker, account) };
}));
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, spaces.map((s) => s.account), { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js"),
  extraAccounts: spaces.flatMap((s) => s.requests.extraAccounts) }));
const nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
const release = teardownOnSignal(nats, brokerDir);
const closing: (() => Promise<unknown> | unknown)[] = [];

async function run({ kind, space, account, requests }: (typeof spaces)[number]): Promise<void> {
  const cell = (name: string, ok: boolean, detail?: unknown) => check(`${kind}: ${name}`, ok, detail);
  const auth = composeSpaceAuth(broker, account);
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisioner });
  const provisionerEp = new CotalEndpoint({ space, servers, creds: provisioner, channels: [], consume: false, registerPresence: false, watchPresence: false, card: { name: "provisioner", kind: "endpoint" } });
  provisionerEp.on("error", () => {});
  closing.push(() => provisionerEp.stop());
  await provisionerEp.start();

  // ---- the space serves files ----
  const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
  await requests.save(store);
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  if (kind === "a direct store") await bindReference(store, space, settings);
  const daemon: DeliveryServiceHandle = await startDeliveryService({
    context: { accountPublicKey: account.account.pub, lifecycleUid: mintLifecycleUid() },
    space, servers, store, storeIdentity: store.identity, stateDir: join(work, space), endpoints: [ARTIFACTS_ENDPOINT],
  });
  closing.push(() => daemon.close());
  await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());

  // ---- the producer: any service with a file credential of its own ----
  const channel = "work.reports";
  const mint = async (more: Parameters<typeof provisionAgent>[3]): Promise<{ id: Identity; lifecycleUid: string; creds: string }> => {
    const id = newIdentity(), lifecycleUid = mintLifecycleUid();
    return { id, lifecycleUid, creds: await provisionAgent(provisionerEp, auth, id, { lifecycleUid, capabilities: [ARTIFACTS_CAPABILITY], ...more }) };
  };
  const own = await mint({ subscribe: [], allowSubscribe: [], allowPublish: [] });
  const files = new CotalEndpoint({ space, servers, creds: own.creds, lifecycleUid: own.lifecycleUid, channels: [], consume: false, watchChannels: false, watchPresence: false, registerPresence: false,
    card: { id: own.id.id, name: "reports", kind: "endpoint" } });
  files.on("error", () => {});
  closing.push(() => files.stop());
  await files.start();
  // The reports lie there before the service runs, so giving one is all that a request does.
  const pathOf = (rows: number) => join(work, `${space}-${rows}.csv`), REPORT = 20_000;
  for (const rows of [REPORT, TOO_LATE, 0]) writeFileSync(pathOf(rows), csvOf(rows));
  const exportReport = async ({ subject: { caller: { owner, actor, uid } }, request }: EpServeContext) => {
    const { rows } = request.args as { rows: number };
    const to = rows === TOO_LATE ? mintLifecycleUid() : uid;
    const file = await open(pathOf(rows));
    try {
      const { part, expiresAt } = await giveArtifact(files, {
        size: (await file.stat()).size,
        read: async (offset, length) => { const b = Buffer.alloc(length); const { bytesRead } = await file.read(b, 0, length, offset); return b.subarray(0, bytesRead); },
      }, { name: "report.csv", mediaType: "text/csv" }, { owner, actor, lifecycleUid: to });
      return { report: part, expiresAt };
    } finally { await file.close(); }
  };
  const registration = new ExecEndpointRegistration({ target: { space, server: servers, tlsRequired: false }, contract } as unknown as ExecEndpointInput, auth);
  await registration.register();
  const serveNc: NatsConnection = await registration.connect();
  closing.push(() => serveNc.close());
  const served: EpServeHandle = serveEndpoint(serveNc, space, registration.grant, [{ command: EXPORT, contract: contract.commands.get(EXPORT)!, handler: exportReport }], { public: true });
  await serveNc.flush();
  await registration.ready();
  closing.push(() => served.stop());

  // ---- the consumer: an agent session with the shipped tools ----
  const session = async (name: string) => {
    const acl = { subscribe: [channel], allowSubscribe: [channel], allowPublish: [channel] };
    const { id, lifecycleUid, creds } = await mint({ ...acl, endpointCapabilities: [{ endpoint: SERVICE, command: EXPORT }] });
    const root = join(work, `${space}-${name}`);
    mkdirSync(root);
    const config: AgentConfig = { space, name, servers, creds, ...acl, kind: "agent", tls: false, id: id.id, lifecycleUid, capabilities: [ARTIFACTS_CAPABILITY] };
    const agent = new MeshAgent(config);
    agent.on("error", () => {});
    closing.push(() => agent.stop());
    agent.start();
    for (let t = 0; t < 20_000 && !agent.connected; t += 100) await wait(100);
    const specs = cotalToolSpecs(config, "smoke", { COTAL_WORKSPACE_ROOT: root });
    const tool = async (tool: string, args: Record<string, unknown>): Promise<ToolResult> => specs.find((s) => s.name === tool)!.run(agent, config, args);
    return { agent, ask: (rows: number) => tool("cotal_invoke", { endpoint: SERVICE, command: EXPORT, args: { rows } }), fetch: (from: { digest: string; ref: string }) => tool("cotal_artifact_fetch", { digest: from.digest, ref: from.ref }) };
  };
  const ann = await session("ann"), ben = await session("ben");
  const answerOf = (r: ToolResult) => {
    const json = /\{.*\}/s.exec(r.text)?.[0];
    if (r.isError || json === undefined) throw new Error(`the service gave no answer: ${r.text}`);
    return JSON.parse(json) as { report: ArtifactPart & { ref: string }; expiresAt: number };
  };
  const opens = async (who: typeof ann, part: { digest: string; ref: string }) => {
    const r = await who.fetch(part);
    return r.isError ? r.text : sha(readFileSync((r.structured as { path: string }).path)) === part.digest ? "opened" : "other bytes";
  };

  const rows = REPORT, bytes = Buffer.from(csvOf(rows));
  const asked = await ann.ask(rows), answer = answerOf(asked);
  cell("the service answers with the file as one artifact part, its schema the core's, and with none of its bytes",
    isArtifactPart(answer.report) && answer.report.digest === sha(bytes) && answer.report.size === bytes.length && answer.report.name === "report.csv" && answer.report.mediaType === "text/csv"
      && answer.expiresAt > Date.now() && asked.text.length < 1_000, asked);
  const got = await ann.fetch(answer.report), saved = got.structured as { path: string; name: string; mediaType: string; size: number } | undefined;
  cell("its caller opens the file with the fetch tool, given the digest and the ref of that part",
    !got.isError && saved?.name === "report.csv" && saved.mediaType === "text/csv" && readFileSync(saved.path).equals(bytes), got);
  const stranger = await opens(ben, answer.report);
  cell("another agent that may call the service and open files is refused with the same digest and ref", /nothing is shared with you under that ref/.test(stranger), stranger);
  const second = answerOf(await ben.ask(rows));
  cell("the other agent gets the same file by asking the service itself, under a ref of its own",
    second.report.digest === answer.report.digest && second.report.ref !== answer.report.ref && await opens(ben, second.report) === "opened", second);
  const listed = await listArtifacts(ann.agent.ep, { channel });
  cell("the file is attached in no channel", listed.rows.length === 0, listed);
  const empty = await ann.ask(0), refused = (await ann.agent.ep.invokeService(SERVICE, EXPORT, { rows: 0 }, { deadlineMs: 20_000 })).reply;
  cell("a file the store refuses is an error of the service's command, with the store's reason and no part, and it says that nothing ran",
    empty.isError === true && /bad-request/.test(empty.text) && !/"ref"/.test(empty.text) && !refused.ok && refused.error?.code === "bad-request" && refused.error.outcome === "not-executed", { empty, refused });
  const late = (await ann.agent.ep.invokeService(SERVICE, EXPORT, { rows: TOO_LATE }, { deadlineMs: 20_000 })).reply;
  cell("a caller that is gone when its file is shared gets an error that says the command did run",
    !late.ok && late.error?.code === "failed-precondition" && late.error.outcome === "executed" && /the file was uploaded and not shared/.test(late.error.message), late);
  await unshareArtifact(files, answer.report);
  const after = { ann: await opens(ann, answer.report), ben: await opens(ben, second.report) };
  cell("the service takes back the one it gave, and the other agent's still opens", /nothing is shared with you under that ref/.test(after.ann) && after.ben === "opened", after);
}

try {
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { up = await isReachable(servers); if (!up) await wait(100); }
  if (!up) throw new Error("the broker did not come up");
  for (const s of spaces) await run(s);
} catch (e) {
  check("the suite ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const close of closing.reverse()) await Promise.race([Promise.resolve().then(close).catch(() => {}), wait(5_000)]);
  await release();
  await stopReferenceServers();
  rmSync(work, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) { console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`); process.exitCode = 1; }
