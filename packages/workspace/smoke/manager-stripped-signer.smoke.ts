/**
 * The stripped-signer exception for a Manager takeover (SPEC 13.1), with no broker. A root that holds a stripped
 * signer (a container's `signer.json`, no operator seed) cannot revoke at the broker, so:
 *  - its own Manager composes no broker step, keeps the holder-only cursor, and logs the residual once;
 *  - its mints read no cutoff and mint as before;
 *  - a repair of another instance from that root refuses;
 *  - an unanswered publication note, or a seed record that does not derive its account, refuses on it too.
 *
 * Run: tsx packages/workspace/smoke/manager-stripped-signer.smoke.ts
 */
import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrokerAuth, createSpaceAuth, newIdentity, stripSpaceAuth } from "@cotal-ai/core";
import { authDir, spaceSegment } from "../src/auth-paths.js";
import { createManagerInstanceIdentity } from "../src/auth-identity.js";
import { brokerRevocationForManager } from "../src/manager-broker-revocation.js";
import { mintAdmissible } from "../src/manager-mint-admissible.js";
import { workspaceSecretStore } from "../src/secret-store-fs.js";
import { systemSigningSeedKey } from "../src/system-signing-seed.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const space = "mgrstripped";
const full = await createSpaceAuth(space);
const root = mkdtempSync(join(tmpdir(), "mgr-stripped-"));
try {
  mkdirSync(authDir(root), { recursive: true });
  writeFileSync(join(authDir(root), "auth.json"), JSON.stringify(stripSpaceAuth(full)));
  const store = workspaceSecretStore(root);
  const own = createManagerInstanceIdentity(root, space, () => ({ instanceId: "s".repeat(26), serveIdentity: newIdentity() }));
  const lines: string[] = [];
  const t = { space, servers: "nats://127.0.0.1:1", root, instanceId: own.instanceId, log: (l: string) => lines.push(l) };

  const composed = await brokerRevocationForManager(t, store);
  await brokerRevocationForManager(t, store);
  assert.deepEqual(Object.keys(composed).sort(), ["cursorMode", "log"], "cell 5: its own Manager composes no broker step and keeps the holder-only cursor");
  const residual = lines.filter((l) => /stripped signer/.test(l));
  assert.equal(residual.length, 1, "cell 5: the residual is logged once per root, space and instance");
  assert.match(residual[0]!, /not revoked at the broker and stay valid until they expire/, "cell 5: the line names the residual");
  assert.doesNotMatch(residual[0]!, /[A-Z]{3,}-\d+/, "cell 5: the line names no tracker id");

  let minted = 0;
  const creds = await mintAdmissible({ space, servers: t.servers, store, log: () => {} }, own.serveIdentity.id, async () => { minted++; return "CREDS"; });
  assert.deepEqual([creds, minted], ["CREDS", 1], "cell 5: a mint on a stripped signer reads no cutoff and mints once");

  await assert.rejects(brokerRevocationForManager({ ...t, instanceId: "f".repeat(26) }, store), /stripped signer.*another Manager instance/,
    "cell 5: a repair of another instance from a stripped-signer root refuses");

  const notePath = join(authDir(root), `${spaceSegment(space)}.claims-unconfirmed.json`);
  writeFileSync(notePath, JSON.stringify({ v: 1, serverId: "NRUN", servers: t.servers, pushKey: newIdentity().id, at: new Date().toISOString() }));
  await assert.rejects(brokerRevocationForManager(t, store), /never answered/, "cell 5: an unanswered publication refuses on a stripped signer");
  rmSync(notePath);

  const foreign = await createBrokerAuth("mgrstripped-foreign");
  await store.put(systemSigningSeedKey(space), JSON.stringify({ v: 1, kind: "system-signing-seed", sysPub: full.sys.pub, signingSeed: foreign.sys.signingSeed }));
  await assert.rejects(brokerRevocationForManager(t, store), /does not derive|cannot check/, "cell 5: a seed record that does not derive its account refuses on a stripped signer");
  console.log("manager stripped signer: own restart without a step, mints without a cutoff, and every bounded refusal passed");
  emitSentinel({ passed: counted.cells(), failed: 0 });
} finally {
  rmSync(root, { recursive: true, force: true });
}
