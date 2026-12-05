import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EpCapability, ServicePrincipal } from "@cotal-ai/core";
import type { KV } from "@nats-io/kv";
import { grantActor, grantManagedActor, revokeActor, revokeManagedActor } from "../src/ledger.js";
import { parseNativeServiceCallerPolicy, servicePolicyKey } from "../src/service-caller-policy.js";
import type { ServiceCallerGrant, ServiceHostRequest, ServiceHostResult } from "../src/service-host-contract.js";
import { opKey, serviceHostOperationId } from "../src/service-host-kernel.js";
import type { checks } from "./_service-custody-fixture.js";

interface RefusalFixture {
  owner: string;
  space: string;
  stateDir: string;
  authKv: KV;
  host: (request: ServiceHostRequest) => Promise<ServiceHostResult>;
  selector: { endpoint: string; instanceId: string; approvalDigest: string };
  capabilityFor: (command: string) => EpCapability;
  check: ReturnType<typeof checks>["check"];
  reaches: (principal: ServicePrincipal, command: string) => Promise<boolean>;
  managedTokens: Map<string, string>;
}

const rid = () => randomBytes(16).toString("hex");
const enc = new TextEncoder(), dec = new TextDecoder();

function ancestryFixture(f: RefusalFixture) {
  const { owner, stateDir, authKv, host } = f;
  const granter = { kind: "owner" as const, owner };
  const request = { v: 1 as const, kind: "service-endpoint-host" as const, granter };
  const acl = { scope: [], allowSubscribe: [], allowPublish: [] };
  const root = (actor: string, rootOwner = owner) => ({ owner: rootOwner, actor,
    lifecycleUid: grantActor(stateDir, { ...acl, owner: rootOwner, actor }).lifecycleUid! });
  const managed = (actor: string, parent: ServicePrincipal) => {
    const lifecycleUid = rid(), secret = rid();
    grantManagedActor(stateDir, { ...acl, owner, actor, lifecycleUid, parent: `${parent.owner}.${parent.actor}`,
      tokenHash: createHash("sha256").update(secret).digest("hex"), custody: { kind: "foreground" } });
    f.managedTokens.set(actor, secret);
    return { owner, actor, lifecycleUid };
  };
  const policy = (p: ServicePrincipal) => authKv.get(servicePolicyKey(p.lifecycleUid));
  const grant = async (grantee: ServicePrincipal, commands: string[] = ["x"], requestId = rid()) => host({
    ...request, operation: "caller-grant", requestId, input: { grantee, service: f.selector,
      capabilities: commands.map(f.capabilityFor), expectedPolicyRevision: (await policy(grantee))?.revision ?? 0 },
  });
  const allow = async (p: ServicePrincipal, commands?: string[]) => {
    const result = await grant(p, commands);
    assert.equal(result.state, "granted", JSON.stringify(result));
    return result.grant;
  };
  const deny = async (label: string, p: ServicePrincipal, commands?: string[], reason = "permission-denied") => {
    const before = (await policy(p))?.revision;
    const result = await grant(p, commands);
    f.check(label, result.state === "denied" && result.reason === reason && (await policy(p))?.revision === before, result);
  };
  const revoke = async (grantee: ServicePrincipal, grant: ServiceCallerGrant) => {
    const result = await host({ ...request, requestId: rid(), operation: "caller-revoke",
      input: { grantee, grantId: grant.grantId, expectedPolicyRevision: (await policy(grantee))!.revision } });
    assert(result.state === "pending" && "denyNew" in result && result.denyNew === "landed");
    return result.operationId;
  };
  const chain = async (label: string) => {
    const cli = root(`${label}_root`), parent = managed(`${label}_parent`, cli), leaf = managed(`${label}_leaf`, parent);
    const rootGrant = await allow(cli), parentGrant = await allow(parent);
    return { cli, parent, leaf, rootGrant, parentGrant };
  };
  return { ...f, root, managed, policy, grant, allow, deny, revoke, chain };
}

type AncestryFixture = ReturnType<typeof ancestryFixture>;

async function inactiveParents(f: AncestryFixture) {
  for (const stale of [false, true]) {
    const { cli, parent, leaf, rootGrant, parentGrant } = await f.chain(stale ? "parallel" : "inactive");
    if (stale) await f.allow(parent);
    const operationId = await f.revoke(parent, parentGrant);
    if (stale) {
      await f.revoke(cli, rootGrant);
      await f.allow(cli);
      await f.allow(parent);
    }
    await f.deny(stale ? "revoking parent row with stale and healthy parallel rows stays denied" : "revoking parent grant cannot cover a leaf", leaf);
    // This host stops at deny-new. Fixture the terminal row shape without claiming a live cutoff proof.
    const entry = (await f.policy(parent))!, row = parseNativeServiceCallerPolicy(JSON.parse(dec.decode(entry.value)));
    const inactive = row.grants.find(g => g.grantId === parentGrant.grantId)!;
    assert.equal(inactive.status.state, "revoking");
    inactive.status = { state: "revoked", operationId, verifiedAt: Math.floor(Date.now() / 1000) };
    await f.authKv.update(servicePolicyKey(parent.lifecycleUid), enc.encode(JSON.stringify(row)), entry.revision);
    await f.deny(stale ? "revoked parent row with stale and healthy parallel rows stays denied" : "revoked parent grant cannot cover a leaf", leaf);
  }
}

async function lifecycleRestarts(f: AncestryFixture) {
  const managed = await f.chain("managed_restart");
  await f.allow(managed.leaf);
  const grandchild = f.managed("managed_restart_grandchild", managed.leaf);
  assert.equal(revokeManagedActor(f.stateDir, f.owner, managed.parent.actor), true);
  const newParent = f.managed(managed.parent.actor, managed.cli);
  await f.allow(newParent);
  await f.deny("old managed lifecycle cannot be granted after same-alias restart", managed.parent, undefined, "not-found");
  await f.deny("leaf grant naming the old managed lifecycle cannot cover a grandchild", grandchild);
  f.check("old managed ancestry cannot invoke through a fresh connection", !(await f.reaches(managed.leaf, "x")));

  const interactive = await f.chain("root_restart");
  assert.equal(revokeActor(f.stateDir, f.owner, interactive.cli.actor), true);
  const newRoot = f.root(interactive.cli.actor);
  await f.allow(newRoot);
  await f.allow(interactive.parent);
  await f.deny("old interactive lifecycle cannot be granted after same-alias restart", interactive.cli, undefined, "not-found");
  await f.deny("parent grant naming the old interactive lifecycle still blocks planning", interactive.leaf);
}

async function missingDependency(f: AncestryFixture) {
  for (const [label, replacement] of [["none", []], ["same command", ["x"]], ["different command", ["y"]]] as const) {
    const { cli, leaf, rootGrant } = await f.chain(`replace_${label.replaceAll(" ", "_")}`);
    await f.revoke(cli, rootGrant);
    if (replacement.length) await f.allow(cli, [...replacement]);
    await f.deny(`revoked named ancestor with ${label} replacement cannot cover a leaf`, leaf);
  }
}

async function revokeBeforeAppend(f: AncestryFixture) {
  const { cli, leaf, rootGrant } = await f.chain("append_race");
  const requestId = rid(), operationId = serviceHostOperationId(f.space, requestId), key = opKey(operationId);
  const prototype = Object.getPrototypeOf(f.authKv) as KV;
  const put = prototype.put;
  let revoked = false;
  // Let the real plan bind on the broker, then revoke before the grant can advance to G5.
  prototype.put = async function (this: KV, ...args: Parameters<typeof put>) {
    if (args[0] !== key) return put.apply(this, args);
    prototype.put = put;
    const revision = await put.apply(this, args);
    await f.revoke(cli, rootGrant);
    revoked = true;
    return revision;
  };
  try {
    const result = await f.grant(leaf, ["x"], requestId);
    f.check("revoking a named dependency after binding refuses append and leaves no leaf grant",
      revoked && result.operation === "caller-grant" && result.state === "refused" && result.reason === "revoked"
        && (await f.policy(leaf)) === null, result);
  } finally {
    prototype.put = put;
  }
}

async function invalidLinks(f: AncestryFixture) {
  const { cli, parent, leaf } = await f.chain("links");
  await f.allow(leaf);
  await f.deny("command within the service ceiling but outside the parent union is denied", leaf, ["w"]);
  await f.allow(cli, ["y"]);
  await f.allow(parent, ["y"]);
  await f.deny("a request spanning two valid ancestor witnesses is denied", leaf, ["x", "y"]);

  const foreign = f.root("foreign_root", `u_${"d".repeat(26)}`);
  await f.allow(foreign);
  // Write the malformed links directly: the normal ledger writer guards against them.
  const changeParent = (p: ServicePrincipal, link?: string) => {
    const path = join(f.stateDir, "managed-actors", `${p.owner}.${p.actor}.json`);
    const row = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...row, parent: link }));
  };
  changeParent(leaf, parent.actor);
  await f.deny("alias-only link is denied", leaf);
  changeParent(leaf, `${foreign.owner}.${foreign.actor}`);
  await f.deny("cross-owner link is denied despite foreign coverage", leaf);
  changeParent(leaf, `${parent.owner}.${parent.actor}`);
  changeParent(parent);
  await f.deny("non-interactive root with active policy is denied", leaf);
  changeParent(parent, `${leaf.owner}.${leaf.actor}`);
  await f.deny("cycle with active policy on both links is denied", leaf);
}

async function matchingWitnesses(f: AncestryFixture) {
  const root = f.root("union_root"), parent = f.managed("union_parent", root), leaf = f.managed("union_leaf", parent);
  await f.allow(root, ["x", "y"]);
  const x = await f.allow(parent, ["x"]), y = await f.allow(parent, ["y"]);
  const grant = await f.allow(leaf, ["x", "y"]);
  const parentIds = grant.parentRefs.find(ref => ref.principal.lifecycleUid === parent.lifecycleUid)?.grants.map(ref => ref.grantId);
  f.check("a single witness can cover a leaf with multiple parent grants",
    parentIds?.join() === [x.grantId, y.grantId].sort().join() && await f.reaches(leaf, "x") && await f.reaches(leaf, "y"));
}

async function depthBound(f: AncestryFixture) {
  let parent = f.root("depth_root");
  await f.allow(parent);
  for (let depth = 2; depth <= 32; depth++) {
    parent = f.managed(`depth_${depth}`, parent);
    await f.allow(parent);
  }
  const leaf = f.managed("depth_33", parent);
  await f.deny("33-row ancestry is denied after granting the 32-row chain", leaf);
}

export async function checkCallerAncestryRefusals(fixture: RefusalFixture): Promise<void> {
  const f = ancestryFixture(fixture);
  await inactiveParents(f);
  await lifecycleRestarts(f);
  await missingDependency(f);
  await revokeBeforeAppend(f);
  await invalidLinks(f);
  await matchingWitnesses(f);
  await depthBound(f);
}
