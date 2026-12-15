import { readdirSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readHeldSeats, type HeldSeat } from "@cotal-ai/seat";
import { loadRemoteManagerInstanceId } from "@cotal-ai/manager/remote-authority";
import { MAX_MANAGER_MAX_AGENTS, spaceFromSegment } from "@cotal-ai/workspace";
import { readManagerCleanup } from "./manager-cleanup.js";
import { daemonManagerRoot } from "./manager-root.js";

/** The most held agents the stopped service reports, across every space of the home. Over it the answer is unknown and the count is never clamped. */
export const MAX_HELD_AGENTS = MAX_MANAGER_MAX_AGENTS;
const MAX_FILE_BYTES = 64 * 1024;
const READ_BOUND_MS = 2_000;

/** What the stopped service says of the seats a custodian holds: a count, or that it could not tell. Nothing else is carried. */
export type HeldAgents = { readonly state: "known"; readonly count: number } | { readonly state: "unknown" };
const UNKNOWN: HeldAgents = { state: "unknown" };

/** Every registered space of this home with the Manager instance its cleanup record names, and whether every space gave one. */
function registrations(home: string): { instances: Map<string, string[]>; complete: boolean } | undefined {
  const dir = join(home, "daemon");
  let entries: string[];
  try {
    if (lstatSync(dir, { throwIfNoEntry: false }) === undefined) return { instances: new Map(), complete: true };
    entries = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch { return undefined; }
  const instances = new Map<string, string[]>();
  let complete = true;
  for (const name of entries) {
    const space = spaceFromSegment(name);
    if (!space) continue;
    let instanceId: string | undefined;
    try { instanceId = readManagerCleanup(home, space)?.instanceId; } catch { instanceId = undefined; }
    if (instanceId === undefined) { complete = false; continue; }
    instances.set(instanceId, [...(instances.get(instanceId) ?? []), space]);
  }
  return { instances, complete };
}

/** A cleanup record whose instance differs from the one the space's own Manager identity carries is stale; a Manager identity that cannot be read cannot rule it out. */
function everyRegistrationCurrent(home: string, instances: Map<string, string[]>): boolean {
  for (const [instanceId, spaces] of instances) {
    for (const space of spaces) {
      try {
        const current = loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space);
        if (current !== undefined && current !== instanceId) return false;
      } catch { return false; }
    }
  }
  return true;
}

function attributedCount(home: string, held: readonly HeldSeat[]): number | undefined {
  if (held.length === 0) return 0;
  const known = registrations(home);
  if (known === undefined || !everyRegistrationCurrent(home, known.instances)) return undefined;
  // One lifecycle counts once only when every folder that names it names the same child (pid and start token). Two different live children under one lifecycle break custody, and counting
  // once would show fewer live processes than exist.
  const counted = new Map<string, string>();
  for (const seat of held) {
    const owners = known.instances.get(seat.instanceId)?.length ?? 0;
    if (owners > 1) return undefined;
    if (owners === 0) { if (!known.complete) return undefined; continue; }
    const child = `${seat.childPid} ${seat.childStart}`;
    if (counted.get(seat.lifecycleUid) !== undefined && counted.get(seat.lifecycleUid) !== child) return undefined;
    counted.set(seat.lifecycleUid, child);
  }
  return counted.size;
}

/**
 * How many agents a custodian holds for this home's Managers while the background service is stopped, for display only. The seat root is
 * `<HOME>/.cotal/seats`, the root a hosted Manager always uses, since a Manager never receives `COTAL_SEAT_ROOT`; the daemon's own
 * `COTAL_SEAT_ROOT`, or a `HOME` that is unset or not absolute, answers unknown. Everything that could make a count lower than the truth, a
 * record or file that cannot be read, a bound passed, a seat that matches no registration while a registration gave no instance, two registrations
 * on one instance, a stale cleanup record, answers unknown. The whole read runs inside one bound of two seconds.
 */
export async function readHeldAgents(home: string, env: NodeJS.ProcessEnv = process.env): Promise<HeldAgents> {
  const started = Date.now();
  if (env.COTAL_SEAT_ROOT !== undefined && env.COTAL_SEAT_ROOT !== "") return UNKNOWN;
  if (env.HOME === undefined || !isAbsolute(env.HOME)) return UNKNOWN;
  const left = READ_BOUND_MS - (Date.now() - started);
  if (left <= 0) return UNKNOWN;
  const read = await readHeldSeats(join(env.HOME, ".cotal", "seats"), { maxRecords: MAX_HELD_AGENTS, maxFileBytes: MAX_FILE_BYTES, timeoutMs: left });
  if (read.state !== "read") return UNKNOWN;
  const count = attributedCount(home, read.held);
  if (count === undefined || count > MAX_HELD_AGENTS || Date.now() - started > READ_BOUND_MS) return UNKNOWN;
  return { state: "known", count };
}
