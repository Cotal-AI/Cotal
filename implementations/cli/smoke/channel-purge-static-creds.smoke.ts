/** `cotal channel remove --purge --creds <channel-purger file>` on a static space with no Auth service: the built command against a real broker.
 * A space with no display label store purges as before; a space with one, or a file that cannot look for one, is refused before anything is removed.
 * Needs nats-server on PATH. Run: pnpm smoke:channel-purge-static-creds (after pnpm build). */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { chatStream, chatSubject, ChannelLabelStoreRefused, clearChannel, composeSpaceAuth, createSpaceAccountAuth, createSpaceAuth, dialerFor, displayLabelBucket, displayLabelStream, isPublishPermissionDenied, isReachable,
  mintCreds, mintLifecycleUid, newIdentity, openChannelRegistry, openDisplayLabelBucket, permissionsFor, readChannelRegistry, seedChannelRegistry, serverConfig, setupSpaceStreams,
  standaloneConnectOpts, writeDisplayLabels, DEV_OWNER, type SpaceAuth } from "@cotal-ai/core";
import { putSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { removalQuestion } from "../src/commands/channels.js";
import { startEnabledPluginSpace } from "../../../packages/core/smoke/fixtures/enabled-plugin-space.js";
import { PLUGIN_CHANNEL_PROJECTION_KEY } from "../../../packages/core/src/plugin-channel-projection.js";
import { awaitBrokerReady, createSuite, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const run = promisify(execFile);
const suite = createSuite();
const temp = mkdtempSync(join(tmpdir(), "cotal-static-purger-"));
const space = `static-purger-${process.pid}`, channel = "static.purge";
const bin = join(import.meta.dirname, "../../../bin/dist/cotal.js");
const home = join(temp, "home"), project = join(temp, "project");
for (const path of [home, project, join(home, "xdg")]) mkdirSync(path, { recursive: true, mode: 0o700 });
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", NO_COLOR: "1" };
const enc = (text: string) => new TextEncoder().encode(text);
const labelStream = displayLabelStream(space);

async function handCreds(auth: SpaceAuth, perms: object): Promise<string> {
  const id = newIdentity();
  const jwt = await encodeUser("hand-made", fromPublic(id.id), fromPublic(auth.account.pub), perms,
    { signer: fromSeed(enc(auth.account.signingSeed!)) });
  return new TextDecoder().decode(fmtCreds(jwt, fromSeed(enc(id.seed))));
}

async function purger(auth: SpaceAuth, withLabelInfo: boolean): Promise<string> {
  if (withLabelInfo) return mintCreds(auth, newIdentity(), "channel-purger");
  const id = newIdentity();
  const perms = permissionsFor("channel-purger", space, { owner: DEV_OWNER, actor: id.id, connId: id.id }, {}) as { pub: { allow: string[] } };
  perms.pub.allow = perms.pub.allow.filter(row => row !== `$JS.API.STREAM.INFO.${labelStream}`);
  const jwt = await encodeUser("channel-purger", fromPublic(id.id), fromPublic(auth.account.pub), perms, { signer: fromSeed(enc(auth.account.signingSeed!)) });
  return new TextDecoder().decode(fmtCreds(jwt, fromSeed(enc(id.seed))));
}

const auth = await createSpaceAuth(space);
const otherAccount = await createSpaceAccountAuth(auth, `${space}-other`);
const port = await freePort(), server = `nats://127.0.0.1:${port}`;
const config = join(temp, `${SMOKE_BROKER_TOKEN}.conf`);
writeFileSync(config, serverConfig(auth, [auth, otherAccount], { port, host: "127.0.0.1", storeDir: join(temp, SMOKE_BROKER_TOKEN), transport: { kind: "plaintext" } }), { mode: 0o600 });
const broker = spawn("nats-server", ["-c", config], { stdio: "ignore" });
const release = teardownOnSignal(broker);
try {
  await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 100, delayMs: 100 });
  await setupSpaceStreams({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const owner = `u_${"a".repeat(26)}`;
  const connect = async (creds: string) => dialerFor(server)({ servers: server, reconnect: false, ...standaloneConnectOpts({ tls: false, creds }) });
  const inspector = await connect(await handCreds(auth, { pub: { allow: [">"] }, sub: { allow: [">"] } }));
  const jsm = await jetstreamManager(inspector);
  const seed = async (name = channel) => {
    await seedChannelRegistry({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "channel-writer"),
      file: { channels: { [name]: { description: "Static purge fixture" } } } });
    const poster = await connect(await mintCreds(auth, newIdentity(), "agent", { principal: { owner, actor: "poster" }, lifecycleUid: mintLifecycleUid(), allowPublish: [name] }));
    try { await poster.request(chatSubject(space, owner, "poster", name), enc("{}"), { timeout: 3000 }); }
    finally { await poster.close(); }
  };
  const state = async (name = channel) => {
    const names = await jsm.streams.names().next();
    const store = names.includes(labelStream) ? (await jsm.streams.info(labelStream)).state : undefined;
    const registry = await readChannelRegistry({ servers: server, space, creds: await mintCreds(auth, newIdentity(), "operator") });
    return { retained: (await jsm.streams.info(chatStream(space))).state.messages, saved: registry.channels?.[name] !== undefined,
      store: store && { messages: store.messages, lastSeq: store.last_seq } };
  };
  const purge = async (creds: string, target = { channel, server, space }) => {
    const file = join(temp, `purger-${Math.random().toString(36).slice(2)}.creds`);
    writeFileSync(file, creds, { mode: 0o600 });
    return run(process.execPath, [bin, "channel", "remove", target.channel, "--purge", "--yes", "--plain", "--creds", file, "--server", target.server, "--space", target.space],
      { cwd: project, env, timeout: 60_000 }).then(r => ({ code: 0, out: r.stdout + r.stderr }), (error: { code?: number; stdout?: string; stderr?: string }) => {
      if (typeof error.code !== "number") throw error;
      return { code: error.code, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
    });
  };
  const cannotCheck = "This credential cannot check the display label store. Mint a new channel-purger credential. Nothing was removed.";
  const storeExists = "This space has a display label store, so a credentials file alone cannot purge this channel. Delete the channel signed in, or on a space with no Auth service run the purge with the space's signing material. Nothing was removed.";

  const fixture = await startEnabledPluginSpace();
  try {
    const { hiddenChannel: thread, servers, space: isolated } = fixture;
    const agent = await fixture.mintAgent({ read: [thread], post: [thread] });
    const ep = fixture.endpoint({ creds: agent.creds, lifecycleUid: agent.lifecycleUid, channels: [],
      consume: false, registerPresence: false, card: { name: "poster", kind: "agent" } });
    await ep.start();
    const post = await ep.multicast("keep this thread", { channel: thread });
    const observer = await fixture.mintObserver();
    const saved = async () => (await readChannelRegistry({ servers, space: isolated, creds: observer })).channels?.[thread];
    const before = await saved();
    assert.ok(before, "the isolated thread has a stale ordinary registry entry");
    const result = await purge(await fixture.mintChannelPurger(), { channel: thread, server: servers, space: isolated });
    const after = await saved();
    const rows = await ep.channelHistoryPage(thread);
    suite.check("the chat purger refuses an isolated plugin thread before removing anything",
      result.code === 2 && result.out.includes("UNSUPPORTED"), result);
    suite.check("the inactive chat entry and the retained plugin post both survive the refusal",
      JSON.stringify(after) === JSON.stringify(before) && rows.items.length === 1 && rows.items[0].id === post.id,
      { saved: !!after, retained: rows.items.length });
  } finally { await fixture.close(); }

  const legacy = { channel: fixture.hiddenChannel, server, space };
  await seed(legacy.channel);
  const registry = await openChannelRegistry(inspector, space);
  await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: false, epoch: "unknown" }));
  const unknown = await purge(await purger(auth, true), legacy);
  const untouched = await state(legacy.channel);
  suite.check("an unreadable routing projection refuses before changing legacy history or metadata",
    unknown.code === 2 && unknown.out.includes("TARGET_UNAVAILABLE") && untouched.retained === 1 && untouched.saved, { unknown, untouched });
  await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: false, epoch: 2 }));
  const confirmed = await purge(await purger(auth, true), legacy);
  const gone = await state(legacy.channel);
  suite.check("a confirmed legacy route still allows chat cleanup under the reserved root",
    confirmed.code === 0 && !gone.saved && gone.retained === 0, { confirmed, gone });

  await seed();
  const old = await purge(await purger(auth, false));
  const afterOld = await state();
  suite.check("a file minted before the label stream row is refused by name before anything is removed", old.code === 2 && old.out.includes(cannotCheck) &&
    afterOld.retained === 1 && afterOld.saved && afterOld.store === undefined, { old, afterOld });

  // An ordinary channel needs no routing read.
  await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: false, epoch: "unknown" }));
  const plain = await purge(await purger(auth, true));
  const afterPlain = await state();
  await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: false, epoch: 3 }));
  suite.check("a space with no display label store purges as before and says there were no labels to clear", plain.code === 0 &&
    /History:\s+1 retained messages purged/.test(plain.out) && /Metadata:\s+removed/.test(plain.out) &&
    plain.out.includes("Display labels: none to clear.") && !plain.out.includes("no display label store") &&
    afterPlain.retained === 0 && !afterPlain.saved && afterPlain.store === undefined, { plain, afterPlain });

  await seed();
  const embedderBefore = await state();
  const embedderPlain = await clearChannel({ servers: server, space, channel, creds: await mintCreds(auth, newIdentity(), "channel-purger", { expiresInSeconds: 300 }) });
  const embedderAfter = await state();
  suite.check("an embedder's minted channel-purger credential alone deletes a channel in a space with no label store and answers not-present", embedderBefore.retained === 1 && embedderBefore.saved &&
    embedderBefore.store === undefined && embedderPlain.displayLabels === "not-present" && embedderPlain.purged === 1 && embedderPlain.removed === true &&
    embedderAfter.retained === 0 && !embedderAfter.saved && embedderAfter.store === undefined, { embedderBefore, embedderPlain, embedderAfter });

  await seed();
  await openDisplayLabelBucket(inspector, space, true);
  const before = await state();
  const refused = await purge(await purger(auth, true));
  const afterRefused = await state();
  suite.check("a space with a display label store refuses the purge by name and removes nothing", refused.code === 2 && refused.out.includes(storeExists) &&
    before.store !== undefined && JSON.stringify(afterRefused) === JSON.stringify(before) && afterRefused.retained === 1 && afterRefused.saved, { refused, before, afterRefused });

  const creds = await mintCreds(auth, newIdentity(), "channel-purger");
  const nc = await connect(creds);
  try {
    const bucket = displayLabelBucket(space);
    const request = (subject: string, body?: Uint8Array) => nc.request(subject, body, { timeout: 2000 }).then(() => "answered", (error: unknown) => isPublishPermissionDenied(error) ? "denied" : String(error));
    const answers = {
      info: await request(`$JS.API.STREAM.INFO.${labelStream}`),
      get: await request(`$JS.API.STREAM.MSG.GET.${labelStream}`, enc(JSON.stringify({ last_by_subj: `$KV.${bucket}.channel.${channel}` }))),
      purge: await request(`$JS.API.STREAM.PURGE.${labelStream}`),
      publish: await jetstream(nc).publish(`$KV.${bucket}.channel.${channel}`, enc("{}"), { expect: { lastSubjectSequence: 0 } }).then(() => "answered", (error: unknown) => isPublishPermissionDenied(error) ? "denied" : String(error)),
    };
    suite.check("the channel-purger credential can read stream info of the label stream and nothing else on it", JSON.stringify(answers) ===
      JSON.stringify({ info: "answered", get: "denied", purge: "denied", publish: "denied" }) && JSON.stringify(await state()) === JSON.stringify(before), { answers });
  } finally { await nc.close(); }

  const keyFor = (name: string) => `$KV.${displayLabelBucket(space)}.channel.${name}`;
  const labelKey = keyFor(channel);
  type Row = { labels: string[]; version: number; generation: number };
  const row = async (name = channel) => (await jsm.streams.getMessage(labelStream, { last_by_subj: keyFor(name) }).catch(() => null))?.json<Row>();
  const label = async (name = channel) => {
    const store = await openDisplayLabelBucket(inspector, space, false);
    const current = await row(name);
    const stored = current && await jsm.streams.getMessage(labelStream, { last_by_subj: keyFor(name) });
    await writeDisplayLabels(store, { kind: "channel-display-labels", v: 1, space, channel: name, version: (current?.version ?? 0) + 1, ...(current ? { generation: current.generation } : {}),
      labels: ["team:ops"], audit: { operation: "add", tag: "team:ops", principal: { kind: "person", owner, actor: "cli", uid: mintLifecycleUid() } } }, stored?.seq ?? 0);
    return row(name);
  };
  const cleared = (before: Row | undefined, after: Row | undefined) => !!before && before.labels.length === 1 && !!after && after.labels.length === 0 &&
    after.version === before.version + 1 && after.generation === after.version;
  await putSpaceAuth(workspaceSecretStore(project), auth);

  await seed();
  const embedderLabelled = await label();
  const embedderStoreBefore = await state();
  const embedderRefused = await clearChannel({ servers: server, space, channel, creds: await mintCreds(auth, newIdentity(), "channel-purger", { expiresInSeconds: 300 }) })
    .then(() => undefined, (error: unknown) => error);
  const embedderStoreAfter = await state();
  suite.check("an embedder's minted channel-purger credential alone is refused by name in a space with a label store, with history, metadata and the label row left as they were",
    embedderRefused instanceof ChannelLabelStoreRefused && embedderRefused.reason === "store-exists" && embedderRefused.message === storeExists &&
    embedderLabelled?.labels.length === 1 && JSON.stringify(await row()) === JSON.stringify(embedderLabelled) &&
    embedderStoreBefore.retained >= 1 && embedderStoreBefore.saved && embedderStoreBefore.store !== undefined && JSON.stringify(embedderStoreAfter) === JSON.stringify(embedderStoreBefore),
    { embedderRefused: String(embedderRefused), embedderLabelled, row: await row(), embedderStoreBefore, embedderStoreAfter });

  await seed();
  const labelled = await label();
  const heldBefore = (await state()).retained;
  const withMaterial = await purge(await purger(auth, true));
  const afterMaterial = await state();
  suite.check("an explicit file with the space's signing material here preflights the label store, purges the history, removes the metadata, then clears the labels once", withMaterial.code === 0 &&
    withMaterial.out.includes("Display labels: cleared.") && new RegExp(`History:\\s+${heldBefore} retained messages purged`).test(withMaterial.out) && heldBefore > 0 && /Metadata:\s+removed/.test(withMaterial.out) &&
    cleared(labelled, await row()) && afterMaterial.retained === 0 && !afterMaterial.saved, { withMaterial, labelled, row: await row(), afterMaterial });

  await seed();
  const labelledOld = await label();
  const oldFile = await purge(await purger(auth, false));
  const afterOldFile = await state();
  suite.check("a file minted before the label stream row purges too when the signing material is here", oldFile.code === 0 &&
    oldFile.out.includes("Display labels: cleared.") && cleared(labelledOld, await row()) && afterOldFile.retained === 0 && !afterOldFile.saved, { oldFile, labelledOld, row: await row(), afterOldFile });

  suite.check("the question before a purge says when the name is unknown, and names the history and labels of a known one",
    removalQuestion("typo", space, true, true) === `#typo has no saved entry and no retained messages in ${space}. Clear any display labels it still has? Access grants and members are unchanged.` &&
    removalQuestion(channel, space, true, false) === `Remove #${channel} from ${space}? Its retained history will be deleted and its display labels cleared. Access grants and members are unchanged.`);

  const staticLabelCreds = await mintCreds(auth, newIdentity(), "static-label-purger");
  const staticClear = (name: string) => clearChannel({ servers: server, space, channel: name, creds, staticLabelCreds });
  const unknownName = "static.unknown";
  const unknownBefore = await state(unknownName);
  const unknownResult = await staticClear(unknownName);
  const unknownAfter = await state(unknownName);
  suite.check("a static purge of an unknown name checks the label store without writing a row", unknownResult.displayLabels === "checked" &&
    !unknownResult.removed && unknownResult.purged === 0 && unknownBefore.store !== undefined &&
    unknownAfter.store?.messages === unknownBefore.store.messages && unknownAfter.store?.lastSeq === unknownBefore.store.lastSeq &&
    await row(unknownName) === undefined, { unknownBefore, unknownResult, unknownAfter });

  const cardOnly = "static.card-only";
  await seedChannelRegistry({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "channel-writer"),
    file: { channels: { [cardOnly]: { description: "Card without history or labels" } } } });
  const cardBefore = await state(cardOnly), cardLabelBefore = await row(cardOnly);
  const cardResult = await staticClear(cardOnly);
  const cardAfter = await state(cardOnly), cardLabelAfter = await row(cardOnly);
  suite.check("a static purge of a card with no labels still writes an empty label row", cardBefore.saved && cardLabelBefore === undefined &&
    cardResult.displayLabels === "cleared" && cardResult.removed && cardResult.purged === 0 && !cardAfter.saved &&
    cardLabelAfter?.labels.length === 0, { cardBefore, cardResult, cardAfter, cardLabelAfter });

  const labelsOnly = "static.labels-only";
  const labelsBefore = await label(labelsOnly), labelsStateBefore = await state(labelsOnly);
  const labelsResult = await staticClear(labelsOnly);
  const labelsAfter = await row(labelsOnly);
  suite.check("a static purge clears saved labels even without a card or history", !labelsStateBefore.saved && labelsStateBefore.retained === 0 &&
    labelsResult.displayLabels === "cleared" && !labelsResult.removed && labelsResult.purged === 0 && cleared(labelsBefore, labelsAfter),
    { labelsStateBefore, labelsBefore, labelsResult, labelsAfter });

  let webCount = 0;
  const webDelete = async (cwd: string, creds: string) => {
    const file = join(temp, `web-${webCount++}.creds`);
    writeFileSync(file, creds, { mode: 0o600 });
    const port = await freePort();
    let output = "";
    const child: ChildProcess = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "../../web/smoke/run-web.mts"),
      "--server", server, "--space", space, "--creds", file, "--port", String(port), "--no-open"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.on("data", d => { output += d; });
    child.stderr?.on("data", d => { output += d; });
    try {
      let launch: string | undefined;
      for (let i = 0; i < 600 && !launch; i++) {
        launch = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?k=[A-Za-z0-9_-]+/)?.[0];
        if (!launch) await new Promise(done => setTimeout(done, 100));
      }
      if (!launch) throw new Error(`the dashboard did not serve: ${output}`);
      const cookie = /(?:^|,\s*)cotal_web_session=([^;]+)/.exec((await fetch(launch, { redirect: "manual" })).headers.get("set-cookie") ?? "")?.[1];
      const response = await fetch(`http://127.0.0.1:${port}/api/channel/delete`, { method: "POST",
        headers: { cookie: `cotal_web_session=${cookie}`, "content-type": "application/json" }, body: JSON.stringify({ channel }) });
      return { status: response.status, body: await response.json() as { ok?: boolean; error?: string; purged?: number; removed?: boolean; displayLabels?: string } };
    } finally { await killAndAwaitExit(child, "SIGTERM"); }
  };
  const bare = join(temp, "bare");
  mkdirSync(bare, { recursive: true, mode: 0o700 });
  const openPurger = (deny: boolean) => handCreds(auth, { pub: { allow: [">"], ...(deny ? { deny: [`$JS.API.STREAM.INFO.${labelStream}`] } : {}) }, sub: { allow: [">"] } });

  await seed();
  const labelledWeb = await label();
  const webPurged = await webDelete(project, await openPurger(false));
  const afterWeb = await state();
  suite.check("cotal web --creds with the signing material here clears the labels and deletes the channel", webPurged.status === 200 && webPurged.body.ok === true &&
    webPurged.body.displayLabels === "cleared" && webPurged.body.purged === 1 && webPurged.body.removed === true && cleared(labelledWeb, await row()) &&
    afterWeb.retained === 0 && !afterWeb.saved, { webPurged, labelledWeb, row: await row(), afterWeb });

  await seed();
  const beforeStore = await state();
  const webStore = await webDelete(bare, await openPurger(false));
  const afterWebStore = await state();
  suite.check("cotal web --creds without the signing material refuses a space with a label store by name and removes nothing", webStore.status === 400 &&
    webStore.body.error === storeExists && JSON.stringify(afterWebStore) === JSON.stringify(beforeStore) && afterWebStore.saved && beforeStore.store !== undefined, { webStore, beforeStore, afterWebStore });

  const webCannot = await webDelete(bare, await openPurger(true));
  const afterWebCannot = await state();
  suite.check("cotal web --creds with a file that cannot look, and no signing material, refuses by name and removes nothing", webCannot.status === 400 &&
    webCannot.body.error === cannotCheck && JSON.stringify(afterWebCannot) === JSON.stringify(beforeStore), { webCannot, afterWebCannot });
  const consoleDelete = (cwd: string, creds: string) => {
    const file = join(temp, `console-${webCount++}.creds`);
    writeFileSync(file, creds, { mode: 0o600 });
    return run(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "run-console-delete.mts"), server, space, file, channel],
      { cwd, env, timeout: 60_000 }).then(r => JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { ok: boolean; error?: string; purged?: number; displayLabels?: string });
  };

  await seed();
  const labelledConsole = await label();
  const heldConsole = (await state()).retained;
  const consolePurged = await consoleDelete(project, await openPurger(false));
  const afterConsole = await state();
  suite.check("the console's channel delete with explicit creds and the signing material here clears the labels, then removes history and metadata", consolePurged.ok === true &&
    heldConsole > 0 && consolePurged.purged === heldConsole && consolePurged.displayLabels === "cleared" && cleared(labelledConsole, await row()) &&
    afterConsole.retained === 0 && !afterConsole.saved, { consolePurged, labelledConsole, row: await row(), afterConsole });

  await seed();
  const beforeConsoleStore = await state();
  const consoleStore = await consoleDelete(bare, await openPurger(false));
  const afterConsoleStore = await state();
  suite.check("the console's channel delete with explicit creds and no signing material refuses a space with a label store by name and removes nothing", consoleStore.ok === false &&
    consoleStore.error === storeExists && JSON.stringify(afterConsoleStore) === JSON.stringify(beforeConsoleStore) && afterConsoleStore.saved && beforeConsoleStore.store !== undefined, { consoleStore, beforeConsoleStore, afterConsoleStore });

  await seed();
  const labelledOther = await label();
  const beforeOther = await state();
  const strangerFile = await purge(await mintCreds(composeSpaceAuth(auth, otherAccount), newIdentity(), "channel-purger"));
  const afterOther = await state();
  suite.check("with the signing material here, a credentials file from another account is not given that material: the file cannot check the store, the purge refuses by name and the labels and history stay as they were", strangerFile.code === 2 && strangerFile.out.includes(cannotCheck) &&
    JSON.stringify(await row()) === JSON.stringify(labelledOther) && labelledOther?.labels.length === 1 && JSON.stringify(afterOther) === JSON.stringify(beforeOther) &&
    afterOther.saved && beforeOther.retained >= 1 && beforeOther.store !== undefined, { strangerFile, labelledOther, row: await row(), beforeOther, afterOther });

  await seed();
  const store = await openDisplayLabelBucket(inspector, space, false);
  const current = await row();
  const stored = current && await jsm.streams.getMessage(labelStream, { last_by_subj: labelKey });
  await writeDisplayLabels(store, { kind: "channel-display-labels", v: 1, space, channel, version: Number.MAX_SAFE_INTEGER, ...(current ? { generation: current.generation } : {}),
    labels: ["team:ops"], audit: { operation: "add", tag: "team:ops", principal: { kind: "person", owner, actor: "cli", uid: mintLifecycleUid() } } }, stored?.seq ?? 0);
  const stuck = await row();
  const beforeStuck = await state();
  const refusedStuck = await purge(await purger(auth, true));
  const afterStuck = await state();
  suite.check("a label row whose version cannot advance is refused before anything is removed, with history, metadata and the row intact", stuck?.version === Number.MAX_SAFE_INTEGER &&
    refusedStuck.code !== 0 && refusedStuck.out.includes(`The display label version for #${channel} cannot advance. Nothing was removed.`) &&
    beforeStuck.retained >= 1 && beforeStuck.saved && JSON.stringify(afterStuck) === JSON.stringify(beforeStuck) && JSON.stringify(await row()) === JSON.stringify(stuck),
    { refusedStuck, beforeStuck, afterStuck, stuck });

  await inspector.close();
  assert.equal(suite.passed() + suite.failed(), 22);
} finally {
  await killAndAwaitExit(broker); release();
  rmSync(temp, { recursive: true, force: true });
}
suite.finish();
