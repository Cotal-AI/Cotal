/**
 * An update's refused rollback holds other spaces only while the update process lives.
 *
 * The real `createHostedManagers` starts a real Manager child for a loopback participant space with
 * the stock auth service (the installed-service fixture). A preload in the child refuses the changing
 * generation ops (`prepare`, `abort`) with `ok: false`, as a Manager unit whose supervisor guard
 * refuses them does. A refusal does not prove the Manager holds nothing, so the daemon keeps the
 * attempt. A restart preparation owned by a separate live process has its `prepare` and its rollback
 * refused. While that process lives, another space is refused as a pending transition, and a refresh
 * of the first space still reads the Manager. Once that process ends, the other space is no longer
 * refused as pending. No product code is replaced.
 *
 * Not covered: a hosted Manager that refuses every request from the service never confirms the
 * rollback, so an update's refused rollback keeps other spaces from starting until that update
 * process ends. Nothing short of the process ending releases it.
 *
 * Run: pnpm smoke:daemon-manager-refused-rollback-pending   (build first)
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { globalConfigDir } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createHostedManagers } from "../daemon/manager.js";
import { processBirth } from "../daemon/lifetime.js";
import { withInstalledServiceSpace } from "./fixtures/installed-service-manager.js";

if (process.platform === "win32") skipSuite("daemon-manager-refused-rollback-pending: the loopback participant fixture runs on Linux and macOS");
const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "manager-refused-rollback-")));
const home = join(root, "home"), project = join(root, "project");
for (const dir of [home, project]) mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "config");
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });

const refusedFile = join(root, "refused");
const preload = `if (process.argv.includes('__machine-manager')) {
  const { appendFileSync } = await import('node:fs');
  const on = process.on.bind(process);
  process.on = (event, handler) => {
    if (event !== 'message') return on(event, handler);
    return on('message', (frame) => {
      if (frame && frame.kind === 'machine-generation' && (frame.op === 'prepare' || frame.op === 'abort')) {
        appendFileSync(${JSON.stringify(refusedFile)}, frame.op + '\\n');
        process.send({ kind: 'machine-generation-result', attemptId: frame.attemptId, op: frame.op, ok: false });
        return;
      }
      handler(frame);
    });
  };
}`;
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(preload)}`);
const refused = () => { try { return readFileSync(refusedFile, "utf8").split("\n").filter(Boolean); } catch { return []; } };

try {
  await withInstalledServiceSpace("refused-rollback", home, project, ["supervise", "spawn"], async space => {
    const managers = createHostedManagers(home);
    try {
      const started = await managers.start(space);
      if (started.state !== "answering") throw new Error(`the fixture Manager did not answer: ${started.state} ${started.reason ?? ""}`);
      // The update owner is a separate process, so the cell can end it while the daemon keeps running.
      const updater = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
      try {
        if (updater.pid === undefined) throw new Error("the stand-in update process did not start");
        const owner = JSON.stringify(["peer", process.getuid?.() ?? 0, updater.pid, processBirth(updater.pid)]);
        const prepared = await managers.prepareGenerationRestart(owner).then(() => "prepared", (error: Error) => error.message);
        check("the restart preparation was refused, and the Manager refused both its prepare and its rollback",
          prepared !== "prepared" && refused().includes("prepare") && refused().includes("abort"), { prepared, refused: refused() });
        const pendingRefusal = () => managers.start("refused-rollback-other").then(() => false, (error: { code?: string }) => error.code === "GENERATION_PENDING");
        check("while the update process lives, another space is refused as a pending transition", await pendingRefusal());
        const refreshed = await managers.refresh(space);
        check("while the update process lives, a refresh still reads the Manager instead of answering that a transition is pending",
          refreshed.reason !== "an installed generation transition is pending", refreshed);
        updater.kill("SIGKILL");
        await once(updater, "exit");
        // The service looks for ended owners every second.
        let reopened = false;
        for (let i = 0; i < 75 && !reopened; i++) { await pause(200); reopened = !(await pendingRefusal()); }
        check("once the update process has ended, the other space is not refused as a pending transition", reopened);
      } finally { if (updater.exitCode === null && updater.signalCode === null) updater.kill("SIGKILL"); }
    } finally { await managers.close(); }
  }, home);
} catch (error) {
  check("the suite ran to its checks", false, (error as Error).stack ?? String(error));
} finally { rmSync(root, { recursive: true, force: true }); }
finish();
