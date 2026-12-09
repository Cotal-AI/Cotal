import assert from "node:assert/strict";
import { epAuthBucket, epgateKey, managedRetirementOpId, mintLifecycleUid, principalKey } from "@cotal-ai/core";
import type { HostedAuthAccount } from "../../auth/smoke/_hosted-auth-fixture.js";
import { authorityWriterGrants, openAuthorityClient } from "../../auth/src/authority-client.js";
import { observeGate, openLifecycleRegistry, readLifecycleHeadForOperation } from "../../auth/src/lifecycle-registry.js";
import { ensureRootCredential } from "../../auth/src/root-credential.js";

export async function stageRetirementTarget(account: HostedAuthAccount, server: string, owner: string) {
  const { space } = account;
  const target = { owner, actor: "retirement_fixture", lifecycleUid: mintLifecycleUid() };
  const serveInstanceId = mintLifecycleUid();
  const gate = `$KV.${epAuthBucket(space)}.${epgateKey("manager", serveInstanceId)}`;
  const client = await openAuthorityClient({ server, space, log: console.error, label: "smoke:browser-retirement-fixture",
    dataAccount: { pub: account.auth.account.pub, signingSeed: account.auth.account.signingSeed! },
    grants: id => {
      const grants = authorityWriterGrants(space, id);
      return { ...grants, publish: [...grants.publish, gate] };
    } });
  try {
    const registry = await openLifecycleRegistry(client.nc, space);
    await ensureRootCredential(registry, { ...target, managerInstance: serveInstanceId });
    const ack = (await client.nc.request(gate, JSON.stringify({ state: "open", generation: 1, processEpoch: 1,
      registrationRevision: 1, nameAuthorityRevision: 1, principal: principalKey(owner, "web").key }), { timeout: 3000 })).json<{ seq?: number }>();
    assert.ok(ack.seq, JSON.stringify(ack));
    const read = async () => ({ head: await readLifecycleHeadForOperation(registry, owner, target.actor),
      gate: await observeGate(registry, target.lifecycleUid) });
    const before = await read();
    assert.equal(before.head?.mapping.state, "active");
    assert.equal(before.gate?.row.state, "open");
    return { config: { target, args: { opId: managedRetirementOpId(target.lifecycleUid),
      serveEndpoint: "manager", serveInstanceId, serveEpoch: 1 } }, before, read, close: client.close };
  } catch (error) { await client.close(); throw error; }
}
