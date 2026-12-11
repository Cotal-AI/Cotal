/** `npm i -g` of this tree over a live published 0.192.0 install with two running agents, then
 *  `cotal update` on the new code. Runs through the Native cell workflow on a GitHub-hosted runner.
 *
 *  C answering  the exchange host answers. Pins npm exit 0, the new version, both agents the same
 *               processes, the next command working and `cotal update` exit 0.
 *  C stalled    the exchange host takes every exchange and never answers during `cotal update`. Pins exit 0
 *               and no claim that the update could not finish. Red until step 1.
 *  Both check every line of `cotal update` against the owner's rule (old-release-update-next.ts).
 *
 *  Run: pnpm smoke:old-release-update-by-hand */
import { check, exchangeSentence, runSuite, startRig, useCandidate, type Cell, type ExchangeMode } from "./fixtures/old-release-update.js";
import { refusedWording } from "./fixtures/old-release-update-next.js";

const source = "0.192.0";

const byHand = (mode: ExchangeMode): Cell => ({
  name: `C ${mode}: npm i -g over the running ${source}, then cotal update`,
  async run(_work, target) {
    const rig = await startRig({ source, shape: "npm", label: `by-hand-${mode}` });
    try {
      const version = useCandidate(rig, target);
      const npmInstall = await rig.npm("npm i -g the candidate over the running source", ["install", "-g", "--prefix", rig.prefix, `cotal-ai@${version}`, "--no-audit", "--no-fund"]);
      check(`C ${mode}: npm install exits 0`, npmInstall.exit === 0, npmInstall.stderr.slice(-1500));
      const after = await rig.cotal("version after npm install", ["--version"]);
      check(`C ${mode}: cotal --version is the candidate`, after.stdout.startsWith(`cotal-ai ${version}`), after.stdout);
      check(`C ${mode}: both agents still run as the same processes after npm install`, rig.sameAgents(await rig.seats("agents after npm install")));
      const service = await rig.cotal("service status after npm install", ["daemon", "status", "--json"]);
      console.log(`  C ${mode} service after npm install: ${service.stdout.slice(0, 1200)}`);
      check(`C ${mode}: the next cotal command works`, (await rig.cotal("next cotal command", ["status", "--json"])).exit === 0);
      const exchange = rig.exchange(mode);
      const update = await rig.cotal("cotal update on the new code", ["update"], { timeout: 600_000 });
      rig.exchange("answering");
      const text = update.stdout + update.stderr;
      console.log(`  C ${mode} update: ${JSON.stringify({ exit: update.exit, elapsedMs: update.elapsedMs, exchanges: exchange.count() })}`);
      // On Windows the new code still refuses to restart a hosted Manager with running agents ("cannot
      // preserve running agents … --stop-agents"). That belongs to moving Managers between releases, not
      // to this change, so C answering stays red there for that reason.
      check(`C ${mode}: cotal update exits 0`, update.exit === 0, { exit: update.exit, tail: text.slice(-1500) });
      check(`C ${mode}: no line refused by the owner's rule`, refusedWording(text).length === 0, refusedWording(text));
      if (mode === "stalled") check("C stalled: no claim that the update could not finish", !text.includes(exchangeSentence) && !text.includes("running manager continuity check"), text.slice(-1500));
      check(`C ${mode}: both agents still run as the same processes after cotal update`, rig.sameAgents(await rig.seats("agents after cotal update")));
    } finally { await rig.close(); }
  },
});

await runSuite("old-release-update-by-hand", [byHand("answering"), byHand("stalled")]);
