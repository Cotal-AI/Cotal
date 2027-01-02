import nodeAssert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  epRequestSubject, mintAcceptedToken, mintGeneration, mintLifecycleUid, parseEpSubject, subjectMatches,
  type EpCaller, type EpRoute, type EpTarget, type IssuedCaller,
} from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { decideCurrentCapabilityGrant } from "../src/current-capability-grant.js";
import { actorLedgerDir, grantActor, grantManagedActor, ledgerRowFilename, revokeActor, revokeManagedActorIf, type ActorKind } from "../src/ledger.js";
import { calloutPermissions } from "../src/permissions.js";
import type { UserTokenView, ValidatedUserToken } from "../src/token.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const dir = mkdtempSync(join(tmpdir(), "cotal-current-grant-"));
const space = "demo", owner = `u_${"a".repeat(26)}`;
const instanceId = mintLifecycleUid(), personUid = mintLifecycleUid(), agentUid = mintLifecycleUid();
const person = { owner, actor: "person", uid: personUid }, agent = { owner, actor: "agent", uid: agentUid };
const issued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 60), acceptedToken: mintAcceptedToken() };
const issuedAgent: IssuedCaller = { ...agent, generation: issued.generation };
const custody = { kind: "foreground" } as const;
const savePerson = (scope: string[]) => grantActor(dir, {
  owner, actor: person.actor, lifecycleUid: personUid, scope, allowPublish: [], allowSubscribe: [],
});
const request = (caller: EpCaller, command: string, target?: EpTarget, route: EpRoute = { mode: "inst", instanceId }) => epRequestSubject(space, {
  caller, route, endpoint: "manager", command, target, nonce: mintLifecycleUid(),
});
const ask = async (caller: EpCaller, command: string, target?: EpTarget, route?: EpRoute) => (await decideCurrentCapabilityGrant(dir, {
  space, instanceId, subject: request(caller, command, target, route), policy: "current-grant", deployerAvailable: true,
})).decision;
const one = { mode: "one" } as const;
const requireIssued = ["run-start", "run-start-keyed", "run-cancel", "run-submission-status", "run-resume"];

async function compareMint(caller: EpCaller, kind: ActorKind, scope: string[]) {
  const project = calloutPermissions(() => ({ lifecycleUid: caller.uid, scope, kind, parentHasRun: true }),
    async () => {}, undefined, ({ mint }) => Promise.resolve(mint(issued)), undefined, undefined,
    async () => ({ version: 1, epoch: 0, enabled: true }));
  const views: Array<UserTokenView | undefined> = kind === "interactive" ? [undefined, "manager-caller", "deployer"] : [undefined, "manager-caller"];
  const nonce = mintLifecycleUid();
  let compared = 0;
  for (const view of views) {
    const token: ValidatedUserToken = {
      space, owner: caller.owner, ver: 1, scope, exp: Math.floor(Date.now() / 1000) + 60,
      act: { owner: caller.owner, actor: caller.actor, scope, lifecycleUid: caller.uid,
        ...(view ? { view } : {}), ...(view === "manager-caller" ? { managerInstanceId: instanceId } : {}) },
    };
    const projected = await project(token, nonce, nonce) as { pub: { allow: string[]; deny?: string[] } };
    for (const pattern of projected.pub.allow) {
      const parts = pattern.split(".");
      if (parts.at(-1) !== "*") continue;
      const subject = parts.map((part, i) => part !== "*" ? part : i === parts.length - 1 ? nonce : owner).join(".");
      const parsed = parseEpSubject(subject);
      if (parsed?.plane !== "request" || parsed.endpoint !== "manager" || (parsed.rail === undefined && requireIssued.includes(parsed.command))) continue;
      assert.ok(!projected.pub.deny?.some(rule => subjectMatches(rule, subject)), `${view}: mint denies ${subject}`);
      const decision = await decideCurrentCapabilityGrant(dir, { space, instanceId, subject, policy: "current-grant", deployerAvailable: true,
        ...(parsed.rail ? { issued } : {}) });
      assert.equal(decision.decision, "allowed", `${kind}/${view ?? "agent"}: ${subject}`);
      compared++;
    }
  }
  assert.ok(compared >= views.length * 5, `${kind}: reached ${compared} Manager request rows`);
}

/** The rows that let one sign-in change agent apps, or sign them in and out. */
async function appChangeRows(scope: string[], kind: ActorKind = "interactive", view: UserTokenView | "agent" = "manager-caller"): Promise<string[]> {
  const project = calloutPermissions(() => ({ lifecycleUid: person.uid, scope, kind, parentHasRun: true }),
    async () => {}, undefined, ({ mint }) => Promise.resolve(mint(issued)), undefined, undefined,
    async () => ({ version: 1, epoch: 0, enabled: true }));
  const nonce = mintLifecycleUid();
  const projected = await project({
    space, owner, ver: 1, scope, exp: Math.floor(Date.now() / 1000) + 60,
    act: { owner, actor: person.actor, scope, lifecycleUid: person.uid, ...(view === "agent" ? {} : { view }), ...(view === "manager-caller" ? { managerInstanceId: instanceId } : {}) },
  }, nonce, nonce) as { pub: { allow: string[] } };
  return projected.pub.allow.filter(rule => rule.includes(".agent-app-manage.") || rule.includes(".agent-app-account."));
}

try {
  for (const [scope, command] of [["agent-apps-manage", "agent-app-manage"], ["agent-apps-account", "agent-app-account"]] as const) {
    const [row, ...more] = await appChangeRows([scope]);
    assert.ok(row?.includes(`.manager.${instanceId}.${command}.`) && more.length === 0, `a person with ${scope} reaches ${command} of one Manager and nothing beside it`);
    assert.deepEqual(await appChangeRows([scope, "spawn"], "managed-agent"), [], "no agent holds it");
    for (const view of ["agent", "deployer"] as const) assert.deepEqual(await appChangeRows([scope, "spawn"], "interactive", view), [], `not in the ${view} sign-in`);
  }
  assert.deepEqual(await appChangeRows(["spawn", "run", "admin", "agent-apps", "agent-skills"]), [], "no other scope carries them");
  for (const scope of ["agent-apps-manage", "agent-apps-account", "agent-skills"]) assert.throws(() => grantManagedActor(dir, {
    owner, actor: "refused", lifecycleUid: mintLifecycleUid(), scope: ["spawn", scope], allowPublish: [], allowSubscribe: [], custody, tokenHash: "c".repeat(64),
  }), new RegExp(`The ${scope} scope is only for a signed-in person`));

  savePerson(["run", "artifacts"]);
  assert.equal(await ask(person, "spawn"), "allowed");
  assert.equal(await ask(person, "resolve-cwd"), "denied");
  assert.equal(await ask(person, "attach", { mode: "owner", tOwner: owner }), "allowed");
  assert.equal(await ask(person, "attach", { mode: "any", tOwner: owner }), "denied");
  assert.equal(await ask({ ...person, uid: mintLifecycleUid() }, "spawn"), "denied");
  assert.equal(await ask({ ...person, owner: "local" }, "spawn"), "denied");
  assert.equal((await decideCurrentCapabilityGrant(dir, { artifactCaller: { ...person, owner: "local" } })).decision, "denied");
  for (const command of requireIssued) assert.equal(await ask(person, command), "denied", command);
  assert.equal((await decideCurrentCapabilityGrant(dir, { artifactCaller: person })).decision, "allowed");
  const otherOwner = { ...person, owner: `u_${"b".repeat(26)}` };
  grantActor(dir, {
    owner: otherOwner.owner, actor: otherOwner.actor, lifecycleUid: otherOwner.uid,
    scope: ["artifacts"], allowPublish: [], allowSubscribe: [],
  });
  assert.equal((await decideCurrentCapabilityGrant(dir, { artifactCaller: otherOwner })).decision, "allowed");

  grantManagedActor(dir, {
    owner, actor: agent.actor, lifecycleUid: agentUid, parent: `${owner}.${person.actor}`,
    scope: ["run", "artifacts"], allowPublish: [], allowSubscribe: [], custody, tokenHash: "a".repeat(64),
  });
  const run = {
    space, instanceId, subject: request(issuedAgent, "run-start"),
    policy: "run-start" as const, issued,
  };
  assert.equal((await decideCurrentCapabilityGrant(dir, run)).decision, "allowed");
  assert.equal(await ask(agent, "spawn"), "allowed");
  assert.equal((await decideCurrentCapabilityGrant(dir, { ...run, issued: undefined })).decision, "unavailable");
  assert.equal((await decideCurrentCapabilityGrant(dir, { ...run, issued: { ...issued, generation: mintGeneration(Math.floor(Date.now() / 1000) + 60) } })).decision, "unavailable");
  for (const command of requireIssued) assert.equal(await ask(agent, command), "denied", command);
  const spawnAgent = { owner, actor: "spawn_only", uid: mintLifecycleUid() };
  grantManagedActor(dir, {
    owner, actor: spawnAgent.actor, lifecycleUid: spawnAgent.uid, scope: ["spawn"],
    allowPublish: [], allowSubscribe: [], custody, tokenHash: "b".repeat(64),
  });
  assert.equal(await ask(spawnAgent, "spawn", undefined, one), "allowed");
  assert.equal(await ask(spawnAgent, "launch", undefined, one), "denied");
  assert.equal(await ask(spawnAgent, "status", undefined, one), "denied");

  savePerson(["spawn"]);
  assert.equal(await ask(person, "launch", undefined, one), "allowed");
  assert.equal(await ask(person, "status", undefined, one), "allowed");
  for (const command of requireIssued) assert.equal(await ask(person, command, undefined, one), "denied", command);
  const deployerRows = await calloutPermissions(() => ({ lifecycleUid: person.uid, kind: "interactive", scope: ["spawn"] }))({
    space, owner, ver: 1, scope: ["spawn"], exp: Math.floor(Date.now() / 1000) + 60,
    act: { owner, actor: person.actor, lifecycleUid: person.uid, view: "deployer", scope: ["spawn"] },
  }, person.uid, person.uid) as { pub: { allow: string[] } };
  const staticOnly = new Set(["slots", "chat-session-open", "chat-session-retire"]);
  const extra = [];
  for (const rule of deployerRows.pub.allow) {
    const subject = rule.replace(/\.\*$/, `.${person.uid}`);
    const parsed = parseEpSubject(subject);
    if (parsed?.plane !== "request" || parsed.endpoint !== "manager" || parsed.command === "describe" ||
        parsed.command === "run-answer" || requireIssued.includes(parsed.command) || staticOnly.has(parsed.command)) continue;
    const query = { space, instanceId, subject, policy: "current-grant" as const };
    if ((await decideCurrentCapabilityGrant(dir, query)).decision === "allowed") continue;
    assert.equal((await decideCurrentCapabilityGrant(dir, { ...query, deployerAvailable: true })).decision, "allowed");
    extra.push({ query, form: `${parsed.route}.${parsed.command}` });
  }
  assert.deepEqual(extra.map(({ form }) => form).sort(), [
    "all.ps", "one.harness-commands", "one.launch", "one.list-dir", "one.models", "one.ps", "one.resolve-cwd", "one.run-ps", "one.run-status", "one.status",
  ]);
  savePerson(["run"]);
  assert.equal(await ask(person, "spawn", undefined, one), "allowed");
  assert.equal(await ask(person, "launch", undefined, one), "denied");
  savePerson([]);
  for (const { query } of extra)
    assert.equal((await decideCurrentCapabilityGrant(dir, { ...query, deployerAvailable: true })).decision, "denied");

  const allScopes = ["spawn", "run", "admin", "agent-apps", "machine-vitals"];
  savePerson(allScopes);
  grantManagedActor(dir, {
    owner, actor: agent.actor, lifecycleUid: agentUid, parent: `${owner}.${person.actor}`,
    scope: allScopes, allowPublish: [], allowSubscribe: [], custody, tokenHash: "a".repeat(64),
  });
  await compareMint(person, "interactive", allScopes);
  await compareMint(agent, "managed-agent", allScopes);

  savePerson(["admin"]);
  const concreteAttach = request(person, "attach", { mode: "any", tOwner: owner });
  assert.equal((await decideCurrentCapabilityGrant(dir, { space, instanceId, subject: concreteAttach, policy: "current-grant" })).decision, "allowed");
  const wildcard = concreteAttach.replace(`.attach.any.${owner}.`, ".attach.any.*.");
  assert.equal((await decideCurrentCapabilityGrant(dir, { space, instanceId, subject: wildcard, policy: "current-grant" })).decision, "denied");
  assert.equal((await decideCurrentCapabilityGrant(dir, run)).decision, "denied");
  assert.equal((await decideCurrentCapabilityGrant(dir, { artifactCaller: person })).decision, "denied");
  savePerson([]);
  assert.equal(await ask(person, "spawn"), "denied");
  assert.equal(await ask(person, "attach", { mode: "owner", tOwner: owner }), "allowed");
  const personFile = join(actorLedgerDir(dir), ledgerRowFilename(owner, person.actor));
  const readable = readFileSync(personFile, "utf8");
  revokeActor(dir, owner, person.actor);
  assert.equal(await ask(person, "attach", { mode: "owner", tOwner: owner }), "denied");
  assert.equal((await decideCurrentCapabilityGrant(dir, run)).decision, "denied");

  writeFileSync(personFile, JSON.stringify({ ...JSON.parse(readable), scope: ["artifacts", null] }));
  await assert.rejects(() => decideCurrentCapabilityGrant(dir, { artifactCaller: person }), { code: "unavailable", outcome: "not-executed" });
  writeFileSync(personFile, "not-json");
  await assert.rejects(() => ask(person, "spawn"), { code: "unavailable", outcome: "not-executed" });
  await assert.rejects(() => decideCurrentCapabilityGrant(dir, run), { code: "unavailable", outcome: "not-executed" });
  assert.equal(revokeManagedActorIf(dir, owner, agent.actor, { lifecycleUid: agentUid, custody }), "revoked");
  assert.equal((await decideCurrentCapabilityGrant(dir, run)).decision, "denied");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("current capability grant: person, agent, parent, lifecycle, deletion, unreadable and mint comparison cells passed");
emitSentinel({ passed: counted.cells(), failed: 0 });
