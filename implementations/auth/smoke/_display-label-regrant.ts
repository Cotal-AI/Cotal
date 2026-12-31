import assert from "node:assert/strict";
import { mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity } from "@cotal-ai/core";
import { connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey } from "@cotal-ai/workspace";
import { startDeliveryService } from "../../delivery/src/index.js";
import type { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

type Account = Awaited<ReturnType<typeof startHostedAuthFixture>>["accounts"][number];

/** The stock delivery service on the space, which serves the eviction rail a real lifecycle retirement runs over. */
export async function startEvictionRail(a: Account, servers: string, options: Partial<Parameters<typeof startDeliveryService>[0]> = {}, pluginChannelsEnabled = false): ReturnType<typeof startDeliveryService> {
  const composition = { injected: true as const };
  await a.store.put(deliveryCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "delivery", { pluginChannelsEnabled }));
  await a.store.put(membershipRwCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "membership-rw"));
  await a.store.put(membershipObserverCredsKey(a.space, composition), await mintMembershipObserverCreds(a.auth, newIdentity()));
  await a.store.put(connectionEvictorCredsKey(a.space, composition), await mintConnectionEvictorCreds(a.auth, newIdentity()));
  const delivery = await startDeliveryService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers,
    stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, ...options });
  for (let i = 0; i < 50 && (await delivery.readiness()).state !== "ready"; i++) await new Promise(done => setTimeout(done, 200));
  assert.equal((await delivery.readiness()).state, "ready");
  return delivery;
}

/** Retire the person's lifecycle through the auth service's own door, as `cotal actor grant` does before it writes a new row. */
export async function retireLifecycle(service: { url: string; cap: string }, who: { owner: string; actor: string; uid: string }) {
  const retired = await fetch(`${service.url}/interactive-lifecycle/retire`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
    body: JSON.stringify({ owner: who.owner, actor: who.actor, lifecycleUid: who.uid }) });
  assert.equal(retired.status, 200, await retired.text());
}
