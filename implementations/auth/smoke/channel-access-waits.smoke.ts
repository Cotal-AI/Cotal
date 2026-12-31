import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mintLifecycleUid } from "@cotal-ai/core";
import { deriveOwnerForIdpSubject } from "../src/derive.js";
import { findManagedActor, grantManagedActor, newActorToken } from "../src/ledger.js";
import { makePublicPolicy } from "../src/service-exchange-routes.js";
import { makePublicHandler, type HandlerCtx } from "../src/service.js";

const dir = mkdtempSync(join(tmpdir(), "channel-access-waits-"));
const space = "access-waits";
const owner = deriveOwnerForIdpSubject(new Uint8Array(32).fill(1), "https://idp.example", "owner");
const reads = new Map<string, number>();
const ctx = {
  space, dir,
  issuer: { issuer: "https://issuer.example" },
  async readManagedChannelAccess({ actor, lifecycleUid }: { actor: string; lifecycleUid: string }) {
    reads.set(actor, (reads.get(actor) ?? 0) + 1);
    const row = findManagedActor(dir, owner, actor);
    if (!row || row.lifecycleUid !== lifecycleUid) return undefined;
    return { allowSubscribe: row.allowSubscribe, allowPublish: row.allowPublish, revision: row.restrictionRevision ?? 0, isolated: true };
  },
} as unknown as HandlerCtx;
const server = createServer(makePublicHandler(ctx, makePublicPolicy(false), {}));

try {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const peers = Array.from({ length: 80 }, (_, i) => {
    const actor = `waiter${i}`;
    const lifecycleUid = mintLifecycleUid();
    const { actorToken, tokenHash } = newActorToken();
    const row = { owner, actor, lifecycleUid, tokenHash, scope: [], allowSubscribe: [], allowPublish: [], custody: { kind: "foreground" as const } };
    grantManagedActor(dir, row);
    return { row, actorToken };
  });
  let answered = 0;
  const responses: Promise<Response>[] = [];
  for (const { row, actorToken } of peers) {
    const before = reads.size;
    const { actor, lifecycleUid, allowSubscribe, allowPublish } = row;
    const response = fetch(`${origin}/exchange/access`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ owner, actor, lifecycleUid, actorToken, allowSubscribe, allowPublish }), signal: AbortSignal.timeout(35_000) });
    const pending = response.then(result => { answered++; return result; });
    void pending.catch(() => {});
    responses.push(pending);
    // Let each request reach its first check, so this measures waiting capacity rather than arrival burst load.
    const end = performance.now() + 2_000;
    while (reads.size === before && performance.now() < end) await delay(5);
    assert.ok(reads.size > before, `waiter ${actor} did not reach its first check`);
  }
  await delay(10_250);
  assert.equal(answered, 0, "all 80 waits outlive the 64-place, ten-second arrival pool");
  assert.ok([...reads.values()].every(count => count === 1), "isolated waits did not run a full check on an unchanged row");
  console.log("PASS: 80 proven waiters outlive public arrival limits with no repeated full check on an unchanged isolated row");
  for (const { row } of peers) grantManagedActor(dir, { ...row, allowPublish: ["general"] });
  for (const response of await Promise.all(responses)) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { revision: 1 });
  }
  assert.ok([...reads.values()].every(count => count === 2), "each isolated wait performs one full recheck before release");
  console.log("PASS: all 80 waits return the new revision after rechecking the changed row");
} finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
}
