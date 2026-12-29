import nodeAssert from "node:assert/strict";
import { CREDENTIAL_LIFETIMES, DEV_OWNER, RUN_DRIVER_CURRENT_GRANT_COMMANDS, createSpaceAuth, credsClaims, environmentBootstrapActor,
  mintAccountCensusCreds, mintConnectionEvictorCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, permissionsFor,
  remoteManagerActors, runMediatorGrants, sessionTransferActor, type MintOpts, type Profile } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const space = "census", owner = `u_${"a".repeat(26)}`;
const instanceId = mintLifecycleUid(), lifecycleUid = mintLifecycleUid();
const actors = remoteManagerActors(instanceId);
const run = { endpoint: "manager", runId: "run", takeoverId: "a".repeat(16), instanceId, epoch: 0, owner };
const target = { owner, actor: "sample", lifecycleUid };
const session = { endpoint: "manager", sessionId: mintLifecycleUid(), epoch: 0 };
const environmentManager = { owner, instanceId, lifecycleUid, authorityEndpoint: "environment-authority", authorityInstanceId: mintLifecycleUid(), expiresAt: Math.floor(Date.now() / 1000) + 60 };
const options: MintOpts = {
  managerInstanceId: instanceId, capabilities: ["run", "spawn", "admin"],
  deprovisionTarget: { principal: `${owner}.sample`, lifecycleUid, memberChannels: [] },
  boundaryTarget: { principal: `${owner}.sample`, lifecycleUid },
  retirementRequester: { owner, actor: "sample", uid: lifecycleUid, target }, presenceKeeper: target,
  remoteManager: { instanceId, owner, actor: actors.supervisor },
  runAdmitter: run, runChannelReader: { stream: `CHAT_${space}`, consumer: `wfr_${"a".repeat(32)}`, subject: `cotal.${space}.chat.*.*.sample` }, runDriver: run, runMediator: { ...run, placement: { instanceId } }, runOperator: run,
  transferWriter: { instanceId, hex: "a".repeat(64) }, transferReader: { instanceId },
  lifecycleExecutor: { ...target, alias: "sample" }, endpointServeExecutor: { endpoint: "manager", instanceId },
  goalWriter: { endpoint: "manager" }, backup: { operation: "plugin-state" }, restore: { operation: "inventory" },
  sessionCaller: session, sessionServing: session, sessionLedger: { instanceId },
};

// Every positive profile is named. None of the auxiliary broker credentials mint a Manager caller.
const managerCallers: Partial<Record<Profile, string>> = {
  agent: "saved agent grants in user auth; direct signer in a static space",
  "manager-caller": "saved lifecycle row and a pinned Manager in user auth",
  "control-caller-privileged": "one-shot operator reads and starts",
  "control-caller-admin": "one-shot operator seat and administration commands",
  teardown: "one-shot space teardown can publish admin seat inventory and stop requests",
  deployer: "static operator deploy, or the interactive saved spawn grant in user auth",
  "run-mediator": "host-issued from a run admission; per-run permission and independent effect checks",
};
const systemMints = {
  "membership-observer": mintMembershipObserverCreds,
  "account-census": mintAccountCensusCreds,
  "connection-evictor": mintConnectionEvictorCreds,
};
const auth = await createSpaceAuth(space);
const managerRail = /^cotal\.census\.ep(?:\.v1)?\.(?:one|all|inst)\.manager\./;
for (const name of Object.keys(CREDENTIAL_LIFETIMES)) {
  const systemMint = systemMints[name as keyof typeof systemMints];
  if (systemMint) {
    const claims = credsClaims(await systemMint(auth, newIdentity()));
    assert.ok(claims.nats?.pub?.allow?.length, name);
    assert.ok(claims.nats.pub.allow.every(row => row.startsWith("$SYS.")), name);
    continue;
  }
  // The actual fenced serve mint is checked against this same rail in the live issuance smoke.
  if (name === "endpoint-serve") continue;
  const profile = name as Profile;
  const actor = profile === "environment-bootstrap" ? environmentBootstrapActor(instanceId)
    : profile === "environment-manager-executor" ? actors.executor : profile === "environment-manager-goal-writer" ? actors.goalWriter
    : profile === "environment-manager-supervisor" || profile === "remote-manager" ? actors.supervisor
    : profile === "session-transfer" ? sessionTransferActor("a".repeat(32), "out") : "sample";
  const opts = profile.startsWith("environment-") ? { environmentManager }
    : profile === "agent" || profile === "manager-caller" ? options : { ...options, capabilities: undefined };
  const principal = { owner: profile === "file-sharer" ? DEV_OWNER : owner, actor, lifecycleUid, connId: "census-connection" };
  const rows = permissionsFor(profile, space, principal, opts) as { pub?: { allow?: string[] } };
  const actual = rows.pub?.allow?.some(row => managerRail.test(row)) ?? false;
  assert.equal(actual, Object.hasOwn(managerCallers, profile), profile);
}
console.log(`Manager credential census: ${Object.keys(CREDENTIAL_LIFETIMES).length} profiles, ${Object.keys(managerCallers).length} publish Manager request rows`);

const independentMediatorCommands = {
  cancel: "only withdraws a turn submitted by the same caller",
  describe: "contract discovery is available independently of command authority",
};
const checkedCommands = [...RUN_DRIVER_CURRENT_GRANT_COMMANDS];
for (const placement of [undefined, { instanceId }]) {
  const { publish } = runMediatorGrants(space, { ...run, placement }, "census-connection");
  const commands = new Set(publish.flatMap(row => {
    const match = /^cotal\.census\.ep\.(?:(?:one|all)\.(?:manager|\*)\.|inst\.(?:manager|\*)\.[^.]+\.)([^.]+)/.exec(row);
    return match ? [match[1]!] : [];
  }));
  const expected = [...checkedCommands.filter(command => placement || command !== "resolve-cwd"), ...Object.keys(independentMediatorCommands)];
  assert.deepEqual([...commands].sort(), expected.sort(), placement ? "placed mediator" : "unplaced mediator");
}
emitSentinel({ passed: counted.cells(), failed: 0 });
