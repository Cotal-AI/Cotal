/** Run after building. Real device login, built CLI, auth daemon, and broker. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { toNodeHandler } from "better-auth/node";
import { bearer, deviceAuthorization, jwt } from "better-auth/plugins";
import { decodeJwt } from "jose";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { channelBucket, chatStream, clearChannel, chatSubject, createSpaceAuth, describeEndpoint, dialerFor, DISPLAY_LABEL_CONTRACTS, DISPLAY_LABEL_KIND, invokeCommand, isPublishPermissionDenied, mintLifecycleUid, newIdentity, registryListingCaller, standaloneConnectOpts, type EpCaller } from "@cotal-ai/core";
import { authDir, recordMesh, saveSpaceAuth, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox, privateUserHome } from "@cotal-ai/smoke-kit";
import { cotalAuthProvider, deriveOwnerForIdpSubject, grantActor, loadOwnerSecret } from "../src/index.js";
import { managedActorLedgerDir, ledgerRowFilename } from "../src/ledger.js";
import { establishIdpSession } from "../src/login.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { loadAuthServiceInfo, loadCalloutAuth, loadServiceKeys } from "../src/store.js";
import { approveDevice } from "./_device-approval.js";
import { checkDisplayLabelBrokerFaults } from "./_display-label-broker-faults.js";
import { checkDisplayLabelClientRefusals } from "./_display-label-client-checks.js";
import { readJson } from "./_display-label-json.js";
import { checkOlderDisplayLabelService } from "./_display-label-older-service.js";
import { checkPurgerPath } from "./_display-label-purger-path.js";
import { checkPurgeOfUnknownName, checkPurgeQuestion } from "./_display-label-unknown.js";
import { checkFirstSignedInDelete } from "./_display-label-first-delete.js";
import { brokerDenied, callLabelPurge, checkLabelPurgeCommand } from "./_display-label-purge.js";
privateUserHome();

const suite = createSuite();
const run = promisify(execFile);
const temp = mkdtempSync(join(tmpdir(), "cotal-tags-"));
const root = join(temp, "root"), home = join(temp, "home"), xdg = join(home, "xdg");
for (const path of [join(root, ".cotal"), home, xdg]) mkdirSync(path, { recursive: true, mode: 0o700 });
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: xdg });
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  COTAL_HOME: home, XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
const bin = join(import.meta.dirname, "../../../bin/dist/cotal.js");
const server = `nats://127.0.0.1:${await freePort()}`;
const space = `labels-${process.pid}`;
const dir = userAuthStateDir(root, space);
const store = workspaceSecretStore(root);
const channel = "labels.shared";
const deadlineMs = 4000;
const commands = ["label-add", "label-remove", "label-set", "label-claim", "label-list", "label-list-many"];
const denial = { code: "permission-denied", outcome: "not-executed", message: "You are not authorized to use display labels on that channel." };
const unreadableGrant = { code: "unavailable", outcome: "not-executed", message: "Display label authority could not be checked." };
const backupCase = process.env.COTAL_SMOKE_DISPLAY_LABEL_BACKUP;

const cli = (...args: string[]) => cliWith({}, ...args);

async function cliWith(extra: Record<string, string>, ...args: string[]) {
  const childEnv = { ...env, ...extra };
  assertSmokeSandboxDown(sandbox, args, { cwd: root, env: childEnv });
  try {
    const result = await run(process.execPath, [bin, ...args], { cwd: root, env: childEnv, timeout: backupCase ? 120_000 : 45_000 });
    return { code: 0, out: result.stdout + result.stderr, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    if (typeof e.code !== "number") throw error;
    const stdout = e.stdout ?? "", stderr = e.stderr ?? "";
    return { code: e.code, out: `${stdout}${stderr}`, stdout, stderr };
  }
}

let handler: ReturnType<typeof toNodeHandler>;
const idp = createServer((req, res) => handler(req, res));
await new Promise<void>((ready) => idp.listen(0, "127.0.0.1", ready));
const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
const base = `${origin}/api/auth`;
const auth = betterAuth({ baseURL: origin, secret: "smoke-only-labels-idp-secret-for-local-test",
  database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], deviceCode: [] }),
  emailAndPassword: { enabled: true },
  plugins: [jwt({ jwt: { issuer: origin, audience: origin } }), bearer(), deviceAuthorization({ expiresIn: "2m", interval: "1s", validateClient: (id) => id === "cotal-cli" })],
});
handler = toNodeHandler(auth);

async function signUp(name: string) {
  const { headers, response } = await auth.api.signUpEmail({ returnHeaders: true,
    body: { email: `${name}@example.test`, password: "smoke-only-password", name } });
  return { sub: response.user.id, cookie: headers.get("set-cookie")!.split(";")[0]! };
}

async function idpTokenFor(person: Awaited<ReturnType<typeof signUp>>) {
  const jwtRes = await fetch(`${base}/token`, { headers: { cookie: person.cookie } });
  assert.equal(jwtRes.status, 200);
  return (await jwtRes.json() as { token: string }).token;
}

async function connectAs(person: Awaited<ReturnType<typeof signUp>>, caller: EpCaller) {
  return connectIssued(caller, { idpToken: await idpTokenFor(person), actor: caller.actor });
}

async function connectIssued(caller: EpCaller, proof: Record<string, string>) {
  const info = loadAuthServiceInfo(dir)!;
  const exchange = await fetch(`${info.url}/exchange`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${info.cap}` },
    body: JSON.stringify(proof),
  });
  assert.equal(exchange.status, 200, "the real auth exchange must accept the person");
  const { token } = await exchange.json() as { token: string };
  const sentinelCreds = (await loadCalloutAuth(store, space))!.sentinelCreds;
  const opts = standaloneConnectOpts({ bearer: token, sentinelCreds, tls: false });
  const nc = await dialerFor(server)({ ...opts, servers: server, reconnect: false });
  connections.push(nc);
  const issued = await registryListingCaller(nc, space, caller, { connId: String(opts.name), exp: decodeJwt(token).exp });
  assert.ok(issued, "ordinary user-auth listing issuance already exists");
  const { answer, responder } = await describeEndpoint(nc, space, "auth", caller, { deadlineMs });
  const service = { endpoint: "auth", owner: answer.descriptor.owner, caller, responder,
    commands: new Map(commands.map(command => [command, { command, contract: DISPLAY_LABEL_CONTRACTS[command as keyof typeof DISPLAY_LABEL_CONTRACTS],
      class: "ephemeral", capability: "tags", modes: [], targeted: false }])) };
  return { nc, issued, service, bearer: token, advertised: answer.descriptor.clusters.flatMap(cluster => cluster.commands), call: (command: string, args: Record<string, unknown>, useIssued = true) =>
    invokeCommand(nc, space, service, command, args, { deadlineMs, noInstanceRepair: true, ...(useIssued ? { caller: issued } : {}) }) };
}

const connections: Awaited<ReturnType<ReturnType<typeof dialerFor>>>[] = [];

async function checkEdits(alpha: Awaited<ReturnType<typeof connectAs>>, beta: Awaited<ReturnType<typeof connectAs>>) {
  async function check(label: string, call: Promise<Awaited<ReturnType<typeof alpha.call>>>, expected: unknown) {
    const result = await call.catch((e: unknown) => e);
    try { assert.deepEqual((result as Awaited<typeof call>).reply?.data, expected); suite.check(label, true); }
    catch { suite.check(label, false, result); }
  }
  await check("direct alpha adds to the CLI's labels", alpha.call("label-add", { channel, tag: "status:old" }),
    { channel, labelVersion: 2, status: "stored" });
  await check("direct beta replaces alpha's value", beta.call("label-set", { channel, tag: "status:new" }),
    { channel, labelVersion: 3, status: "stored" });
  await check("direct beta removes the CLI's label", beta.call("label-remove", { channel, tag: "triage" }),
    { channel, labelVersion: 4, status: "stored" });
  await check("direct alpha lists the shared version", alpha.call("label-list", { channel }),
    { channel, labelVersion: 4, labels: ["status:new"] });
  await check("other channel version starts independently", alpha.call("label-add", { channel: "labels.other", tag: "triage" }),
    { channel: "labels.other", labelVersion: 1, status: "stored" });
  await check("other channel leaves the original version alone", alpha.call("label-list", { channel }),
    { channel, labelVersion: 4, labels: ["status:new"] });
}

async function checkClaims(alpha: Awaited<ReturnType<typeof connectAs>>, beta: Awaited<ReturnType<typeof connectAs>>) {
  const name = "labels.claims", ROUNDS = 20;
  const seeded = await cli("channel", "set", name, "--desc", "Claim fixture", "--plain");
  assert.equal(seeded.code, 0, seeded.out);
  const send = async (person: typeof alpha, command: string, tag: string) => (await person.call(command, { channel: name, tag })).reply;
  const listed = async () => (await alpha.call("label-list", { channel: name })).reply.data as { labels: string[]; labelVersion: number };
  const answers = [];
  for (const [person, tag] of [[alpha, "owner:alpha"], [beta, "owner:beta"], [alpha, "owner:alpha"]] as const) answers.push((await send(person, "label-claim", tag)).data);
  suite.check("the first person's claim is saved, the second person learns who has it, and the repeated claim changes nothing", isDeepStrictEqual(answers, [
    { channel: name, labelVersion: 1, status: "stored" }, { channel: name, labelVersion: 1, status: "taken", held: ["owner:alpha"] },
    { channel: name, labelVersion: 1, status: "unchanged" }]) && isDeepStrictEqual((await listed()).labels, ["owner:alpha"]), answers);
  const rounds = async (command: string, category: string) => {
    const replies = [];
    for (let round = 0; round < ROUNDS; round++) {
      const tags = [`${category}${round}:alpha`, `${category}${round}:beta`] as const;
      replies.push({ tags, data: (await Promise.all([send(alpha, command, tags[0]), send(beta, command, tags[1])]))
        .map(reply => reply.ok ? reply.data as { status: string; held?: string[] } : undefined) });
    }
    return replies;
  };
  const claimed = await rounds("label-claim", "claim"), after = (await listed()).labels;
  const winners = claimed.map(({ tags, data }) => tags.find((_, i) => data[i]?.status === "stored"));
  suite.check(`${ROUNDS} times two people claim at the same moment: one is saved, and the other is told who has it`, claimed.length === ROUNDS &&
    claimed.every(({ data }, i) => winners[i] !== undefined && data.map(row => row?.status).sort().join() === "stored,taken" &&
      isDeepStrictEqual(data.find(row => row?.status === "taken")?.held, [winners[i]])) &&
    isDeepStrictEqual(after.filter(label => label.startsWith("claim")), [...winners].sort()), { claimed, after });
  const replaced = await rounds("label-set", "set");
  suite.check(`${ROUNDS} times two people set at the same moment: both are saved, and neither is told`, replaced.length === ROUNDS &&
    replaced.every(({ data }) => data.every(row => row?.status === "stored")), replaced);
}

type LabelCall = ReturnType<Awaited<ReturnType<typeof connectAs>>["call"]>;

async function brokerRefused(call: LabelCall) {
  try { await call; return false; }
  catch (error) {
    const e = error as { code?: string; outcome?: string; message?: string };
    return e.code === "permission-denied" && e.outcome === "not-executed" && e.message?.includes("REFUSED BY THE BROKER") === true;
  }
}

function serviceRefused(reply: Awaited<LabelCall>["reply"]) {
  return !reply.ok && reply.error.code === denial.code && reply.error.outcome === denial.outcome && reply.error.message === denial.message;
}

async function checkPrivateNamespace(nc: Awaited<ReturnType<typeof connectAs>>["nc"]) {
  const subject = `$JS.API.STREAM.MSG.GET.KV_cotal_display_labels_${space}`;
  const body = new TextEncoder().encode(JSON.stringify({ last_by_subj: `$KV.cotal_display_labels_${space}.channel.${channel}` }));
  try {
    await nc.request(subject, body, { timeout: 2000 });
    suite.check("the tags credential has no raw label store read", false);
  } catch (error) {
    suite.check("the tags credential has no raw label store read", isPublishPermissionDenied(error), error);
  }
}

async function purgerView(person: Person, caller: EpCaller) {
  const info = loadAuthServiceInfo(dir)!;
  const exchange = await fetch(`${info.url}/exchange`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${info.cap}` },
    body: JSON.stringify({ idpToken: await idpTokenFor(person), actor: caller.actor, view: "channel-purger" }),
  });
  assert.equal(exchange.status, 200);
  const { token } = await exchange.json() as { token: string };
  assert.deepEqual(decodeJwt<{ act: { scope: string[] } }>(token).act.scope, ["admin"]);
  return { token, sentinelCreds: (await loadCalloutAuth(store, space))!.sentinelCreds };
}

async function checkPurgerNamespace(person: Person, caller: EpCaller, withdraw: () => void) {
  const { token, sentinelCreds } = await purgerView(person, caller);
  const opts = standaloneConnectOpts({ bearer: token, sentinelCreds, tls: false });
  const nc = await dialerFor(server)({ ...opts, servers: server, reconnect: false });
  try {
    const bucket = `cotal_display_labels_${space}`;
    const stream = `KV_${bucket}`;
    const rowSubject = `$KV.${bucket}.channel.${channel}`;
    const invalid = await Promise.all([
      nc.request(`$JS.API.STREAM.INFO.${stream}`, undefined, { timeout: 2000 }).then(() => false, isPublishPermissionDenied),
      nc.request(`$JS.API.STREAM.MSG.GET.${stream}`, new TextEncoder().encode(JSON.stringify({ last_by_subj: rowSubject })), { timeout: 2000 })
        .then(() => false, isPublishPermissionDenied),
      jetstream(nc).publish(rowSubject, new Uint8Array(), { expect: { lastSubjectSequence: 0 } }).then(() => false, isPublishPermissionDenied),
    ]);
    suite.check("the real channel-purger cannot read label stream INFO", invalid[0] === true, invalid);
    for (const [index, verb] of ["MSG.GET", "KV publish"].entries())
      suite.check(`the real channel-purger cannot use label ${verb}`, invalid[index + 1] === true, invalid);
    const keys = (await loadServiceKeys(store, space))!;
    const reader = await openAuthorityClient({ server, space, dataAccount: keys.dataAccount, log: console.error,
      label: "smoke:label-purger-observer", grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`,
        `$JS.API.STREAM.MSG.GET.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
    try {
      const jsm = await jetstreamManager(reader.nc);
      const state = (await jsm.streams.info(stream)).state;
      const denied = await Promise.all(["DELETE", "UPDATE", "PURGE"].map(verb => nc.request(`$JS.API.STREAM.${verb}.${stream}`, undefined, { timeout: 2000 })
        .then(() => false, isPublishPermissionDenied)));
      const after = (await jsm.streams.info(stream)).state;
      suite.check("the real purger lacks all three label stream mutation verbs", denied.length === 3 && denied.every(Boolean) &&
        state.messages === after.messages && state.bytes === after.bytes && state.last_seq === after.last_seq, { denied, state, after });
      const discoveryBearer = (await connectAs(person, caller)).bearer;
      const name = "purge.permission-cell";
      const subject = `$KV.${bucket}.channel.${name}`;
      const target = { servers: server, space, channel: name, bearer: token, sentinelCreds, labelDiscoveryBearer: discoveryBearer };
      const seeded = await cli("channel", "set", name, "--desc", "Permission cell fixture", "--plain");
      assert.equal(seeded.code, 0, seeded.out);
      const success = await clearChannel(target);
      const entry = await jsm.streams.getMessage(stream, { last_by_subj: subject });
      withdraw();
      const refusal = await clearChannel(target).then(() => undefined, (error: unknown) => error as Error);
      const unchanged = await jsm.streams.getMessage(stream, { last_by_subj: subject });
      suite.check("the same channel-purger credential clears one channel through clearChannel under live admin and the broker refuses it after withdrawal", success.displayLabels === "cleared" &&
        refusal?.name === "AuthorizationError" && !!entry && unchanged?.seq === entry.seq && Buffer.from(unchanged.data).equals(Buffer.from(entry.data)), { success, refusal });
    } finally { await reader.close(); }
  } finally { await nc.close(); }
}

async function checkManaged(parent: EpCaller, person: Awaited<ReturnType<typeof connectAs>>) {
  const expected = { channel, labelVersion: 4, labels: ["status:new"] };
  const names = ["negative regression for an unproved managed root", "managed child with parent", "alias-only managed row", "conversation actor", "unparseable managed row"];
  const replies: unknown[] = [];
  for (const [index, name] of names.entries()) {
    const { owner } = parent, actor = index === 3 ? "pa_abcdefghijklmnopqrstuvwxyz" : newIdentity().id, uid = mintLifecycleUid();
    const grant = await cotalAuthProvider.grantAgent({ store, dir, space, broker: { server }, owner, actor,
      lifecycleUid: uid, scope: ["tags"], allowSubscribe: [channel], allowPublish: [],
      ...(index === 1 || index === 2 ? { parent: `${owner}.${parent.actor}` } : {}), custody: { kind: "foreground" }, fresh: true });
    try {
      const managed = await connectIssued({ owner, actor, uid }, { owner, actor, actorToken: grant.actorToken });
      const path = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, actor));
      const original = readFileSync(path);
      const corrupt = index === 4;
      if (corrupt) writeFileSync(path, "{");
      try {
      const result = await managed.call("label-add", { channel, tag: "managed" });
      const refusal = corrupt ? unreadableGrant : denial;
      if (!corrupt) replies.push(result.reply.error);
      if (index === 0) suite.check("managed describe lists label commands but execution refuses",
        commands.every(command => managed.advertised.includes(command)) && !result.reply.ok &&
        result.reply.error?.code === denial.code && result.reply.error.outcome === denial.outcome &&
        result.reply.error.message === denial.message, { advertised: managed.advertised, reply: result.reply });
      const stored = await person.call("label-list", { channel });
      suite.check(name, !result.reply.ok && result.reply.error?.code === refusal.code && result.reply.error.outcome === refusal.outcome && result.reply.error.message === refusal.message &&
        JSON.stringify(stored.reply.data) === JSON.stringify(expected), { reply: result.reply, stored: stored.reply });
      for (const command of ["label-list", "label-list-many"]) {
        const reply = await managed.call(command, command === "label-list" ? { channel } : { channels: [channel] });
        suite.check(`${name}: direct ${command} refused`, !reply.reply.ok &&
          reply.reply.error?.code === refusal.code && reply.reply.error.outcome === refusal.outcome && reply.reply.error.message === refusal.message, reply.reply);
      }
      } finally { if (corrupt) writeFileSync(path, original); }
      await managed.nc.close();
    } finally { await cotalAuthProvider.revokeAgent({ dir, owner, actor, lifecycleUid: uid }); }
  }
  suite.check("all managed and conversation provenance refusals are identical", replies.every(reply => JSON.stringify(reply) === JSON.stringify(replies[0])), replies);
}

async function checkHistory(expected: readonly EpCaller[]) {
  const bucket = `cotal_display_labels_${space}`;
  const stream = `KV_${bucket}`;
  const next_by_subj = `$KV.${bucket}.channel.${channel}`;
  const keys = (await loadServiceKeys(store, space))!;
  const reader = await openAuthorityClient({ server, space, dataAccount: keys.dataAccount, log: console.error,
    label: "smoke:label-audit-reader", grants: (id) => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    const jsm = await jetstreamManager(reader.nc);
    let seq = 1;
    const audit = [];
    for (const [index, caller] of expected.entries()) {
      const request = { seq, next_by_subj };
      const entry = await jsm.streams.getMessage(stream, request);
      assert.ok(entry);
      const row = entry.json<{ version: number; audit: { principal: EpCaller & { kind: string; generation: string } } }>();
      const p = row.audit.principal;
      audit.push({ version: row.version, identity: p.owner === caller.owner && p.actor === caller.actor && p.uid === caller.uid,
        kind: p.kind, issued: /^[a-f0-9]{32}$/.test(p.generation) });
      seq = entry.seq + 1;
      assert.equal(row.version, index + 1);
    }
    suite.check("the CLI and direct edits retain their distinct verified people and issued generations", audit.every(p => p.identity && p.issued && p.kind === "person"), audit);
  } finally { await reader.close(); }
}

async function checkPurge() {
  const purge = await cli("channel", "remove", channel, "--purge", "--yes", "--plain");
  suite.check("the built CLI confirms display labels were cleared by purge", purge.code === 0 && /Display labels:\s+cleared/.test(purge.out), purge);
  const recreated = await cli("channel", "set", channel, "--desc", "After purge", "--plain");
  assert.equal(recreated.code, 0, recreated.out);
  const after = await cli("tags", "list", channel, "--json");
  suite.check("recreating a purged channel shows no pre-purge labels", after.code === 0 && after.out.includes('"labels":[]'), after);
}

async function checkPurgeAfterPlainRemoval() {
  const name = "purge.metadata-only";
  for (const command of [["channel", "set", name, "--desc", "Metadata only"],
    ["tags", "add", name, "triage"], ["channel", "remove", name, "--yes"]]) {
    const result = await cli(...command, "--plain");
    assert.equal(result.code, 0, result.out);
  }
  const purge = await cli("channel", "remove", name, "--purge", "--yes", "--json");
  const reply = readJson(purge, "purge after a metadata-only removal");
  suite.check("purge clears labels kept after metadata-only removal", purge.code === 0 &&
    reply.result?.displayLabels === "cleared" && reply.result?.purged === 0 && reply.result?.removed === false, purge);
  const absent = await cli("tags", "list", name, "--json");
  suite.check("cleanup alone does not surface a channel", absent.code === 2 && absent.out.includes("TARGET_NOT_FOUND"), absent);
  const recreated = await cli("channel", "set", name, "--desc", "Recreated after cleanup", "--plain");
  assert.equal(recreated.code, 0, recreated.out);
  const list = await cli("tags", "list", name, "--json");
  suite.check("recreated metadata-only channel has an empty versioned fence", list.code === 0 &&
    /"labelVersion":2/.test(list.out) && /"labels":\[\]/.test(list.out), list);
}

async function checkPartialPurge(caller: EpCaller) {
  const keys = (await loadServiceKeys(store, space))!;
  const bucket = `cotal_display_labels_${space}`;
  const names = ["purge.partial-plain", "purge.partial-json"];
  const writer = await openAuthorityClient({ server, space, dataAccount: keys.dataAccount, log: console.error,
    label: "smoke:label-purge-fixture", grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${chatStream(space)}`,
      `$JS.API.STREAM.PURGE.${chatStream(space)}`, ...names.flatMap(name => [
      `$KV.${bucket}.channel.${name}`, chatSubject(space, caller.owner, caller.actor, name),
    ])], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    for (const [index, name] of names.entries()) {
      const seed = await cli("channel", "set", name, "--desc", "Partial purge fixture", "--plain");
      assert.equal(seed.code, 0, seed.out);
      const bytes = new TextEncoder().encode("{}");
      const history = chatSubject(space, caller.owner, caller.actor, name);
      await writer.nc.request(history, bytes, { timeout: 3000 });
      await writer.nc.request(`$KV.${bucket}.channel.${name}`, bytes, { timeout: 3000 });
      const partial = await cli("channel", "remove", name, "--purge", "--yes", index === 0 ? "--plain" : "--json");
      if (index === 0) {
        const card = await cli("channel", "show", name, "--json");
        const jsm = await jetstreamManager(writer.nc);
        const { state } = await jsm.streams.info(chatStream(space), { subjects_filter: history });
        suite.check("purge refuses a known undecodable label row before removing anything", partial.code === 2 &&
          partial.out.includes(`The display label record for #${name} could not be read. Nothing was removed.`) &&
          card.code === 0 && card.out.includes("Partial purge fixture") && state.subjects?.[history] === 1, { partial, card });
      } else {
        const reply = readJson(partial, "JSON purge of an unreadable label row");
        suite.check("JSON purge names the unreadable label row and confirms no changes", partial.code === 2 && reply.outcome === "refused" &&
          reply.error?.code === "DEPENDENCY_UNAVAILABLE" &&
          reply.error?.message === `The display label record for #${name} could not be read. Nothing was removed.` && !reply.changed?.length, partial);
        // Establish the state a prior partial purge left before the label store recovered.
        const jsm = await jetstreamManager(writer.nc);
        const purged = await jsm.streams.purge(chatStream(space), { filter: history });
        assert.equal(purged.purged, 1);
        const removed = await cli("channel", "remove", name, "--yes", "--plain");
        assert.equal(removed.code, 0, removed.out);
        const subject = `$KV.${bucket}.channel.${name}`;
        await writer.nc.request(subject, new TextEncoder().encode(JSON.stringify({ kind: DISPLAY_LABEL_KIND, v: 1, space,
          channel: name, version: 1, labels: ["triage"], audit: { operation: "add", tag: "triage", principal: { kind: "person", ...caller } } })), { timeout: 3000 });
        const retry = await cli("channel", "remove", name, "--purge", "--yes", "--json");
        const recovered = readJson(retry, "retry of the purge after the label store recovered");
        suite.check("retry finishes label cleanup after history and metadata were removed", retry.code === 0 &&
          recovered.result?.displayLabels === "cleared" && recovered.result?.purged === 0 && recovered.result?.removed === false, retry);
        const recreated = await cli("channel", "set", name, "--desc", "Recreated after retry", "--plain");
        assert.equal(recreated.code, 0, recreated.out);
        const list = await cli("tags", "list", name, "--json");
        suite.check("retry stores an empty versioned fence", list.code === 0 &&
          /"labelVersion":2/.test(list.out) && /"labels":\[\]/.test(list.out), list);
      }
    }
  } finally { await writer.close(); }
}

try {
  const open = await cli("up", "--open", "--no-manager", "--server", server, "--space", space);
  assert.equal(open.code, 0, open.out);
  const unsupported = await cli("tags", "list", channel, "--space", space, "--json");
  suite.check("the built CLI names unsupported open mode", unsupported.code === 2 && /display labels/i.test(unsupported.out), unsupported);
  const staticSpace = `${space}-static`;
  const staticRoot = join(temp, "static");
  mkdirSync(authDir(staticRoot), { recursive: true, mode: 0o700 });
  saveSpaceAuth(authDir(staticRoot), await createSpaceAuth(staticSpace));
  const priorHome = process.env.COTAL_HOME;
  try {
    process.env.COTAL_HOME = home;
    recordMesh({ space: staticSpace, server: `nats://127.0.0.1:${await freePort()}`, root: staticRoot, mode: "auth", ts: new Date().toISOString() });
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
  }
  const staticResult = await cli("tags", "list", channel, "--space", staticSpace, "--json");
  suite.check("the built CLI names unsupported static mode", staticResult.code === 2 && /display labels/i.test(staticResult.out), staticResult);
  const down = await cli("down", "--yes");
  assert.ok(down.code === 0 || down.code === 4, down.out);
  const up = await cli("up", "--user-auth", "--idp", base, "--detach", ...(backupCase ? [] : ["--no-manager"]), "--server", server, "--space", space);
  if (up.code !== 0) {
    for (const log of readdirSync(join(root, ".cotal")).filter(name => /^auth-service\..+\.log$/.test(name)))
      console.error(readFileSync(join(root, ".cotal", log), "utf8").split("\n").slice(-25).join("\n"));
  }
  assert.equal(up.code, 0, up.out);
  const [alpha, beta] = await Promise.all([signUp("alpha"), signUp("beta")]);
  await establishIdpSession({ dir: home, idpUrl: base, clientId: "cotal-cli", onPrompt: (p) => approveDevice({ base, origin, cookie: alpha.cookie }, p.userCode) });
  const ownerSecret = (await loadOwnerSecret(store, space))!;
  const grant = (person: typeof alpha, actor: string, scope: string[], allowSubscribe: string[], lifecycleUid?: string, allowPublish: string[] = []) => {
    const owner = deriveOwnerForIdpSubject(ownerSecret, origin, person.sub);
    const row = grantActor(dir, { owner, actor, scope, allowSubscribe, allowPublish, ...(lifecycleUid ? { lifecycleUid } : {}) });
    return { owner, actor, uid: row.lifecycleUid! };
  };
  if (backupCase) {
    const caller = grant(alpha, "cli", ["admin", "tags", "spawn", "role:default"], [">"], undefined,
      backupCase === "paired" ? [channel, "purge.empty"] : backupCase === "owed" ? [channel] : backupCase === "lost" ? [channel, "purge.healthy", "purge.lossy"] : []);
    const limited = backupCase === "paired" ? grant(beta, "limited", ["tags"], ["elsewhere"]) : undefined;
    await checkBackupCase(caller, limited && (async () => {
      const person = await connectAs(beta, limited);
      try { return (await person.call("label-list", { channel })).reply; }
      finally { await person.nc.close(); }
    }), async name => {
      const person = await connectAs(alpha, caller);
      try { return await callLabelPurge(space, person, name); }
      finally { await person.nc.close(); }
    }, async (command, args) => {
      const person = await connectAs(alpha, caller);
      try { return (command === "label-purge" ? await callLabelPurge(space, person, String(args.channel)) : (await person.call(command, args)).reply) as Awaited<ReturnType<NonNullable<Parameters<typeof checkBackupCase>[3]>>>; }
      finally { await person.nc.close(); }
    });
  } else await checkOrdinaryLabels(alpha, beta, grant);
} catch (error) {
  suite.check("display labels live fixture completed", false, error);
} finally {
  await Promise.all(connections.map((nc) => nc.close()));
  const stop = await cli("down", "--yes");
  await new Promise<void>((done) => idp.close(() => done()));
  if (stop.code === 0 || stop.code === 4) rmSync(temp, { recursive: true, force: true });
  else suite.check("fixture shutdown confirmed", false, stop);
}
const expected = backupCase === "paired" ? 26 : backupCase === "owed" ? 19 : backupCase === "lost" ? 13 : backupCase ? 4 : 213;
const count = suite.passed() + suite.failed();
if (count !== expected) suite.check(`cell count: ran ${count}, expected ${expected}`, false);
suite.finish();

type Person = Awaited<ReturnType<typeof signUp>>;
type Grant = (person: Person, actor: string, scope: string[], allowSubscribe: string[], lifecycleUid?: string) => EpCaller;

function checkJsonReader() {
  const document = '{"outcome":"ok","result":{"labels":["triage"]}}';
  const reply = { code: 0, stdout: `${document}\n`, stderr: "a warning the command wrote on standard error\n" };
  const second = "a second line after the document";
  const split = { code: 3, stdout: `${document}\n${second}\n`, stderr: reply.stderr };
  let message = "";
  try { readJson(split, "reader cell"); } catch (error) { message = (error as Error).message; }
  suite.check("the JSON reader parses standard output alone and names both streams, whole, when it does not parse",
    JSON.stringify(readJson(reply, "reader cell")) === document && message.includes("reader cell") && message.includes("exit 3") &&
    message.includes(`--- stdout ---\n${document}\n${second}\n`) && message.includes(`--- stderr ---\n${reply.stderr}`), { message });
}

async function checkOrdinaryLabels(alpha: Person, beta: Person, grant: Grant) {
  const a = grant(alpha, "cli", [], [">"]);
  const beforeTags = await connectAs(alpha, a);
  const upgrade = await cli("tags", "list", channel, "--json");
  suite.check("a freshly exchanged credential without tags is refused without restart guidance", upgrade.code === 2 && !/sign in again|restart your managed agent/i.test(upgrade.out), upgrade);
  checkJsonReader();
  grant(alpha, "cli", ["admin", "tags"], [">"], a.uid);
  await checkPurgeOfUnknownName({ space, server, dataAccount: (await loadServiceKeys(store, space))!.dataAccount, cli, check: suite.check });
  await checkFirstSignedInDelete({ space, server, dataAccount: (await loadServiceKeys(store, space))!.dataAccount, owner: a.owner, actor: a.actor, temp, cli, check: suite.check });
  await checkPurgeQuestion({ space, server, dataAccount: (await loadServiceKeys(store, space))!.dataAccount, owner: a.owner, actor: a.actor, bin, cwd: root, env, cli, check: suite.check });
  const seed = await cli("channel", "set", channel, "--desc", "Shared display labels", "--plain");
  assert.equal(seed.code, 0, seed.out);
  const other = await cli("channel", "set", "labels.other", "--desc", "Another channel", "--plain");
  assert.equal(other.code, 0, other.out);
  const add = await cli("tags", "add", `#${channel}`, "triage", "--plain");
  const list = await cli("tags", "list", channel, "--plain");
  const duplicate = await cli("tags", "add", channel, "triage", "--json");
  const json = await cli("tags", "list", channel, "--json");
  console.log("add:", add.out.trim(), "\nlist:", list.out.trim());
  suite.check("signed-in built CLI adds", add.code === 0 && add.out.includes(`saved for #${channel} (label version 1)`), add);
  suite.check("signed-in built CLI lists in plain", list.code === 0 && list.out.includes(`#${channel} (label version 1)`) && /^\s*triage$/m.test(list.out), list);
  suite.check("built CLI reports a no-op in JSON", duplicate.code === 0 && /"outcome":"no-op"/.test(duplicate.out), duplicate);
  suite.check("built CLI lists in JSON", json.code === 0 && /"labels":\["triage"\]/.test(json.out), json);
  suite.check("an invalid target, a bare set and a bare claim are usage errors", (await cli("tags", "list", "labels.*")).code === 1 &&
    (await cli("tags", "set", channel, "triage")).code === 1 && (await cli("tags", "claim", channel, "triage")).code === 1);
  const first = await connectAs(alpha, a);
  const b = grant(beta, "cli", ["tags"], [">"]);
  const second = await connectAs(beta, b);
  const limited = await connectAs(beta, grant(beta, "limited", ["tags"], ["elsewhere"]));
  const noTags = await connectAs(beta, grant(beta, "no_tags", [], [">"]));
  await checkEdits(first, second);
  await checkHistory([a, a, b, b]);
  await checkClaims(first, second);
  await checkPrivateNamespace(first.nc);
  const purger = grant(beta, "purge_admin", ["admin"], ["elsewhere"]);
  await checkPurgerNamespace(beta, purger, () => { grant(beta, "purge_admin", [], ["elsewhere"], purger.uid); });
  const tagsOnlyPurge = await callLabelPurge(space, second, channel);
  suite.check("a person's tags-only credential holds no publish permission on the label-purge request subject",
    !tagsOnlyPurge.ok && brokerDenied(tagsOnlyPurge.error), tagsOnlyPurge);
  const forged = await first.call("label-add", { channel, tag: "forgery", owner: b.owner }).catch((e: unknown) => e);
  suite.check("label command rejects a body-supplied identity", (forged as { code?: string }).code === "bad-request");
  await checkManaged(a, first);
  for (const command of commands.filter(command => command !== "label-list-many")) {
    const args = { channel, ...(command === "label-list" ? {} : { tag: "test:refused" }) };
    suite.check(`${command}: broker refuses a credential minted without tags`, await brokerRefused(noTags.call(command, args)));
    const { reply } = await limited.call(command, args);
    suite.check(`${command}: auth service refuses tags without channel read`, serviceRefused(reply), reply);
  }
  suite.check("broker refuses the same credential after its grant gains tags", await brokerRefused(beforeTags.call("label-list", { channel })) && !beforeTags.nc.isClosed());
  suite.check("broker refuses the legacy rail", await brokerRefused(first.call("label-list", { channel }, false)));
  grant(alpha, "cli", [], [">"], a.uid);
  const withoutTags = (await first.call("label-list", { channel })).reply;
  suite.check("auth service refuses after tags withdrawal on the same connection", serviceRefused(withoutTags) && !first.nc.isClosed(), withoutTags);
  grant(beta, "cli", ["tags"], ["elsewhere"], b.uid);
  const withoutRead = (await second.call("label-add", { channel, tag: "refused" })).reply;
  suite.check("auth service refuses after read withdrawal on the same connection", serviceRefused(withoutRead) && !second.nc.isClosed(), withoutRead);
  suite.check("auth service replies identically for live tags and read withdrawals", serviceRefused(withoutTags) && serviceRefused(withoutRead) &&
    JSON.stringify(withoutTags.error) === JSON.stringify(withoutRead.error), { withoutTags, withoutRead });
  grant(beta, "limited", ["tags"], [">"], limited.issued.uid);
  const widened = (await limited.call("label-list", { channel })).reply;
  suite.check("auth service applies the original read ceiling after live widening", serviceRefused(widened), widened);
  grant(alpha, "cli", ["admin", "tags"], [">"], a.uid);
  const remove = await cli("channel", "remove", channel, "--yes", "--plain");
  assert.equal(remove.code, 0, remove.out);
  suite.check("plain removal explicitly says display labels were kept", /Display labels:\s+kept/.test(remove.out), remove);
  const absent = await cli("tags", "list", channel, "--json");
  suite.check("a saved label record does not surface a removed channel", absent.code === 2 && absent.out.includes("TARGET_NOT_FOUND"), absent);
  const recreate = await cli("channel", "set", channel, "--desc", "Recreated channel", "--plain");
  assert.equal(recreate.code, 0, recreate.out);
  const restored = await cli("tags", "list", channel, "--json");
  suite.check("plain removal preserves labels and version on name reuse", restored.code === 0 && /"labelVersion":4/.test(restored.out) &&
    /"labels":\["status:new"\]/.test(restored.out), restored);
  await checkPurge();
  await checkPurgeAfterPlainRemoval();
  await checkPartialPurge(a);
  const pathCaller = grant(beta, "purge_path", ["admin"], ["elsewhere"]);
  const pathView = await purgerView(beta, pathCaller);
  await checkPurgerPath({ server, space, dataAccount: (await loadServiceKeys(store, space))!.dataAccount, owner: a.owner, actor: a.actor, cli,
    check: suite.check, bearer: pathView.token, sentinelCreds: pathView.sentinelCreds, discoveryBearer: (await connectAs(beta, pathCaller)).bearer });
  await checkPurgeEndpoint(first, await connectAs(beta, grant(beta, "purge_reader", ["tags"], ["purge.endpoint"])),
    await connectAs(beta, grant(beta, "purge_no_read", ["admin"], ["elsewhere"])));
  await checkManagedPurge(first);
  await checkDisplayLabelBrokerFaults(origin, await idpTokenFor(alpha), await idpTokenFor(beta), suite.check, home, cli, cliWith);
  await checkOlderDisplayLabelService({ releasedBin: await installRelease(), root: join(temp, "released"),
    home, env, idpUrl: base, origin, sub: alpha.sub, cli, check: suite.check });
  await checkDisplayLabelClientRefusals(suite.check);
}

/** The published package that predates display labels, installed as scripts/aged-upgrade-fixture.mjs installs one. */
async function installRelease() {
  const prefix = join(temp, "release-package");
  await run("npm", ["install", "--prefix", prefix, "cotal-ai@0.198.0", "--no-audit", "--no-fund"],
    { cwd: temp, env: { ...env, npm_config_cache: join(temp, "npm-cache") }, timeout: 300_000 });
  return join(prefix, "node_modules", ".bin", "cotal");
}

async function checkManagedPurge(first: Awaited<ReturnType<typeof connectAs>>) {
  const name = "purge.managed", { owner } = first.issued;
  const seed = await cli("channel", "set", name, "--desc", "Managed purge fixture");
  assert.equal(seed.code, 0, seed.out);
  assert.deepEqual((await first.call("label-add", { channel: name, tag: "kept-by-managed" })).reply.data, { channel: name, labelVersion: 1, status: "stored" });
  const keys = (await loadServiceKeys(store, space))!;
  const history = chatSubject(space, owner, "cli", name), labelStream = `KV_cotal_display_labels_${space}`, registry = `KV_${channelBucket(space)}`;
  const client = await openAuthorityClient({ server, space, dataAccount: keys.dataAccount, log: console.error, label: "smoke:managed-purge",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${chatStream(space)}`, `$JS.API.STREAM.MSG.GET.${labelStream}`,
      `$JS.API.STREAM.MSG.GET.${registry}`, history], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    await client.nc.request(history, new TextEncoder().encode("{}"), { timeout: 3000 });
    const jsm = await jetstreamManager(client.nc);
    const observe = async () => {
      const row = await jsm.streams.getMessage(labelStream, { last_by_subj: `$KV.cotal_display_labels_${space}.channel.${name}` });
      const card = await jsm.streams.getMessage(registry, { last_by_subj: `$KV.${channelBucket(space)}.${name}` });
      return { labelSeq: row?.seq, labelBytes: row && Buffer.from(row.data).toString("base64"), version: row?.json<{ version: number }>().version,
        posts: (await jsm.streams.info(chatStream(space), { subjects_filter: history })).state.subjects?.[history],
        card: card && Buffer.from(card.data).toString("base64") };
    };
    const actor = newIdentity().id, uid = mintLifecycleUid();
    const grant = await cotalAuthProvider.grantAgent({ store, dir, space, broker: { server }, owner, actor, lifecycleUid: uid,
      scope: ["admin", "tags"], allowSubscribe: [name], allowPublish: [], custody: { kind: "foreground" }, fresh: true });
    try {
      const managed = await connectIssued({ owner, actor, uid }, { owner, actor, actorToken: grant.actorToken });
      const before = await observe();
      const refused = await callLabelPurge(space, managed, name);
      const refusal = refused.ok ? undefined : refused.error as { code?: string; outcome?: string; message?: string };
      const after = await observe();
      suite.check("a managed agent holding admin and tags is refused label-purge by the broker and nothing changes", refusal !== undefined &&
        brokerDenied(refusal) &&
        before.version === 1 && before.posts === 1 && !!before.card && JSON.stringify(after) === JSON.stringify(before), { refused, before, after });
      const info = loadAuthServiceInfo(dir)!;
      const view = await fetch(`${info.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${info.cap}` },
        body: JSON.stringify({ owner, actor, actorToken: grant.actorToken, view: "channel-purger" }) });
      const viewRefusal = await view.json() as { error?: string };
      suite.check("the same managed agent cannot obtain the channel-purger view", view.status === 400 && viewRefusal.error ===
        "the managed (agent-secret) exchange never mints elevated views - views ride a signed-in human exchange" && JSON.stringify(await observe()) === JSON.stringify(before), { status: view.status, viewRefusal });
    } finally { await cotalAuthProvider.revokeAgent({ dir, owner, actor, lifecycleUid: uid }); }
  } finally { await client.close(); }
}

async function checkPurgeEndpoint(first: Awaited<ReturnType<typeof connectAs>>, readerOnly: typeof first, admin: typeof first) {
  const channel = "purge.endpoint";
  const seed = await cli("channel", "set", channel, "--desc", "Purge endpoint fixture");
  assert.equal(seed.code, 0, seed.out);
  assert.deepEqual((await first.call("label-add", { channel, tag: "before-endpoint-purge" })).reply.data,
    { channel, labelVersion: 1, status: "stored" });
  const keys = (await loadServiceKeys(store, space))!;
  const reader = await openAuthorityClient({ server, space, dataAccount: keys.dataAccount, log: console.error,
    label: "smoke:label-purge-reader", grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.KV_cotal_display_labels_${space}`],
      subscribe: [`_INBOX_${id}.>`] }) });
  try { await checkLabelPurgeCommand({ check: suite.check, space, channel, reader: reader.nc, admin, readerOnly }); }
  finally { await reader.close(); }
}

async function checkBackupCase(caller: EpCaller, refused?: () => Promise<import("@cotal-ai/core").EndpointReply>,
  purge?: (channel: string) => Promise<{ ok: boolean; data?: unknown }>, direct?: Parameters<typeof import("./_display-label-owed.js").checkOwedLabels>[0]["direct"]) {
  const { checkDisplayLabelBackup, checkPairedLabelRestore } = await import("./_display-label-backup.js");
  const seed = await cli("channel", "set", channel, "--desc", "Saved label channel", "--plain");
  assert.equal(seed.code, 0, seed.out);
  const keys = await loadServiceKeys(store, space);
  assert.ok(keys);
  const options = { server, space, dataAccount: keys.dataAccount, cli, channel, directory: temp, check: suite.check };
  if (backupCase === "owed") {
    const { checkOwedLabels } = await import("./_display-label-owed.js");
    assert.ok(direct);
    await checkOwedLabels({ ...options, root, caller, cliWith, idpUrl: base, direct });
  } else if (backupCase === "lost") {
    const { checkLostLabels } = await import("./_display-label-lost.js");
    assert.ok(direct);
    await checkLostLabels({ ...options, root, caller, idpUrl: base, direct });
  } else if (backupCase === "paired") {
    assert.ok(refused && purge);
    await checkPairedLabelRestore({ ...options, root, caller, refused, purge, idpUrl: base });
  } else {
    assert.equal(backupCase, "first-write");
    await checkDisplayLabelBackup(options);
  }
}
