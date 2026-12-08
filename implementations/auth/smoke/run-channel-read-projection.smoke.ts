/** Run: pnpm exec tsx implementations/auth/smoke/run-channel-read-projection.smoke.ts */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  actorLedgerSource, chatSubject, importNativeSubjectPermissions, issuedPermitsPattern, legacyPluginChannelFilters,
  mintAcceptedToken, mintGeneration, mintLifecycleUid, permissionsFor, type IssuedCaller, type IssuedEvidence,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { grantActor } from "../src/ledger.js";
import { snapshotRunChannelRead } from "../src/run-channel-admission.js";

const dir = mkdtempSync(join(tmpdir(), "run-channel-read-projection-"));
try {
  const space = "projection", owner = `u_${"a".repeat(26)}`, actor = "runner", uid = mintLifecycleUid();
  const caller: IssuedCaller = { owner, actor, uid, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) };
  const grant = (allowSubscribe: string[]) => grantActor(dir, { owner, actor, lifecycleUid: uid, scope: ["run"], allowSubscribe, allowPublish: [] });
  grant([">"]);
  // The same builder the callout uses. Routed permissions express native denies even though
  // enabled routing is currently refused by the space-state reader.
  const permissions = importNativeSubjectPermissions(permissionsFor("manager-caller", space, { owner, actor, connId: actor, lifecycleUid: uid }, {
    capabilities: ["run"], managerInstanceId: mintLifecycleUid(), issued: { generation: caller.generation, acceptedToken: mintAcceptedToken() },
    ledgerKind: "interactive", pluginChannelsEnabled: true,
  }));
  const evidence: IssuedEvidence = { version: 1, ref: { space, ...caller }, sources: [actorLedgerSource(space, owner, actor, uid)], permissions };
  const resolveRouting = async () => ({ enabled: true });
  const projected = await snapshotRunChannelRead(dir, space, evidence, caller, resolveRouting);
  assert.ok(projected);
  assert.deepEqual(projected.ceiling.subscribe.deny, legacyPluginChannelFilters(space));
  assert.deepEqual(projected.ceiling.publish, permissions.publish);
  assert.equal(issuedPermitsPattern(projected.ceiling.subscribe, chatSubject(space, "*", "*", "team.build")), true);
  assert.equal(issuedPermitsPattern(projected.ceiling.subscribe, chatSubject(space, "*", "*", "ext.demo.build")), false);
  assert.deepEqual(projected.ceiling.subscribe.allow, {
    mode: "patterns", patterns: [
      ...(permissions.subscribe.allow.mode === "patterns" ? permissions.subscribe.allow.patterns : []),
      chatSubject(space, "*", "*", ">"),
    ],
  });
  await projected.assertCurrent();
  grant(["team.>"]);
  await assert.rejects(projected.assertCurrent(), { code: "permission-denied" });
  emitSentinel({ passed: 1, failed: 0 });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
