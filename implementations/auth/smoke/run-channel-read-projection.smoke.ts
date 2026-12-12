/** Run: pnpm exec tsx implementations/auth/smoke/run-channel-read-projection.smoke.ts */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  actorLedgerSource, channelCeiling, chatSubject, importNativeSubjectPermissions, issuedPermitsPattern, legacyPluginChannelFilters,
  mintAcceptedToken, mintGeneration, mintLifecycleUid, permissionsFor, type IssuedCaller, type IssuedEvidence,
  type IssuedSubjectPermission,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { grantActor, ledgerAclResolver } from "../src/ledger.js";
import { calloutPermissions } from "../src/permissions.js";
import { snapshotRunChannelRead } from "../src/run-channel-admission.js";

/** Independently measure the rows a channel list adds at a fixed caller and chosen nonce. */
function nativeChannelDelta(space: string, caller: IssuedCaller, connId: string, read: string[], post: string[], routed: boolean) {
  const principal = { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid, connId };
  const empty = importNativeSubjectPermissions(permissionsFor("agent", space, principal, { pluginChannelsEnabled: routed }));
  const named = importNativeSubjectPermissions(permissionsFor("agent", space, principal, { allowSubscribe: read, allowPublish: post, pluginChannelsEnabled: routed }));
  const diff = (configured: IssuedSubjectPermission, base: IssuedSubjectPermission): IssuedSubjectPermission => {
    assert.equal(configured.allow.mode, "patterns");
    assert.equal(base.allow.mode, "patterns");
    if (configured.allow.mode !== "patterns" || base.allow.mode !== "patterns") throw new Error("agent mint must use pattern allows");
    const baseline = new Set(base.allow.patterns);
    const patterns = configured.allow.patterns.filter(subject => !baseline.has(subject));
    return { allow: patterns.length ? { mode: "patterns", patterns } : { mode: "none" }, deny: routed ? configured.deny : [] };
  };
  return { publish: diff(named.publish, empty.publish), subscribe: diff(named.subscribe, empty.subscribe) };
}

const dir = mkdtempSync(join(tmpdir(), "run-channel-read-projection-"));
try {
  const space = "projection", owner = `u_${"a".repeat(26)}`, actor = "runner", uid = mintLifecycleUid();
  const caller: IssuedCaller = { owner, actor, uid, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) };
  const grant = (allowSubscribe: string[]) => grantActor(dir, { owner, actor, lifecycleUid: uid, scope: ["run"], allowSubscribe, allowPublish: [] });
  grant([">"]);
  // The same builder the callout uses. Routed permissions express native denies even though
  // enabled routing is currently refused by the space-state reader.
  const projectCallout = calloutPermissions(ledgerAclResolver(dir), async () => {}, undefined,
    async ({ mint }) => mint({ generation: caller.generation, acceptedToken: mintAcceptedToken(), listing: true }),
    undefined, undefined, async () => ({ enabled: true }));
  const permissions = importNativeSubjectPermissions(await projectCallout({
    owner, space, scope: [], ver: 1, exp: Math.floor(Date.now() / 1000) + 600,
    act: { owner, actor, lifecycleUid: uid, scope: ["run"], view: "manager-caller", managerInstanceId: mintLifecycleUid() },
  }, uid, uid));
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

  const longCaller = { ...caller, actor: "cli_run_01234567" };
  const read = ["team.>"], post = ["team.build"];
  for (const routed of [false, true]) {
    const main = nativeChannelDelta(space, longCaller, longCaller.actor, read, post, routed);
    const uid = nativeChannelDelta(space, longCaller, longCaller.uid, read, post, routed);
    assert.deepEqual(uid, main, "the channel delta must be identical under two valid nonces");
    assert.deepEqual(channelCeiling(space, longCaller, read, post, routed), main, "a CLI-shaped actor keeps main's ceiling");
  }
  emitSentinel({ passed: 2, failed: 0 });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
