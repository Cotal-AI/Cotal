/** Cell D: the staged update from a plain npm install with two running agents. */
import { check, exchangeSentence, promptLine, serviceVersionAfterAgentsEnd, startRig, useCandidate, type Cell, type ExchangeMode } from "./old-release-update.js";

export function stagedCell(source: string, mode: ExchangeMode): Cell {
  const name = `D ${mode}: update --self from a plain npm install of ${source}`;
  return {
    name,
    skip: process.platform === "win32" ? "Windows is never staged; the plain-install census is cell W of old-release-update-reported" : undefined,
    async run(_work, target) {
      const rig = await startRig({ source, shape: "npm", label: `staged-${mode}` });
      try {
        const version = useCandidate(rig, target);
        const exchange = rig.exchange(mode);
        const update = await rig.cotal("cotal update --self", ["update", "--self"], { timeout: 600_000, answer: { when: promptLine, with: "n\n", afterMs: 0 } });
        rig.exchange("answering");
        const text = update.stdout + update.stderr;
        console.log(`  D ${mode} update: ${JSON.stringify({ exit: update.exit, elapsedMs: update.elapsedMs, exchanges: exchange.count() })}`);
        check(`D ${mode}: no stop prompt`, !text.includes(promptLine), text.slice(-1500));
        check(`D ${mode}: the staged install line comes first`, text.includes(`installing cotal-ai@${version} beside the running version`), text.slice(0, 1500));
        check(`D ${mode}: exit 0 and activation deferred while agents run`, update.exit === 0 && text.includes("machine daemon activation deferred"), { exit: update.exit, tail: text.slice(-1500) });
        check(`D ${mode}: no continuity failure`, !text.includes(exchangeSentence), text.slice(-1500));
        const after = await rig.cotal("version after the update", ["--version"]);
        check(`D ${mode}: cotal --version is the candidate`, after.stdout.startsWith(`cotal-ai ${version}`), after.stdout);
        check(`D ${mode}: both agents still run as the same processes`, rig.sameAgents(await rig.seats("agents after the update")));
        const status = await rig.cotal("service status after the update", ["daemon", "status", "--json"]);
        const service = status.exit === 0 ? JSON.parse(status.stdout).result : undefined;
        check(`D ${mode}: the service stays on ${source} while agents run, and says why`, service?.version === source && typeof service?.generation?.waiting === "string", service?.generation ?? status.stderr);
        check(`D ${mode}: the next cotal command works`, (await rig.cotal("next cotal command", ["status", "--json"])).exit === 0);
        const switched = await serviceVersionAfterAgentsEnd(rig, version);
        check(`D ${mode}: the service switches to the candidate once no agent runs`, switched === version, { serviceVersion: switched });
      } finally { await rig.close(); }
    },
  };
}
