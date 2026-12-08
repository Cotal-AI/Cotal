/** Exercise address recovery on the signed smoke's disposable broker, after its inbox checks. */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import {
  closeDmAddressFence, dialerFor, dmAddressFenceSubject, dmStream, mintCreds, mintLifecycleUid,
  newIdentity, openDmAddressFence, principalKey, standaloneConnectOpts, type CotalEndpoint,
} from "@cotal-ai/core";

export async function checkAddressRecovery(servers: string, space: string, owner: string,
  auth: Parameters<typeof mintCreds>[0], sender: CotalEndpoint) {
  const actor = "address_recovery", uid = mintLifecycleUid();
  const target = principalKey(owner, actor).key;
  const connect = async () => dialerFor(servers)({ servers, ...standaloneConnectOpts({
    creds: await mintCreds(auth, newIdentity(), "provisioner", { dmAddressFence: { owner, actor, lifecycleUid: uid } }), tls: false,
  }) });
  const first = await connect();
  let sequence: number;
  try {
    const js = jetstream(first);
    sequence = await openDmAddressFence(js, space, owner, actor, uid);
    // The broker has confirmed the close to the transport. Withhold that answer from the issuer.
    const lost = new Error("fixture withheld close acknowledgement");
    const publish = js.publish.bind(js);
    js.publish = async (...args) => { await publish(...args); throw lost; };
    await assert.rejects(closeDmAddressFence(js, space, owner, actor, uid, sequence), e => e === lost);
  } finally { await first.close(); }

  const recovered = await connect();
  try {
    const js = jetstream(recovered), jsm = await jetstreamManager(recovered);
    const stream = dmStream(space);
    const high = async () => (await jsm.streams.info(stream)).state.last_seq;
    const before = await high();
    // A restarted issuer has only the persisted active revision, not the close receipt.
    await closeDmAddressFence(js, space, owner, actor, uid, sequence);
    await assert.rejects(sender.unicastAttributed(target, "closed", { addressFence: { lifecycleUid: uid, sequence } }), /changed or expired/);
    assert.equal(await high(), before, "neither the close retry nor the stale DM appended a record");
    console.log("RECOVERY: close outcome unknown to issuer; fresh connection confirmed invalidation; no duplicate close or stale DM");
  } finally { await recovered.close(); }

  const expires = mintLifecycleUid();
  const creds = await mintCreds(auth, newIdentity(), "provisioner", { dmAddressFence: { owner, actor, lifecycleUid: expires } });
  const nc = await dialerFor(servers)({ servers, ...standaloneConnectOpts({ creds, tls: false }) });
  try {
    const js = jetstream(nc), jsm = await jetstreamManager(nc), stream = dmStream(space);
    const active = await openDmAddressFence(js, space, owner, actor, expires);
    const marker = dmAddressFenceSubject(space, owner, actor, expires);
    const retained = async () => (await jsm.streams.info(stream, { subjects_filter: marker })).state.subjects?.[marker] ?? 0;
    assert.equal(await retained(), 1);
    await jsm.streams.update(stream, { max_age: 1_000_000_000, duplicate_window: 1_000_000_000 }); // one second, on this disposable stream only
    for (let i = 0; i < 80 && await retained(); i++) await sleep(100);
    assert.equal(await retained(), 0, "broker age policy expired the active marker");
    const before = (await jsm.streams.info(stream)).state.last_seq;
    await assert.rejects(sender.unicastAttributed(target, "expired", { addressFence: { lifecycleUid: expires, sequence: active } }), /changed or expired/);
    await closeDmAddressFence(js, space, owner, actor, expires, active);
    assert.equal((await jsm.streams.info(stream)).state.last_seq, before);
    console.log("RETENTION: broker expired the active marker; old revision neither stored a DM nor recreated the marker during close");
  } finally { await nc.close(); }
}
