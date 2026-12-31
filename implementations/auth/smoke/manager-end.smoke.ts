/**
 * The end of a person's own Manager instances (SPEC 13.1), on a real broker with the shipped auth
 * service, the shipped delivery daemon's eviction and the shipped broker revocation. Every person and
 * every Manager here is made up.
 *
 * Run: pnpm smoke:manager-end   (needs nats-server on PATH)
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { jetstream } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import {
  credsFromJwt, epgateKey, managedRetirementOpId, mintLifecycleUid, mintPublicUserJwt, newIdentity, principalKey, remoteManagerActors, remoteManagerServePrincipal,
  type RemoteManagerAuthorityRequest,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { managerEndGrants, ownManagerEndOpId } from "../src/manager-end.js";
import { forgetManagerKeysSince, MANAGER_CREDENTIAL_MAX_SEC, MANAGER_KEY_MARGIN_SEC, managerKeyRecorder, managerKeysSinceGrants } from "../src/manager-keys.js";
import { acquirePlaneClaim } from "../src/plane-claim.js";
import { encode, nowSec, startManagerEndFixture, wait, type Credential, type OwnManager, type Person } from "./_manager-end-fixture.js";

const CELLS = 17;
let pass = 0, fail = 0;
async function cell(name: string, run: () => Promise<void>) {
  try { await run(); pass++; console.log(`  ✓ ${name}`); }
  catch (error) { fail++; console.error(`  ✗ FAIL: ${name}: ${error instanceof Error ? error.stack : String(error)}`); }
}

const fx = await startManagerEndFixture();
const keyRow = (manager: OwnManager, id: string) => `epkey.manager.${manager.instanceId}.${id}`;
const sorted = (values: Iterable<string>) => [...values].sort();
const window = MANAGER_CREDENTIAL_MAX_SEC + MANAGER_KEY_MARGIN_SEC;
/** A start of the rows that every credential signed before it has outlived. */
const longAgo = () => nowSec() - 2 * MANAGER_CREDENTIAL_MAX_SEC;

/** One more credential of this Manager, signed as the plane signs it, that no plane has handed out. */
async function signed(person: Person, manager: OwnManager, exp = nowSec() + 3600): Promise<Credential> {
  const identity = newIdentity(), { serve } = remoteManagerActors(manager.instanceId);
  const issued = await mintPublicUserJwt(fx.auth, identity.id, "session-serving", {
    principal: { owner: person.owner, actor: serve }, lifecycleUid: manager.state.lifecycleUid,
    sessionServing: { endpoint: "manager", sessionId: mintLifecycleUid(), epoch: 0 }, expiresAt: exp,
  });
  return { name: "sessionServing", id: identity.id, principal: principalKey(person.owner, serve).key, ...issued, creds: credsFromJwt(issued.jwt, identity) };
}
/** The same credential with another expiry in its claims, for the recorder only: no broker takes it. */
function withExpiry({ jwt }: Credential, exp: number): { jwt: string } {
  const [head, claims, signature] = jwt.split(".");
  return { jwt: [head, Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(claims!, "base64url").toString("utf8")), exp })).toString("base64url"), signature].join(".") };
}
/** The recorder of the shipped plane over the real store. */
const recorder = (kv: KV = fx.kv(), log: (line: string) => void = () => {}) => managerKeyRecorder(fx.nc(), kv, fx.space, log);
/** The same recorder. `run` runs once, right before it reads `key`, or right after that. */
function recorderWith(key: string, run: () => Promise<void>, after = false) {
  const kv = fx.kv();
  let ran = false;
  const get: KV["get"] = async (name, options) => {
    if (name !== key || ran) return kv.get(name, options);
    ran = true;
    const old = after ? await kv.get(name, options) : undefined;
    await run();
    return old === undefined ? kv.get(name, options) : old;
  };
  return recorder(Object.create(kv, { get: { value: get } }) as KV);
}
const gateKey = (manager: OwnManager) => epgateKey("manager", manager.instanceId);
async function assertRetired(person: Person, manager: OwnManager) {
  const { state, principal, op } = await fx.gate(manager.instanceId);
  assert.deepEqual([state, principal, op], ["retired", remoteManagerServePrincipal(person.owner, manager.instanceId), { opId: ownManagerEndOpId(manager.instanceId), kind: "retirement" }]);
}
/** A gate row as this Manager's own connection writes it. */
async function writeOwnGate(manager: OwnManager, principal: string) {
  const supervisor = manager.credentials.find(({ name }) => name === "supervisor")!;
  const nc = await fx.dial(supervisor.creds, supervisor.id);
  await jetstream(nc).publish(`$KV.${fx.bucket}.${gateKey(manager)}`, encode({ state: "open", generation: 1, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0, principal }));
  return nc;
}

try {
  await fx.start();
  const ana = await fx.person("ana"), first = await fx.register(ana, "ana-laptop");
  const moments = await fx.issueMoments(ana, first), all = [...first.credentials, ...moments];

  await cell("the store names the key of each of a Manager's nine credentials, whose it is and its latest expiry, and whose the instance is for good", async () => {
    const owner = await fx.storedMessage(fx.ownerRow(first.instanceId));
    assert.deepEqual([owner.json(), owner.header?.get("Nats-TTL") ?? ""], [{ v: 1, owner: ana.owner }, ""]);
    const rows = await fx.rows(first.instanceId);
    assert.deepEqual(Object.fromEntries(rows), Object.fromEntries(all.map(({ id, principal, exp }) => [id, { v: 1, principal, exp }])));
    assert.equal(rows.size, 9);
    await wait(1100);
    const { credentials } = await ana.ask(fx.request(first, "renew", { registrationProof: first.nextRegistrationProof }));
    const supervisor = all.find(({ name }) => name === "supervisor")!;
    assert.ok(credentials.supervisor!.exp > supervisor.exp);
    const renewed = await fx.rows(first.instanceId);
    assert.equal(renewed.size, 9);
    assert.deepEqual(renewed.get(supervisor.id), { v: 1, principal: supervisor.principal, exp: credentials.supervisor!.exp });
    // A credential that expires earlier leaves the later expiry in place.
    await recorder()(ana.owner, first.instanceId, [supervisor]);
    assert.deepEqual(await fx.rows(first.instanceId), renewed);
    // One key serves one principal.
    const other = moments.find(({ name }) => name === "presenceKeeper")!;
    await fx.kv().put(keyRow(first, other.id), encode({ v: 1, principal: supervisor.principal, exp: other.exp }));
    await assert.rejects(recorder()(ana.owner, first.instanceId, [other]), /one nkey never serves two principals/);
    await fx.kv().put(keyRow(first, other.id), encode({ v: 1, principal: other.principal, exp: other.exp }));
  });

  const second = await fx.register(ana, "ana-desktop"), finn = await fx.person("finn"), theirs = await fx.register(finn, "finn-laptop");
  await cell("the end closes every connection of both Managers and the broker refuses all their keys; another person's Manager goes on", async () => {
    const own = [...all, ...second.credentials], connected = [];
    for (const credential of own) connected.push({ name: credential.name, nc: await fx.dial(credential.creds, credential.id) });
    const others = [];
    for (const { creds, id } of theirs.credentials) others.push(await fx.dial(creds, id));
    const before = [await fx.rows(theirs.instanceId), await fx.gate(theirs.instanceId)];
    await fx.recordedSince(longAgo());
    const { instances, openUntil, revoked } = await fx.end(ana);
    assert.deepEqual(sorted(instances), sorted([first.instanceId, second.instanceId]));
    assert.equal(openUntil, undefined);
    assert.deepEqual(sorted(revoked), sorted(own.map(({ id }) => id)));
    assert.equal(connected.length, 14);
    for (const { name, nc } of connected) await fx.assertClosed(nc, name);
    for (const credential of own) await fx.assertRefused(credential);
    for (const manager of [first, second]) await assertRetired(ana, manager);
    assert.deepEqual([await fx.rows(theirs.instanceId), await fx.gate(theirs.instanceId)], before);
    for (const nc of others) await nc.flush();
    const { credentials } = await finn.ask(fx.request(theirs, "renew", { registrationProof: theirs.nextRegistrationProof }));
    await (await fx.dial(credsFromJwt(credentials.supervisor!.jwt, theirs.state.identities.supervisor), theirs.state.identities.supervisor.id)).flush();
  });

  await cell("after the end the plane signs nothing more for the instance, whatever it asks", async () => {
    const before = await fx.rows(first.instanceId), registrationProof = first.nextRegistrationProof;
    const requests: [string, RemoteManagerAuthorityRequest][] = [
      ["prepare", fx.request(first, "prepare")],
      ["renew", fx.request(first, "renew", { registrationProof })],
      ["renewStandingBundle", { ...fx.request(first, "renewStandingBundle", { registrationProof }), accountPublicKey: fx.dataAccount.pub, processEpoch: first.processEpoch }],
      ...(await fx.moments(ana, first)).map(({ name, request }): [string, RemoteManagerAuthorityRequest] => [name, request]),
    ];
    assert.equal(requests.length, 7);
    for (const [name, request] of requests) await assert.rejects(ana.ask(request), /retired|no current open manager gate|gate/, name);
    assert.deepEqual(await fx.rows(first.instanceId), before);
  });

  await cell("the broker removes a row one hour after its key's last expiry, and an expired key is not revoked", async () => {
    const ben = await fx.person("ben"), manager = await fx.prepare(ben, "ben-laptop"), record = recorder();
    const message = await fx.storedMessage(keyRow(manager, manager.credentials[0]!.id));
    const ttl = Number(/^(\d+)s$/.exec(message.header.get("Nats-TTL"))?.[1]);
    assert.ok(Math.abs(ttl - (manager.credentials[0]!.exp + 3600 - nowSec())) <= 10, `the row's TTL is ${ttl}`);
    const soon = await signed(ben, manager), expired = await signed(ben, manager);
    await record(ben.owner, manager.instanceId, [withExpiry(soon, nowSec() - 3600 + 3), withExpiry(expired, nowSec() - 600)]);
    assert.ok((await fx.rows(manager.instanceId)).has(soon.id));
    for (let n = 0; n < 50 && (await fx.rows(manager.instanceId)).has(soon.id); n++) await wait(200);
    const rows = await fx.rows(manager.instanceId);
    assert.deepEqual([rows.has(soon.id), rows.has(expired.id)], [false, true]);
    const { revoked } = await fx.end(ben);
    assert.deepEqual(sorted(revoked), sorted(manager.credentials.map(({ id }) => id)));
  });

  await cell("an issuance that recorded its key before the gates were retired: nothing is handed out, and the end revokes the key", async () => {
    const cem = await fx.person("cem"), manager = await fx.prepare(cem, "cem-laptop"), fresh = await signed(cem, manager);
    let revoked: string[] = [];
    const record = recorderWith(gateKey(manager), async () => {
      const nc = await fx.dial(fresh.creds, fresh.id);
      ({ revoked } = await fx.end(cem));
      await fx.assertClosed(nc, fresh.name);
    });
    await assert.rejects(record(cem.owner, manager.instanceId, [fresh]), /retired/);
    assert.ok(revoked.includes(fresh.id));
    await fx.assertRefused(fresh);
  });

  await cell("an issuance that records its key after the gates were retired: nothing is handed out, and the next call revokes the key", async () => {
    const dora = await fx.person("dora"), manager = await fx.prepare(dora, "dora-laptop"), fresh = await signed(dora, manager);
    let revoked: string[] = [];
    const record = recorderWith(keyRow(manager, fresh.id), async () => { ({ revoked } = await fx.end(dora)); });
    await assert.rejects(record(dora.owner, manager.instanceId, [fresh]), /retired/);
    assert.ok(revoked.length === 2 && !revoked.includes(fresh.id));
    assert.ok((await fx.rows(manager.instanceId)).has(fresh.id));
    assert.ok((await fx.end(dora)).revoked.includes(fresh.id));
    await fx.assertRefused(fresh);
  });

  await cell("a Manager that opens its gate again while the end runs: the call names the key signed meanwhile, and the next one ends it", async () => {
    const eli = await fx.person("eli"), manager = await fx.prepare(eli, "eli-laptop");
    const late = Object.fromEntries((["supervisor", "executor", "serve", "goalWriter", "sessionLedger"] as const).map((name) => [name, newIdentity()])) as typeof manager.state.identities;
    let nc: Awaited<ReturnType<typeof fx.dial>> | undefined;
    const during = async () => {
      await writeOwnGate(manager, remoteManagerServePrincipal(eli.owner, manager.instanceId));
      const { credentials } = await eli.ask(fx.request({ state: { ...manager.state, identities: late } }, "prepare"));
      nc = await fx.dial(credsFromJwt(credentials.supervisor!.jwt, late.supervisor), late.supervisor.id);
    };
    await assert.rejects(fx.end(eli, during), (error: Error) => {
      assert.match(error.message, /are not all ended/);
      for (const { id } of [late.supervisor, late.executor]) assert.ok(error.message.includes(`a credential on the key ${id} was signed while the end ran`), error.message);
      return true;
    });
    await assertRetired(eli, manager);
    const { revoked } = await fx.end(eli);
    assert.ok(revoked.includes(late.supervisor.id) && revoked.includes(late.executor.id));
    await fx.assertClosed(nc!, "late supervisor");
  });

  await cell("a Manager that rewrites its gate in another person's name is found by its keys and ends, and by its owner row once the rows of its keys are gone", async () => {
    const fay = await fx.person("fay"), manager = await fx.prepare(fay, "fay-laptop"), silent = await fx.prepare(fay, "fay-desktop");
    const nc = await writeOwnGate(manager, remoteManagerServePrincipal(ana.owner, manager.instanceId));
    await writeOwnGate(silent, remoteManagerServePrincipal(ana.owner, silent.instanceId));
    for (const { id } of silent.credentials) await fx.kv().delete(keyRow(silent, id));
    const { instances } = await fx.end(fay);
    assert.deepEqual(sorted(instances), sorted([manager.instanceId, silent.instanceId]));
    for (const each of [manager, silent]) await assertRetired(fay, each);
    await fx.assertClosed(nc, "supervisor");
    for (const credential of manager.credentials) await fx.assertRefused(credential);
  });

  await cell("a Manager that rewrites its gate in the leaving person's name is not theirs: its gate, keys and connection stay, and their own ends", async () => {
    const jon = await fx.person("jon"), kim = await fx.person("kim");
    const leaving = await fx.prepare(jon, "jon-laptop"), staying = await fx.register(kim, "kim-laptop");
    const nc = await writeOwnGate(staying, remoteManagerServePrincipal(jon.owner, staying.instanceId));
    const renewal = () => kim.ask(fx.request(staying, "renew", { registrationProof: staying.nextRegistrationProof })).then(() => "renewed", (error: Error) => error.message);
    const kept = async () => ({ gate: await fx.storedMessage(gateKey(staying)).then(({ seq }) => seq), rows: [...await fx.rows(staying.instanceId)] });
    const before = await kept(), answer = await renewal();
    assert.match(answer, /not serve principal/);
    const { instances, revoked } = await fx.end(jon);
    assert.deepEqual(instances, [leaving.instanceId]);
    assert.deepEqual(sorted(revoked), sorted(leaving.credentials.map(({ id }) => id)));
    await assertRetired(jon, leaving);
    for (const credential of leaving.credentials) await fx.assertRefused(credential);
    assert.deepEqual(await kept(), before);
    await nc.flush();
    for (const { creds, id } of staying.credentials) await (await fx.dial(creds, id)).flush();
    assert.equal(await renewal(), answer);
  });

  await cell("a broker step or an eviction that fails leaves the gates retired and the end open; the next call finishes it", async () => {
    const gus = await fx.person("gus"), manager = await fx.prepare(gus, "gus-laptop"), [supervisor] = manager.credentials;
    const nc = await fx.dial(supervisor!.creds, supervisor!.id);
    await assert.rejects(fx.end(gus, async () => { throw new Error("the broker took no claim"); }), /the broker took no claim/);
    await assertRetired(gus, manager);
    await assert.rejects(gus.ask(fx.request(manager, "prepare")), /retired/);
    await nc.flush();
    fx.hooks.evict = () => { throw new Error("no eviction"); };
    try { await assert.rejects(fx.end(gus), /are not all ended: .* is not verified gone/); } finally { fx.hooks.evict = undefined; }
    assert.deepEqual((await fx.end(gus)).instances, [manager.instanceId]);
    await fx.assertClosed(nc, "supervisor");
  });

  await cell("a later call that names its instances finishes the old Manager and leaves the one the person registered after joining again", async () => {
    const mia = await fx.person("mia"), old = await fx.prepare(mia, "mia-laptop"), stray = mintLifecycleUid(), kv = fx.kv();
    const strayRow = `epkey.manager.${stray}.${newIdentity().id}`;
    await kv.put(strayRow, encode({}));
    const before = [await fx.rows(old.instanceId), await fx.gate(old.instanceId)], list = await fx.instances(mia);
    assert.deepEqual(sorted(list), sorted([old.instanceId, stray]));
    assert.deepEqual([await fx.rows(old.instanceId), await fx.gate(old.instanceId)], before);
    fx.hooks.evict = () => { throw new Error("no eviction"); };
    try { await assert.rejects(fx.end(mia), /are not all ended: .* is not verified gone/); } finally { fx.hooks.evict = undefined; }

    const again = await fx.register(mia, "mia-new"), connected = [];
    for (const { name, creds, id } of again.credentials) connected.push({ name, nc: await fx.dial(creds, id) });
    const theirs = [await fx.rows(again.instanceId), await fx.gate(again.instanceId)];
    // A listed row that still says nothing keeps the end open. One that came later is not this end's.
    await assert.rejects(fx.end(mia, undefined, list), (error: Error) => error.message.includes(`the key row ${strayRow} does not validate`));
    assert.equal(await kv.get(epgateKey("manager", stray)), null);
    await kv.delete(strayRow);
    const later = `epkey.manager.${mintLifecycleUid()}.${newIdentity().id}`;
    await kv.put(later, encode({}));
    const { instances, revoked, openUntil } = await fx.end(mia, undefined, list);
    assert.deepEqual([instances, sorted(revoked), openUntil], [[old.instanceId], sorted(old.credentials.map(({ id }) => id)), undefined]);
    await assertRetired(mia, old);
    for (const credential of old.credentials) await fx.assertRefused(credential);
    assert.deepEqual([await fx.rows(again.instanceId), await fx.gate(again.instanceId)], theirs);
    assert.equal(connected.length, 5);
    for (const { nc } of connected) await nc.flush();
    await mia.ask(fx.request(again, "renew", { registrationProof: again.nextRegistrationProof }));
    assert.deepEqual((await fx.end(mia, undefined, [])).instances, []);

    // Without the list the same call ends the new one too, and names the later row.
    await assert.rejects(fx.end(mia), (error: Error) => error.message.includes(`the key row ${later} does not validate`));
    await kv.delete(later);
    assert.deepEqual(sorted((await fx.end(mia)).instances), sorted([old.instanceId, again.instanceId]));
    await assertRetired(mia, again);
    for (const { name, nc } of connected) await fx.assertClosed(nc, name);
  });

  await cell("only prepare of the owner whom the plane recorded, on an instance that this end retired, carries the kind instance-retired; a new identity then registers and takes nothing over", async () => {
    const nia = await fx.person("nia"), old = await fx.register(nia, "nia-laptop"), other = await fx.prepare(nia, "nia-desktop");
    const refused = async (person: Person, request: RemoteManagerAuthorityRequest) => {
      const error = await person.ask(request).then(() => undefined, (reason: Error & { refusal?: string }) => reason);
      assert.ok(error, "the request was answered");
      return { message: error.message, refusal: error.refusal };
    };
    // A retirement of another kind on the same person's own instance.
    const { state: _state, op: _op, ...row } = await fx.gate(other.instanceId);
    await fx.kv().put(gateKey(other), encode({ ...row, state: "retired", op: { opId: managedRetirementOpId(other.state.lifecycleUid), kind: "retirement" } }));
    const sentence = (manager: OwnManager) => `HTTP 403: manager-service prepare found the manager gate for instance ${manager.instanceId} retired; a retired instance is never issued again`;
    assert.deepEqual(await refused(nia, fx.request(other, "prepare")), { message: sentence(other), refusal: undefined });

    await fx.end(nia);
    const plain = { message: sentence(old), refusal: undefined }, named = { message: sentence(old), refusal: "instance-retired" };
    assert.deepEqual(await refused(nia, fx.request(old, "prepare")), named);
    const renewal = await refused(nia, fx.request(old, "renew", { registrationProof: old.nextRegistrationProof }));
    assert.match(renewal.message, /^HTTP 403: /);
    assert.equal(renewal.refusal, undefined);
    const foreign = await refused(finn, fx.request(old, "prepare"));
    assert.equal(foreign.refusal, "instance-owned-by-another");
    assert.ok(!foreign.message.includes("retired"));

    // The gate names the person all along. Only the row that the plane wrote decides, for as long as it is there.
    const kv = fx.kv(), owned = fx.ownerRow(old.instanceId), ownerBytes = (await kv.get(owned))!.value;
    for (const damaged of [undefined, encode({}), encode({ v: 1, owner: finn.owner })]) {
      await (damaged ? kv.put(owned, damaged) : kv.delete(owned));
      assert.deepEqual(await refused(nia, fx.request(old, "prepare")), plain);
    }
    await kv.put(owned, ownerBytes);
    // The rows start again after an older copy was put back: the row that came with it gives no reason.
    const start = (await kv.get("epkey.since"))!.value;
    await fx.recordedSince(nowSec() + 2 * MANAGER_KEY_MARGIN_SEC);
    assert.deepEqual(await refused(nia, fx.request(old, "prepare")), plain);
    await kv.put("epkey.since", start);
    assert.deepEqual(await refused(nia, fx.request(old, "prepare")), named);
    await assert.rejects(recorder()(finn.owner, old.instanceId, [theirs.credentials[0]!]), /is recorded for/);
    const keys = await fx.rows(old.instanceId);
    assert.equal(keys.size, 5);
    for (const id of keys.keys()) await kv.delete(keyRow(old, id));
    assert.deepEqual(await refused(nia, fx.request(old, "prepare")), named);

    // Without the right to run a Manager here, neither the old instance nor a new one gets anything.
    fx.leave(nia);
    const fresh = fx.identity("nia-refused");
    for (const request of [fx.request(old, "prepare"), fx.request({ state: fresh }, "prepare")]) {
      const without = await refused(nia, request);
      assert.match(without.message, /^HTTP 403: /);
      assert.notEqual(without.refusal, "instance-retired");
    }
    assert.equal(await kv.get(epgateKey("manager", fresh.instanceId)), null);
    fx.join(nia);

    const before = await fx.storedMessage(gateKey(old)), renewed = await fx.register(nia, "nia-laptop-new");
    for (const { creds, id } of renewed.credentials) await (await fx.dial(creds, id)).flush();
    await assertRetired(nia, old);
    for (const credential of old.credentials) await fx.assertRefused(credential);
    // Nothing of the old one moved: no key, no lifecycle, and its proof renews nothing.
    assert.equal((await fx.storedMessage(gateKey(old))).seq, before.seq);
    assert.equal((await fx.rows(old.instanceId)).size, 0);
    const used = ({ state, credentials }: OwnManager) => [state.instanceId, state.lifecycleUid, ...credentials.map(({ id }) => id)];
    assert.equal(new Set([...used(old), ...used(renewed)]).size, 14);
    await assert.rejects(nia.ask(fx.request(renewed, "renew", { registrationProof: old.nextRegistrationProof })), /^Error: HTTP 40/);
    assert.deepEqual(await refused(nia, fx.request(old, "prepare")), named);
  });

  await cell("damaged rows are named and never counted as no key; what can be read ends all the same", async () => {
    const hal = await fx.person("hal"), manager = await fx.prepare(hal, "hal-laptop"), whole = await fx.prepare(hal, "hal-desktop"), kv = fx.kv();
    const [, executor] = manager.credentials, row = keyRow(manager, executor!.id), good = (await kv.get(row))!.value;
    await kv.put(row, encode({}));
    const nc = await fx.dial(executor!.creds, executor!.id);
    await assert.rejects(fx.end(hal), (error: Error) => error.message.includes(`the key row ${row} does not validate`));
    await fx.assertClosed(nc, "executor");
    for (const credential of [...manager.credentials, ...whole.credentials]) await fx.assertRefused(credential);
    await kv.put(row, good);
    assert.deepEqual(sorted((await fx.end(hal)).instances), sorted([manager.instanceId, whole.instanceId]));

    // An owner row that says nothing stops neither a signing nor an end. It is named once and stays as it is.
    const ivy = await fx.person("ivy"), living = await fx.prepare(ivy, "ivy-laptop"), ivys = fx.ownerRow(living.instanceId), log: string[] = [], record = recorder(kv, (line) => { log.push(line); });
    await kv.put(ivys, encode({}));
    const { seq } = await fx.storedMessage(ivys), later = [await signed(ivy, living), await signed(ivy, living)];
    for (const credential of later) await record(ivy.owner, living.instanceId, [credential]);
    assert.ok(log.length === 1 && log[0]!.includes(ivys), log.join("\n"));
    assert.equal((await fx.storedMessage(ivys)).seq, seq);
    const ended = await fx.end(ivy);
    assert.deepEqual([ended.instances, later.filter(({ id }) => !ended.revoked.includes(id))], [[living.instanceId], []]);

    // Two signings at once for a new instance: the one that loses the row reads it again.
    const crossed = await fx.prepare(hal, "hal-crossed"), hals = fx.ownerRow(crossed.instanceId), [one, two] = [await signed(hal, crossed), await signed(hal, crossed)];
    await kv.delete(hals);
    await recorderWith(hals, () => recorder()(hal.owner, crossed.instanceId, [one]), true)(hal.owner, crossed.instanceId, [two]);
    assert.deepEqual((await kv.get(hals))!.json(), { v: 1, owner: hal.owner });
    for (const { id } of [one, two]) assert.ok((await fx.rows(crossed.instanceId)).has(id));

    // One row is damaged after the end read the rows: this call names it too, and so does the next one.
    const stray = `epkey.manager.${mintLifecycleUid()}.${newIdentity().id}`;
    const namesStray = (error: Error) => error.message.includes(`the key row ${stray} does not validate, and nothing says whose it is`);
    await assert.rejects(fx.end(hal, async () => { await kv.put(stray, encode({})); }), namesStray);
    await assert.rejects(fx.end(hal), namesStray);
    await kv.delete(stray);

    const since = (await kv.get("epkey.since"))!.value;
    await kv.delete("epkey.since");
    for (const person of [hal, { owner: fx.ownerOf("nobody") }]) await assert.rejects(fx.end(person), /does not say since when Manager keys are recorded/);
    await kv.put("epkey.since", since);
    await fx.end(hal);
  });

  await cell("no end is reported as finished before every credential has its row, also when no Manager is found; a gate that names nobody holds none open later", async () => {
    const ida = { owner: fx.ownerOf("ida") }, kv = fx.kv(), gate = epgateKey("manager", mintLifecycleUid()), at = nowSec() - 60;
    await fx.recordedSince(at);
    assert.deepEqual(await fx.end(ida), { instances: [], revoked: [], openUntil: at + window });
    await kv.put(gate, encode({}));
    await fx.recordedSince(longAgo());
    assert.deepEqual(await fx.end(ida), { instances: [], revoked: [] });
  });

  await cell("the start of the rows stays over a restart, and a plane that wrote no rows in between renews it", async () => {
    const paul = await fx.person("paul"), manager = await fx.prepare(paul, "paul-laptop"), { at, generation } = (await fx.since())!;
    await fx.stopService();
    await fx.startService();
    assert.deepEqual(await fx.since(), { v: 1, at, generation: generation + 1 });
    await fx.stopService();
    // An older plane takes and gives back the claim like every plane, and knows nothing of the rows.
    const tuple = () => ({ serverId: fx.nc().info!.server_id, cid: 1, userNkey: newIdentity().id });
    const older = await acquirePlaneClaim({ nc: fx.nc(), space: fx.space, ledger: tuple(), records: tuple(), log: () => {},
      oracle: async () => { throw new Error("a released claim needs no oracle"); } });
    await older.release();
    const before = nowSec();
    await fx.startService();
    const since = (await fx.since())!;
    assert.equal(since.generation, generation + 3);
    assert.ok(since.at >= before);
    const ended = await fx.end(paul);
    assert.equal(ended.openUntil, since.at + window);
    for (const credential of manager.credentials) await fx.assertRefused(credential);
    await fx.recordedSince(longAgo());
    assert.equal((await fx.end(paul)).openUntil, undefined);
  });

  await cell("among 300 gates and 198 keys the end writes only its person's own three; every signing place of the plane is known; both connections hold only their rows", async () => {
    const vera = { owner: fx.ownerOf("vera") }, kv = fx.kv(), mine: string[] = [], foreign = new Map<string, Uint8Array>();
    for (let n = 0; n < 300; n++) {
      const owner = n % 100 === 0 ? vera.owner : fx.ownerOf(`crowd${n}`), instanceId = mintLifecycleUid(), principal = remoteManagerServePrincipal(owner, instanceId);
      const writes: [string, Uint8Array][] = [[epgateKey("manager", instanceId), encode({ state: "open", generation: 1, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0, principal })]];
      if (n % 100 === 0) mine.push(instanceId);
      else if (n % 3 !== 0) writes.push([`epkey.manager.${instanceId}.${newIdentity().id}`, encode({ v: 1, principal, exp: nowSec() + 3600 })]);
      for (const [key, bytes] of writes) { await kv.put(key, bytes); if (n % 100 !== 0) foreign.set(key, bytes); }
    }
    const started = performance.now(), { instances, revoked } = await fx.end(vera);
    console.log(`    the end of three Managers took ${Math.round(performance.now() - started)} ms`);
    assert.equal(foreign.size, 297 + 198);
    assert.deepEqual([sorted(instances), revoked], [sorted(mine), []]);
    for (const [key, bytes] of foreign) assert.ok(Buffer.from((await kv.get(key))!.value).equals(bytes), key);

    const source = new URL("../src/", import.meta.url), places: Record<string, number> = {};
    for (const name of readdirSync(source).filter((file) => file.endsWith(".ts"))) {
      const count = readFileSync(new URL(name, source), "utf8").split("mintPublicUserJwt(").length - 1;
      if (count > 0) places[name] = count;
    }
    // A new place signs for a Manager too: it has to hand its credential to `recordManagerKeys` first.
    assert.deepEqual(places, { "environment-manager-bootstrap-mint.ts": 1, "service-manager-issuance.ts": 9, "service-manager-runs.ts": 3 });
    const inbox = { subscribe: ["_INBOX_connection.>"] };
    assert.deepEqual(managerEndGrants("s", "connection"), { publish: ["$JS.API.STREAM.MSG.GET.KV_cotal_auth_s", "$KV.cotal_auth_s.epgate.manager.*"], ...inbox });
    assert.deepEqual(managerEndGrants("s", "connection", false), { publish: ["$JS.API.STREAM.MSG.GET.KV_cotal_auth_s"], ...inbox });
    assert.deepEqual(managerKeysSinceGrants("s", "connection"), { publish: ["$KV.cotal_auth_s.epkey.since"], ...inbox });
  });

  await cell("a store that was put back holds no row of what was signed after its copy: the host says so, and the end stays open", async () => {
    const lea = await fx.person("lea"), manager = await fx.prepare(lea, "lea-laptop"), late = newIdentity();
    await fx.copyBroker("copy");
    const { credentials } = await lea.ask(fx.request({ state: { ...manager.state, identities: { ...manager.state.identities, supervisor: late } } }, "prepare"));
    const unnamed: Credential = { name: "supervisor", id: late.id, principal: manager.credentials[0]!.principal, ...credentials.supervisor!, creds: credsFromJwt(credentials.supervisor!.jwt, late) };
    assert.ok((await fx.rows(manager.instanceId)).has(late.id));
    const before = nowSec();
    await fx.restoreBroker("copy", forgetManagerKeysSince);
    // The credential works on the restored broker and has no row: only the renewed start tells of it.
    await (await fx.dial(unnamed.creds, unnamed.id)).flush();
    assert.ok(!(await fx.rows(manager.instanceId)).has(late.id));
    const since = (await fx.since())!;
    assert.ok(since.at >= before);
    assert.equal((await fx.end(lea)).openUntil, since.at + window);
  });
} finally {
  await fx.close();
}
console.log(`manager-end: ${pass} passed, ${fail} failed`);
assert.equal(fail, 0);
assert.equal(pass, CELLS);
emitSentinel({ passed: pass, failed: fail });
