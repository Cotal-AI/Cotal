/** Steps 1b to 1f: `cotal update --self` from a plain npm install of published 0.192.0 to this tree's
 *  candidate, with two running agents under the old service's hosted Manager. 0.192.0 hosts its
 *  Managers as its own children, so it cannot hand them over; the candidate starts a second service
 *  generation beside it instead, and the old one keeps its agents until they end. Red until step 1.
 *
 *  1b  after the update a second service runs the candidate under its own daemon home, unit, lock and
 *      socket, and hosts a Manager of the space; the old unit, its process (pid and start) and both
 *      agents (pid and start) are untouched
 *  1c  plain `cotal daemon status` still reaches the old service, on 0.192.0
 *  1d  while both services serve the space, `cotal ps` without --on lists both agents with no refusal
 *  1e  ending the last agent leaves the default unit on the candidate, hosting the space, and the second
 *      generation folded into it and gone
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
const delay = (ms: number) => new Promise(done => setTimeout(done, ms));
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

      // 1f: every printed line.
      const status = await rig.cotal("cotal status while agents run", ["status"]);
      const printed = [text, status.stdout, status.stderr].join("\n");
      check("1f: every line the update and `cotal status` print passes the owner's rule", refusedWording(printed).length === 0, refusedWording(printed));

      // 1e: the last agent ends; one service remains, at the default home.
      const switched = await serviceVersionAfterAgentsEnd(rig, version);
      let remaining = secondServices();
      for (let i = 0; i < 60 && remaining.length; i++) { await delay(2_000); remaining = secondServices(); }
      const settled = await serviceRow(rig, "default service after the agents end");
      const hosted = settled.row?.managers.find(manager => manager.space === rig.space && manager.pid !== undefined);
      console.log(`  G after the agents end: ${JSON.stringify({ switched, remaining, settled: settled.row ?? null })}`);
      check(`1e: the default unit runs ${version} and hosts ${rig.space}`, switched === version && settled.row?.version === version && hosted?.state === "answering", { switched, settled: settled.row ?? settled.text.slice(-800) });
      check("1e: the second generation folded into the default service and is gone (unit and home)",
        !!second && remaining.length === 0 && !existsSync(second.home), { second: second ?? null, remaining, homeLeft: second ? existsSync(second.home) : null });
    } finally { await rig.close(); }
  },
};

await runSuite("update-next-second-generation", [cell]);
