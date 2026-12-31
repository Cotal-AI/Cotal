/**
 * What a removed agent is told at its next exchange (SPEC §10, "Removed agent"). Off by default.
 *
 * While a host has this on, removing a managed agent's grant leaves one file,
 * `<state dir>/removed-agents/<SHA-256 of the agent's secret>.json`, which names the agent and the time. Only a
 * caller that still holds the secret finds it. The file `on` in that folder is the switch for every process that
 * removes grants: a service started with the option writes it, a service started without deletes it before the records.
 *
 * No line logged here names a file, because the name is the digest of a secret.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertDerivedOwnerToken, assertLifecycleToken, assertValidOwnerToken, mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import type { ActorRow } from "./actor-row.js";

const FOLDER = "removed-agents", SWITCH = "on";
/** The state folders whose service in this process has this off. That holds also where the switch can't be deleted. */
const off = new Set<string>();
const KEYS = "actor,lifecycleUid,owner,removedAt,v";
/** A record counts for 29 days. With a sweep every 12 hours none lies there longer than 30. */
const KEEP_MS = 29 * 24 * 3_600_000;
const SWEEP_MS = 12 * 3_600_000;
/** A record dated further ahead than this was written while the clock was wrong. It does not count. */
const AHEAD_MS = 5 * 60_000;

/** The uniform refusal of an agent exchange. `noGrant` says that the secret matched no live grant. A grant that
 *  could not be read leaves it false. The caller is told neither. */
export class AgentExchangeRefusal extends Error {
  constructor(readonly noGrant: boolean) {
    super("agent exchange refused: unknown agent or wrong secret - if this agent should exist, respawn it (`cotal spawn`) to rotate its grant");
  }
}

interface RemovedAgent { owner: string; actor: string; lifecycleUid: string; removedAt: string }

const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException | null)?.code ?? "unreadable";

/** The folder, or undefined where there is none. Anything else under that name throws. */
function folderOf(dir: string): string | undefined {
  const folder = join(dir, FOLDER), st = lstatSync(folder, { throwIfNoEntry: false });
  if (st === undefined) return undefined;
  if (!st.isDirectory()) throw new Error("the removed agents store is not a directory");
  return folder;
}

function parse(text: string): RemovedAgent | undefined {
  try {
    const row = JSON.parse(text) as Record<string, unknown> | null;
    if (row === null || typeof row !== "object" || Object.keys(row).sort().join(",") !== KEYS || row.v !== 1) return undefined;
    const removedAt = new Date(row.removedAt as string).toISOString();
    if (removedAt !== row.removedAt) return undefined;
    return { owner: assertDerivedOwnerToken(row.owner as string), actor: assertValidOwnerToken(row.actor as string),
      lifecycleUid: assertLifecycleToken(row.lifecycleUid as string), removedAt };
  } catch { return undefined; }
}

/** One file: when it was made, and what it says unless it is damaged. Undefined only where there is no such file. */
function load(file: string): { at: number; record?: RemovedAgent } | undefined {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const record = fstatSync(fd).isFile() ? parse(readFileSync(fd, "utf8")) : undefined;
    return record === undefined ? { at: st.mtimeMs } : { at: Date.parse(record.removedAt), record };
  } catch (e) {
    return codeOf(e) === "ENOENT" ? undefined : { at: st.mtimeMs };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const counts = (at: number): boolean => { const age = Date.now() - at; return age >= -AHEAD_MS && age < KEEP_MS; };

const isOn = (dir: string, folder: string): boolean =>
  !off.has(resolve(dir)) && lstatSync(join(folder, SWITCH), { throwIfNoEntry: false })?.isFile() === true;

/** Record a removal under the digest the grant row holds, where the host has this on. A failure is logged and
 *  never stops the removal. */
export function recordRemovedAgent(dir: string, row: Pick<ActorRow, "owner" | "actor" | "lifecycleUid" | "tokenHash">): void {
  try {
    const folder = folderOf(dir);
    if (folder === undefined || !isOn(dir, folder) || row.lifecycleUid === undefined || !/^[0-9a-f]{64}$/.test(row.tokenHash ?? "")) return;
    writeSecretFileAtomic(join(folder, `${row.tokenHash}.json`),
      JSON.stringify({ v: 1, owner: row.owner, actor: row.actor, lifecycleUid: row.lifecycleUid, removedAt: new Date().toISOString() }));
  } catch (e) {
    console.error(`auth-service: the removal of an agent could not be recorded (${codeOf(e)}). Its grant is removed all the same, and it is told only that it was refused`);
  }
}

/** The answer to a caller whose secret matches no live grant, or undefined where it gets the uniform refusal. */
export function removedAgentAnswer(dir: string, caller: { owner: string; actor: string; digest: string }) {
  let found: ReturnType<typeof load>;
  try {
    const folder = folderOf(dir);
    if (folder === undefined) throw new Error("the removed agents store is missing");
    found = load(join(folder, `${caller.digest}.json`));
  } catch { found = { at: Date.now() }; }
  if (found === undefined || !counts(found.at)) return undefined;
  const { record } = found;
  if (record === undefined)
    return { status: 503, body: { code: "AGENT_STATE_UNAVAILABLE", error: "agent exchange refused: whether this agent was removed can't be checked right now" } };
  if (record.owner !== caller.owner || record.actor !== caller.actor) return undefined;
  const { lifecycleUid, removedAt } = record;
  return { status: 401, body: { code: "AGENT_REMOVED", lifecycleUid, removedAt,
    error: `agent exchange refused: this agent was removed at ${removedAt} - start it again if it should still run` } };
}

/** Delete every record in the folder that `which` picks. Throws at the end when one could not be deleted. */
function deleteFrom(folder: string, which: (found: NonNullable<ReturnType<typeof load>>) => boolean): void {
  let failed: string | undefined;
  for (const name of readdirSync(folder)) {
    if (name === SWITCH) continue;
    try {
      const file = join(folder, name), found = load(file);
      if (found !== undefined && which(found)) rmSync(file, { recursive: true, force: true });
    } catch (e) { failed ??= codeOf(e); }
  }
  if (failed !== undefined) throw Object.assign(new Error(`a record of a removed agent could not be deleted (${failed})`), { code: failed });
}

/** Delete the records of one owner, or of the whole space. A host that erases a person calls it after it removed
 *  that person's grants. A record that can't be read goes too, since it may name them. Throws when one may be left. */
export function eraseRemovedAgents(dir: string, whose: { owner: string } | "space"): void {
  const owner = whose === "space" ? undefined : assertDerivedOwnerToken(whose.owner);
  if (owner === undefined) return rmSync(join(dir, FOLDER), { recursive: true, force: true });
  const folder = folderOf(dir);
  if (folder !== undefined) deleteFrom(folder, ({ record }) => record === undefined || record.owner === owner);
}

/** Apply the host's choice to one space, now and every 12 hours: make the folder and delete what is due, or delete
 *  the folder. Returns what ends that. A failure is logged and stops nothing. */
export function openRemovedAgents(dir: string, on: boolean, log: (line: string) => void): () => void {
  const folder = join(dir, FOLDER);
  if (on) off.delete(resolve(dir)); else off.add(resolve(dir));
  const pass = () => {
    try {
      if (!on) {
        // The switch goes first: where an old record can't be deleted, nothing new is recorded all the same.
        if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) { mkSecretDir(folder); rmSync(join(folder, SWITCH), { recursive: true, force: true }); }
        return eraseRemovedAgents(dir, "space");
      }
      lstatSync(dir); // An erased space is not made again.
      mkSecretDir(folder);
      writeSecretFileAtomic(join(folderOf(dir)!, SWITCH), "");
      deleteFrom(folder, ({ at }) => !counts(at));
    } catch (e) { log(`auth-service: the records of removed agents could not be ${on ? "kept up" : "deleted"} (${codeOf(e)})`); }
  };
  pass();
  const timer = setInterval(pass, SWEEP_MS);
  timer.unref();
  return () => clearInterval(timer);
}
