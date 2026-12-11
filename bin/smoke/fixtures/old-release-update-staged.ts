/** Cell D: the staged update from a plain npm install with two running agents. */
import { check, exchangeSentence, promptLine, serviceVersionAfterAgentsEnd, startRig, useCandidate, type Cell, type ExchangeMode } from "./old-release-update.js";
import { refusedWording } from "./old-release-update-next.js";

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
        const waiting: unknown = service?.generation?.waiting;
        console.log(`  D ${mode} service record while agents run: ${JSON.stringify(service?.generation ?? null)}`);
        check(`D ${mode}: the service stays on ${source} while agents run, and \`daemon status\` says why`, service?.version === source && typeof waiting === "string" && waiting.length > 0, service?.generation ?? status.stderr);
        // The release's own lines come from the old parent; the deferral reason and the pending record are this tree's.
        const ours = [...text.split(/\r?\n/).filter(line => line.includes("activation deferred")), typeof waiting === "string" ? waiting : ""].join("\n");
        check(`D ${mode}: the deferral reason and the pending record pass the owner's rule`, refusedWording(ours).length === 0, refusedWording(ours));
        const plain = await rig.cotal("cotal status while agents run", ["status", "--json"]);
        check(`D ${mode}: the next cotal command works`, plain.exit === 0, plain.stderr.slice(-800));
        const hints: string[] = plain.exit === 0 ? JSON.parse(plain.stdout.split(/\r?\n/).find(line => line.startsWith("{")) ?? "{}").result?.hints ?? [] : [];
        console.log(`  D ${mode} cotal status hints while agents run: ${JSON.stringify(hints)}`);
        check(`D ${mode}: \`cotal status\` shows the pending switch while agents run`, hints.some(hint => hint.includes(version) || (typeof waiting === "string" && hint.includes(waiting))), hints);
        const switched = await serviceVersionAfterAgentsEnd(rig, version);
        check(`D ${mode}: the service switches to the candidate once no agent runs`, switched === version, { serviceVersion: switched });
        const afterSwitch = await rig.cotal("service status after the switch", ["daemon", "status", "--json"]);
        const settled = afterSwitch.exit === 0 ? JSON.parse(afterSwitch.stdout).result : undefined;
        check(`D ${mode}: \`daemon status\` has no pending record after the switch`, settled?.generation === undefined, settled?.generation);
        const plainAfter = await rig.cotal("cotal status after the switch", ["status", "--json"]);
        const hintsAfter: string[] = plainAfter.exit === 0 ? JSON.parse(plainAfter.stdout.split(/\r?\n/).find(line => line.startsWith("{")) ?? "{}").result?.hints ?? [] : [];
        check(`D ${mode}: \`cotal status\` no longer shows the pending switch after it`, typeof waiting !== "string" || !hintsAfter.some(hint => hint.includes(waiting)), hintsAfter);
      } finally { await rig.close(); }
    },
  };
}
