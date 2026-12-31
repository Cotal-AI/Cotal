/**
 * Display labels for an agent whose channel access is checked live (SPEC 13.24), on a real nats-server with the
 * shipped auth service and callout. The agent's sign-in names no channel, so each label request asks the live
 * decision. Every cell signs in through the exchange and sends the command as the shipped client does.
 *
 * The same cells run on both kinds of host:
 *  - `listing`: the host serves live channels only, and the sign-in carries a listing generation;
 *  - `issued`:  the host also has a dedicated Manager and file entry, and the sign-in has its own issued generation.
 * Each refusal stands beside an allowed request on the same connection.
 *
 * Run: pnpm smoke:live-channel-tags   (needs nats-server on PATH)
 */
import nodeAssert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  calloutReaderId, contractDigest, DISPLAY_LABEL_LIST_MANY, EpEnvelopeError, invokeCommand, issuedUserCaller, mintCreds, mintGeneration, mintLifecycleUid, newIdentity,
  registryListingCaller, resolveDisplayLabelCall, resolveService, seedChannelRegistry, setupSpaceStreams, standaloneConnectOpts,
  type EndpointReply, type IssuedBinding, type IssuedCaller,
} from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import {
  deriveOwnerForIdpSubject, deriveOwnerToken, findManagedActor, grantActor, grantManagedActor, ledgerRowFilename, loadOwnerSecret, managedActorLedgerDir,
  narrowAttestedManagedChild, newActorToken, openAuthAuthorityPlane, revokeActor, startAuthService,
  type AuthServiceHandle, type LiveRightsEdit, type LiveRightsEditResult,
} from "../src/index.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { makeLedgerScannerOverConnection } from "../src/ledger-scanner.js";
import { freezeGate, observeGate, openLifecycleRegistry, readLifecycleHeadForOperation, type LifecycleRegistry } from "../src/lifecycle-registry.js";
import { isMediatedChannelProfile, recordServiceCheckedEnrollment } from "../src/live-channel-admission.js";
import type { LiveRightsAuthority } from "../src/live-rights-policy.js";
import { editLiveRights } from "../src/live-rights.js";
import { withManagedGrantTransaction } from "../src/ledger.js";
import { captureGrantOccurrence, generationKey, readGenerationRoot, recordGrantOccurrence, removeEndedSignInNotes } from "../src/managed-parent-admission.js";
import { calloutPermissions, type ResolvedAcl } from "../src/permissions.js";
import { rotateRootCredential } from "../src/root-rotation.js";
import type { ValidatedUserToken } from "../src/token.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
type HostKind = "listing" | "issued";
type Agent = { actor: string; uid: string; actorToken: string };
type Edit = Omit<Extract<LiveRightsEdit, { kind: "add" }>, "operationId" | "expectedRevision">
  | Omit<Extract<LiveRightsEdit, { kind: "restrict" }>, "operationId" | "expectedRevision"> | { kind: "remove"; grantId: string };

const base = "live.base", second = "live.second", extra = "live.extra", absent = "live.absent";
const denial = { code: "permission-denied", outcome: "not-executed", message: "You are not authorized to use display labels on that channel." };
const unchecked = { code: "unavailable", outcome: "not-executed", message: "Display label authority could not be checked." };
const labelCommands = ["label-add", "label-remove", "label-set", "label-claim", "label-list", "label-list-many"];
const hostedCustody = () => ({ kind: "remote-manager" as const, instanceId: mintLifecycleUid() });

async function signInProvider() {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(publicKey), alg: "EdDSA", kid: "live-tags" };
  const server = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] })));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin)
    .setSubject("person").setIssuedAt().setExpirationTime("30m").sign(privateKey);
  return { origin, token, close: () => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); } };
}

async function openHost(kind: HostKind, idp: Awaited<ReturnType<typeof signInProvider>>) {
  const fx = await startHostedAuthFixture(`livetags-${kind}`, 1, { idpUrl: `${idp.origin}/api/auth` });
  const { space, stateDir: dir, store, auth, accountPublicKey, sentinelCreds } = fx.accounts[0]!;
  const stops: Array<() => Promise<unknown>> = [() => fx.close()];
  const stop = async () => { for (const end of stops.reverse()) await end(); };
  try {
    const { servers } = fx;
    const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, idp.origin, "person");
    const person = (actor: string): string => {
      const { lifecycleUid } = grantActor(dir, { owner, actor, scope: ["spawn", "tags"], allowSubscribe: [base, second, extra], allowPublish: [] });
      assert.ok(lifecycleUid);
      return lifecycleUid;
    };
    const signedIn = { actor: "cli", uid: person("cli") };
    const setup = await mintCreds(auth, newIdentity(), "provisioner");
    await setupSpaceStreams({ space, servers, creds: setup });
    await seedChannelRegistry({ space, servers, creds: setup, file: { defaults: {}, channels: { [base]: {}, [second]: {}, [extra]: {} } } });
    const live = new Set<string>();
    const service: AuthServiceHandle = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space, servers,
      stateDir: dir, store, storeIdentity: store.identity, publicFace: { port: 0, trustedProxy: false },
      liveRightsChannelPolicy: async () => ({ mediatedChannels: true, isCurrent: () => true, governs: (who, target) => who.owner === target.owner, permits: () => true }),
      liveChannelAdmission: { issuerTopology: "single" as const, mayStartMediated: async target => live.has(target.lifecycleUid), ready: async target => live.has(target.lifecycleUid),
        ...(kind === "issued" ? { managerIngress: true as const, artifactIngress: true as const } : {}) },
      ...(kind === "issued" ? { liveManagerAdmissionSource: { read: async () => undefined, serverIdFor: async () => undefined } } : {}) });
    stops.push(() => service.close());
    const client = await openAuthorityClient({ server: servers, space, dataAccount: { pub: accountPublicKey, signingSeed: auth.account.signingSeed! },
      label: `smoke:live-tags:${kind}`, grants: id => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
    stops.push(() => client.close());
    const registry: LifecycleRegistry = await openLifecycleRegistry(client.nc, space, makeLedgerScannerOverConnection(client.nc, space));

    const post = async <T>(path: string, body: unknown): Promise<T> => {
      const response = await fetch(`${service.url}${path}`, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` } });
      const answer = await response.json() as T;
      if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${JSON.stringify(answer)}`);
      return answer;
    };

    /** A fresh hosted grant with its recorded start, as the enrollment writes it. */
    const enroll = (actor: string, options: { read?: string[]; scope?: string[]; starter?: { actor: string; uid: string }; checkedLive?: boolean } = {}): Agent => {
      const { read = [base], scope = ["tags"], starter = signedIn, checkedLive = true } = options;
      const uid = mintLifecycleUid(), { actorToken, tokenHash } = newActorToken();
      const parent = captureGrantOccurrence(dir, { owner, actor: starter.actor, uid: starter.uid });
      assert.ok(parent, `${starter.actor}: the starter's grant occurrence is recorded`);
      const child = { owner, actor, lifecycleUid: uid }, ceiling = { scope, allowSubscribe: read, allowPublish: [] };
      withManagedGrantTransaction(dir, tx => {
        tx.grantManaged({ ...child, ...ceiling, parent: `${owner}.${starter.actor}`, tokenHash, custody: hostedCustody() }, false,
          { v: 1, space, child, grantOccurrence: randomBytes(16).toString("hex"), parent: { ...parent, generation: randomBytes(16).toString("hex") },
            occurrence: { kind: "issued-spawn", subject: `fixture.${actor}` }, ceiling }, checkedLive ? "service-checked" : undefined);
        if (checkedLive) recordServiceCheckedEnrollment(dir, { space, ...child });
      });
      if (checkedLive) live.add(uid);
      return { actor, uid, actorToken };
    };

    const signIn = async (agent: Agent) => {
      const { token } = await post<{ token: string }>("/exchange", { owner, actor: agent.actor, actorToken: agent.actorToken });
      const options = standaloneConnectOpts({ bearer: token, sentinelCreds, tls: false }), connId = String(options.name);
      const nc: NatsConnection = await connect({ servers, ...options, reconnect: false });
      stops.push(() => nc.close());
      const plain = { owner, actor: agent.actor, uid: agent.uid };
      const checkedLive = isMediatedChannelProfile(dir, { space, owner, actor: agent.actor, lifecycleUid: agent.uid });
      assert.equal(checkedLive, live.has(agent.uid), "the sign-in used the profile this cell needs");
      const own = checkedLive && kind === "issued";
      const issued: IssuedCaller | undefined = own ? await issuedUserCaller(nc, space, connId, plain)
        : await registryListingCaller(nc, space, plain, { connId, exp: decodeJwt(token).exp! });
      assert.ok(issued, "the sign-in's accepted row is readable");
      const caller = own ? issued : plain;
      const add = async (channel: string, tag = "status:ready"): Promise<EndpointReply> =>
        (await (await resolveDisplayLabelCall(nc, space, { bearer: token, connId, caller }, "add", 5000))({ channel, tag })).reply;
      const remove = async (channel: string, tag: string): Promise<EndpointReply> =>
        (await (await resolveDisplayLabelCall(nc, space, { bearer: token, connId, caller }, "remove", 5000))({ channel, tag })).reply;
      const list = async (channel: string): Promise<EndpointReply> =>
        (await (await resolveDisplayLabelCall(nc, space, { bearer: token, connId, caller }, "list", 5000))({ channel })).reply;
      const many = async (channels: string[]): Promise<EndpointReply> => {
        const auth = await resolveService(nc, space, "auth", caller, { commands: [DISPLAY_LABEL_LIST_MANY], deadlineMs: 5000 });
        return (await invokeCommand(nc, space, auth, DISPLAY_LABEL_LIST_MANY, { channels }, { caller: issued, noInstanceRepair: true, deadlineMs: 5000 })).reply;
      };
      return { nc, issued, add, remove, list, many };
    };
    const edit = async (agent: Agent, change: Edit) => {
      const target = { owner, actor: agent.actor, lifecycleUid: agent.uid };
      const { revision } = await post<{ revision: number }>("/live-rights/review", { idpToken: idp.token, target });
      return post<LiveRightsEditResult>("/live-rights/edit", { idpToken: idp.token, target,
        edit: { ...change, expectedRevision: revision, operationId: randomBytes(16).toString("hex") } });
    };
    const rotate = async (agent: Agent, widening: boolean) => {
      const from = (await readLifecycleHeadForOperation(registry, owner, agent.actor))?.mapping.currentCredentialId;
      assert.ok(from);
      return { from, next: await rotateRootCredential(registry, { owner, actor: agent.actor, lifecycleUid: agent.uid, from, widening }) };
    };
    const narrow = (agent: Agent, restriction: Parameters<typeof narrowAttestedManagedChild>[3]) => {
      const row = findManagedActor(dir, owner, agent.actor);
      assert.ok(row);
      narrowAttestedManagedChild(dir, { owner, actor: agent.actor, lifecycleUid: agent.uid }, row, restriction);
    };
    return { space, dir, owner, registry, person, signedIn, enroll, signIn, edit, rotate, narrow, stop };
  } catch (error) { await stop(); throw error; }
}

type Host = Awaited<ReturnType<typeof openHost>>;
type Session = Awaited<ReturnType<Host["signIn"]>>;

const channelRead = (channel: string) => ({ kind: "channel" as const, action: "read" as const, channel });
const inAMinute = () => Date.now() + 60_000;

async function labelsOf(session: Session, channel: string): Promise<string[]> {
  const read = await session.list(channel);
  assert.ok(read.ok, `label-list on ${channel}: ${JSON.stringify(read)}`);
  return (read.data as { labels: string[] }).labels;
}

async function allowed(session: Session, channel: string, tag: string) {
  const edit = await session.add(channel, tag);
  assert.ok(edit.ok, `label-add on ${channel}: ${JSON.stringify(edit)}`);
  const labels = await labelsOf(session, channel);
  assert.ok(labels.includes(tag), JSON.stringify(labels));
}

async function refused(session: Session, channel: string, expected = denial) {
  for (const [command, reply] of [["label-add", await session.add(channel, "status:refused")], ["label-list", await session.list(channel)]] as const) {
    assert.ok(!reply.ok, `${command} on ${channel} was answered: ${JSON.stringify(reply)}`);
    assert.deepEqual(reply.error, expected, command);
  }
}

async function baseRead(host: Host) {
  const session = await host.signIn(host.enroll("base_reader"));
  await allowed(session, base, "status:base");
  const batch = await session.many([base, extra, absent]);
  assert.ok(batch.ok, JSON.stringify(batch));
  assert.deepEqual((batch.data as { channels: { channel: string }[] }).channels.map(row => row.channel), [base], "a batch names only what the agent may read now");
  await refused(session, extra);
  await refused(session, absent);
}

async function liveGrant(host: Host) {
  const agent = host.enroll("live_reader"), session = await host.signIn(agent);
  await refused(session, extra);
  const { grantId } = await host.edit(agent, { kind: "add", rights: [channelRead(extra)], expiresAt: inAMinute() });
  assert.ok(grantId);
  await allowed(session, extra, "status:granted");
  await host.edit(agent, { kind: "remove", grantId });
  await refused(session, extra);
  await allowed(session, base, "status:after-end");
}

async function ownReadTaken(host: Host) {
  const agent = host.enroll("cut_reader", { read: [base, second] }), session = await host.signIn(agent);
  await allowed(session, base, "status:before-cut");
  const before = await labelsOf(session, base);
  const { grantId } = await host.edit(agent, { kind: "restrict", rights: [channelRead(base)] });
  assert.ok(grantId);
  await refused(session, base);
  const kept = await session.remove(base, "status:before-cut");
  assert.ok(!kept.ok, `label-remove on ${base} was answered: ${JSON.stringify(kept)}`);
  assert.deepEqual(kept.error, denial, "label-remove");
  await allowed(session, second, "status:second");
  const removed = await session.remove(second, "status:second");
  assert.ok(removed.ok, `label-remove on ${second}: ${JSON.stringify(removed)}`);
  assert.ok(!(await labelsOf(session, second)).includes("status:second"));
  await host.edit(agent, { kind: "remove", grantId });
  assert.deepEqual(await labelsOf(session, base), before, "the refused requests changed no label");
  await allowed(session, base, "status:given-back");
}

/** STAND-IN: the starter's permanent agent ID is written into its row by hand. Its link record is not part of this decision,
 *  so the starter itself never signs in. */
function linkedStarter(host: Host, actor: string, read: string[]): Agent {
  const { dir, owner } = host, agent = host.enroll(actor, { read, scope: ["spawn", "tags"], checkedLive: false });
  const path = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, actor));
  const occurrence = captureGrantOccurrence(dir, { owner, actor, uid: agent.uid });
  assert.ok(occurrence);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ver: 2, agentUid: `ag_${"a".repeat(26)}`, linkOperationId: "b".repeat(32) }));
  recordGrantOccurrence(dir, occurrence, path);
  return agent;
}

async function starterReadTaken(host: Host) {
  const starter = linkedStarter(host, "agent_starter", [base, second]);
  const session = await host.signIn(host.enroll("helper", { read: [base, second], starter }));
  await allowed(session, base, "status:helper");
  const { dir, space, owner, signedIn } = host;
  const authority: LiveRightsAuthority = { dir, space, observe: async () => ({ pluginChannelsEnabled: false, mediatedChannels: true,
    isCurrent: () => true, governs: (who, target) => who.owner === target.owner, permits: () => true }) };
  await editLiveRights(authority, { space, owner, actor: starter.actor, lifecycleUid: starter.uid }, { kind: "person", owner, actor: signedIn.actor, lifecycleUid: signedIn.uid },
    { kind: "restrict", rights: [channelRead(base)], operationId: randomBytes(16).toString("hex"), expectedRevision: 0 });
  await refused(session, base);
  await allowed(session, second, "status:helper-second");
}

async function tagsTaken(host: Host) {
  const agent = host.enroll("tags_taken"), beside = await host.signIn(host.enroll("tags_kept")), session = await host.signIn(agent);
  await allowed(session, base, "status:has-tags");
  host.narrow(agent, { scope: [] });
  await refused(session, base);
  await allowed(beside, base, "status:beside");
}

async function starterEnded(host: Host) {
  const session = await host.signIn(host.enroll("led", { starter: { actor: "lead", uid: host.person("lead") } }));
  await allowed(session, base, "status:led");
  assert.equal(revokeActor(host.dir, host.owner, "lead"), true);
  await refused(session, base);
}

/** STAND-IN: the stored record is overwritten by hand, as a damaged file would be, and put back afterwards. */
async function damaged(session: Session, path: string, text = "{") {
  const stored = readFileSync(path);
  writeFileSync(path, text);
  try { await refused(session, base, unchecked); }
  finally { writeFileSync(path, stored); }
}

async function unreadable(host: Host) {
  const { dir, owner } = host;
  const agent = host.enroll("damaged_live"), session = await host.signIn(agent);
  await host.edit(agent, { kind: "add", rights: [channelRead(extra)], expiresAt: inAMinute() });
  await allowed(session, base, "status:readable");
  await damaged(session, join(dir, "live-rights", `${agent.uid}.${ledgerRowFilename(owner, agent.actor)}`));
  const other = await host.signIn(host.enroll("damaged_grant"));
  await allowed(other, base, "status:grant-readable");
  await damaged(other, join(managedActorLedgerDir(dir), ledgerRowFilename(owner, "damaged_grant")));
}

async function ordinarySignIn(host: Host) {
  const session = await host.signIn(host.enroll("ordinary", { checkedLive: false }));
  await allowed(session, base, "status:ordinary");
  await refused(session, extra);
}

async function rootReplaced(host: Host) {
  const agent = host.enroll("root_replaced"), first = await host.signIn(agent);
  await allowed(first, base, "status:first-root");
  // A widening reissue leaves the older root row active, so only the exact root of each sign-in tells the two apart.
  const { from, next } = await host.rotate(agent, true);
  assert.notEqual(next, from);
  const renewed = await host.signIn(agent);
  await allowed(renewed, base, "status:second-root");
  await refused(first, base);
}

async function rootRevoked(host: Host) {
  const agent = host.enroll("root_revoked"), session = await host.signIn(agent), beside = await host.signIn(host.enroll("root_kept"));
  await allowed(session, base, "status:root");
  await host.rotate(agent, false);
  await refused(session, base);
  assert.equal(session.nc.isClosed(), false, "the sign-in itself still stands");
  await allowed(beside, base, "status:root-beside");
}

async function lifecycleClosed(host: Host) {
  const agent = host.enroll("closed"), session = await host.signIn(agent), beside = await host.signIn(host.enroll("open"));
  await allowed(session, base, "status:open");
  const gate = await observeGate(host.registry, agent.uid);
  assert.ok(gate?.row.state === "open");
  await freezeGate(host.registry, { lifecycleUid: agent.uid, revision: gate.revision, op: { opId: mintLifecycleUid(), kind: "retirement" } });
  await refused(session, base);
  await allowed(beside, base, "status:open-beside");
}

async function withoutTags(host: Host) {
  const session = await host.signIn(host.enroll("no_tags", { scope: [] }));
  const thrown = await session.add(base).then(reply => reply, (error: unknown) => error);
  assert.ok(thrown instanceof EpEnvelopeError && thrown.code === "permission-denied" && thrown.message.includes("REFUSED BY THE BROKER"), String(thrown));
  await allowed(await host.signIn(host.enroll("with_tags")), base, "status:with-tags");
}

const rootRecord = (host: Host, issued: IssuedCaller) =>
  join(host.dir, "parent-evidence", `generation-root.${contractDigest([host.space, generationKey(issued)]).slice(7)}.json`);

/** Only an issued sign-in has this record: a listing sign-in names its root credential in its evidence. */
async function rootRecordMissing(host: Host) {
  const agent = host.enroll("no_record"), session = await host.signIn(agent);
  await allowed(session, base, "status:recorded");
  const head = await readLifecycleHeadForOperation(host.registry, host.owner, agent.actor);
  assert.equal(readGenerationRoot(host.dir, host.space, session.issued), head?.mapping.currentCredentialId);
  const path = rootRecord(host, session.issued), record = JSON.parse(readFileSync(path, "utf8")) as object;
  assert.deepEqual(record, { v: 1, generation: session.issued.generation, credentialId: head?.mapping.currentCredentialId });
  await damaged(session, path);
  for (const change of [{ v: 2 }, { generation: mintGeneration(4_000_000_000) }, { other: true }])
    await damaged(session, path, JSON.stringify({ ...record, ...change }));
  await allowed(session, base, "status:readable-again");
  rmSync(path);
  await refused(session, base);
  await allowed(await host.signIn(agent), base, "status:recorded-again");
}

/** STAND-IN: the age of the notes is set by hand. */
async function notesRemoved(host: Host) {
  const agent = host.enroll("swept"), session = await host.signIn(agent), record = rootRecord(host, session.issued);
  await removeEndedSignInNotes(host.dir);
  await allowed(session, base, "status:standing");
  const folder = join(host.dir, "parent-evidence"), old = new Date(Date.now() - 2 * 60 * 60_000);
  for (const name of readdirSync(folder)) utimesSync(join(folder, name), old, old);
  await removeEndedSignInNotes(host.dir);
  assert.equal(existsSync(record), false);
  await allowed(await host.signIn(agent), base, "status:next-sign-in");
}

const rowsOf = (permissions: Record<string, unknown>) => {
  const { pub, sub } = permissions as { pub: { allow: string[] }; sub: { allow: string[] } };
  return { pub: pub.allow, sub: sub.allow };
};
const isLabelRow = (row: string) => labelCommands.some(command => row.split(".").includes(command));

/** The rows of one issued sign-in, from the shipped projection. `older` asks as a release without label rows did. */
async function issuedRows(scope: string[], older = false) {
  const owner = deriveOwnerToken("s".repeat(32), "live-tags|rows"), uid = "a".repeat(32), generation = mintGeneration(4_000_000_000), space = "live-tags-rows";
  const acl: ResolvedAcl = { scope, kind: "managed-agent", lifecycleUid: uid, allowSubscribe: [base], allowPublish: [], mediatedChannels: true,
    mediatedManagerIngress: true, mediatedArtifactIngress: true, grantOccurrence: { owner, actor: "rows", lifecycleUid: uid, grantOccurrence: "c".repeat(32) } };
  const token: ValidatedUserToken = { owner, space, scope, ver: 1, exp: 4_000_000_000, credentialId: "root", act: { owner, actor: "rows", scope, lifecycleUid: uid, credentialId: "root" } };
  const permissions = calloutPermissions(() => acl, undefined, undefined,
    async ({ mint }) => { const issued = { generation, acceptedToken: "d".repeat(32), listing: true as const }; return older ? mint(issued) : mint(issued, true); }, undefined, undefined);
  return { generation, ...rowsOf(await permissions(token, "e".repeat(32), calloutReaderId(`N${"A".repeat(55)}`, 1))) };
}

async function rowsOnlyForTags() {
  const withoutLabel = await issuedRows([]), before = await issuedRows([], true);
  const stable = (rows: { generation: string; pub: string[]; sub: string[] }) => JSON.stringify([rows.pub, rows.sub]).replaceAll(rows.generation, "<generation>");
  assert.equal(stable(withoutLabel), stable(before), "an agent without `tags` gets the list it got before");
  assert.equal(withoutLabel.pub.filter(isLabelRow).length, 0);
  const tagged = await issuedRows(["tags"]), untagged = await issuedRows(["tags"], true);
  const added = tagged.pub.filter(isLabelRow);
  assert.deepEqual(added.map(row => labelCommands.find(command => row.split(".").includes(command))).sort(), [...labelCommands].sort(), "one row for each command");
  assert.ok(added.every(row => row.includes(tagged.generation)), "each row names the sign-in's own generation");
  assert.equal(stable({ ...tagged, pub: tagged.pub.filter(row => !isLabelRow(row)) }), stable(untagged), "`tags` adds nothing else");
}

/** A sign-in made before the label rows existed keeps its recorded list on renewal, and has no recorded root. */
async function olderGeneration() {
  const fx = await startHostedAuthFixture("livetags-older", 1);
  const { space, stateDir: dir, auth, accountPublicKey } = fx.accounts[0]!;
  const dataAccount = { pub: accountPublicKey, signingSeed: auth.account.signingSeed! };
  try {
    await setupSpaceStreams({ space, servers: fx.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    const plane = await openAuthAuthorityPlane({ server: fx.servers, space, dir, identityRoot: dir, dataAccount, log: () => {} });
    try {
      const owner = deriveOwnerToken("s".repeat(32), "live-tags|older"), actor = "older", uid = mintLifecycleUid(), scope = ["tags"];
      grantManagedActor(dir, { owner, actor, scope, allowSubscribe: [], allowPublish: [], lifecycleUid: uid, tokenHash: newActorToken().tokenHash, custody: { kind: "foreground" } });
      const credentialId = await plane.mintConnectCredential({ owner, actor, lifecycleUid: uid });
      const exp = Math.floor(Date.now() / 1000) + 300;
      const token = (held: string[]): ValidatedUserToken => ({ owner, space, scope: held, ver: 1, exp, credentialId, act: { owner, actor, scope: held, lifecycleUid: uid, credentialId } });
      let generation = "";
      const mint = (issued: IssuedBinding, labels?: true) => {
        generation = issued.generation;
        const row = (name: string) => `fixture.${name}.${issued.generation}`;
        return { pub: { allow: [row("request"), ...(issued.listing ? [row("listing")] : []), ...(labels ? [row("labels")] : [])] }, sub: { allow: [row("reply")] } };
      };
      const issue = async (connId: string, older?: "without labels" | "without listing") => {
        const answer = await plane.issueUserCaller({ t: token(older ? [] : scope), connId,
          mint: older === "without listing" ? issued => mint({ generation: issued.generation, acceptedToken: issued.acceptedToken }) : mint });
        return { generation, names: rowsOf(answer as Record<string, unknown>).pub.map(row => row.split(".")[1]) };
      };
      const root = (at: string) => readGenerationRoot(dir, space, { owner, actor, uid, generation: at } as IssuedCaller);
      for (const [older, names] of [["without labels", ["request", "listing"]], ["without listing", ["request"]]] as const) {
        const connId = mintLifecycleUid(), first = await issue(connId, older), renewed = await issue(connId);
        assert.deepEqual(first.names, names);
        assert.deepEqual(renewed, first, `a generation issued ${older} renews with its recorded list`);
        assert.equal(root(first.generation), undefined);
      }
      const connId = mintLifecycleUid(), fresh = await issue(connId);
      assert.deepEqual(fresh.names, ["request", "listing", "labels"]);
      assert.equal(root(fresh.generation), credentialId);
      assert.deepEqual(await issue(connId), fresh, "a renewal of a new sign-in keeps its label rows");
    } finally { await plane.close(); }
  } finally { await fx.close(); }
}

const cells: Array<[string, (host: Host) => Promise<void>]> = [
  ["an agent tags and lists a channel it may read, and no other", baseRead],
  ["a live grant opens a channel on the same connection, and its end closes it", liveGrant],
  ["a read taken from the agent refuses that channel only, and giving it back reopens it", ownReadTaken],
  ["a read taken from its starter refuses that channel", starterReadTaken],
  ["`tags` taken from the agent refuses its next request", tagsTaken],
  ["the end of its starter refuses its next request", starterEnded],
  ["a damaged record is answered as not checked", unreadable],
  ["an agent with an ordinary sign-in is unchanged", ordinarySignIn],
  ["a new root credential does not serve an earlier sign-in", rootReplaced],
  ["a revoked root credential refuses a sign-in that still stands", rootRevoked],
  ["a closed lifecycle is refused", lifecycleClosed],
  ["the broker refuses an agent without `tags`", withoutTags],
];
let failed = 0;
async function cell(name: string, run: () => Promise<void>) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`); }
}

await cell("the label rows go only to an agent with `tags`", rowsOnlyForTags);
await cell("a sign-in from before the label rows renews unchanged", olderGeneration);
const idp = await signInProvider();
try {
  for (const kind of ["listing", "issued"] as const) {
    const host = await openHost(kind, idp);
    try {
      for (const [name, run] of cells) await cell(`${kind}: ${name}`, () => run(host));
      if (kind === "issued") {
        await cell("issued: a sign-in without a recorded root credential is refused", () => rootRecordMissing(host));
        await cell("issued: removing the notes of ended sign-ins disturbs neither a standing sign-in nor the next one", () => notesRemoved(host));
      }
    } finally { await host.stop(); }
  }
} finally { await idp.close(); }
emitSentinel({ passed: counted.cells(), failed });
if (failed) process.exitCode = 1;
