import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as timeout } from "node:timers/promises";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { decodeJwt } from "jose";
import { recordMesh, removeMesh, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { dialerFor, invokeCommand, mintCreds, mintLifecycleUid, newIdentity, registryListingCaller,
  resolveService, setupSpaceStreams, standaloneConnectOpts, channelBucket, chatStream, chatSubject, displayLabelBucket, displayLabelStream, type EpCaller, type ResolvedService } from "@cotal-ai/core";
import { cotalAuthProvider, deriveOwnerForIdpSubject, grantActor, loadOwnerSecret, startAuthService } from "../src/index.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { authCalloutKey, saveAuthServiceInfo } from "../src/store.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { checkDisplayLabelBatch, checkManagedLabelReads } from "./_display-label-batch.js";
import { checkPurgeCallers } from "./_display-label-callers.js";
import { checkPurgeWord } from "./_display-label-word.js";
import { checkWebAfterBearer, checkWebAfterRegrant } from "./_display-label-late-bearer.js";
import { retireLifecycle, startEvictionRail } from "./_display-label-regrant.js";
import { checkEditInPurgeWindow } from "./_display-label-purge-window.js";
import { readJson } from "./_display-label-json.js";
import { checkPurgeAuditAndChecks } from "./_display-label-purge-checks.js";
import { checkAdminLostAfterClear, checkBrokenStoreBatch, checkCorruptPersonGrant, checkEditHeldAcrossPurge, checkGrantLockHeld, checkNoRegistryBucket } from "./_display-label-review.js";

type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Caller = Awaited<ReturnType<typeof connectPerson>>;
type Account = Awaited<ReturnType<typeof startHostedAuthFixture>>["accounts"][number];
type Service = Awaited<ReturnType<typeof startAuthService>>;

const channel = "faults.labels";
const denied = "You are not authorized to use display labels on that channel.";
type Cli = (...args: string[]) => Promise<{ code: number; out: string; stdout: string; stderr: string }>;
type CliWith = (extra: Record<string, string>, ...args: string[]) => Promise<{ code: number; out: string }>;

async function connectPerson(a: Account, server: string, service: Service, caller: EpCaller, proof: string | { actorToken: string }, knownService?: ResolvedService) {
  const res = await fetch(`${service.url}/exchange`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
    body: JSON.stringify(typeof proof === "string" ? { idpToken: proof, actor: caller.actor } : { owner: caller.owner, actor: caller.actor, ...proof }),
  });
  assert.equal(res.status, 200);
  const { token } = await res.json() as { token: string };
  const opts = standaloneConnectOpts({ bearer: token, sentinelCreds: a.sentinelCreds, tls: false });
  const nc = await dialerFor(server)({ ...opts, servers: server, reconnect: false });
  try {
    const issued = await registryListingCaller(nc, a.space, caller, { connId: String(opts.name), exp: decodeJwt(token).exp });
    assert.ok(issued);
    const resolved = knownService ? { ...knownService, caller } : await resolveService(nc, a.space, "auth", caller,
      { commands: ["label-add", "label-remove", "label-set", "label-claim", "label-list", "label-list-many"], optionalCommands: ["label-list-many"] });
    return { nc, issued, resolved, call: (tag?: string) => invokeCommand(nc, a.space, resolved, tag === undefined ? "label-list" : "label-add",
      { channel, ...(tag === undefined ? {} : { tag }) }, { caller: issued, noInstanceRepair: true, deadlineMs: 8000 }) };
  } catch (error) { await nc.close(); throw error; }
}

function hold() {
  let release!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resumed = new Promise<void>(resolve => { release = resolve; });
  const wait = async () => {
    entered();
    await Promise.race([resumed, timeout(7000, undefined, { ref: false }).then(() => { throw new Error("display label fault hold expired"); })]);
  };
  return { release, paused, wait };
}

async function exerciseFaults(writer: NatsConnection, a: Account, alpha: Caller, beta: Caller, setTags: (enabled: boolean) => void, check: Check) {
  const original = writer.request;
  const writeSubject = `$KV.cotal_display_labels_${a.space}.channel.${channel}`;
  let writes = 0;
  let loseAck = true;
  let afterPublish = hold();
  let beforePublish: ReturnType<typeof hold> | undefined;
  writer.request = async (subject, data, opts) => {
    if (subject !== writeSubject) return original.call(writer, subject, data, opts);
    writes++;
    await beforePublish?.wait();
    const ack = await original.call(writer, subject, data, opts);
    if (loseAck) throw new Error("fixture withheld the actual broker acknowledgement");
    await afterPublish.wait();
    return ack;
  };
  try {
    const lost = (await alpha.call("lost")).reply;
    const readback = (await beta.call()).reply;
    check("a lost broker acknowledgement is unknown, with no replay", lost.ok === false && lost.error?.code === "unavailable" &&
      lost.error.outcome === "unknown" && lost.error.message === "The display label change could not be confirmed. Do not retry this edit automatically. A caller with list access can check the current labels." && writes === 1, lost);
    check("a fresh caller observes the edit after its lost acknowledgement", readback.ok &&
      JSON.stringify(readback.data) === JSON.stringify({ channel, labelVersion: 1, labels: ["lost"] }), readback);

    loseAck = false;
    afterPublish = hold();
    const pending = alpha.call("committed");
    await Promise.race([afterPublish.paused, pending.then(() => { throw new Error("label edit did not hit the broker hold"); })]);
    setTags(false);
    afterPublish.release();
    const refusal = (await pending).reply;
    check("post-commit withdrawal replaces the held success reply with a refusal", refusal.ok === false &&
      refusal.error?.code === "permission-denied" && refusal.error.outcome === "executed" && refusal.error.message === denied &&
      refusal.data === undefined && !alpha.nc.isClosed(), refusal);
    const committed = (await beta.call()).reply;
    check("the refused reply leaves the second label committed", committed.ok &&
      JSON.stringify(committed.data) === JSON.stringify({ channel, labelVersion: 2, labels: ["committed", "lost"] }), committed);
    const jsm = await jetstreamManager(writer);
    const entry = await jsm.streams.getMessage(`KV_cotal_display_labels_${a.space}`, { last_by_subj: writeSubject });
    const record = entry?.json<{ version: number; audit: { tag: string; principal: { kind: string } } }>();
    check("the post-commit refusal preserves the edit's audit", record?.version === 2 && record.audit.tag === "committed" &&
      record.audit.principal.kind === "person" && Number(writes) === 2, record);
    setTags(true);
    await checkHeldRead(writer, a, alpha, beta, setTags, check);
    setTags(true);
    await checkBeforeCommit(writer, a, alpha, beta, setTags, check);
    setTags(true);
    beforePublish = hold();
    const admitted = alpha.call("already-admitted");
    await Promise.race([beforePublish.paused, admitted.then(() => { throw new Error("admitted edit did not hit the broker hold"); })]);
    setTags(false);
    beforePublish.release();
    const admittedRefusal = (await admitted).reply;
    const admittedReadback = (await beta.call()).reply;
    check("a write already admitted may commit after withdrawal; its reply is refused", admittedRefusal.error?.code === "permission-denied" &&
      admittedRefusal.error.outcome === "executed" && admittedRefusal.error.message === denied && admittedReadback.ok &&
      (admittedReadback.data as { labelVersion?: number }).labelVersion === 3, { admittedRefusal, admittedReadback });
  } finally { beforePublish?.release(); afterPublish.release(); writer.request = original; }
}

async function checkBeforeCommit(writer: NatsConnection, a: Account, alpha: Caller, beta: Caller, setTags: (enabled: boolean) => void, check: Check) {
  const original = writer.request;
  const inspect = hold();
  const get = `$JS.API.STREAM.MSG.GET.KV_cotal_display_labels_${a.space}`;
  writer.request = async (subject, data, opts) => {
    const reply = await original.call(writer, subject, data, opts);
    if (subject === get) await inspect.wait();
    return reply;
  };
  try {
    const pending = alpha.call("not-admitted");
    await Promise.race([inspect.paused, pending.then(() => { throw new Error("label edit did not hit the read hold"); })]);
    setTags(false);
    inspect.release();
    const refusal = (await pending).reply;
    check("withdrawal before write admission refuses without a committed edit", refusal.error?.code === "permission-denied" &&
      refusal.error.outcome === "not-executed" && refusal.error.message === denied, refusal);
  } finally { inspect.release(); writer.request = original; }
  const readback = (await beta.call()).reply;
  check("never-admitted edit did not move the version or write an audit", readback.ok &&
    (readback.data as { labelVersion?: number }).labelVersion === 2, readback);
}

async function checkHeldRead(writer: NatsConnection, a: Account, alpha: Caller, beta: Caller, setTags: (enabled: boolean) => void, check: Check) {
  const original = writer.request;
  const inspect = hold();
  const get = `$JS.API.STREAM.MSG.GET.KV_cotal_display_labels_${a.space}`;
  writer.request = async (subject, data, opts) => {
    const reply = await original.call(writer, subject, data, opts);
    if (subject === get) await inspect.wait();
    return reply;
  };
  try {
    const pending = alpha.call();
    await Promise.race([inspect.paused, pending.then(() => { throw new Error("label list did not hit the broker hold"); })]);
    setTags(false);
    inspect.release();
    const refusal = (await pending).reply;
    check("a held list repeats authorization and releases no label state", refusal.ok === false &&
      refusal.error?.code === "permission-denied" && refusal.error.outcome === "not-executed" && refusal.error.message === denied &&
      refusal.data === undefined, refusal);
  } finally { inspect.release(); writer.request = original; }
  const readback = (await beta.call()).reply;
  check("the still-authorized caller can read the original version after the refused list", readback.ok &&
    (readback.data as { labelVersion?: number }).labelVersion === 2, readback);
}

async function checkCliFaults(cli: Cli, writer: NatsConnection, space: string, check: Check) {
  const put = `$KV.cotal_display_labels_${space}.channel.${channel}`;
  const get = `$JS.API.STREAM.MSG.GET.KV_cotal_display_labels_${space}`;
  const original = writer.request;
  let acks = 0;
  let failRead = false;
  writer.request = async (subject, data, opts) => {
    if (subject === get && failRead) throw new Error("fixture failed the label store leader read");
    const reply = await original.call(writer, subject, data, opts);
    if (subject === put) { acks++; throw new Error("fixture withheld the actual broker acknowledgement"); }
    return reply;
  };
  try {
    for (const format of ["--plain", "--json"] as const) {
      const tag = `ack-lost-${format.slice(2)}`;
      const result = await cli("tags", "add", channel, tag, "--space", space, format);
      const failure = format === "--json" ? readJson(result, "lost-acknowledgement tags add") : undefined;
      const readback = `cotal tags list ${channel} --space ${space}`;
      check(`CLI ${format} exit 3 names a fresh list after a real broker ACK is lost`, result.code === 3 &&
        (failure ? failure.error?.remedy === readback && failure.outcome === "unknown" &&
          failure.error?.code === "OPERATION_UNKNOWN" && failure.result === null : result.out.includes(readback)), result);
      const current = await cli("tags", "list", channel, "--space", space, "--json");
      check(`CLI ${format} lost ACK stored one edit and never replayed`, current.code === 0 && current.out.includes(tag) &&
        acks === (format === "--json" ? 2 : 1), { current, acks });
    }
    failRead = true;
    for (const format of ["--plain", "--json"] as const) {
      const result = await cli("tags", "list", channel, "--space", space, format);
      const failure = format === "--json" ? readJson(result, "failed label store read") : undefined;
      check(`CLI ${format} exit 5 reports a failed label store read`, result.code === 5 && /display label request did not complete/i.test(result.out) &&
        (!failure || failure.outcome === "failed" && failure.error?.code === "OPERATION_FAILED" && failure.result === null), result);
    }
  } finally { writer.request = original; }
}

async function checkCliPurgeOrder(cli: Cli, writer: NatsConnection, a: Account, server: string, caller: EpCaller, check: Check, cliWith: CliWith, preload: string) {
  const channel = "faults.purge-order";
  const history = chatSubject(a.space, caller.owner, caller.actor, channel);
  const stream = chatStream(a.space);
  const labelStream = displayLabelStream(a.space);
  const key = `$KV.${displayLabelBucket(a.space)}.channel.${channel}`;
  const jsm = await jetstreamManager(writer);
  const get = () => jsm.streams.getMessage(labelStream, { last_by_subj: key });
  const seed = () => cli("channel", "set", channel, "--desc", "Purge ordering fixture", "--space", a.space, "--plain");
  const purge = () => cli("channel", "remove", channel, "--space", a.space, "--purge", "--yes", "--plain");
  const fixture = await openAuthorityClient({ server, space: a.space, dataAccount: { pub: a.accountPublicKey, signingSeed: a.auth.account.signingSeed! },
    label: "smoke:purge-history", log: console.error, grants: id => ({ publish: ["$JS.API.INFO", history, `$JS.API.STREAM.INFO.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
  const historyReader = await jetstreamManager(fixture.nc);
  const retained = async () => (await historyReader.streams.info(stream, { subjects_filter: history })).state.subjects?.[history] ?? 0;
  const original = writer.request;
  let writes = 0;
  const loseFenceAck: typeof writer.request = async (subject, payload, options) => {
    const ack = await original.call(writer, subject, payload, options);
    if (subject === key && ++writes === 1) throw new Error("fixture withheld the label fence acknowledgement");
    return ack;
  };
  try {
    assert.equal((await seed()).code, 0);
    await fixture.nc.request(history, new TextEncoder().encode("{}"), { timeout: 3000 });
    assert.equal(await retained(), 1);
    const infoSubject = `$JS.API.STREAM.INFO.${labelStream}`;
    let reads = 0;
    writer.request = (subject, payload, options) => {
      if (subject === infoSubject) { reads++; return Promise.reject(new Error("fixture withheld label STREAM.INFO")); }
      return original.call(writer, subject, payload, options);
    };
    const missingState = await purge();
    writer.request = loseFenceAck;
    const stillThere = await cli("channel", "show", channel, "--space", a.space, "--json");
    check("production purge refuses unreadable label state before touching history or metadata", missingState.code === 2 && reads === 1 &&
      missingState.out.includes("The display label state could not be read. Nothing was removed.") && await retained() === 1 &&
      stillThere.out.includes("Purge ordering fixture"), { missingState, reads, stillThere });
    const unknown = await purge();
    const card = await cli("channel", "show", channel, "--space", a.space, "--json");
    const fence = (await get())?.json<{ labels: string[]; version: number; generation: number }>();
    check("CLI observes lost label purge ACK once and leaves history and registry alone", unknown.code === 3 &&
      unknown.out.includes("Display label clearing could not be confirmed. Nothing else was removed.") &&
      unknown.out.includes(`cotal tags list ${channel} --space ${a.space}`) && writes === 1 &&
      fence?.generation === fence?.version && fence?.labels.length === 0 && card.code === 0 && card.out.includes("Purge ordering fixture") &&
      await retained() === 1,
      { unknown, card, fence, writes });
    const complete = await purge();
    const last = (await get())?.json<{ labels: string[]; version: number }>();
    check("CLI confirms a final fence, one message and the saved card removed", complete.code === 0 &&
      complete.out.includes("Display labels: cleared.") && /Metadata:\s+removed/.test(complete.out) &&
      /History:\s+1 retained messages purged/.test(complete.out) && !!fence && last?.version === fence.version + 2 &&
      last?.labels.length === 0 && await retained() === 0 &&
      !(await cli("channel", "show", channel, "--space", a.space, "--json")).out.includes("Purge ordering fixture"), { complete, last });
    writer.request = original;
    await checkHistoryRemovalFailure({ seed, retained, get, history, fixture: fixture.nc, purge: (extra) => cliWith(extra, "channel", "remove", channel, "--space", a.space, "--purge", "--yes", "--plain"),
      show: () => cli("channel", "show", channel, "--space", a.space, "--json"), preload, check, channel, previous: last!.version });
  } finally { writer.request = original; await fixture.close(); }
}

async function checkHistoryRemovalFailure(f: { seed: () => Promise<{ code: number }>; retained: () => Promise<number>; get: () => Promise<{ json<T>(): T } | null>;
  history: string; fixture: NatsConnection; purge: (extra: Record<string, string>) => Promise<{ code: number; out: string }>;
  show: () => Promise<{ code: number; out: string }>; preload: string; check: Check; channel: string; previous: number }) {
  writeFileSync(f.preload, `const { Socket } = require("node:net");
const write = Socket.prototype.write;
Socket.prototype.write = function (chunk, ...rest) {
  if (Buffer.from(chunk).includes("$JS.API.STREAM.PURGE.CHAT_")) { const done = rest.at(-1); if (typeof done === "function") done(); return true; }
  return write.call(this, chunk, ...rest);
};
`);
  const row = async () => (await f.get())?.json<{ labels: string[]; version: number; generation: number }>();
  assert.equal((await f.seed()).code, 0);
  await f.fixture.request(f.history, new TextEncoder().encode("{}"), { timeout: 3000 });
  const failed = await f.purge({ NODE_OPTIONS: `--require ${f.preload}` });
  const afterFailure = await row();
  const card = await f.show();
  f.check("CLI history removal that is not confirmed after the label clear exits 4 with the partial lines and leaves history and metadata", failed.code === 4 &&
    failed.out.includes("Display labels: cleared before the removal; the clearing after it did not run. History removal was not confirmed. Channel metadata was not removed.") &&
    afterFailure?.version === f.previous + 1 && afterFailure.generation === afterFailure.version && afterFailure.labels.length === 0 &&
    await f.retained() === 1 && card.code === 0 && card.out.includes("Purge ordering fixture"), { failed, afterFailure, card });
  const again = await f.purge({});
  const last = await row();
  f.check("the same purge run again finishes: exit 0, history and metadata gone and the fence advanced twice more", again.code === 0 &&
    again.out.includes("Display labels: cleared.") && /Metadata:\s+removed/.test(again.out) && /History:\s+1 retained messages purged/.test(again.out) &&
    last?.version === afterFailure!.version + 2 && last.labels.length === 0 && await f.retained() === 0 &&
    !(await f.show()).out.includes("Purge ordering fixture"), { again, last });
}

async function checkHeldEditDuringPurge(writer: NatsConnection, a: Account, editor: Caller, admin: Caller, check: Check) {
  const original = writer.request;
  const gap = hold();
  const subject = `$KV.${displayLabelBucket(a.space)}.channel.${channel}`;
  let held = 0;
  writer.request = async (name, data, opts) => {
    if (name === subject && ++held === 1) await gap.wait();
    return original.call(writer, name, data, opts);
  };
  const stale = editor.call("pre-purge-stale");
  try {
    await Promise.race([gap.paused, stale.then(() => { throw new Error("edit did not reach its broker CAS"); })]);
    const before = (await admin.call()).reply.data as { labelVersion: number };
    const stored = async () => (await (await jetstreamManager(writer)).streams.getMessage(`KV_${displayLabelBucket(a.space)}`, { last_by_subj: subject }))
      ?.json<{ labels: string[]; version: number; generation: number }>();
    const priorRow = await stored();
    const { callLabelPurge } = await import("./_display-label-purge.js");
    const purge = await callLabelPurge(a.space, { ...admin, service: admin.resolved }, channel);
    gap.release();
    const old = (await stale).reply;
    const result = (await admin.call()).reply;
    check("an edit held at its broker CAS cannot write across the label-purge fence", purge.ok && !old.ok &&
      old.error.code === "conflict" && held === 2 && result.ok &&
      JSON.stringify(result.data) === JSON.stringify({ channel, labelVersion: before.labelVersion + 1, labels: [] }), { purge, old, result, held });
    const row = await stored();
    check("the stored row after the purge and the released old edit holds none of the old labels and its generation advanced",
      !!priorRow && priorRow.labels.length > 0 && !!row && row.labels.length === 0 && !row.labels.includes("pre-purge-stale") &&
      row.generation > (priorRow.generation ?? 0) && row.generation === row.version, { priorRow, row });
  } finally { gap.release(); writer.request = original; }
}

export async function checkDisplayLabelBrokerFaults(idpOrigin: string, alphaToken: string, betaToken: string, check: Check, home: string, cli: Cli, cliWith: CliWith) {
  const fixture = await startHostedAuthFixture("tags-fault", 1, { maxPayload: 65_536 });
  const a = fixture.accounts[0]!;
  const root = join(fixture.dir, "cli-project");
  const stateDir = userAuthStateDir(root, a.space);
  let service: Service | undefined;
  let writer: NatsConnection | undefined;
  const callers: Caller[] = [];
  try {
    const dataAccount = { pub: a.accountPublicKey, signingSeed: a.auth.account.signingSeed! };
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${idpOrigin}/api/auth`, issuer: idpOrigin,
      audience: idpOrigin, jwksUri: `${idpOrigin}/api/auth/jwks` }), { mode: 0o600 });
    await setupSpaceStreams({ space: a.space, servers: fixture.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
    const secret = (await loadOwnerSecret(a.store, a.space))!;
    const grant = (token: string, scope: string[], lifecycleUid = mintLifecycleUid(), allowSubscribe = [channel], actor = "cli") => {
      const owner = deriveOwnerForIdpSubject(secret, idpOrigin, decodeJwt(token).sub!);
      grantActor(stateDir, { owner, actor, lifecycleUid, scope, allowSubscribe, allowPublish: [] });
      return { owner, actor, uid: lifecycleUid };
    };
    const alpha = grant(alphaToken, ["tags"]), beta = grant(betaToken, ["tags"]);
    service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() },
      space: a.space, servers: fixture.servers, stateDir, store: a.store, storeIdentity: a.store.identity,
      probeDisplayLabelWriter: nc => { writer = nc; } });
    const channelKey = `$KV.${channelBucket(a.space)}.${channel}`;
    const registry = await openAuthorityClient({ server: fixture.servers, space: a.space, dataAccount, log: console.error,
      label: "smoke:label-channel", grants: id => ({ publish: [channelKey], subscribe: [`_INBOX_${id}.>`] }) });
    try { await registry.nc.request(channelKey, new TextEncoder().encode("{}"), { timeout: 3000 }); }
    finally { await registry.close(); }
    let first = await connectPerson(a, fixture.servers, service, alpha, alphaToken); callers.push(first);
    const second = await connectPerson(a, fixture.servers, service, beta, betaToken); callers.push(second);
    assert.ok(writer);
    await exerciseFaults(writer, a, first, second, enabled => { grant(alphaToken, enabled ? ["tags"] : [], alpha.uid); }, check);
    grant(alphaToken, ["tags"], alpha.uid);
    grant(betaToken, ["tags"], beta.uid, [">"]);
    const broad = await connectPerson(a, fixture.servers, service, beta, betaToken); callers.push(broad);
    const noTags = await connectPerson(a, fixture.servers, service, grant(betaToken, [], undefined, [">"], "no_tags"), betaToken);
    callers.push(noTags);
    await checkDisplayLabelBatch({ check, channel, space: a.space, writer, server: fixture.servers, dataAccount, narrow: first, broad, noTags, hold,
      setNarrow: (tags, read) => { grant(alphaToken, tags ? ["tags"] : [], alpha.uid, read ? [channel] : ["elsewhere"]); },
      setBroadRead: names => { grant(betaToken, ["tags"], beta.uid, names); } });
    const review = { space: a.space, writer, check, channel };
    await checkBrokenStoreBatch(review, first, broad);
    await checkGrantLockHeld(review, stateDir, first);
    await checkCorruptPersonGrant(review, stateDir, alpha, first, () => { grant(alphaToken, ["tags"], alpha.uid); });
    const managedActor = { owner: alpha.owner, actor: newIdentity().id, uid: mintLifecycleUid() };
    const managedGrant = await cotalAuthProvider.grantAgent({ store: a.store, dir: stateDir, space: a.space, broker: { server: fixture.servers },
      owner: managedActor.owner, actor: managedActor.actor, lifecycleUid: managedActor.uid, scope: ["tags"], allowSubscribe: [channel], allowPublish: [],
      custody: { kind: "foreground" }, fresh: true });
    const managed = await connectPerson(a, fixture.servers, service, managedActor, { actorToken: managedGrant.actorToken });
    callers.push(managed);
    await checkManagedLabelReads(writer, a.space, channel, managed, check, "described");
    const direct = await connectPerson(a, fixture.servers, service, managedActor, { actorToken: managedGrant.actorToken }, first.resolved);
    callers.push(direct);
    await checkManagedLabelReads(writer, a.space, channel, direct, check, "without discovery");
    const calloutKey = authCalloutKey(a.space);
    await workspaceSecretStore(root).put(calloutKey, (await a.store.get(calloutKey))!);
    saveAuthServiceInfo(stateDir, { pid: process.pid, url: service.url, cap: service.cap });
    const priorHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = home;
    try {
      recordMesh({ space: a.space, server: fixture.servers, root, mode: "user", ts: new Date().toISOString(),
        userAuth: { provider: "cotal", idp: { url: `${idpOrigin}/api/auth`, issuer: idpOrigin, audience: idpOrigin } } });
      await checkCliFaults(cli, writer, a.space, check);
      grant(alphaToken, ["admin", "tags"], alpha.uid);
      await checkCliPurgeOrder(cli, writer, a, fixture.servers, alpha, check, cliWith, join(fixture.dir, "drop-history-purge.cjs"));
      grant(betaToken, ["tags"], beta.uid, [">"]);
      grant(alphaToken, ["admin", "tags"], alpha.uid, [">"]);
      await checkEditInPurgeWindow({ space: a.space, server: fixture.servers, dataAccount, caller: alpha, directory: fixture.dir, cliWith, writer, check,
        edit: async (name, tag) => (await invokeCommand(broad.nc, a.space, broad.resolved, "label-add", { channel: name, tag },
          { caller: broad.issued, noInstanceRepair: true, deadlineMs: 8000 })).reply as { ok: boolean; data?: unknown },
        setAdmin: enabled => { grant(alphaToken, enabled ? ["admin", "tags"] : ["tags"], alpha.uid, [">"]); } });
      const purge = { ...review, server: fixture.servers, dataAccount, caller: alpha, cliWith, edit: broad, other: first,
        setAdmin: (enabled: boolean) => { grant(alphaToken, enabled ? ["admin", "tags"] : ["tags"], alpha.uid, [">"]); } };
      await checkEditHeldAcrossPurge(purge);
      await checkAdminLostAfterClear(purge);
      await checkPurgeCallers({ ...purge, home, cli, cliWith, directory: fixture.dir });
      await checkPurgeWord({ ...purge, cli });
      await checkWebAfterBearer({ ...purge, home, cli });
      const eviction = await startEvictionRail(a, fixture.servers);
      try {
        await checkWebAfterRegrant({ ...purge, home, cli, regrant: async () => {
          await retireLifecycle(service!, alpha);
          alpha.uid = grant(alphaToken, ["admin", "tags"], undefined, [">"]).uid;
          first = await connectPerson(a, fixture.servers, service!, alpha, alphaToken); callers.push(first);
        } });
      } finally { await eviction.close().catch(() => {}); }
      grant(alphaToken, ["tags"], alpha.uid);
    } finally {
      removeMesh(a.space);
      if (priorHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = priorHome;
    }
    grant(betaToken, ["admin", "tags"], beta.uid, [">"]);
    const admin = await connectPerson(a, fixture.servers, service, beta, betaToken);
    callers.push(admin);
    await checkHeldEditDuringPurge(writer, a, first, admin, check);
    await checkPurgeAuditAndChecks({ space: a.space, server: fixture.servers, dataAccount, writer, admin, check,
      setAdmin: enabled => { grant(betaToken, enabled ? ["admin", "tags"] : ["tags"], beta.uid, [">"]); } });
    grant(betaToken, ["tags"], beta.uid, [">"]);
    grant(alphaToken, ["tags"], alpha.uid, [">"]);
    const rebuild = async () => {
      await setupSpaceStreams({ space: a.space, servers: fixture.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
      const registry = await openAuthorityClient({ server: fixture.servers, space: a.space, dataAccount, log: console.error,
        label: "smoke:label-channel-again", grants: id => ({ publish: [channelKey], subscribe: [`_INBOX_${id}.>`] }) });
      try { await registry.nc.request(channelKey, new TextEncoder().encode("{}"), { timeout: 3000 }); } finally { await registry.close(); }
    };
    await checkNoRegistryBucket(review, fixture.servers, dataAccount, alpha, broad, rebuild);
    grant(alphaToken, ["tags"], alpha.uid);
    assert.equal((await first.call("restore:seed")).reply.ok, true);
    const { checkRestoredLabelReads } = await import("./_display-label-restored.js");
    await checkRestoredLabelReads({ server: fixture.servers, space: a.space, dataAccount, first, second: broad, writer, check, channel, edits: true,
      setFirst: (tags, read) => { grant(alphaToken, tags ? ["tags"] : [], alpha.uid, read ? [channel] : ["elsewhere"]); } });
  } finally {
    await Promise.all(callers.map(caller => caller.nc.close()));
    try {
      await service?.close();
      if (service && writer) {
        const closedOnFirstCall = writer.isClosed();
        const secondClose = await service.close().then(() => undefined, (error: unknown) => error);
        check("auth close can be repeated after closing the label connection", closedOnFirstCall && !secondClose && writer.isClosed(), secondClose);
      }
    } finally { await fixture.close(); }
  }
}
