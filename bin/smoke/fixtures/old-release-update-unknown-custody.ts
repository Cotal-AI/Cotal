/** Cell U: a published updater meets this tree's pre-install while the exchange host takes every
 *  exchange without answering. The pre-install cannot verify the hosted Manager's custody and refuses
 *  explicitly, before publication or activation: the updater reports the refusal, nothing it installed
 *  is selected, and the service, the Manager and both agents are the same processes. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { processBirth } from "../../daemon/lifetime.js";
import { check, promptLine, startRig, useCandidate, type Cell, type Rig } from "./old-release-update.js";

const sentence = (instance: string, space: string) => `Custody could not be verified for Manager ${instance} in ${space}. This updater cannot safely continue.`;

/** The active selection beside the installed package: the record publication writes. */
function selection(prefix: string): Record<string, string> {
  const store = join(prefix, "lib", ".cotal-generations");
  if (!existsSync(store)) return {};
  return Object.fromEntries(readdirSync(store).filter(name => name.startsWith(".active-")).map(name => [name, readFileSync(join(store, name), "utf8")]));
}

async function processes(rig: Rig) {
  const status = await rig.cotal("daemon status", ["daemon", "status", "--json"]);
  const result = status.exit === 0 ? JSON.parse(status.stdout.split(/\r?\n/).find(line => line.startsWith("{")) ?? "null")?.result : undefined;
  const row = ((result?.managers ?? []) as Array<{ space: string; pid?: number; instanceId?: string }>).find(m => m.space === rig.space);
  return {
    service: result ? { pid: result.pid as number, version: result.version as string, birth: processBirth(result.pid) ?? null } : null,
    manager: row?.pid ? { pid: row.pid, instanceId: row.instanceId ?? null, birth: processBirth(row.pid) ?? null } : null,
    generation: result?.generation ?? null,
  };
}

/** Parents from 0.164.16 to 0.168.0 run their own custody read as a floor before the target's check. */
function ownFloor(source: string): boolean {
  const [major, minor] = source.split(".").map(Number);
  return major === 0 && minor! >= 164 && minor! <= 168;
}

export function unknownCustodyCell(source: string): Cell {
  const label = `U ${source}`;
  return {
    name: `${label}: update --self from a plain npm install of ${source} while the Manager's custody cannot be read`,
    skip: process.platform === "win32" ? "Windows is never staged, so no target pre-install runs there" : undefined,
    async run(_work, target) {
      const rig = await startRig({ source, shape: "npm", label: `unknown-${source.replaceAll(".", "-")}` });
      try {
        const version = useCandidate(rig, target);
        const before = await processes(rig);
        const selectedBefore = selection(rig.prefix);
        const exchange = rig.exchange("stalled");
        const update = await rig.cotal("cotal update --self", ["update", "--self"], { timeout: 600_000, answer: { when: promptLine, with: "n\n", afterMs: 0 } });
        const exchanges = exchange.count();
        rig.exchange("answering");
        const text = update.stdout + update.stderr;
        console.log(`  ${label} update: ${JSON.stringify({ exit: update.exit, elapsedMs: update.elapsedMs, exchanges })}`);
        if (ownFloor(source)) {
          // A 0.164.16-0.168.0 parent reads custody itself, through the same exchange, before it uses the
          // target's answer (its execution-update.ts preflight floor). With the exchange stalled, that read
          // fails first and the target's sentence is never reached.
          check(`${label}: the parent refuses on its own custody read, before the target's answer is used`,
            update.exit !== 0 && text.includes("staged pre-install check refused") && text.includes("did not answer the continuity exchange")
            && !text.includes(sentence(rig.manager, rig.space)), { exit: update.exit, tail: text.slice(-1500) });
        } else check(`${label}: the updater reports the pre-install refusal with the reviewer's sentence`,
          update.exit !== 0 && text.includes("pre-install") && text.includes(sentence(rig.manager, rig.space)), { exit: update.exit, tail: text.slice(-1500) });
        check(`${label}: no stop prompt`, !text.includes(promptLine), text.slice(-1500));
        const after = await rig.cotal("version after the refusal", ["--version"]);
        // The first line is the installed version; later lines name available releases and connectors.
        const installed = after.stdout.split(/\r?\n/, 1)[0]?.trim();
        check(`${label}: cotal --version is still ${source}, not ${version}`, installed === `cotal-ai ${source}`, after.stdout.slice(0, 300));
        check(`${label}: nothing was published: the active selection is unchanged`, JSON.stringify(selection(rig.prefix)) === JSON.stringify(selectedBefore), { before: Object.keys(selectedBefore), after: Object.keys(selection(rig.prefix)) });
        const now = await processes(rig);
        console.log(`  ${label} processes: ${JSON.stringify({ before, after: now })}`);
        check(`${label}: the service is the same process on ${source} with no activation recorded`,
          before.service !== null && JSON.stringify(now.service) === JSON.stringify(before.service) && now.service?.version === source && now.generation === null, { before: before.service, after: now.service, generation: now.generation });
        check(`${label}: the hosted Manager is the same process`, before.manager !== null && JSON.stringify(now.manager) === JSON.stringify(before.manager), { before: before.manager, after: now.manager });
        check(`${label}: both agents still run as the same processes`, rig.sameAgents(await rig.seats("agents after the refusal")));
        const recoveryFile = join(homedir(), ".cotal", "update-recovery.json");
        const recovery: unknown = existsSync(recoveryFile) ? JSON.parse(readFileSync(recoveryFile, "utf8")) : null;
        check(`${label}: no restart or recovery was journaled`, recovery === null, recovery);
      } finally { await rig.close(); }
    },
  };
}
