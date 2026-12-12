/**
 * An update's kept rollback ends when its Manager exits, a prepared restart holds starts while its
 * owner lives, and after the owner ends nothing acts on its old prepared set.
 *
 * The real `createHostedManagers` hosts real Manager children for two loopback participant spaces
 * with the stock auth service (the installed-service fixture). The Manager's own generation handler
 * runs. Per-space switches in a child refuse its rollbacks with `ok: false`, or make it exit. The
 * update owner is a separate stand-in process, so a cell can keep it alive or end it. No product code
 * is replaced.
 *
 * (a') Guards the prepared-restart fence: while an update process lives and its restart is prepared,
 *     no Manager starts unprepared, even after a prepared Manager exits and another operation makes the
 *     service recompute what is pending. Only the first space's Manager runs and is prepared; it exits;
 *     a background service hold is asked for and refused. Another space must still be refused as a
 *     pending transition, and the restart's evidence must list no live Manager that is not fenced.
 * (w) Guards the workflow-only hold: while the update process that holds workflow starts lives, no
 *     Manager starts, even after the held Manager exits. Only the first space's Manager runs and is
 *     held; it exits. Another space must be refused as a pending transition until the owner releases
 *     the hold, and then start and answer.
 * (a) With the update process alive, the Manager of the first space accepts the prepare and refuses
 *     its rollback, so the rollback is kept. That Manager then exits. The other space's Manager must
 *     start and answer a status read while the update process still lives, and the exited Manager
 *     must be started again and answer.
 * (b) The update's prepare is accepted by both Managers. The first refuses rollbacks, and the update
 *     process ends. The service rolls back for the ended owner; the second Manager confirms and the
 *     first refuses. Afterwards every path that prepares acts on the Managers running now: a new
 *     update's restart preparation reports nothing prepared or every running Manager fenced, a
 *     background service hold is refused or holds every running Manager, and both Managers still
 *     answer. The refusing Manager's rollback is still asked again.
 *
 * Run: pnpm smoke:daemon-manager-rollback-settlement   (build first)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { globalConfigDir } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createHostedManagers } from "../daemon/manager.js";
import { processBirth } from "../daemon/lifetime.js";
import { withInstalledServiceSpaces } from "./fixtures/installed-service-manager.js";
import { refusedAsPending, startsAndAnswers, startsAndAnswersWithin } from "./fixtures/manager-start-check.js";
import { managerSwitches } from "./fixtures/manager-switches.js";

if (process.platform === "win32") skipSuite("daemon-manager-rollback-settlement: the loopback participant fixture runs on Linux and macOS");
const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "manager-rollback-settlement-")));
const home = join(root, "home"), project = join(root, "project"), switchDir = join(root, "switches");
for (const dir of [home, project, switchDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "config");
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });

const switches = managerSwitches(switchDir);
switches.install();
const updaters: ChildProcess[] = [];
const updater = () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  updaters.push(child);
  if (child.pid === undefined) throw new Error("the stand-in update process did not start");
  return { child, owner: JSON.stringify(["peer", process.getuid?.() ?? 0, child.pid, processBirth(child.pid)]) };
};
type Evidence = { prepared?: boolean; managers: readonly { space: string; seats: number; fenced: boolean }[]; error?: string };
const end = async (child: ChildProcess) => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await once(child, "exit"); } };
const waitFor = async (ok: () => boolean, ms: number) => { const until = performance.now() + ms; while (!ok() && performance.now() < until) await pause(200); return ok(); };

try {
  await withInstalledServiceSpaces("rollback-settlement", home, project, ["supervise", "spawn"], 2, async ([space, other]) => {
    const managers = createHostedManagers(home);
    try {
      const started = await managers.start(space!);
      if (started.state !== "answering") throw new Error(`the fixture Manager did not answer: ${started.state} ${started.reason ?? ""}`);

      // (a') A prepared restart, its only prepared Manager exits, and the service recomputes.
      const fence = updater();
      const fenced = await managers.prepareGenerationRestart(fence.owner).then(() => true, (error: Error) => error.message);
      const fencedPid = managers.status(space!).pid;
      switches.set("exit", space!);
      await waitFor(() => managers.status(space!).pid !== fencedPid, 10_000);
      const hold = await managers.holdServiceAdmission(updater().owner).then(() => "held", (error: Error) => error.message);
      check("(a') the restart was prepared, its Manager exited, and a background service hold was refused", fenced === true && hold !== "held", { fenced, hold });
      // A relaunch let through would come within the first backoff steps; wait for it, or for that long.
      await waitFor(() => managers.status(space!).pid !== undefined, 30_000);
      check("(a') while the prepared restart's update process lives, another space is refused as a pending transition", await refusedAsPending(managers, other!));
      const evidence = await managers.preparedGenerationEvidence().catch((error: Error): Evidence => ({ prepared: undefined, managers: [], error: error.message }));
      check("(a') the prepared restart lists no live Manager that is not fenced", evidence.prepared === true && evidence.managers.every(row => row.fenced), evidence);
      await managers.abortGenerationRestart(fence.owner).catch(() => {});
      await end(fence.child);
      const restored = await startsAndAnswersWithin(managers, space!, 60_000);
      if (!restored.ok) throw new Error(`the first space did not answer again after (a'): ${JSON.stringify(restored.detail)}`);

      // (w) A workflow-only hold whose only held Manager exits while the owner lives.
      const workflow = updater();
      const holding = await managers.prepareGenerationRestart(workflow.owner, true).then(() => true, (error: Error) => error.message);
      const holdPid = managers.status(space!).pid;
      switches.set("exit", space!);
      await waitFor(() => managers.status(space!).pid !== holdPid, 10_000);
      check("(w) the workflow-only hold was granted, and its only held Manager exited", holding === true && managers.status(space!).pid !== holdPid, { holding });
      await pause(3000);
      check("(w) while the holding update process lives, another space is refused as a pending transition", await refusedAsPending(managers, other!));
      const releasedHold = await managers.abortGenerationRestart(workflow.owner).then(() => true, (error: Error) => error.message);
      const afterRelease = await startsAndAnswersWithin(managers, other!, 60_000);
      check("(w) after the owner releases the hold, another space's Manager starts and answers", releasedHold === true && afterRelease.ok, { releasedHold, other: afterRelease.detail });
      await end(workflow.child);
      const restartedFirst = await startsAndAnswersWithin(managers, space!, 60_000);
      if (!restartedFirst.ok) throw new Error(`the first space did not answer again after (w): ${JSON.stringify(restartedFirst.detail)}`);

      // (a) The Manager with the kept rollback exits while the update process lives.
      const first = updater();
      const prepared = await managers.prepareGenerationRestart(first.owner).then(() => true, () => false);
      switches.set("refuse-abort", space!);
      const refusedBefore = switches.aborts(space!);
      const released = await managers.abortGenerationRestart(first.owner).then(() => true, () => false);
      check("(a) the update's prepare was accepted and the Manager refused its rollback", prepared && !released && switches.aborts(space!) > refusedBefore, { prepared, released });
      check("(a) while that rollback is kept, another space is refused as a pending transition", await refusedAsPending(managers, other!));
      const pid = managers.status(space!).pid;
      switches.set("exit", space!);
      await waitFor(() => managers.status(space!).pid !== pid, 10_000);
      switches.clear("refuse-abort", space!);
      const unrelated = await startsAndAnswersWithin(managers, other!, 30_000);
      check("(a) after that Manager exits, another space's Manager starts and answers while the update process lives",
        unrelated.ok && first.child.exitCode === null, unrelated.detail);
      const relaunched = await startsAndAnswersWithin(managers, space!, 60_000);
      check("(a) the Manager that exited is started again and answers", relaunched.ok, relaunched.detail);
      await end(first.child);
      // Both Managers answer before (b) begins.
      const settled = await startsAndAnswersWithin(managers, other!, 30_000), back = await startsAndAnswersWithin(managers, space!, 30_000);
      if (!settled.ok || !back.ok) throw new Error(`the spaces did not settle before (b): ${JSON.stringify({ settled: settled.detail, back: back.detail })}`);

      // (b) The update process ends while one Manager refuses the rollback.
      const second = updater();
      const preparedBoth = await managers.prepareGenerationRestart(second.owner).then(() => true, (error: Error) => error.message);
      switches.set("refuse-abort", space!);
      const beforeReap = switches.aborts(space!);
      await end(second.child);
      // The service looks for ended owners every second.
      const reaped = await waitFor(() => switches.aborts(space!) > beforeReap, 15_000);
      check("(b) both Managers accepted the update's prepare, and after its process ended the first Manager refused the rollback", preparedBoth === true && reaped, { preparedBoth, reaped });
      await pause(2000);
      const pids = { first: managers.status(space!).pid, other: managers.status(other!).pid };
      const third = updater();
      await managers.prepareGenerationRestart(third.owner).catch(() => {});
      const fresh = await managers.preparedGenerationEvidence().catch((error: Error): Evidence => ({ prepared: undefined, managers: [], error: error.message }));
      check("(b) guard: a new update's restart preparation reports nothing prepared, or every running Manager fenced",
        fresh.prepared === false || (fresh.prepared === true && fresh.managers.length === 2 && fresh.managers.every(row => row.fenced)), fresh);
      await managers.abortGenerationRestart(third.owner).catch(() => {});
      await end(third.child);
      const holdOwner = updater();
      const held = await managers.holdServiceAdmission(holdOwner.owner).then(() => "held", (error: Error) => error.message);
      if (held === "held") await managers.abortGenerationRestart(holdOwner.owner).catch(() => {});
      await end(holdOwner.child);
      // The first Manager stays fenced because the cell keeps refusing its rollback, so it cannot answer a
      // status read; its parent probe still answers.
      const kept = { first: managers.status(space!).pid, other: managers.status(other!).pid };
      const probed = await managers.generationSeats().then(rows => rows.map(row => row.space), (error: Error) => error.message);
      const otherAnswers = await startsAndAnswers(managers, other!);
      check("(b) guard: a background service hold is refused or holds every running Manager, and neither Manager was stopped",
        pids.first !== undefined && pids.other !== undefined && kept.first === pids.first && kept.other === pids.other
          && Array.isArray(probed) && probed.includes(space!) && otherAnswers.ok,
        { held, pids, kept, probed, other: otherAnswers.detail });
      const asked = switches.aborts(space!);
      check("(b) guard: the refusing Manager's rollback is still asked again", await waitFor(() => switches.aborts(space!) > asked, 40_000), { aborts: switches.aborts(space!) });
    } finally { await managers.close(); }
  }, home);
} catch (error) {
  check("the suite ran to its checks", false, (error as Error).stack ?? String(error));
} finally {
  for (const child of updaters) await end(child).catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
finish();
