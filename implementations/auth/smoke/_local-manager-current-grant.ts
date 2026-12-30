import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { decodeJwt } from "jose";
import { invokeCommand, issuedUserCaller, mintLifecycleUid, resolveService, standaloneConnectOpts, type EpCaller, type EpVerbTarget, type SecretStore } from "@cotal-ai/core";
import { actorLedgerDir, cotalAuthProvider, grantActor, grantManagedActor, ledgerRowFilename, loadAuthServiceInfo, newActorToken } from "@cotal-ai/auth";

export type Fixture = { root: string; store: SecretStore; dir: string; space: string; servers: string; owner: string; instanceId: string };

export async function open(fixture: Fixture, bearer: string, sentinelCreds: string, instanceId?: string) {
  const claims = decodeJwt(bearer) as { sub: string; act: { actor: string; lifecycleUid: string } };
  const triple: EpCaller = { owner: claims.sub, actor: claims.act.actor, uid: claims.act.lifecycleUid };
  const opts = standaloneConnectOpts({ bearer, sentinelCreds, tls: false });
  const nc = await connect({ servers: fixture.servers, ...opts, maxReconnectAttempts: 0 });
  try {
    const caller = instanceId ? await issuedUserCaller(nc, fixture.space, String(opts.name), triple) : triple;
    const svc = await resolveService(nc, fixture.space, "manager", caller, { instanceId, deadlineMs: 5_000 });
    const call = (command: string, args?: Record<string, unknown>, options?: { id?: string; target?: EpVerbTarget }) =>
      invokeCommand(nc, fixture.space, svc, command, args, { deadlineMs: 5_000, noInstanceRepair: true, ...options });
    return { nc, call };
  } catch (error) {
    await nc.close();
    throw error;
  }
}

export async function localManagerCurrentGrant(fixture: Fixture): Promise<void> {
  const { dir, owner, instanceId } = fixture;
  for (const name of ["grant_live_before", "grant_live_refused", "grant_live_after"])
    writeFileSync(join(fixture.root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\n---\nGrant fixture.\n`);
  const scope = ["spawn", "run", "machine-vitals"];
  const person = grantActor(dir, { owner, actor: "web", scope, allowPublish: [], allowSubscribe: [] });
  const deployer = await cotalAuthProvider.userCredentials({ ...fixture, actor: person.actor, view: "deployer" });
  const pinned = await cotalAuthProvider.userCredentials({ ...fixture, actor: person.actor, view: "manager-caller", managerInstanceId: instanceId });
  const { actorToken, tokenHash } = newActorToken();
  const managed = grantManagedActor(dir, { owner, actor: "grant_agent", lifecycleUid: mintLifecycleUid(), scope: ["spawn"],
    allowPublish: [], allowSubscribe: [], custody: { kind: "foreground" }, tokenHash });
  const info = loadAuthServiceInfo(dir)!;
  const exchange = await fetch(`${info.url}/exchange`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${info.cap}` },
    body: JSON.stringify({ owner, actor: managed.actor, actorToken }),
  });
  const agent = (await exchange.json()) as { token: string };
  assert.ok(exchange.ok, JSON.stringify(agent));
  const classCall = await open(fixture, agent.token, deployer.sentinelCreds);
  const connections = [classCall.nc];
  const resolve = { name: "alpha", agent: "e2e" };
  const expectOk = async (result: ReturnType<typeof classCall.call>) => {
    const answer = await result;
    assert.equal(answer.reply.ok, true, JSON.stringify(answer.reply));
  };
  try {
    const deployCall = await open(fixture, deployer.bearer, deployer.sentinelCreds);
    connections.push(deployCall.nc);
    const pinnedCall = await open(fixture, pinned.bearer, pinned.sentinelCreds, instanceId);
    connections.push(pinnedCall.nc);
    await expectOk(classCall.call("resolve-agent", resolve));
    const admitted = await classCall.call("spawn", { name: "grant_live_before", agent: "e2e", events: false });
    assert.ok(admitted.reply.ok, JSON.stringify(admitted.reply));
    grantManagedActor(dir, { ...managed, scope: [], custody: { kind: "foreground" }, tokenHash });
    const refusedGoal = mintLifecycleUid();
    const deniedClass = (await classCall.call("spawn", { name: "grant_live_refused", agent: "e2e", events: false }, { id: refusedGoal })).reply;
    assert.deepEqual([deniedClass.ok, deniedClass.error?.code, deniedClass.error?.outcome], [false, "permission-denied", "not-executed"], JSON.stringify(deniedClass));
    const result = (await classCall.call("goal-result", { goalId: refusedGoal })).reply;
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal((result.data as { result?: unknown }).result, undefined);
    grantManagedActor(dir, { ...managed, custody: { kind: "foreground" }, tokenHash });
    const restored = await classCall.call("spawn", { name: "grant_live_after", agent: "e2e", events: false });
    assert.ok(restored.reply.ok, JSON.stringify(restored.reply));
    for (const reply of [admitted.reply, restored.reply]) {
      const { owner, actor, uid, goalId } = reply.data as { owner: string; actor: string; uid: string; goalId: string };
      let completed = false;
      for (let attempt = 0; attempt < 150 && !completed; attempt++) {
        const answer = (await classCall.call("goal-result", { goalId })).reply;
        assert.ok(answer.ok, JSON.stringify(answer));
        const terminal = (answer.data as { result?: { state: string } }).result;
        if (terminal) assert.equal(terminal.state, "succeeded", JSON.stringify(terminal));
        completed = terminal !== undefined;
        if (!completed) await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(completed, `spawn ${goalId} did not complete`);
      await expectOk(classCall.call("despawn", { graceful: false }, { target: { mode: "owner", owner, actor, lifecycleUid: uid } }));
    }
    await expectOk(classCall.call("resolve-agent", resolve));

    await expectOk(deployCall.call("status"));
    grantActor(dir, { ...person, scope: ["run", "machine-vitals"] });
    const deniedDeployer = (await deployCall.call("status")).reply;
    assert.deepEqual([deniedDeployer.ok, deniedDeployer.error?.code, deniedDeployer.error?.outcome], [false, "permission-denied", "not-executed"], JSON.stringify(deniedDeployer));
    await expectOk(deployCall.call("resolve-agent", resolve));
    grantActor(dir, person);
    await expectOk(deployCall.call("status"));

    // The same person has a separate terminal actor. Its grant cannot authorize the browser row.
    await expectOk(deployCall.call("resolve-agent", resolve));
    grantActor(dir, { ...person, scope: ["machine-vitals"] });
    const deniedBrowser = (await deployCall.call("resolve-agent", resolve)).reply;
    assert.deepEqual([deniedBrowser.ok, deniedBrowser.error?.code, deniedBrowser.error?.outcome], [false, "permission-denied", "not-executed"], JSON.stringify(deniedBrowser));
    assert.ok((await cotalAuthProvider.actorScope({ dir, owner, actor: "cli" }))?.includes("spawn"));
    grantActor(dir, person);
    await expectOk(deployCall.call("resolve-agent", resolve));

    await expectOk(pinnedCall.call("vitals"));
    grantActor(dir, { ...person, scope: ["spawn", "run"] });
    const deniedPinned = (await pinnedCall.call("vitals")).reply;
    assert.deepEqual([deniedPinned.ok, deniedPinned.error?.code, deniedPinned.error?.outcome], [false, "permission-denied", "not-executed"], JSON.stringify(deniedPinned));
    grantActor(dir, person);
    await expectOk(pinnedCall.call("vitals"));

    await expectOk(deployCall.call("status"));
    const path = join(actorLedgerDir(dir), ledgerRowFilename(owner, person.actor));
    const saved = readFileSync(path);
    try {
      writeFileSync(path, "not-json");
      const unreadable = (await deployCall.call("status")).reply;
      assert.deepEqual([unreadable.ok, unreadable.error?.code, unreadable.error?.outcome], [false, "unavailable", "not-executed"], JSON.stringify(unreadable));
    } finally { writeFileSync(path, saved); }
    await expectOk(deployCall.call("status"));

    const run = (await pinnedCall.call("run-start", { source: "log(1);" })).reply;
    assert.equal(run.error?.code, "unimplemented", JSON.stringify(run));
    assert.match(run.error?.message ?? "", /hosts no workflow runs yet/);
    await expectOk(pinnedCall.call("status"));

    const read = cotalAuthProvider.decideCurrentManagerGrant!;
    const samples: number[] = [];
    cotalAuthProvider.decideCurrentManagerGrant = async (...args) => {
      const start = performance.now();
      const result = await read(...args);
      samples.push(performance.now() - start);
      return result;
    };
    try {
      for (let i = 0; i < 100; i++) await expectOk(classCall.call("resolve-agent", resolve));
    } finally { cotalAuthProvider.decideCurrentManagerGrant = read; }
    assert.equal(samples.length, 100);
    samples.sort((a, b) => a - b);
    console.log(`local Manager added class grant check: n=100 median=${((samples[49]! + samples[50]!) / 2).toFixed(3)}ms p95=${samples[94]!.toFixed(3)}ms`);
  } finally {
    await Promise.all(connections.map(nc => nc.close()));
  }
}
