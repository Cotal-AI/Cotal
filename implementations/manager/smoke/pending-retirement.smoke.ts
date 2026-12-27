/**
 * The retirement of a stopped agent on a signed-in space (`src/retirement.ts`). No broker and no process:
 * the Managers are real objects, and the service's answers are stand-ins.
 *
 * Run: pnpm smoke:pending-retirement
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpaceAuth, mintLifecycleUid, newIdentity, principalKey, type SpaceAuth } from "@cotal-ai/core";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { findManagedActor } from "../../auth/src/ledger.js";
import { cotalAuthProvider } from "../../auth/src/provider.js";
import { ensureCalloutAuth } from "../../auth/src/store.js";
import { Manager } from "../src/manager.js";

const { check, finish } = createSuite();
const space = "pending-retirement", owner = `u_${"a".repeat(26)}`;
const home = privateUserHome();
process.env.COTAL_HOME = home.dir;
const roots: string[] = [];
const workspace = (): string => {
  roots.push(mkdtempSync(join(tmpdir(), "cotal-pending-retirement-")));
  return roots.at(-1)!;
};

/** A Manager as it is after its start, without the connections that start opens. */
class StartedManager extends Manager {
  signedIn(instanceId: string, auth?: SpaceAuth): this {
    this.userMode = true;
    this.auth = auth;
    this.managerInstanceId = instanceId;
    this.managerServeIdentity = newIdentity();
    return this;
  }
}

try {
  // A space whose sign-in service runs on this computer.
  const root = workspace(), store = workspaceSecretStore(root), dir = userAuthStateDir(root, space), instanceId = mintLifecycleUid();
  const auth = await createSpaceAuth(space);
  await ensureCalloutAuth(store, { space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
  const manager = new StartedManager({ space, servers: "nats://127.0.0.1:1", runtime: "pty", workspaceRoot: root }).signedIn(instanceId, auth);
  const retirement = manager["retirement"];
  retirement.deprovisionBroker = async () => ({}) as Awaited<ReturnType<typeof retirement.deprovisionBroker>>;
  retirement.requestRetirement = async () => {};
  const grant = (actor: string, lifecycleUid: string) => cotalAuthProvider.grantAgent({ store, dir, space, owner, actor, lifecycleUid,
    scope: [], allowSubscribe: [], allowPublish: [], custody: { kind: "local-manager", instanceId } });
  const [older, newer] = [mintLifecycleUid(), mintLifecycleUid()];
  await grant("builder", newer);
  const target = (lifecycleUid: string) => ({ id: principalKey(owner, "builder").key, name: "builder", lifecycleUid, userOwner: owner });
  await retirement.deprovision(target(older));
  check("ending an earlier agent leaves the grant of a newer agent with its name", findManagedActor(dir, owner, "builder")?.lifecycleUid === newer);
  await retirement.deprovision(target(newer));
  check("ending an agent revokes its own grant", findManagedActor(dir, owner, "builder") === undefined);

  // This start is refused before it writes a grant of its own.
  await grant("builder", newer);
  const refused = await manager["provisionUserAgent"]("builder", { lifecycleUid: older, specOwner: owner, spawner: `${owner}.nobody`, subscribe: [], allowSubscribe: [],
    allowPublish: [], capabilities: [], channelMode: { enabled: false } } as unknown as Parameters<StartedManager["provisionUserAgent"]>[1]);
  check("a refused start leaves the grant of another agent with its name", "error" in refused && findManagedActor(dir, owner, "builder")?.lifecycleUid === newer, refused);
} finally {
  home.restore();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
finish();
