import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contractDigest, type EpCapability, type ServicePrincipal } from "@cotal-ai/core";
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
  const editPolicy = async (p: ServicePrincipal, edit: (grants: ServiceCallerGrant[]) => void) => {
    const entry = (await policy(p))!, row = parseNativeServiceCallerPolicy(JSON.parse(dec.decode(entry.value)));
    edit(row.grants);
    await authKv.update(servicePolicyKey(p.lifecycleUid), enc.encode(JSON.stringify(row)), entry.revision);
  };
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
  return { ...f, root, managed, policy, editPolicy, grant, allow, deny, revoke, chain };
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
    if (stale) {
      const current = await f.grant(leaf);
      f.check("revoking and stale parent rows do not block healthy coverage for a new leaf grant", current.state === "granted", current);
    } else await f.deny("revoking parent grant cannot cover a leaf", leaf);
    // This host stops at deny-new. Fixture the terminal row shape without claiming a live cutoff proof.
    await f.editPolicy(parent, grants => {
      const inactive = grants.find(g => g.grantId === parentGrant.grantId)!;
      assert.equal(inactive.status.state, "revoking");
      inactive.status = { state: "revoked", operationId, verifiedAt: Math.floor(Date.now() / 1000) };
    });
    if (stale) {
      const current = await f.grant(leaf);
      f.check("revoked and stale parent rows do not block healthy coverage for a new leaf grant", current.state === "granted", current);
    } else await f.deny("revoked parent grant cannot cover a leaf", leaf);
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
  await f.allow(interactive.leaf);
  assert(await f.reaches(interactive.leaf, "x"));
  assert.equal(revokeActor(f.stateDir, f.owner, interactive.cli.actor), true);
  const newRoot = f.root(interactive.cli.actor);
  await f.allow(newRoot);
  await f.allow(interactive.parent);
  await f.deny("old interactive lifecycle cannot be granted after same-alias restart", interactive.cli, undefined, "not-found");
  f.check("already-granted leaf cannot invoke after root restart", !(await f.reaches(interactive.leaf, "x")));
  const renewed = await f.grant(interactive.leaf);
  f.check("a new leaf grant can use the current interactive lifecycle", renewed.state === "granted", renewed);
}

async function missingDependency(f: AncestryFixture) {
  for (const [label, replacement] of [["none", []], ["same command", ["x"]], ["different command", ["y"]]] as const) {
    const { cli, leaf, rootGrant } = await f.chain(`replace_${label.replaceAll(" ", "_")}`);
    await f.revoke(cli, rootGrant);
    if (replacement.length) await f.allow(cli, [...replacement]);
    await f.deny(`revoked named ancestor with ${label} replacement cannot cover a leaf`, leaf);
  }
}

/** The parent's ledger row is gone and nothing took its name. A connection can no longer bring this case to the ancestry read, so a grant does. */
async function missingParentRow(f: AncestryFixture) {
  const { parent, leaf } = await f.chain("parent_row_gone");
  await f.allow(leaf);
  const grandchild = f.managed("parent_row_gone_grandchild", leaf);
  assert.equal(revokeManagedActor(f.stateDir, f.owner, parent.actor), true);
  await f.deny("a leaf grant whose parent has no ledger row cannot cover a grandchild", grandchild);
}

async function revokeBeforeAppend(f: AncestryFixture, level: "root" | "parent") {
  const { cli, parent, leaf, rootGrant, parentGrant } = await f.chain(`append_race_${level}`);
  const requestId = rid(), operationId = serviceHostOperationId(f.space, requestId), key = opKey(operationId);
  const prototype = Object.getPrototypeOf(f.authKv) as KV;
  const put = prototype.put;
  let revoked = false;
  // Let the real plan bind on the broker, then revoke before the grant can advance to G5.
  prototype.put = async function (this: KV, ...args: Parameters<typeof put>) {
    if (args[0] !== key) return put.apply(this, args);
    prototype.put = put;
    const revision = await put.apply(this, args);
    if (level === "root") await f.revoke(cli, rootGrant);
    else await f.revoke(parent, parentGrant);
    revoked = true;
    return revision;
  };
  try {
    const result = await f.grant(leaf, ["x"], requestId);
    f.check(`revoking the named ${level} grant after binding refuses append and leaves no leaf grant`,
      revoked && result.operation === "caller-grant" && result.state === "refused" && result.reason === "revoked"
        && (await f.policy(leaf)) === null, result);
  } finally {
    prototype.put = put;
  }
}

async function middleAncestor(f: AncestryFixture) {
  const { cli, parent: middle, leaf: parent } = await f.chain("middle");
  const leaf = f.managed("middle_deep_leaf", parent);
  await f.allow(parent);
  const siblingRootGrant = await f.allow(cli, ["y"]);
  await f.allow(middle, ["y"]);
  await f.revoke(cli, siblingRootGrant);
  const result = await f.grant(leaf);
  f.check("an unrelated stale middle grant does not block current coverage", result.state === "granted", result);
}

async function namedRevocations(f: AncestryFixture) {
  for (const level of ["root", "parent"] as const) {
    const { cli, parent, leaf, rootGrant, parentGrant } = await f.chain(`named_${level}`);
    await f.allow(leaf);
    const siblingRoot = await f.allow(cli, ["y"]);
    const siblingParent = await f.allow(parent, ["y"]);
    assert(await f.reaches(leaf, "x"));
    if (level === "root") await f.revoke(cli, siblingRoot);
    else await f.revoke(parent, siblingParent);
    f.check(`revoking an unnamed ${level} sibling grant leaves a fresh invocation working`, await f.reaches(leaf, "x"));
    if (level === "root") await f.revoke(cli, rootGrant);
    else await f.revoke(parent, parentGrant);
    f.check(`revoking the named ${level} grant cuts an existing sibling leaf on a fresh connection`, !(await f.reaches(leaf, "x")));
  }
}

async function competingWitnesses(f: AncestryFixture) {
  const { cli, parent, leaf, parentGrant } = await f.chain("competing");
  await f.allow(cli);
  const other = await f.allow(parent);
  const result = await f.grant(leaf);
  const selected = result.state === "granted" ? result.grant.parentRefs.find(ref => ref.principal.lifecycleUid === parent.lifecycleUid)?.grants : undefined;
  await f.revoke(parent, other);
  f.check("of two covering groups, the earlier is selected and revoking the other leaves a fresh invocation working",
    selected?.length === 1 && selected[0]?.grantId === parentGrant.grantId && await f.reaches(leaf, "x"), result);
}

async function unrelatedGrants(f: AncestryFixture) {
  const { parent, leaf, parentGrant } = await f.chain("unrelated");
  // Fixture active policy for other selectors with invalid ancestor refs and the requested command.
  const approvalDigest = contractDigest({ fixture: "other-approval" }), instanceId = rid();
  const { source } = parentGrant;
  assert(source.kind === "service-owner");
  await f.editPolicy(parent, grants => {
    grants.push({ ...parentGrant, grantId: rid(), parentRefs: [], serviceApprovalDigest: approvalDigest,
      source: { ...source, approvalDigest } });
    grants.push({ ...parentGrant, grantId: rid(), parentRefs: [], instanceId,
      capabilities: parentGrant.capabilities.map(capability => ({ ...capability, instanceId })) });
  });
  await f.allow(leaf);
  f.check("stale parent grants for another approval or instance do not block fresh invocation", await f.reaches(leaf, "x"));
  await f.revoke(parent, parentGrant);
  await f.deny("parent grants for another approval or instance do not cover the requested service", leaf);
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
  await missingParentRow(f);
  await revokeBeforeAppend(f, "root");
  await revokeBeforeAppend(f, "parent");
  await middleAncestor(f);
  await namedRevocations(f);
  await competingWitnesses(f);
  await unrelatedGrants(f);
  await invalidLinks(f);
  await matchingWitnesses(f);
  await depthBound(f);
}
