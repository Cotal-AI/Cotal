/**
 * An accepted prepare whose rollback was lost is rolled back later, and the Manager returns to work.
 *
 * The real `createHostedManagers` starts a real Manager child for a loopback participant space with
 * the stock auth service (the installed-service fixture). The Manager's own generation handler runs
 * unchanged, so a restart preparation really fences it. A preload in the child drops the first
 * rollback it receives (no answer, as a lost reply), and passes every later one to the real handler.
 * The daemon's first rollback therefore fails after its ten second limit with the fence still standing.
 * A later rollback must reach the Manager and succeed, and the Manager must then accept a background
 * service hold, which it refuses while it is fenced. No product code is replaced.
 *
 * Not covered: the same lost rollback from the idle mover, which runs only for a systemd Manager unit
 * older than the service.
 *
 * Run: pnpm smoke:daemon-manager-lost-abort-retried   (build first)
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { globalConfigDir } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createHostedManagers } from "../daemon/manager.js";
import { processBirth } from "../daemon/lifetime.js";
import { withInstalledServiceSpace } from "./fixtures/installed-service-manager.js";

if (process.platform === "win32") skipSuite("daemon-manager-lost-abort-retried: the loopback participant fixture runs on Linux and macOS");
const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "manager-lost-abort-")));
const home = join(root, "home"), project = join(root, "project");
for (const dir of [home, project]) mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "config");
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });

const abortsFile = join(root, "aborts");
const preload = `if (process.argv.includes('__machine-manager')) {
  const { appendFileSync, readFileSync } = await import('node:fs');
  const seen = () => { try { return readFileSync(${JSON.stringify(abortsFile)}, 'utf8').length; } catch { return 0; } };
  const on = process.on.bind(process);
  process.on = (event, handler) => {
    if (event !== 'message') return on(event, handler);
    return on('message', (frame) => {
      if (frame && frame.kind === 'machine-generation' && frame.op === 'abort') {
        const first = seen() === 0;
        appendFileSync(${JSON.stringify(abortsFile)}, 'x');
        if (first) return;
      }
      handler(frame);
    });
  };
}`;
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(preload)}`);
const aborts = () => { try { return readFileSync(abortsFile, "utf8").length; } catch { return 0; } };
const owner = (tag: string) => JSON.stringify(["peer", process.getuid?.() ?? 0, process.pid, `${processBirth(process.pid)}`, tag]);

try {
  await withInstalledServiceSpace("lost-abort", home, project, ["supervise", "spawn"], async space => {
    const managers = createHostedManagers(home);
    try {
      const started = await managers.start(space);
      if (started.state !== "answering") throw new Error(`the fixture Manager did not answer: ${started.state} ${started.reason ?? ""}`);
      const first = owner("restart");
      const prepared = await managers.prepareGenerationRestart(first).then(() => true, () => false);
      const lost = await managers.abortGenerationRestart(first).then(() => "released", (error: Error) => error.message);
      check("the Manager accepted the prepare, and the daemon's first rollback was lost", prepared && lost !== "released" && aborts() === 1, { prepared, lost, aborts: aborts() });
      // Health checks run every 5 to 6 seconds; the next ones must roll the fence back.
      for (let i = 0; i < 150 && aborts() < 2; i++) await pause(200);
      check("a later rollback reaches the Manager", aborts() >= 2, { aborts: aborts() });
      const hold = owner("service-hold");
      const held = await managers.holdServiceAdmission(hold).then(() => "held", (error: Error) => error.message);
      check("the Manager is back at work: it accepts a background service hold, which a fenced Manager refuses", held === "held", { held });
      if (held === "held") await managers.abortGenerationRestart(hold).catch(() => {});
    } finally { await managers.close(); }
  }, home);
} catch (error) {
  check("the suite ran to its checks", false, (error as Error).stack ?? String(error));
} finally { rmSync(root, { recursive: true, force: true }); }
finish();
