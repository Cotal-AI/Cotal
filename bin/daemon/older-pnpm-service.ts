/**
 * The one case in which `cotal update` takes the background service over from another copy by itself: pnpm put this copy in the place of an older one, and the service still
 * runs the older one. pnpm keeps every version in a folder of its own, so the service never sees the new one. In every other case the service stays where it is.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertProtectedEntry, logicalExecutionEntry, protectedLocalDirectory } from "@cotal-ai/workspace";
import { AppChangeRunning, withServiceChange } from "./agent-app-admission.js";
import { queryDaemon } from "./client.js";
import { daemonPaths, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { installationRoot } from "./install-identity.js";
import { applyMove, installedDaemonIdentity, personStopped, unitReceiptFile } from "./install.js";
import type { HostedAgents } from "./protocol.js";
import { compareVersions } from "./installation-version.js";

const BUSY_WAIT_MS = 30_000, AGENTS_WAIT_MS = 20_000;

/** Where pnpm keeps a version of a global package, and the links that say which version is installed now. pnpm 11 has one store folder for all global packages, earlier ones a folder beside the links. */
function pnpmCopy(root: string): { home: string; links: string[] } | undefined {
  const shared = /^(\/.+)\/store\/(v\d+)\/links\/@\/cotal-ai\/[^/]+\/[^/]+\/node_modules\/cotal-ai$/.exec(root);
  if (shared) {
    const global = join(shared[1]!, "global", shared[2]!);
    // Files of pnpm's own lie beside the folders, such as pnpm-workspace.yaml.
    return { home: shared[1]!, links: readdirSync(global, { withFileTypes: true }).filter(entry => !entry.isFile()).map(entry => join(global, entry.name, "node_modules", "cotal-ai")) };
  }
  const own = /^(\/.+)\/global\/(\d+)\/\.pnpm\/cotal-ai@[^/]+\/node_modules\/cotal-ai$/.exec(root);
  return own ? { home: own[1]!, links: [join(own[1]!, "global", own[2]!, "node_modules", "cotal-ai")] } : undefined;
}

/** The version of a Cotal package that only this account can have written. Throws where that can't be read. */
function ownVersion(root: string): string | undefined {
  const dist = join(root, "dist"), entry = join(dist, "cotal.js");
  protectedLocalDirectory(dist, "the Cotal package");
  assertProtectedEntry("the Cotal package", entry, lstatSync(entry));
  const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
  return name === "cotal-ai" && typeof version === "string" && lstatSync(root).uid === process.getuid!() ? version : undefined;
}

export interface OlderPnpmCopy { readonly installed: string; readonly from: string; readonly to: string; readonly old: string; readonly version: string }

/** The older copy the recorded service runs, when pnpm replaced it with the copy at `current`. Anything else, and anything that can't be read, is no such case. Changes nothing. */
export function olderPnpmCopy(paths: Pick<DaemonPaths, "state">, current: string | undefined = logicalExecutionEntry()): OlderPnpmCopy | undefined {
  try {
    if (process.platform !== "linux" || !current || !existsSync(unitReceiptFile(paths)) || personStopped(paths)) return undefined;
    const recorded = installedDaemonIdentity(paths);
    if (recorded.same) return undefined;
    const from = installationRoot(recorded.installedEntry), to = realpathSync.native(installationRoot(current));
    const before = pnpmCopy(from), now = pnpmCopy(to);
    if (!before || !now || before.home !== now.home || realpathSync.native(from) !== from || lstatSync(now.home).uid !== process.getuid!()) return undefined;
    const linked = now.links.filter(link => lstatSync(link, { throwIfNoEntry: false })).map(link => realpathSync.native(link));
    if (!linked.includes(to) || linked.includes(from)) return undefined;
    const old = ownVersion(from), version = ownVersion(to);
    if (old === undefined || version === undefined || !((compareVersions(old, version) ?? 0) < 0)) return undefined;
    return { installed: recorded.installed, from, to, old, version };
  } catch { return undefined; }
}

/** The running agents by space and name, or undefined while one space can't be read. */
function running(rows: readonly HostedAgents[] | undefined): Set<string> | undefined {
  if (!rows || rows.some(row => row.state !== "read")) return undefined;
  return new Set(rows.flatMap(row => row.state === "read" ? row.agents.filter(agent => agent.state === "running").map(agent => `${row.space}\0${agent.name}`) : []));
}

/** What became of the agents that ran before the move, from the new service's own answer. */
async function agentsAfter(paths: DaemonPaths, before: Set<string> | undefined): Promise<string> {
  if (before?.size === 0) return "";
  let kept: number | undefined;
  for (const until = performance.now() + AGENTS_WAIT_MS; before && kept !== before.size && performance.now() < until; await delay(500)) {
    const reply = await queryDaemon({ paths }).catch(() => undefined), now = reply?.ok ? running(reply.result.agents) : undefined;
    if (now) kept = [...before].filter(agent => now.has(agent)).length;
  }
  if (!before || kept === undefined) return " Cotal didn't stop your agents, but it couldn't look at them yet.";
  return kept === before.size ? kept === 1 ? " 1 agent kept running." : ` ${kept} agents kept running.` : ` ${kept} of ${before.size} agents are still running.`;
}

/**
 * Move the service from the older copy to this one, with its agents running. `cotal update` does this before anything else, so its later steps find the service that belongs to it.
 * The service itself says whether it can hand over without stopping them; where it can't, nothing moves and
 * the update goes on as before. Throws only when a move was begun and didn't end well: the old service then runs again, or the next `cotal daemon repair` finishes it.
 */
export async function takeOverOlderPnpmService(say: (line: string) => void, busyWaitMs = BUSY_WAIT_MS): Promise<void> {
  let paths: DaemonPaths;
  try { paths = daemonPaths(); }
  catch (error) { if (error instanceof EndpointRefusal) return; throw error; }
  const first = olderPnpmCopy(paths);
  if (!first) return;
  const waits = (reason: string) => say(`The background service still runs Cotal ${first.old} from ${first.from}. ${reason} It moves to Cotal ${first.version} when you run \`cotal update\` again.`);
  // Loaded here: every other update has no use for it.
  const { probeRepair } = await import("./repair.js");
  try {
    await withServiceChange(paths, async () => {
      for (const until = performance.now() + busyWaitMs; ; await delay(1_000)) {
        const copy = olderPnpmCopy(paths);
        if (!copy) return;
        const probe = await probeRepair({ paths, daemonHome: undefined, version: copy.version });
        if (probe.retainedMoveBusy) { if (performance.now() < until) continue; waits(probe.retainedMoveBusy); return; }
        if (probe.service.kind !== "other" || !probe.retainedMove) return;
        const before = running(probe.status?.agents);
        const moved = await applyMove(paths, undefined, { from: copy.installed, version: copy.version, retain: probe.retainedMove, still: () => JSON.stringify(olderPnpmCopy(paths)) === JSON.stringify(copy) }, say);
        const held = moved.heldSpaces?.length ? ` ${moved.heldSpaces.join(", ")} ${moved.heldSpaces.length === 1 ? "doesn't" : "don't"} take new agents yet.` : "";
        say(`The background service moved from Cotal ${copy.old} to Cotal ${copy.version}.${await agentsAfter(paths, before)}${held}\nIt ran from ${copy.from} and now runs from ${copy.to}.`);
        return;
      }
    });
  } catch (error) { if (!(error instanceof AppChangeRunning)) throw error; waits(error.message); }
}
