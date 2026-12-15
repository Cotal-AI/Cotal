/**
 * A hosted Manager that refuses one rollback keeps being observed.
 *
 * The real `createHostedManagers` starts a real Manager child for a loopback participant space with
 * the stock auth service (the installed-service fixture), so the daemon's own health check runs
 * against it. A preload in the child makes its parent channel answer the agent and connection reads,
 * refuse the changing generation ops (`prepare`, `abort`) with `ok: false`, as a Manager unit whose
 * supervisor guard refuses them does, and, while the cell asks, fail the `inspect` read. Three failed
 * health probes make the health check prepare a restart; the Manager refuses the prepare and its
 * rollback. Once `inspect` answers again, later health checks must still refresh the agent list and
 * still observe a lost connection. No product code is replaced.
 *
 * Run: pnpm smoke:daemon-manager-refused-abort   (build first)
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { globalConfigDir } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createHostedManagers } from "../daemon/manager.js";
import { withInstalledServiceSpace } from "./fixtures/installed-service-manager.js";

if (process.platform === "win32") skipSuite("daemon-manager-refused-abort: the loopback participant fixture runs on Linux and macOS");
const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "manager-refused-abort-")));
const home = join(root, "home"), project = join(root, "project");
for (const dir of [home, project]) mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "config");
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });

// What the Manager reports while it runs, switched by the cell: its agent list and whether its serve
// connection is bound. It also counts the rollbacks it refused.
const agentsFile = join(root, "agents.json"), boundFile = join(root, "bound"), refusedFile = join(root, "refused"), inspectFile = join(root, "inspect");
writeFileSync(agentsFile, "[]");
writeFileSync(boundFile, "yes");
writeFileSync(inspectFile, "answer");
const preload = `if (process.argv.includes('__machine-manager')) {
  const { readFileSync, appendFileSync } = await import('node:fs');
  const on = process.on.bind(process);
  process.on = (event, handler) => {
    if (event !== 'message') return on(event, handler);
    return on('message', (frame) => {
      if (frame && frame.kind === 'machine-agents') { process.send({ kind: 'machine-agents-result', attemptId: frame.attemptId, ok: true, agents: JSON.parse(readFileSync(${JSON.stringify(agentsFile)}, 'utf8')) }); return; }
      if (frame && frame.kind === 'machine-connection') { process.send({ kind: 'machine-connection-result', attemptId: frame.attemptId, ok: true, bound: readFileSync(${JSON.stringify(boundFile)}, 'utf8') === 'yes' }); return; }
      if (frame && frame.kind === 'machine-generation' && frame.op === 'inspect' && readFileSync(${JSON.stringify(inspectFile)}, 'utf8') === 'fail') {
        process.send({ kind: 'machine-generation-result', attemptId: frame.attemptId, op: 'inspect', ok: true });
        return;
      }
      if (frame && frame.kind === 'machine-generation' && (frame.op === 'prepare' || frame.op === 'abort')) {
        if (frame.op === 'abort') appendFileSync(${JSON.stringify(refusedFile)}, 'x');
        process.send({ kind: 'machine-generation-result', attemptId: frame.attemptId, op: frame.op, ok: false });
        return;
      }
      handler(frame);
    });
  };
}`;
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(preload)}`);

const agent = (name: string) => ({ name, application: "fixture", cwd: project, startedAt: new Date().toISOString(), state: "running" });
const refusals = () => { try { return readFileSync(refusedFile, "utf8").length; } catch { return 0; } };

try {
  await withInstalledServiceSpace("refused-abort", home, project, ["supervise", "spawn"], async space => {
    const managers = createHostedManagers(home);
    try {
      const started = await managers.start(space);
      if (started.state !== "answering") throw new Error(`the fixture Manager did not answer: ${started.state} ${started.reason ?? ""}`);
      // An inspect answer with no seat count is a failed parent probe. Health checks run every 5 to 6
      // seconds, so three failures and the refused prepare and rollback fit in thirty seconds.
      writeFileSync(inspectFile, "fail");
      for (let i = 0; i < 150 && refusals() === 0; i++) await pause(200);
      check("three failed health probes led to a prepare and a rollback the Manager refused", refusals() > 0, { refused: refusals(), view: managers.status(space) });
      writeFileSync(inspectFile, "answer");
      writeFileSync(agentsFile, JSON.stringify([agent("after-refusal")]));
      // Health checks run every 5 to 6 seconds; three of them fit in twenty seconds.
      let listed = false;
      for (let i = 0; i < 100 && !listed; i++) {
        await pause(200);
        const row = (await managers.agents(true)).find(item => item.space === space);
        listed = row?.state === "read" && row.agents.some(item => item.name === "after-refusal");
      }
      check("after a refused rollback, a later health check still refreshes the agent list", listed,
        (await managers.agents(true)).find(item => item.space === space) ?? null);
      writeFileSync(boundFile, "no");
      let lost = false;
      for (let i = 0; i < 150 && !lost; i++) { await pause(200); lost = managers.status(space).connection !== undefined; }
      check("after a refused rollback, a later health check still observes a lost connection", lost, managers.status(space));
    } finally { await managers.close(); }
  }, home);
} catch (error) {
  check("the suite ran to its checks", false, (error as Error).stack ?? String(error));
} finally { rmSync(root, { recursive: true, force: true }); }
finish();
