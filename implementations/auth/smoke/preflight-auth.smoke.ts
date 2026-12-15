/** Fixture-only smoke for auth-host owner manager index and read-only delegation preflight (no broker). */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintLifecycleUid, permissionsFor } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import * as auth from "../src/index.js";
import { assertWithinSpawnerGrant, measureSpawnerOverreach } from "../src/ledger.js";
import * as authPreflight from "../src/preflight.js";

const suite = createSuite();
const space = "pfauth";
const secret = randomBytes(32);
const ownerA = auth.deriveOwnerToken(secret, "owner-a");
const ownerB = auth.deriveOwnerToken(secret, "owner-b");
const managerA = mintLifecycleUid();
const managerB = mintLifecycleUid();
const missingManager = mintLifecycleUid();
const dir = mkdtempSync(join(tmpdir(), "cotal-pf-auth-"));

try {
  const agentPerms = permissionsFor("agent", space, {
    owner: ownerA,
    actor: "helper1",
    connId: "conn12345678",
    lifecycleUid: mintLifecycleUid(),
  }, {
    allowSubscribe: ["review.>"],
    allowPublish: ["review.>"],
    capabilities: ["run", "spawn"],
  }) as { pub?: { allow?: string[] }; sub?: { allow?: string[] } };
  const remoteMgrPerms = permissionsFor("remote-manager", space, {
    owner: ownerA,
    actor: `manager_${managerA}`,
    connId: "conn87654321",
    lifecycleUid: mintLifecycleUid(),
  }, {
    remoteManager: { instanceId: managerA, owner: ownerA, actor: `manager_${managerA}` },
  }) as { pub?: { allow?: string[] }; sub?: { allow?: string[] } };
  const allRows = [
    ...(agentPerms.pub?.allow ?? []),
    ...(agentPerms.sub?.allow ?? []),
    ...(remoteMgrPerms.pub?.allow ?? []),
    ...(remoteMgrPerms.sub?.allow ?? []),
  ];
  suite.check(
    "agent and remote-manager credentials carry no mgrbyowner read row",
    allRows.every((row) => !row.includes("mgrbyowner.")),
    allRows.filter((row) => row.includes("mgrbyowner.")),
  );

  auth.grantActor(dir, {
    owner: ownerA,
    actor: "cli",
    scope: ["run", "spawn"],
    allowSubscribe: ["review.>"],
    allowPublish: ["review.>"],
  });
  const tokenHashA = auth.newActorToken().tokenHash;
  const uidA = mintLifecycleUid();
  auth.grantManagedActor(dir, {
    owner: ownerA,
    actor: "agent_a",
    parent: `${ownerA}.cli`,
    scope: ["run", "spawn"],
    allowSubscribe: ["review.>"],
    allowPublish: ["review.>"],
    lifecycleUid: uidA,
    tokenHash: tokenHashA,
    custody: { kind: "remote-manager", instanceId: managerA },
  });
  const tokenHashNoSpawn = auth.newActorToken().tokenHash;
  const uidNoSpawn = mintLifecycleUid();
  auth.grantManagedActor(dir, {
    owner: ownerA,
    actor: "agent_ro",
    parent: `${ownerA}.cli`,
    scope: [],
    allowSubscribe: ["review.>"],
    allowPublish: [],
    lifecycleUid: uidNoSpawn,
    tokenHash: tokenHashNoSpawn,
    custody: { kind: "remote-manager", instanceId: managerA },
  });

  const surface = authPreflight as Record<string, unknown>;
  const ownerIndexKey = surface.managerOwnerIndexKey as ((owner: string, instanceId: string) => string) | undefined;
  let indexKeyOk = false;
  if (typeof ownerIndexKey === "function") {
    const k = ownerIndexKey(ownerA, managerA);
    indexKeyOk = k === `mgrbyowner.${ownerA}.${managerA}` && allRows.every((row) => !row.includes(k));
  }
  suite.check(
    "managerOwnerIndexKey builds auth-host-only mgrbyowner key outside non-auth credentials",
    indexKeyOk,
    typeof ownerIndexKey === "function" ? "unexpected key" : "managerOwnerIndexKey not exported",
  );

  type PreflightSpawnAuth = (opts: {
    space: string;
    dir: string;
    caller: { owner: string; actor: string; generation: string };
    targetSpace?: string;
    managerInstanceId: string;
    child: { role?: string; capabilities?: string[]; allowSubscribe?: string[]; allowPublish?: string[] };
    ownerManagers: (owner: string) => Promise<ReadonlyArray<{ instanceId: string; state: "candidate" | "not-live" }>>;
    cache?: unknown;
    limiter?: unknown;
    now?: () => number;
  }) => Promise<{
    verdict: "yes" | "no" | "unknown";
    permission: "allowed" | "denied" | "unknown";
    availability: "accepting" | "not-accepting" | "stale" | "unknown";
    compatibility: "compatible" | "incompatible" | "unknown";
    generation: { caller: string; source: string; policyRev?: number };
    missingGrants?: { roles?: string[]; capabilities?: string[]; read?: string[]; post?: string[] };
    reason: string;
    nextStep: string;
  }>;

  const preflightSpawnAuth = surface.preflightSpawnAuth as PreflightSpawnAuth | undefined;
  const createAuthCache = surface.createAuthPreflightCache as (() => unknown) | undefined;
  const createAuthLimiter = surface.createAuthPreflightRateLimiter as ((opts: { maxPerWindow: number; windowMs: number }) => unknown) | undefined;

  const ownerManagers = async (owner: string) => {
    if (owner === ownerA) return [{ instanceId: managerA, state: "candidate" as const }];
    if (owner === ownerB) return [{ instanceId: managerB, state: "candidate" as const }];
    return [];
  };

  let roleDeficitOk = false;
  if (typeof preflightSpawnAuth === "function") {
    const res = await preflightSpawnAuth({
      space,
      dir,
      caller: { owner: ownerA, actor: "agent_a", generation: "g1" },
      managerInstanceId: managerA,
      child: { role: "reader", allowSubscribe: ["review.>"], allowPublish: [] },
      ownerManagers,
      now: () => 1797200000000,
    });
    const combined = `${res.reason} ${res.nextStep}`;
    roleDeficitOk = res.permission === "denied"
      && res.missingGrants?.roles?.includes("role:reader") === true
      && !combined.includes(ownerA) && !combined.includes("cli") && !combined.includes("agent_a");
  }
  suite.check(
    "role delegation deficit names role:reader and never names a person or owner",
    roleDeficitOk,
    typeof preflightSpawnAuth === "function" ? "deficit check failed" : "preflightSpawnAuth not exported",
  );

  let opacityOk = false;
  if (typeof preflightSpawnAuth === "function") {
    const common = { space, dir, caller: { owner: ownerA, actor: "agent_a", generation: "g1" }, child: { allowSubscribe: ["review.>"] }, ownerManagers, now: () => 1797200000000 };
    const foreign = await preflightSpawnAuth({ ...common, managerInstanceId: managerB });
    const otherSpace = await preflightSpawnAuth({ ...common, targetSpace: "other_space", managerInstanceId: managerA });
    const absent = await preflightSpawnAuth({ ...common, managerInstanceId: missingManager });
    const norm = (r: { verdict: string; permission: string; availability: string; compatibility: string; reason: string; nextStep: string }) =>
      JSON.stringify({ verdict: r.verdict, permission: r.permission, availability: r.availability, compatibility: r.compatibility, reason: r.reason, nextStep: r.nextStep });
    opacityOk = foreign.permission === "denied" && foreign.reason === "target not visible"
      && norm(foreign) === norm(otherSpace) && norm(foreign) === norm(absent);
  }
  suite.check(
    "foreign, other-space and nonexistent Managers answer identically as not-visible",
    opacityOk,
    typeof preflightSpawnAuth === "function" ? "opacity mismatch" : "preflightSpawnAuth not exported",
  );

  let cacheIsolationOk = false;
  if (typeof preflightSpawnAuth === "function" && typeof createAuthCache === "function") {
    const cache = createAuthCache();
    const common = { space, dir, managerInstanceId: managerA, child: { allowSubscribe: ["review.>"] }, ownerManagers, cache, now: () => 1797200000000 };
    const a1 = await preflightSpawnAuth({ ...common, caller: { owner: ownerA, actor: "agent_a", generation: "ga1" } });
    const b1 = await preflightSpawnAuth({ ...common, caller: { owner: ownerA, actor: "agent_ro", generation: "gb1" } });
    const a2 = await preflightSpawnAuth({ ...common, caller: { owner: ownerA, actor: "agent_a", generation: "ga1" } });
    cacheIsolationOk = a1.permission === "allowed" && b1.permission === "denied" && a2.permission === "allowed";
  }
  suite.check(
    "no auth preflight cache entry is shared across callers with different grants",
    cacheIsolationOk,
    typeof createAuthCache === "function" ? "cross-caller cache bleed" : "createAuthPreflightCache not exported",
  );

  let throttleOk = false;
  if (typeof preflightSpawnAuth === "function" && typeof createAuthLimiter === "function") {
    const limiter = createAuthLimiter({ maxPerWindow: 1, windowMs: 60_000 });
    const common = { space, dir, caller: { owner: ownerA, actor: "agent_a", generation: "g1" }, child: { allowSubscribe: ["review.>"] }, ownerManagers, limiter, now: () => 1797200000000 };
    await preflightSpawnAuth({ ...common, managerInstanceId: managerA });
    const tVis = await preflightSpawnAuth({ ...common, managerInstanceId: managerA });
    const tFor = await preflightSpawnAuth({ ...common, managerInstanceId: managerB });
    const tOther = await preflightSpawnAuth({ ...common, targetSpace: "other_space", managerInstanceId: managerA });
    const tGhost = await preflightSpawnAuth({ ...common, managerInstanceId: missingManager });
    const norm = (r: { verdict: string; permission: string; availability: string; compatibility: string; reason: string; nextStep: string }) => JSON.stringify({
      verdict: r.verdict, permission: r.permission, availability: r.availability, compatibility: r.compatibility, reason: r.reason, nextStep: r.nextStep,
    });
    throttleOk = tVis.verdict === "unknown"
      && norm(tVis) === norm(tFor) && norm(tVis) === norm(tOther) && norm(tVis) === norm(tGhost);
  }
  suite.check(
    "auth preflight throttled reply is identical whatever the target",
    throttleOk,
    typeof createAuthLimiter === "function" ? "throttled replies differed" : "createAuthPreflightRateLimiter not exported",
  );

  let revokeOk = false;
  if (typeof preflightSpawnAuth === "function") {
    const cache = typeof createAuthCache === "function" ? createAuthCache() : undefined;
    const before = await preflightSpawnAuth({
      space, dir, caller: { owner: ownerA, actor: "agent_a", generation: "g1" },
      managerInstanceId: managerA, child: { allowSubscribe: ["review.>"] }, ownerManagers, cache, now: () => 1797200000000,
    });
    auth.revokeManagedActor(dir, ownerA, "agent_a");
    let staleAllowed = 0;
    for (let i = 0; i < 5; i++) {
      const after = await preflightSpawnAuth({
        space, dir, caller: { owner: ownerA, actor: "agent_a", generation: "g1" },
        managerInstanceId: managerA, child: { allowSubscribe: ["review.>"] }, ownerManagers, cache, now: () => 1797200000001 + i,
      });
      if (after.permission === "allowed" || after.verdict === "yes") staleAllowed++;
    }
    revokeOk = before.permission === "allowed" && staleAllowed === 0;
  }
  suite.check(
    "live revocation yields zero stale allowed answers",
    revokeOk,
    typeof preflightSpawnAuth === "function" ? "stale allowed after revoke" : "preflightSpawnAuth not exported",
  );

  // Cell 8 (Reviewer b, predicted RED at 22980c7fbc): hop-2 overreach must not disclose ancestor channels in reason or missingGrants.
  let hop2PrivacyOk = false;
  let hop2Diag: unknown = "preflightSpawnAuth not exported";
  if (typeof preflightSpawnAuth === "function") {
    const hop2Dir = mkdtempSync(join(tmpdir(), "cotal-pf-hop2-"));
    try {
      auth.grantActor(hop2Dir, {
        owner: ownerA,
        actor: "root_narrow",
        scope: ["run", "spawn"],
        allowSubscribe: ["review.>"],
        allowPublish: ["review.>"],
      });
      auth.grantActor(hop2Dir, {
        owner: ownerA,
        actor: "mid_wide",
        parent: `${ownerA}.root_narrow`,
        scope: ["run", "spawn"],
        allowSubscribe: ["review.>", "secret.ancestor.>"],
        allowPublish: ["review.>", "secret.ancestor.>"],
      });
      const res = await preflightSpawnAuth({
        space,
        dir: hop2Dir,
        caller: { owner: ownerA, actor: "mid_wide", generation: "g_hop2" },
        managerInstanceId: managerA,
        child: { allowSubscribe: ["review.>"], allowPublish: ["review.>"] },
        ownerManagers,
        now: () => 1797200000000,
      });
      const raw = JSON.stringify(res);
      hop2PrivacyOk = res.verdict === "no"
        && res.permission === "denied"
        && res.reason === "delegation exceeds active grant"
        && res.missingGrants === undefined
        && !raw.includes("secret.ancestor");
      hop2Diag = res;
    } finally {
      rmSync(hop2Dir, { recursive: true, force: true });
    }
  }
  suite.check(
    "hop-2 overreach returns generic delegation refusal with empty per-field lists and never discloses ancestor channels",
    hop2PrivacyOk,
    hop2Diag,
  );

  // Cell 9 (Reviewer a, predicted GREEN at 22980c7fbc): parity matrix between measureSpawnerOverreach and assertWithinSpawnerGrant across 7 ledger shapes.
  // Fails if measureSpawnerOverreach ok/kind ever disagrees with assertWithinSpawnerGrant throw/pass on any of the 7 ledger shapes.
  const matrixDir = mkdtempSync(join(tmpdir(), "cotal-pf-matrix-"));
  let parityOk = true;
  const parityFailures: unknown[] = [];
  try {
    auth.grantActor(matrixDir, { owner: ownerA, actor: "cyc_a", parent: `${ownerA}.cyc_b`, scope: ["spawn"], allowSubscribe: ["review.>"], allowPublish: ["review.>"] });
    auth.grantActor(matrixDir, { owner: ownerA, actor: "cyc_b", parent: `${ownerA}.cyc_a`, scope: ["spawn"], allowSubscribe: ["review.>"], allowPublish: ["review.>"] });
    auth.grantActor(matrixDir, { owner: ownerA, actor: "non_admin", scope: ["spawn"], allowSubscribe: ["review.>"], allowPublish: ["review.>"] });
    auth.grantActor(matrixDir, { owner: ownerA, actor: "admin_root", scope: ["admin", "spawn"], allowSubscribe: ["review.>"], allowPublish: ["review.>"] });
    auth.grantActor(matrixDir, { owner: ownerA, actor: "hop_root", scope: ["spawn"], allowSubscribe: ["review.>"], allowPublish: ["review.>"] });
    auth.grantActor(matrixDir, { owner: ownerA, actor: "hop_mid", parent: `${ownerA}.hop_root`, scope: ["spawn"], allowSubscribe: ["review.>", "secret.ancestor.>"], allowPublish: ["review.>"] });

    const matrixCases: Array<{
      name: string;
      row: { owner: string; actor: string; parent: string; scope: string[]; allowSubscribe: string[]; allowPublish: string[]; role?: string };
      pluginChannelsEnabled: boolean;
      expectedOk: boolean;
      expectedKind?: "cycle" | "no-grant" | "cross-owner" | "overreach";
    }> = [
      { name: "cycle", row: { owner: ownerA, actor: "leaf_cyc", parent: `${ownerA}.cyc_a`, scope: [], allowSubscribe: ["review.>"], allowPublish: [] }, pluginChannelsEnabled: false, expectedOk: false, expectedKind: "cycle" },
      { name: "missing-parent", row: { owner: ownerA, actor: "leaf_miss", parent: `${ownerA}.ghost`, scope: [], allowSubscribe: ["review.>"], allowPublish: [] }, pluginChannelsEnabled: false, expectedOk: false, expectedKind: "no-grant" },
      { name: "cross-owner", row: { owner: ownerB, actor: "leaf_x", parent: `${ownerA}.non_admin`, scope: [], allowSubscribe: ["review.>"], allowPublish: [] }, pluginChannelsEnabled: false, expectedOk: false, expectedKind: "cross-owner" },
      { name: "admin-root", row: { owner: ownerA, actor: "leaf_adm", parent: `${ownerA}.admin_root`, scope: ["spawn"], allowSubscribe: ["other.>"], allowPublish: ["other.>"] }, pluginChannelsEnabled: false, expectedOk: true },
      { name: "plugin-channels-on", row: { owner: ownerA, actor: "leaf_plug", parent: `${ownerA}.admin_root`, scope: [], allowSubscribe: ["ext.demo.events"], allowPublish: [] }, pluginChannelsEnabled: true, expectedOk: false, expectedKind: "overreach" },
      { name: "overreach-hop-1", row: { owner: ownerA, actor: "leaf_h1", parent: `${ownerA}.hop_root`, scope: [], allowSubscribe: ["extra.>"], allowPublish: [] }, pluginChannelsEnabled: false, expectedOk: false, expectedKind: "overreach" },
      { name: "overreach-hop-2", row: { owner: ownerA, actor: "leaf_h2", parent: `${ownerA}.hop_mid`, scope: [], allowSubscribe: ["review.>"], allowPublish: [] }, pluginChannelsEnabled: false, expectedOk: false, expectedKind: "overreach" },
    ];
    for (const tc of matrixCases) {
      const measured = measureSpawnerOverreach(matrixDir, tc.row, tc.pluginChannelsEnabled);
      let threw = false;
      try {
        assertWithinSpawnerGrant(matrixDir, tc.row, "spawn", tc.pluginChannelsEnabled);
      } catch {
        threw = true;
      }
      const kindMatch = tc.expectedOk ? measured.ok : (!measured.ok && measured.kind === tc.expectedKind);
      if (measured.ok !== !threw || !kindMatch) {
        parityOk = false;
        parityFailures.push({ case: tc.name, measuredOk: measured.ok, measuredKind: measured.ok ? undefined : measured.kind, threw });
      }
    }
  } finally {
    rmSync(matrixDir, { recursive: true, force: true });
  }
  suite.check(
    "measureSpawnerOverreach agrees with assertWithinSpawnerGrant across all 7 ledger shapes",
    parityOk,
    parityFailures,
  );

  // Cell 10 (Reviewer TTL symmetry, predicted RED at 22980c7fbc): auth preflight cache expires entries after 5s default TTL.
  let authTtlOk = false;
  let authTtlDiag: unknown = "createAuthPreflightCache not exported";
  if (typeof createAuthCache === "function") {
    const ttlCache = createAuthCache() as {
      get: (k: string, nowMs?: number) => unknown;
      set: (k: string, v: unknown, nowMs?: number) => void;
    };
    const t0 = 1_797_200_000_000;
    ttlCache.set("k1", { observedAt: t0 }, t0);
    const beforeExp = ttlCache.get("k1", t0 + 1_000);
    const afterExp = ttlCache.get("k1", t0 + 5_001);
    authTtlOk = beforeExp !== undefined && afterExp === undefined;
    authTtlDiag = { beforeExp: beforeExp !== undefined, afterExp };
  }
  suite.check(
    "auth preflight cache expires entries after 5s default TTL",
    authTtlOk,
    authTtlDiag,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`PASS preflight-auth: cells=${suite.passed() + suite.failed()} passed=${suite.passed()} failed=${suite.failed()}`);
suite.finish();
