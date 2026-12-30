import { accessSync, constants, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { UpdateRuntime } from "./update.js";

const KEYS = ["TMPDIR", "TMP", "TEMP"] as const;
type TempValues = Partial<Record<(typeof KEYS)[number], string>>;
const updateFolderName = /^cotal-update-[a-zA-Z0-9]{6}$/;

/** The environments of the running update, each with the values it had before the update's folder. */
let entered: { env: NodeJS.ProcessEnv; before: TempValues }[] = [];

const read = (env: NodeJS.ProcessEnv): TempValues => Object.fromEntries(KEYS.map(key => [key, env[key]]));

function write(env: NodeJS.ProcessEnv, values: TempValues): void {
  for (const key of KEYS) {
    if (values[key] === undefined) delete env[key];
    else env[key] = values[key];
  }
}

/** Point the temporary-folder variables at the update's private folder. The result puts them back. */
export function enterUpdateFolder(folder: string, environments: readonly NodeJS.ProcessEnv[]): () => void {
  const outer = entered;
  const held = environments.map(env => ({ env, before: read(env) }));
  entered = held;
  for (const { env } of held) write(env, { TMPDIR: folder, TMP: folder, TEMP: folder });
  return () => {
    for (const { env, before } of held) write(env, before);
    entered = outer;
  };
}

/** `value` as the person had it. An update started by another update was given that one's private
 *  folder, which is made inside the person's own and is deleted as well. A folder that turns out to
 *  be the system's default reads as not set. */
function callerValue(value: string | undefined): string | undefined {
  let folder = value;
  while (folder !== undefined && updateFolderName.test(basename(folder))) folder = dirname(folder);
  return folder !== value && folder === "/tmp" ? undefined : folder;
}

/** Run `start` with the temporary folder the person had. */
async function withCallerTemp<T>(start: () => Promise<T>): Promise<T> {
  const held = entered.map(({ env, before }) => ({ env, inside: read(env), before }));
  for (const { env, before } of held)
    write(env, { TMPDIR: callerValue(before.TMPDIR), TMP: callerValue(before.TMP), TEMP: callerValue(before.TEMP) });
  try { return await start(); }
  finally { for (const { env, inside } of held) write(env, inside); }
}

/** Why no service can be started with the temporary folder this environment names, or nothing. Asked
 *  inside {@link updateServices} before a running service is stopped: its replacement could not use
 *  the folder either, so the running one stays. */
export function unusableTempFolder(env: NodeJS.ProcessEnv = process.env): { problem: string; remedy: string } | undefined {
  const variable = KEYS.find(key => env[key]);
  if (!variable) return undefined;
  const folder = env[variable]!;
  try {
    accessSync(folder, constants.W_OK | constants.X_OK);
    if (statSync(folder).isDirectory()) return undefined;
  } catch { /* A folder that is missing or closed to this account is the answer below. */ }
  return {
    problem: `${variable} is set to ${folder}, which is not a folder you can write to`,
    remedy: `Set ${variable} to an existing folder you can write to, or unset it, then run \`cotal update\` again.`,
  };
}

/** How the services came out of an update. `stayed`: a Manager was left on its earlier version, or an
 *  agent the update put to sleep did not wake, and nothing failed. `interrupted`: a Manager's move began and did not finish. */
export type ServicesOutcome = "done" | "stayed" | "interrupted";

/** Every step of an update that starts a service, and the one place such a step belongs.
 *
 *  What starts here keeps running after the update, so it gets the person's own temporary folder.
 *  The update deletes its private folder when it ends: a Manager that kept that folder could start no
 *  agent, and an agent it had already started would lose its launch files. */
export function updateServices(rt: UpdateRuntime, target: Record<string, unknown>, current: string, selfUpdate: boolean): Promise<ServicesOutcome> {
  return withCallerTemp(async () => {
    let outcome: ServicesOutcome = "done";
    if (rt.cutoverLegacyManagers) {
      const eligible = rt.hasEligibleLegacyCutover ? await rt.hasEligibleLegacyCutover(target) : true;
      if (eligible) {
        const cutover = await rt.cutoverLegacyManagers(target, current, (line) => rt.out(line), !selfUpdate);
        for (const line of cutover.userLines ?? []) rt.out(line);
        outcome = !cutover.ok ? "interrupted" : cutover.stayed ? "stayed" : "done";
      }
    }
    // WHERE THE SPLIT-DELIVERY REPAIR RUNS, decided here and nowhere else. Its own step over the
    // same local roots, because the state it repairs outlives the cut that made it and the cut does
    // not run again. It never decides the update's outcome.
    //
    // Not on the `--self` returns that find nothing newer and reconcile nothing. Those say so.
    // A `--self` run that does reach this pass runs the repair like any other, and that includes the
    // background updater when it has something to install or reconcile.
    //
    // Not on Windows, whose update returns before this pass. The state is made by the legacy Manager
    // cutover, which has never run on Windows, so no folder there holds it.
    if (rt.repairSplitDelivery) {
      const repair = await rt.repairSplitDelivery(target);
      for (const line of repair.userLines ?? []) rt.out(line);
    }
    return outcome;
  });
}
