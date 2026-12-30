import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contractDigest, EpEnvelopeError, type ControlReply, type IssuedCaller } from "@cotal-ai/core";
import { cotalAuthProvider, findManagedActor, grantActor } from "@cotal-ai/auth";
import { currentDisplayLabelGrant } from "../src/display-label-authority.js";
import { open, type Fixture } from "./_local-manager-current-grant.js";

type StartAgent = (opts: { name: string; agent: string; owner: string; events: boolean }) => Promise<ControlReply>;

/** The local Manager records who asked for a served spawn, and display labels accept that agent. The same Manager's own start
 *  of the same persona has no caller, so it has no record and is refused by name. */
export async function localAgentTags(fixture: Fixture, startAgent: StartAgent): Promise<void> {
  const { root, dir, space, owner, instanceId } = fixture;
  const served = "tags_served", unserved = "tags_unserved", channel = "general";
  for (const name of [served, unserved])
    writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nsubscribe: [${channel}]\ncapabilities: [tags]\n---\nTag fixture.\n`);
  const person = grantActor(dir, { owner, actor: "tag_person", scope: ["spawn", "tags"], allowSubscribe: [channel], allowPublish: [] });
  const signIn = await cotalAuthProvider.userCredentials({ ...fixture, actor: person.actor, view: "manager-caller", managerInstanceId: instanceId });
  const { nc, call } = await open(fixture, signIn.bearer, signIn.sentinelCreds, instanceId);
  const startFile = (actor: string) => join(dir, "parent-evidence", `start.${contractDigest([owner, actor]).slice(7)}.json`);
  const labels = (actor: string) => currentDisplayLabelGrant(space, dir,
    { owner, actor, uid: findManagedActor(dir, owner, actor)!.lifecycleUid!, generation: "0".repeat(32) } as IssuedCaller, false);
  try {
    const accepted = (await call("spawn", { name: served, agent: "e2e", events: false })).reply;
    assert.ok(accepted.ok, JSON.stringify(accepted));
    const { goalId } = accepted.data as { goalId: string };
    let state: string | undefined;
    for (let attempt = 0; attempt < 150 && state === undefined; attempt++) {
      const answer = (await call("goal-result", { goalId })).reply;
      assert.ok(answer.ok, JSON.stringify(answer));
      state = (answer.data as { result?: { state: string } }).result?.state;
      if (state === undefined) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(state, "succeeded");
    const row = findManagedActor(dir, owner, served)!;
    assert.equal(row.custody?.kind, "local-manager");
    assert.equal(row.originalDelegation, undefined);
    const record = JSON.parse(readFileSync(startFile(served), "utf8")) as { space: string; child: unknown; parent: Record<string, unknown>; occurrence: { kind: string; subject: string } };
    assert.equal(record.space, space);
    assert.deepEqual(record.child, { owner, actor: served, lifecycleUid: row.lifecycleUid });
    assert.deepEqual([record.parent.owner, record.parent.actor, record.parent.lifecycleUid], [owner, person.actor, person.lifecycleUid]);
    assert.equal(record.occurrence.kind, "issued-spawn");
    // The caller is bound to one instance, so the subject is that instance's own.
    assert.ok(record.occurrence.subject.includes(`.inst.manager.${instanceId}.spawn.`), record.occurrence.subject);
    const grant = labels(served);
    assert.equal(grant?.principalKind, "agent");
    assert.deepEqual([grant.canRead(channel), grant.canRead("other")], [true, false]);

    const own = await startAgent({ name: unserved, agent: "e2e", owner, events: false });
    assert.ok(own.ok, own.error);
    assert.equal(findManagedActor(dir, owner, unserved)?.custody?.kind, "local-manager");
    assert.equal(existsSync(startFile(unserved)), false);
    assert.throws(() => labels(unserved), (error: unknown) => error instanceof EpEnvelopeError && error.code === "permission-denied" && /there is no record of who started it/.test(error.message));
  } finally {
    for (const actor of [served, unserved]) {
      const lifecycleUid = findManagedActor(dir, owner, actor)?.lifecycleUid;
      if (lifecycleUid) await call("despawn", { graceful: false }, { target: { mode: "owner", owner, actor, lifecycleUid } });
    }
    await nc.close();
  }
}
