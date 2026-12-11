/** The reported update, from a checkout-shaped CLI on published 0.192.0 with two running agents, and the
 *  same CLI shape on this tree. Runs through the Native cell workflow on a GitHub-hosted runner.
 *
 *  A  checkout-shaped CLI on 0.192.0: `cotal update --self`, the stop prompt answered 125 s after it
 *     appears. Pins the reported lines in order, exit 1 with the continuity sentence, no retry line,
 *     both agents the same processes, the CLI still 0.192.0.
 *  B  the same, answered at once. Records what happens, then what a second `cotal update --self` does.
 *  W  Windows, which is never staged: `cotal update --self --stop-agents` from a plain npm install.
 *     Records the census and its outcome.
 *  E  this tree as a source checkout: `cotal update --self` with two running agents. No line may claim
 *     a service switch that is not pending. On macOS this cell stops before the update: `daemon setup`
 *     from a pnpm source checkout refuses to start the hosted Manager with "execution inventory link
 *     escapes its package", because the workspace links under `bin/node_modules` point outside `bin`.
 *     Linux skips that step for this layout. The cell stays red on macOS until setup starts the Manager.
 *
 *  Run: pnpm smoke:old-release-update-reported */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BUDGET_MS, check, exchangeSentence, linesInOrder, promptLine, runSuite, startRig, useCandidate, type Cell } from "./fixtures/old-release-update.js";

const source = "0.192.0";
const treeVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const windows = process.platform === "win32";
const terminal = windows ? "Windows has no terminal the rig can drive, and is covered by cell W" : undefined;

const checkoutCell = (name: string, afterMs: number): Cell => ({
  name, skip: terminal,
  async run(_work, target) {
    const rig = await startRig({ source, shape: "checkout", label: `reported-${name[0]}` });
    try {
      const version = useCandidate(rig, target);
      const exchange = rig.exchange("answering");
      // B goes on past the stops to reconcile from the checkout-shaped CLI, which needs the sandbox opt-in.
      if (afterMs === 0) rig.env.COTAL_ALLOW_CHECKOUT_SEED = "1";
      const update = await rig.cotal("cotal update --self", ["update", "--self"], { timeout: 600_000, answer: { when: promptLine, with: "y\n", afterMs } });
      const text = update.stdout + update.stderr;
      const order = linesInOrder(text, [
        `hosted Manager ${rig.space}: instance ${rig.manager} answered; 2 seat(s)`,
        `These agents cannot survive this update: ${rig.space}: research (idle`,
        "research_2 (idle",
        promptLine,
      ]);
      check(`${name}: the hosted census and the prompt print in the reported order`, order.ok, order);
      if (afterMs > 0) {
        check(`${name}: exit 1 with the continuity sentence after a late answer`, update.exit === 1 && text.includes("running manager continuity check") && text.includes(exchangeSentence), { exit: update.exit, tail: text.slice(-1200) });
        check(`${name}: no retry line, as in the report`, !text.includes("is not answering the continuity exchange; retrying"), text.slice(-1200));
        check(`${name}: both agents still run as the same processes`, rig.sameAgents(await rig.seats("agents after the update")));
        check(`${name}: the CLI is still ${source}`, (await rig.cotal("version after the update", ["--version"])).stdout.startsWith(`cotal-ai ${source}`));
      } else {
        const after = await rig.cotal("version after the update", ["--version"]);
        const seats = await rig.seats("agents after the update").catch(error => (error as Error).message);
        console.log(`  ${name} recorded: ${JSON.stringify({ exit: update.exit, elapsedMs: update.elapsedMs, exchanges: exchange.count(), version: after.stdout.trim(), target: version, seats, tail: text.slice(-1500) })}`);
        check(`${name}: the update ran to an exit`, update.exit !== null);
        // What a person who runs the update again gets. Recorded, not asserted; a prompt is declined.
        const again = await rig.cotal("cotal update --self again", ["update", "--self"], { timeout: 600_000, answer: { when: promptLine, with: "n\n", afterMs: 0 } });
        const againText = again.stdout + again.stderr;
        const versionAgain = await rig.cotal("version after the second update", ["--version"]);
        const service = await rig.cotal("service status after the second update", ["daemon", "status", "--json"]);
        const daemon = service.exit === 0 ? (() => { try { return JSON.parse(service.stdout).result; } catch { return undefined; } })() : undefined;
        const recoveryFile = join(rig.home, ".cotal", "update-recovery.json");
        const recovery = existsSync(recoveryFile) ? JSON.parse(readFileSync(recoveryFile, "utf8")) : undefined;
        console.log(`  ${name} then update --self again, recorded: ${JSON.stringify({
          exit: again.exit, elapsedMs: again.elapsedMs, prompted: againText.includes(promptLine), version: versionAgain.stdout.trim(),
          daemon: daemon ? { pid: daemon.pid, version: daemon.version, generation: daemon.generation ?? null } : { exit: service.exit, error: (service.stdout + service.stderr).slice(-400) },
          recovery: recovery ? { phase: recovery.phase, previous: recovery.previous, target: recovery.target, installed: recovery.installed, reason: recovery.reason } : null,
          tail: againText.slice(-1500) })}`);
      }
    } finally { await rig.close(); }
  },
});

const cells: Cell[] = [
  checkoutCell(`A answered after the ${BUDGET_MS / 1000} s budget`, BUDGET_MS + 5_000),
  checkoutCell("B answered at once", 0),
  {
    name: "W Windows: update --self --stop-agents from a plain npm install",
    skip: windows ? undefined : "only Windows reaches the non-staged census from a plain install",
    async run(_work, target) {
      const rig = await startRig({ source, shape: "npm", label: "reported-W" });
      try {
        useCandidate(rig, target);
        const exchange = rig.exchange("answering");
        const update = await rig.cotal("cotal update --self --stop-agents", ["update", "--self", "--stop-agents"], { timeout: 600_000 });
        const text = update.stdout + update.stderr;
        check("W: the hosted census reads the Manager", text.includes(`hosted Manager ${rig.space}: instance ${rig.manager} answered; 2 seat(s)`), text.slice(0, 1500));
        console.log(`  W recorded: ${JSON.stringify({ exit: update.exit, elapsedMs: update.elapsedMs, exchanges: exchange.count(), tail: text.slice(-1500) })}`);
      } finally { await rig.close(); }
    },
  },
  {
    name: "E this tree as a source checkout: update --self with two running agents",
    skip: windows ? "on Windows the checkout's census prompts; that belongs to step 1's Windows path" : undefined,
    async run(_work, target) {
      const rig = await startRig({ source: treeVersion, shape: "repo", label: "reported-E" });
      try {
        useCandidate(rig, target);
        rig.exchange("answering");
        const update = await rig.cotal("cotal update --self from the checkout", ["update", "--self"], { timeout: 600_000 });
        const text = update.stdout + update.stderr;
        const status = await rig.cotal("service status after the checkout update", ["daemon", "status", "--json"]);
        const service = status.exit === 0 ? JSON.parse(status.stdout).result : undefined;
        const pendingSwitch = typeof service?.generation?.waiting === "string";
        check("E: no line claims a service switch that is not pending", pendingSwitch || !text.includes("The background service will switch to the new version"), { exit: update.exit, generation: service?.generation, tail: text.slice(-1500) });
        check("E: both agents still run as the same processes", rig.sameAgents(await rig.seats("agents after the checkout update")));
      } finally { await rig.close(); }
    },
  },
];

await runSuite("old-release-update-reported", cells);
