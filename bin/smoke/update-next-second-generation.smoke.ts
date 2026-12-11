/** Steps 1b to 1f: `cotal update --self` from a plain npm install of published 0.192.0 to this tree's
 *  candidate, with two running agents under the old service's hosted Manager. 0.192.0 hosts its
 *  Managers as its own children, so it cannot hand them over; the candidate starts a second service
 *  generation beside it instead, and the old one keeps its agents until they end. Red until step 1.
 *
 *  1b  after the update a second service runs the candidate under its own daemon home, unit, lock and
 *      socket, and hosts a Manager of the space; the old unit, its process (pid and start) and both
 *      agents (pid and start) are untouched
 *  1c  plain `cotal daemon status` still reaches the old service, on 0.192.0
 *  1d  while both services serve the space, `cotal ps` without --on lists both agents with no refusal,
 *      and `cotal spawn --detach` without --on refuses and starts no agent on either: a new agent needs an
 *      explicit target while two Managers are eligible
 *  1e  ending the last agent restarts the default unit on the candidate through its own supervisor, and
 *      the second service still runs, untouched: two services on the candidate, and nothing moved,
 *      retired or removed. Converging them is a later step with its own authority.
 *  1f  every line the update and `cotal status` print passes the owner's rule (REFUSED_WORDING)
 *
 *  On Windows a released CLI never runs the candidate's pre-install check before its own census, so this
 *  cell is red there for that reason as well. Runs through the Native cell workflow on a GitHub-hosted
 *  runner, with natives_run set so the pack job packs the candidate.
 *
 *  Run: pnpm smoke:update-next-second-generation */
import { existsSync } from "node:fs";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { check, promptLine, runSuite, serviceVersionAfterAgentsEnd, startRig, useCandidate, type Cell } from "./fixtures/old-release-update.js";
import { refusedWording } from "./fixtures/old-release-update-next.js";
import { defaultUnitPid, expectedUnit, secondServices, serviceRow, type SecondService } from "./fixtures/second-generation.js";

const source = "0.192.0";
const windows = process.platform === "win32";
const several = /live remote manager candidates|exactly one is required|name one with --on/i;

const cell: Cell = {
  name: `G update --self from a plain npm install of ${source}: a second service generation beside the occupied old one`,
  async run(_work, target) {
    const rig = await startRig({ source, shape: "npm", label: "second-generation" });
    const seen: SecondService[] = [];
    const close = rig.close;
    rig.close = async () => {
      for (const service of seen) await rig.cotal(`uninstall second service ${service.unit}`, ["daemon", "uninstall", "--daemon-home", service.home, "--yes", "--json"]);
      await close();
    };
    try {
      const version = useCandidate(rig, target);
      const old = (await serviceRow(rig, "default service before the update")).row;
      const unitPid = defaultUnitPid();
      if (!old?.pid || !old.start || old.version !== source) throw new Error(`the old service is not ${source} before the update: ${JSON.stringify(old)}`);
      rig.exchange("answering");

      const update = await rig.cotal("cotal update --self", ["update", "--self"], { timeout: 600_000, ...(windows ? {} : { answer: { when: promptLine, with: "n\n", afterMs: 0 } }) });
      const text = update.stdout + update.stderr;
      console.log(`  G update: ${JSON.stringify({ exit: update.exit, elapsedMs: update.elapsedMs })}`);
      check("G: the update exits 0", update.exit === 0, { exit: update.exit, tail: text.slice(-1500) });
      check("G: no stop prompt", !text.includes(promptLine), text.slice(-1500));

      // 1b: the second service.
      const services = secondServices();
      seen.push(...services);
      console.log(`  G second services: ${JSON.stringify(services)}`);
      const second = services.length === 1 ? services[0] : undefined;
      check("1b: exactly one second service, its unit named for its own daemon home", !!second && expectedUnit(second.home).test(second.unit), services);
      const secondPaths = second ? daemonPathsFor(second.home) : undefined;
      const defaultSocket = (await import("../daemon/endpoint.js")).daemonPaths().socket;
      check("1b: the second service has its own lock and its own socket", !!secondPaths && existsSync(secondPaths.lock)
        && secondPaths.socket !== defaultSocket && (windows || existsSync(secondPaths.socket)), secondPaths ?? null);
      const fresh = second ? await serviceRow(rig, "second service status", second.home) : undefined;
      check(`1b: the second service runs ${version}`, fresh?.row?.version === version && fresh.row.alive && fresh.row.pid !== old.pid, fresh?.row ?? fresh?.text.slice(-800) ?? null);
      const newManager = fresh?.row?.managers.find(manager => manager.space === rig.space && manager.pid !== undefined);
      check(`1b: the second service hosts a Manager of ${rig.space} on ${version}, a new instance`,
        !!newManager && newManager.instanceId !== rig.manager && newManager.managerVersion === version && newManager.state === "answering", fresh?.row?.managers ?? null);

      // 1b, 1c: the old service, its unit and both agents.
      const after = await serviceRow(rig, "plain daemon status after the update");
      check(`1b: the old service is the same process (pid and start), still ${source}`, after.row?.pid === old.pid && after.row.start === old.start && after.row.version === source, { before: old, after: after.row ?? after.text.slice(-800) });
      if (process.platform === "linux") check("1b: the default unit still holds the same process", defaultUnitPid() === unitPid && unitPid === old.pid, { before: unitPid, after: defaultUnitPid(), service: old.pid });
      check("1b: both agents still run as the same processes (pid and start)", rig.sameAgents(await rig.seats("agents after the update")));
      check(`1c: plain \`cotal daemon status\` reaches the old service on ${source}`, after.row?.version === source && after.row.pid === old.pid, after.row ?? after.text.slice(-800));

      // 1d: both services serve the space; ps names no instance.
      const ps = await rig.cotal("ps without --on", ["ps", "--space", rig.space, "--json"]);
      const psText = ps.stdout + ps.stderr;
      let names: string[] = [];
      try { names = ((JSON.parse(ps.stdout.split(/\r?\n/).find(line => line.startsWith("{")) ?? "{}").result?.items ?? []) as Array<{ name?: string }>).map(item => item.name ?? ""); } catch { /* recorded below */ }
      check("1d: while both services serve the space, `cotal ps` without --on lists both agents with no refusal",
        !!newManager && ps.exit === 0 && rig.before.every(seat => names.includes(seat.name)) && !several.test(psText),
        { twoServing: !!newManager, exit: ps.exit, names, tail: psText.slice(-800) });

      // 1d: a new agent with two eligible Managers and no explicit target is refused, not placed.
      const spawn = await rig.cotal("spawn --detach without --on", ["spawn", "--agent", "upgrade-standin", "--name", "research_3", "--detach", "--no-events", "--space", rig.space, "--no-input"]);
      const oldSeats = await rig.seats("old Manager seats after the unpinned spawn");
      const newSeats = second && newManager?.instanceId ? await rig.cotal("second Manager seats after the unpinned spawn", ["ps", "--on", newManager.instanceId, "--space", rig.space, "--json"]) : undefined;
      const placed = oldSeats.some(seat => seat.name === "research_3") || (newSeats?.stdout ?? "").includes("research_3");
      check("1d: `cotal spawn --detach` without --on refuses while two Managers are eligible, and starts no agent on either",
        !!newManager && spawn.exit !== 0 && spawn.exit !== null && !placed,
        { twoServing: !!newManager, exit: spawn.exit, placed, tail: (spawn.stdout + spawn.stderr).slice(-800) });
      // A wrongly placed agent is stopped through its own Manager, so 1e still reads the old service's last agent ending.
      if (oldSeats.some(seat => seat.name === "research_3")) await rig.cotal("stop the wrongly placed agent", ["stop", "research_3", "--on", rig.manager, "--space", rig.space]);

      // 1f: every printed line.
      const status = await rig.cotal("cotal status while agents run", ["status"]);
      const printed = [text, status.stdout, status.stderr].join("\n");
      check("1f: every line the update and `cotal status` print passes the owner's rule", refusedWording(printed).length === 0, refusedWording(printed));

      // 1e: the last agent ends; the default unit restarts on the candidate, and the second service stays.
      const switched = await serviceVersionAfterAgentsEnd(rig, version);
      const settled = await serviceRow(rig, "default service after the agents end");
      const stayed = second ? await serviceRow(rig, "second service after the agents end", second.home) : undefined;
      const remaining = secondServices();
      console.log(`  G after the agents end: ${JSON.stringify({ switched, remaining, settled: settled.row ?? null, second: stayed?.row ?? null })}`);
      check(`1e: the default unit restarts on ${version} through its own supervisor, a new process`,
        switched === version && settled.row?.version === version && settled.row.alive && settled.row.pid !== old.pid, { switched, settled: settled.row ?? settled.text.slice(-800) });
      check(`1e: the second service still runs ${version} as the same process, with its unit, home and Manager of ${rig.space}: nothing moved, retired or removed`,
        !!second && !!fresh?.row && stayed?.row?.pid === fresh.row.pid && stayed.row.start === fresh.row.start && stayed.row.version === version
          && remaining.some(service => service.unit === second.unit) && existsSync(second.home)
          && stayed.row.managers.some(manager => manager.instanceId === newManager?.instanceId && manager.pid !== undefined),
        { second: second ?? null, remaining, stayed: stayed?.row ?? null });
    } finally { await rig.close(); }
  },
};

await runSuite("update-next-second-generation", [cell]);
