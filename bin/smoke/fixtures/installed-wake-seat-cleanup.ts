import assert from "node:assert/strict";
import { readSeatRecord } from "../../../implementations/manager/src/resume.js";

const seatScope = /^cotal-seat-([a-z0-9]{26,32})-([a-f0-9]{32})\.scope$/;
const lifecycle = /^[a-z0-9]{26,32}$/;

/** Record each launch before sending it so a partial pair still has its own cleanup. */
export function installedWakeSeatCleanup(workspace: string, root: string, space: string, systemctl: (args: string[]) => Promise<string>) {
  const launches = new Map<string, { instance: string; uid?: string }>();
  const scopes = new Set<string>();
  const listScopes = async () => (await systemctl(["list-units", "--type=scope", "--all", "--plain", "--no-legend"]))
    .split("\n").map(line => line.trim().split(/\s+/, 1)[0]!);
  const collectScopes = async (uid: string) => {
    assert.match(uid, lifecycle, "invalid fixture seat lifecycle");
    for (const unit of await listScopes()) {
      const match = seatScope.exec(unit);
      if (match?.[1] !== uid) continue;
      scopes.add(unit);
      scopes.add(`cotal-work-${match[2]}.scope`);
    }
  };
  return {
    async recordLaunch(name: string, instance: string, uid?: string) {
      launches.set(name, { instance, ...(uid === undefined ? {} : { uid }) });
      if (uid) await collectScopes(uid);
    },
    async stop() {
      const discovery = await Promise.allSettled([...launches].map(async ([name, launch]) => {
        if (launch.uid) return await collectScopes(launch.uid);
        const seat = readSeatRecord(workspace, space, name);
        if (!seat) return;
        assert.ok(seat.instanceId === launch.instance && seat.agent.space === space && seat.agent.name === name && seat.agent.launch.cwd === root,
          `cannot establish custody of fixture seat ${name}`);
        await collectScopes(seat.agent.identity.lifecycleUid);
      }));
      const loaded = new Set(await listScopes());
      // Stopping a seat can unload its work scope before that scope's stop request arrives.
      await Promise.allSettled([...scopes].filter(unit => loaded.has(unit)).map(unit => systemctl(["stop", unit])));
      const active = new Set((await systemctl(["list-units", "--type=scope", "--state=active,activating,deactivating", "--plain", "--no-legend"]))
        .split("\n").map(line => line.trim().split(/\s+/, 1)[0]!));
      assert.ok([...scopes].every(unit => !active.has(unit)), "a fixture seat scope is still active");
      const failures = discovery.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "fixture seat cleanup could not be verified");
    },
  };
}
