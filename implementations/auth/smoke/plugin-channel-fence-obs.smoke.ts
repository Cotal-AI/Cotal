/** Observe whether live account subject mappings fence legacy plugin-channel chat grants. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { decode, encodeAccount, encodeUser, type Account, type ClaimsData } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import {
  chatStream,
  chatSubject,
  credsClaims,
  createBrokerAuth,
  createSpaceAccountAuth,
  credsFromJwt,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  mintMembershipObserverCreds,
  newIdentity,
  pluginChannelStream,
  pushAccountClaim,
  serverConfig,
  setupSpaceStreams,
  type BrokerAuth,
  type SecretStore,
  type SpaceAuth,
} from "@cotal-ai/core";
import {
  awaitBrokerReady,
  emitSentinel,
  freePort,
  killAndAwaitExit,
  SMOKE_BROKER_TOKEN,
  teardownOnSignal,
  teardownPathOnSignal,
} from "@cotal-ai/smoke-kit";
import { revokeUserKeysAtBroker } from "@cotal-ai/workspace";

type ResolverKind = "memory" | "full";
type Mapping = Record<string, Array<{ subject: string; weight?: number }>>;
type ConnectionObservation = { errors: string[]; disconnects: number };

class MemoryStore implements SecretStore {
  readonly identity = { kind: "injected" as const, coordinate: "plugin-channel-fence-observation" };
  readonly values = new Map<string, string>();
  async get(key: string) { return this.values.get(key); }
  async put(key: string, value: string) { this.values.set(key, value); }
  async create(key: string, value: string) { if (this.values.has(key)) return false; this.values.set(key, value); return true; }
  async delete(key: string) { this.values.delete(key); }
}

const NATS_SERVER = process.env.NATS_SERVER_BIN ?? "nats-server";
const enc = (value: string) => new TextEncoder().encode(value);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let observation = 0;
let setupAssertions = 0;

function obs(name: string, value: unknown): void {
  console.log(`OBS fence_map ${++observation} ${name}=${JSON.stringify(value)}`);
}

function setup(ok: unknown, message: string): void {
  assert.ok(ok, message);
  setupAssertions += 1;
}

async function nextSecond(): Promise<void> {
  const second = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === second) await wait(20);
}

async function mappedClaim(broker: BrokerAuth, auth: SpaceAuth, mappings?: Mapping): Promise<string> {
  const claims: ClaimsData<Account> = decode<Account>(auth.account.jwt);
  const account = fromPublic(claims.sub);
  const signer = fromSeed(enc(broker.operator.seed));
  const nats: Partial<Account> & { mappings?: Mapping } = { ...claims.nats, ...(mappings ? { mappings } : {}) };
  try {
    return await encodeAccount(claims.name, account, nats, { signer });
  } finally {
    account.clear();
    signer.clear();
  }
}

async function systemCredentials(broker: BrokerAuth, account: string): Promise<{ creds: string; id: string }> {
  const identity = newIdentity();
  const signer = fromSeed(enc(broker.sys.signingSeed!));
  try {
    const jwt = await encodeUser("plugin-channel-fence-claims", fromPublic(identity.id), fromPublic(broker.sys.pub), {
      pub: { allow: [
        `$SYS.REQ.ACCOUNT.${account}.CLAIMS.UPDATE`,
        `$SYS.REQ.ACCOUNT.${account}.CLAIMS.LOOKUP`,
        `$SYS.REQ.ACCOUNT.${account}.INFO`,
      ] },
      sub: { allow: [`_INBOX_${identity.id}.>`] },
    }, { exp: Math.floor(Date.now() / 1000) + 600, signer });
    return { creds: credsFromJwt(jwt, identity), id: identity.id };
  } finally {
    signer.clear();
  }
}

function watchConnection(nc: NatsConnection): ConnectionObservation {
  const observed: ConnectionObservation = { errors: [], disconnects: 0 };
  void (async () => {
    for await (const event of nc.status()) {
      if (event.type === "disconnect") observed.disconnects += 1;
      if (event.type === "error") observed.errors.push(String((event as { error?: unknown }).error ?? event.type));
    }
  })().catch(() => {});
  return observed;
}

async function dial(servers: string, creds: string, inbox?: string): Promise<NatsConnection> {
  const nc = await connect({
    servers,
    authenticator: credsAuthenticator(enc(creds)),
    ...(inbox ? { inboxPrefix: `_INBOX_${inbox}` } : {}),
    reconnect: false,
    maxReconnectAttempts: 0,
    timeout: 3000,
  });
  await nc.flush();
  setup(!nc.isClosed(), "credential did not stay connected");
  return nc;
}

async function streamMessages(nc: NatsConnection, space: string): Promise<number> {
  return (await (await jetstreamManager(nc)).streams.info(chatStream(space))).state.messages;
}

async function requestOutcome(nc: NatsConnection, subject: string, body: unknown): Promise<string> {
  try {
    const reply = await nc.request(subject, enc(JSON.stringify(body)), { timeout: 1500 });
    return reply.string();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function publishObservation(args: {
  publisher: NatsConnection;
  observer: ConnectionObservation;
  subject: string;
  chatReader: NatsConnection;
  space: string;
  received: string[];
  waitMs: number;
}): Promise<{ publish: string; messages: number; chatDelta: number }> {
  const beforeMessages = args.received.length;
  const beforeErrors = args.observer.errors.length;
  const beforeStream = await streamMessages(args.chatReader, args.space);
  let publish = "ok";
  try {
    args.publisher.publish(args.subject, enc(`fence-${Date.now()}`));
    await args.publisher.flush();
  } catch (error) {
    publish = error instanceof Error ? error.message : String(error);
  }
  await wait(args.waitMs);
  const asynchronous = args.observer.errors.slice(beforeErrors);
  if (asynchronous.length) publish = `${publish}; async=${asynchronous.join(" | ")}`;
  const result = {
    publish,
    messages: args.received.length - beforeMessages,
    chatDelta: (await streamMessages(args.chatReader, args.space)) - beforeStream,
  };
  return result;
}

async function runResolver(kind: ResolverKind): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), `${SMOKE_BROKER_TOKEN}plugin-fence-${kind}-`));
  const releasePath = teardownPathOnSignal(dir);
  const clients: NatsConnection[] = [];
  let brokerProcess: ChildProcess | undefined;
  let releaseBroker: (() => void) | undefined;
  try {
    const broker = await createBrokerAuth(`plugin-channel-fence-${kind}`);
    const account = await createSpaceAccountAuth(broker, `plugin-fence-${kind}`);
    const auth: SpaceAuth = { ...broker, ...account };
    const space = auth.space;
    const port = await freePort();
    const servers = `nats://127.0.0.1:${port}`;
    const config = join(dir, "server.conf");
    const brokerLogFile = join(dir, "nats.log");
    await writeFile(config, serverConfig(broker, [account], {
      transport: { kind: "plaintext" },
      port,
      storeDir: join(dir, "js"),
      logFile: brokerLogFile,
      ...(kind === "full" ? { accountResolver: { kind: "full", directory: join(dir, "jwts"), limit: 100, intervalMs: 120_000 } } : {}),
    }), { mode: 0o600 });
    let brokerLog = "";
    brokerProcess = spawn(NATS_SERVER, ["-c", config], { stdio: ["ignore", "ignore", "pipe"] });
    releaseBroker = teardownOnSignal(brokerProcess, dir);
    brokerProcess.stderr!.on("data", (chunk) => { brokerLog = (brokerLog + String(chunk)).slice(-20_000); });
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100, output: () => brokerLog });
    setup(brokerProcess.pid !== undefined, `${kind} broker did not start`);

    const system = await systemCredentials(broker, account.account.pub);
    const systemNc = await dial(servers, system.creds, system.id);
    clients.push(systemNc);
    const serverId = systemNc.info!.server_id;
    const servedClaim = async (): Promise<unknown> => {
      try {
        if (kind === "full") {
          const jwt = (await systemNc.request(`$SYS.REQ.ACCOUNT.${account.account.pub}.CLAIMS.LOOKUP`, "", { timeout: 3000 })).string();
          return { source: "claims lookup", mappings: (decode<Account>(jwt).nats as Partial<Account> & { mappings?: Mapping }).mappings ?? {} };
        }
        const reply = (await systemNc.request(`$SYS.REQ.ACCOUNT.${account.account.pub}.INFO`, "", { timeout: 3000 })).json<Record<string, unknown>>();
        const claim = [reply.jwt, reply.claim, (reply.data as Record<string, unknown> | undefined)?.jwt]
          .find(value => typeof value === "string");
        if (typeof claim === "string")
          return { source: "account info", mappings: (decode<Account>(claim).nats as Partial<Account> & { mappings?: Mapping }).mappings ?? {} };
        return { source: "account info", topLevelKeys: Object.keys(reply).sort() };
      } catch (error) {
        return `not served: ${error instanceof Error ? error.message : String(error)}`;
      }
    };
    obs(`${kind}.broker`, { resolver: kind, version: systemNc.info?.version ?? "unknown",
      requiredFloor: "2.12", floorSource: "packages/core/src/broker-floor.ts:13" });

    const provisioner = newIdentity();
    const provisionerCreds = await mintCreds(auth, provisioner, "provisioner", { pluginChannelsEnabled: true });
    await setupSpaceStreams({ servers, space, creds: provisionerCreds, pluginChannels: true });
    const chatReader = await dial(servers, provisionerCreds, provisioner.id);
    clients.push(chatReader);

    const channel = "ext.demo.issue", control = "general";
    const aId = newIdentity(), bId = newIdentity();
    const aCreds = await mintCreds(auth, aId, "agent", {
      lifecycleUid: mintLifecycleUid(), allowPublish: ["ext", channel, control], allowSubscribe: ["ext", channel, control],
    });
    const bCreds = await mintCreds(auth, bId, "agent", {
      lifecycleUid: mintLifecycleUid(), allowPublish: ["ext", channel, control], allowSubscribe: ["ext", channel, control],
    });
    const a = await dial(servers, aCreds, aId.id), b = await dial(servers, bCreds, bId.id);
    clients.push(a, b);
    const aEvents = watchConnection(a), bEvents = watchConnection(b);
    const aPluginSubject = chatSubject(space, "local", aId.id, channel);
    const aBareSubject = chatSubject(space, "local", aId.id, "ext");
    const aControlSubject = chatSubject(space, "local", aId.id, control);
    const pluginAtB: string[] = [], bareAtB: string[] = [], controlAtB: string[] = [];
    b.subscribe(aPluginSubject, { callback: (_error, message) => { pluginAtB.push(message.string()); } });
    b.subscribe(aBareSubject, { callback: (_error, message) => { bareAtB.push(message.string()); } });
    b.subscribe(aControlSubject, { callback: (_error, message) => { controlAtB.push(message.string()); } });
    await b.flush();

    const baseline = await publishObservation({ publisher: a, observer: aEvents, subject: aPluginSubject,
      chatReader, space, received: pluginAtB, waitMs: 300 });
    obs(`${kind}.baseline`, baseline);

    const sourceExact = `cotal.${space}.chat.*.*.ext`;
    const sourceTree = `cotal.${space}.chat.*.*.ext.>`;
    const literalDestination = `fence_map.${space}.drop`;
    const documentedRoot = `fence_map.${space}`;
    const forms: Array<{ name: "a" | "b" | "c"; mappings: Mapping }> = [
      { name: "a", mappings: { [sourceExact]: [{ subject: literalDestination }], [sourceTree]: [{ subject: literalDestination }] } },
      { name: "b", mappings: { [sourceExact]: [{ subject: `${documentedRoot}.root` }], [sourceTree]: [{ subject: `${documentedRoot}.>` }] } },
      { name: "c", mappings: { [aPluginSubject]: [{ subject: literalDestination }] } },
    ];
    let effective: typeof forms[number] | undefined;
    for (const form of forms) {
      await nextSecond();
      const logBefore = await readFile(brokerLogFile, "utf8").catch(() => "");
      let push: unknown;
      try {
        push = await pushAccountClaim(systemNc, {
          accountJwt: await mappedClaim(broker, auth, form.mappings), expectedServerIds: [serverId], maxWaitMs: 3000,
        });
      } catch (error) {
        push = error instanceof Error ? error.message : String(error);
      }
      const effect = await publishObservation({ publisher: a, observer: aEvents, subject: aPluginSubject,
        chatReader, space, received: pluginAtB, waitMs: 2000 });
      const inForce = effect.messages === 0 && effect.chatDelta === 0;
      if (!effective && inForce) effective = form;
      obs(`${kind}.mapping_form_${form.name}`, { mappings: form.mappings, push, effect, inForce });
      if (form.name === "b") {
        const bare = await publishObservation({ publisher: a, observer: aEvents, subject: aBareSubject,
          chatReader, space, received: bareAtB, waitMs: 2000 });
        obs(`${kind}.mapping_form_b_bare_existing`, bare);
        if (bare.messages !== 0 || bare.chatDelta !== 0) {
          await nextSecond();
          const exactBareMappings: Mapping = { [aBareSubject]: [{ subject: `${documentedRoot}.bare` }] };
          const exactPush = await pushAccountClaim(systemNc, {
            accountJwt: await mappedClaim(broker, auth, exactBareMappings), expectedServerIds: [serverId], maxWaitMs: 3000,
          });
          const exactBare = await publishObservation({ publisher: a, observer: aEvents, subject: aBareSubject,
            chatReader, space, received: bareAtB, waitMs: 2000 });
          obs(`${kind}.mapping_form_b_bare_exact`, { mappings: exactBareMappings, push: exactPush, effect: exactBare });
          await nextSecond();
          await pushAccountClaim(systemNc, {
            accountJwt: await mappedClaim(broker, auth, form.mappings), expectedServerIds: [serverId], maxWaitMs: 3000,
          });
        } else {
          obs(`${kind}.mapping_form_b_bare_exact`, "not tried; wildcard-source bare rule was effective");
        }
      }
      obs(`${kind}.mapping_form_${form.name}.served_claim`, await servedClaim());
      const logAfter = await readFile(brokerLogFile, "utf8").catch(() => "");
      const diagnostics = logAfter.slice(logBefore.length).split("\n")
        .filter(line => line.includes(account.account.pub) || /account claim|mapping/i.test(line));
      obs(`${kind}.mapping_form_${form.name}.broker_log`, { logCaptured: true, file: brokerLogFile, lines: diagnostics });
    }
    const selected = effective ?? forms.at(-1)!;
    await nextSecond();
    const selectedPush = await pushAccountClaim(systemNc, {
      accountJwt: await mappedClaim(broker, auth, selected.mappings), expectedServerIds: [serverId], maxWaitMs: 3000,
    });
    setup(selectedPush.acknowledgedServerIds.includes(serverId), `${kind} selected mapping claim was not acknowledged`);
    obs(`${kind}.selected_form`, { form: selected.name, observedEffective: effective !== undefined, mappings: selected.mappings });

    await wait(300);
    obs(`${kind}.live_connections`, {
      aConnected: !a.isClosed(), bConnected: !b.isClosed(),
      aDisconnects: aEvents.disconnects, bDisconnects: bEvents.disconnects,
      aErrors: aEvents.errors, bErrors: bEvents.errors,
    });

    const wCreds = await mintCreds(auth, aId, "operator");
    const w = await dial(servers, wCreds, aId.id);
    clients.push(w);
    const wEvents = watchConnection(w);
    const fenced = await publishObservation({ publisher: a, observer: aEvents, subject: aPluginSubject,
      chatReader, space, received: pluginAtB, waitMs: 2000 });
    obs(`${kind}.mapped_publish`, { ...fenced, destinationSubscriber: "none placed", selectedForm: selected.name });

    const ordinary = await publishObservation({ publisher: a, observer: aEvents, subject: aControlSubject,
      chatReader, space, received: controlAtB, waitMs: 300 });
    obs(`${kind}.ordinary_control`, ordinary);

    const widePublish = await publishObservation({ publisher: w, observer: wEvents, subject: aPluginSubject,
      chatReader, space, received: pluginAtB, waitMs: 2000 });
    obs(`${kind}.product_wide_publisher`, { credential: "operator minted for A's identity", ...widePublish });

    const c = await dial(servers, aCreds, aId.id);
    clients.push(c);
    const cEvents = watchConnection(c), pluginAtC: string[] = [];
    c.subscribe(aPluginSubject, { callback: (_error, message) => { pluginAtC.push(message.string()); } });
    await Promise.all([b.flush(), c.flush()]);
    const beforeC = pluginAtC.length;
    const fresh = await publishObservation({ publisher: c, observer: cEvents, subject: aPluginSubject,
      chatReader, space, received: pluginAtB, waitMs: 2000 });
    obs(`${kind}.fresh_old_shape`, { credential: "fresh connection using A's old-shape credential",
      ...fresh, cMessages: pluginAtC.length - beforeC });
    const freshBare = await publishObservation({ publisher: c, observer: cEvents, subject: aBareSubject,
      chatReader, space, received: bareAtB, waitMs: 2000 });
    obs(`${kind}.fresh_old_shape_bare`, { credential: "fresh connection using A's old-shape credential", ...freshBare });

    const revocationLogs: string[] = [];
    const revocationStore = new MemoryStore();
    const observerCreds = await mintMembershipObserverCreds(auth, newIdentity());
    const revokedKey = credsClaims(await mintCreds(auth, newIdentity(), "probe")).sub!;
    await revokeUserKeysAtBroker({ space, servers, store: revocationStore, auth, observerCreds,
      log: line => revocationLogs.push(line) }, [{ key: revokedKey, at: Math.floor(Date.now() / 1000) }]);
    const afterRevocation = await publishObservation({ publisher: a, observer: aEvents, subject: aPluginSubject,
      chatReader, space, received: pluginAtB, waitMs: 300 });
    obs(`${kind}.revocation_resign`, { ...afterRevocation,
      mappingStillInForce: afterRevocation.messages === 0 && afterRevocation.chatDelta === 0, logs: revocationLogs });

    await nextSecond();
    const removed = await pushAccountClaim(systemNc, {
      accountJwt: await mappedClaim(broker, auth), expectedServerIds: [serverId], maxWaitMs: 3000,
    });
    setup(removed.acknowledgedServerIds.includes(serverId), `${kind} mapping removal was not acknowledged`);
    const restored = await publishObservation({ publisher: a, observer: aEvents, subject: aPluginSubject,
      chatReader, space, received: pluginAtB, waitMs: 300 });
    obs(`${kind}.mapping_removed`, { push: removed, ...restored });

    const isolatedId = newIdentity(), isolatedUid = mintLifecycleUid();
    const isolatedCreds = await mintCreds(auth, isolatedId, "agent", {
      lifecycleUid: isolatedUid, allowPublish: [channel], allowSubscribe: [channel], pluginChannelsEnabled: true,
    });
    const isolated = await dial(servers, isolatedCreds, isolatedId.id);
    clients.push(isolated);
    const isolatedEvents = watchConnection(isolated), isolatedLive: string[] = [];
    const isolatedClaims = credsClaims(isolatedCreds).nats;
    const publishRows = isolatedClaims?.pub?.allow ?? [];
    const subscribeRows = isolatedClaims?.sub?.allow ?? [];
    const pluginPrefix = `cotal.${space}.ext.`;
    const isolatedSubject = publishRows.find(row => row.startsWith(`${pluginPrefix}local.${isolatedId.id}.`));
    const isolatedFilter = subscribeRows.find(row => row.startsWith(`${pluginPrefix}*.*.`));
    if (!isolatedSubject || !isolatedFilter) throw new Error("enabled agent credential carries no plugin publish/filter row");
    isolated.subscribe(isolatedFilter, { callback: (_error, message) => { isolatedLive.push(message.string()); } });
    await isolated.flush();
    const pluginStream = pluginChannelStream(space);
    const pluginJsm = await jetstreamManager(chatReader);
    const pluginApiRows = publishRows.filter(row => row.includes(`.${pluginStream}`));
    const createPrefix = `$JS.API.CONSUMER.CREATE.${pluginStream}.`;
    const createSubject = pluginApiRows.find(row => row.startsWith(createPrefix));
    if (!createSubject) throw new Error("enabled agent credential carries no plugin history create row");
    const readerAndFilter = createSubject.slice(createPrefix.length);
    const split = readerAndFilter.indexOf(".");
    if (split < 1) throw new Error("plugin history create row carries no reader/filter split");
    const reader = readerAndFilter.slice(0, split), historyFilter = readerAndFilter.slice(split + 1);
    const directGet = publishRows.find(row => row.includes(`DIRECT.GET.${pluginStream}`));
    const closedMappings: Mapping = Object.fromEntries(
      [isolatedSubject, ...pluginApiRows].map((source, index) => [source, [{ subject: `fence_map.${space}.plugin_closed.${index}` }]]),
    );
    await nextSecond();
    const closedPush = await pushAccountClaim(systemNc, {
      accountJwt: await mappedClaim(broker, auth, closedMappings), expectedServerIds: [serverId], maxWaitMs: 3000,
    });
    setup(closedPush.acknowledgedServerIds.includes(serverId), `${kind} isolated mapping claim was not acknowledged`);
    const pluginPublish = await publishObservation({ publisher: isolated, observer: isolatedEvents, subject: isolatedSubject,
      chatReader, space, received: isolatedLive, waitMs: 2000 });
    const consumerCountBefore = (await pluginJsm.streams.info(pluginStream)).state.consumer_count;
    const historyErrorsBefore = isolatedEvents.errors.length;
    const historyReply = await requestOutcome(isolated, createSubject, {
      stream_name: pluginStream,
      config: { name: reader, filter_subject: historyFilter, ack_policy: "none", deliver_policy: "all", inactive_threshold: 1_000_000_000 },
      action: "create",
    });
    await wait(300);
    const historyErrors = isolatedEvents.errors.slice(historyErrorsBefore);
    const consumerCountAfter = (await pluginJsm.streams.info(pluginStream)).state.consumer_count;
    const historyCreate = consumerCountAfter > consumerCountBefore
      ? { outcome: "created", reply: historyReply, consumerCountBefore, consumerCountAfter, asyncErrors: historyErrors }
      : { outcome: "refused", reply: historyReply, consumerCountBefore, consumerCountAfter, asyncErrors: historyErrors };
    const directGetOutcome = directGet
      ? await requestOutcome(isolated, directGet, { seq: 1 })
      : "not held by enabled agent credential";
    obs(`${kind}.isolated_off_direction`, {
      mappedSources: Object.keys(closedMappings), publish: pluginPublish.publish,
      liveMessages: pluginPublish.messages, historyCreate, directGet: directGetOutcome,
      existingSubscriptionClosure: "publish mapping prevents new delivery; it does not revoke the already-bound subscription row",
      permissionSource: "packages/core/src/provision-permissions.ts:510-514; packages/core/src/provision-permission-builders.ts:39-50",
    });
  } finally {
    for (const client of clients.reverse()) await client.close().catch(() => {});
    if (brokerProcess) await killAndAwaitExit(brokerProcess, "SIGTERM");
    releaseBroker?.();
    await rm(dir, { recursive: true, force: true });
    releasePath();
  }
}

for (const resolver of ["memory", "full"] as const) await runResolver(resolver);
emitSentinel({ passed: setupAssertions, failed: 0 });
