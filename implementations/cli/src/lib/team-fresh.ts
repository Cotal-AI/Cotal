import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ensureDirNoSymlink, realDirNoSymlink, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { CommandFailure, canonicalRoot, protectedLocalDirectory, readLocalRecordSource } from "@cotal-ai/workspace";
import { z } from "zod";
import type { StackMode } from "./stack-journal.js";

const ID = /^[a-f0-9]{16}$/;
const MAX_BYTES = 256 * 1024;
const Summary = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("fresh-team-summary"),
  deploymentId: z.string().regex(ID),
  space: z.string().min(1),
  root: z.string().refine(isAbsolute),
  server: z.string().min(1),
  /** Added after the first summaries; absence never proves which daemon policy was requested. */
  authMode: z.enum(["open", "auth", "user"]).optional(),
  /** Initial broker PID only. It is not a live process or incarnation proof. Older summaries lack it. */
  brokerPid: z.number().int().positive().optional(),
  manifestPath: z.string().refine(isAbsolute),
  requestedAgents: z.array(z.string().min(1)),
  declaredChannels: z.array(z.string().min(1)),
  recordedAt: z.iso.datetime(),
  managerRequested: z.boolean(),
  controlPlaneReturned: z.boolean(),
  authServiceReturned: z.boolean(),
  /** null means open mode needs no daemon; absent on summaries written before this observation. */
  deliveryResponderBound: z.boolean().nullable().optional(),
  agentReadiness: z.literal("not-checked"),
});

export type FreshTeamSummary = z.infer<typeof Summary>;

const BootAttempt = z.strictObject({
  schemaVersion: z.literal(1), kind: z.literal("fresh-team-attempt"),
  deploymentId: z.string().regex(ID), space: z.string().min(1), root: z.string().refine(isAbsolute),
  server: z.string().min(1), authMode: z.enum(["open", "auth", "user"]).optional(), manifestPath: z.string().refine(isAbsolute), createdAt: z.iso.datetime(),
});
export type FreshTeamAttempt = z.infer<typeof BootAttempt>;

/** A returned summary settles only the same intent's target and completed startup commands;
 * an auth-mode responder that did not bind leaves it unsettled. A matched record never proves
 * current serving state or an agent join. */
export function freshTeamAttemptSettled(attempt: FreshTeamAttempt, summary: FreshTeamSummary | undefined): boolean {
  return Boolean(summary && summary.deploymentId === attempt.deploymentId && summary.space === attempt.space
    && summary.root === attempt.root && summary.server === attempt.server && summary.manifestPath === attempt.manifestPath
    && attempt.authMode !== undefined && summary.authMode === attempt.authMode
    && summary.controlPlaneReturned && summary.authServiceReturned
    && (attempt.authMode === "open" ? summary.deliveryResponderBound === null : summary.deliveryResponderBound === true));
}

const attemptFile = (dir: string, id: string) => join(dir, `team-boot-attempt-${id}.json`);

/** The files one boot read, for the next boot of the same stack to compare, and where its agents ran. It is a record of its
 *  own, under that boot's ID, because an earlier version refuses an attempt or a summary that has a field it does not know. */
const Inputs = z.strictObject({
  schemaVersion: z.literal(1), kind: z.literal("fresh-team-inputs"), deploymentId: z.string().regex(ID),
  /** The SHA-256 of the team file and of each persona file it names, by path. */
  sources: z.record(z.string(), z.string()),
  runtime: z.string().min(1),
  agents: z.array(z.string().min(1)),
  /** Whether a restarted Manager can take these agents back and end them. An earlier version recorded nothing about it. On
   *  an open space the mode decides instead, whatever this says. */
  takenBack: z.boolean().optional(),
});
export type FreshTeamInputs = z.infer<typeof Inputs>;
const inputsFile = (dir: string, id: string) => join(dir, `team-boot-inputs-${id}.json`);

export function writeFreshTeamInputs(root: string, inputs: FreshTeamInputs): void {
  const valid = Inputs.parse(inputs), dir = realDirNoSymlink(root, ".cotal");
  if (!dir) throw new Error("fresh boot inputs require a real prepared control directory");
  protectedLocalDirectory(dir);
  const body = JSON.stringify(valid, null, 2) + "\n";
  if (Buffer.byteLength(body) > MAX_BYTES) throw new Error("fresh boot inputs exceed their record limit");
  writeSecretFileCreateOnly(inputsFile(dir, valid.deploymentId), body);
}

/** The inputs of boot `id`, or undefined when they are missing, as after a boot of an earlier version, or unreadable. */
export function findFreshTeamInputs(root: string, id: string): FreshTeamInputs | undefined {
  try {
    const dir = realDirNoSymlink(root, ".cotal");
    if (!dir) return undefined;
    protectedLocalDirectory(dir);
    const inputs = Inputs.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readPrivate(inputsFile(dir, id)))));
    return inputs.deploymentId === id ? inputs : undefined;
  } catch { return undefined; }
}

/** Whether a stop, or the next Manager's stop, ends an agent that a Manager started in `runtime`: its seat record then names
 *  the seat's own process. The runtimes that open a tab in another program record none on Windows, nor does a runtime we don't
 *  know. On an open space no Manager takes an agent back, so only the built-in runtime ends its agents there. */
export const agentsTakenBack = (runtime: string, mode: StackMode): boolean =>
  runtime === "pty" || (mode !== "open" && (runtime === "tmux" || (process.platform !== "win32" && ["cmux", "orca", "herdr"].includes(runtime))));

/** Which tabs to close before the team of an earlier boot starts again, or undefined when a stop ends its agents. Where a
 *  restarted Manager can't take an agent back, it takes the agent's sign-in away and leaves the program open in its tab, so
 *  no later stop shows that the program ended. On an open space the agent has no sign-in and goes on in its tab. */
export function teamTabsToClose(inputs: FreshTeamInputs | undefined, mode: StackMode): string | undefined {
  if (!inputs) return `if this team's agents run in ${mode === "open" ? "tmux, " : ""}cmux, Orca or Herdr, they can keep running in their own tabs after a stop, so close those tabs first`;
  if (mode === "open" ? agentsTakenBack(inputs.runtime, mode) : inputs.takenBack ?? (inputs.runtime === "pty" || inputs.runtime === "tmux")) return undefined;
  if (!inputs.agents.length) return undefined;
  return `this team's agents run in ${inputs.runtime} and can keep running in their own tabs after a stop, so close those tabs first: ${inputs.agents.join(", ")}`;
}

const REFERENCE = ".runtime-ref";
/** The references among the space's seat records that have no seat record beside them. */
const leftReferences = (files: readonly string[]) => files.filter((file) => file.endsWith(REFERENCE) && file !== REFERENCE && !files.includes(`${file.slice(0, -REFERENCE.length)}.json`));

/** An agent that an earlier stop let go on, known only by the reference this stop wrote. */
export interface LeftAgent { name: string; /** Where it ran, or undefined when the reference doesn't say. */ runtime: string | undefined; path: string; bytes: Buffer }

/** The agents that an earlier stop let go on and that have no seat record. A folder that ran an open space can hold them, and
 *  so can one that lost a seat record. No Manager takes such an agent back, and nothing shows that its program ended. A
 *  reference that can't be read is refused by its path. */
export function findLeftAgents(root: string, space: string): LeftAgent[] {
  const dir = realDirNoSymlink(root, ".cotal", "seat-records", space);
  return !dir ? [] : leftReferences(readdirSync(dir)).sort().flatMap((file) => {
    const path = join(dir, file), bytes = readLocalRecordSource(path, MAX_BYTES, true);
    if (!bytes) return [];
    let kind: unknown;
    try { kind = (JSON.parse(bytes.toString("utf8")) as { kind?: unknown } | null)?.kind; } catch { /* It names no runtime. */ }
    return [{ name: file.slice(0, -REFERENCE.length), runtime: typeof kind === "string" && /^[\w.-]{1,64}$/.test(kind) ? kind : undefined, path, bytes }];
  });
}

/** What the operator should know about such an agent before a boot starts the team beside it. */
export const leftAgentText = ({ name, runtime, path }: LeftAgent): string =>
  `an earlier stop let the agent ${name} go on in ${runtime ?? "a runtime that its file does not name"}, and nothing shows that its program ended, so close it first (a yes removes its file ${path})`;

/** Remove the references of the agents that a boot named, under its lock and before it writes anything. Another stop can have
 *  let an agent go on since the boot looked. The operator was not asked about that one, so a reference that is new or has
 *  other bytes refuses, and every file stays. One that is gone by now needs nothing. */
export function removeLeftAgents(root: string, space: string, named: readonly LeftAgent[], retry: string): void {
  const now = findLeftAgents(root, space), unnamed = now.filter((agent) => !named.some((one) => one.path === agent.path && one.bytes.equals(agent.bytes)));
  if (unnamed.length) throw new CommandFailure("refused", "CONFLICT", "the agents left in this folder changed since this boot looked for them; nothing was started",
    { target: { root, space, agents: unnamed.map((agent) => agent.name) }, remedy: `retry with ${retry}, which names them` });
  for (const { path } of now) {
    try { rmSync(path, { force: true }); }
    catch (error) { throw new CommandFailure("refused", "PERMISSION_DENIED", `${path} could not be removed; nothing was started`, { cause: error, target: { path } }); }
  }
}

/** The last whole-stack stop that ended every agent its manager had. It is a record of its own, because an earlier version
 *  refuses a stack journal that has a field it does not know. */
const Stop = z.strictObject({ schemaVersion: z.literal(1), kind: z.literal("fresh-team-stop"), operation: z.string().min(1) });
const STOP_FILE = "team-boot-stopped.json";

/** Record under a root with a team boot that stop `operation` left no agent its manager had. Anything still in the space's seat
 *  records speaks against it: a sleeping agent, which no stop plan names and the next Manager brings back, or a retirement that
 *  is not finished. A reference without its seat record does not count here, because no later stop would remove it: the next
 *  boot finds that agent with {@link findLeftAgents} and asks. */
export function recordFreshTeamStop(root: string, space: string, operation: string): void {
  if (!listFreshTeamAttempts(root).valid.length) return;
  const seats = realDirNoSymlink(root, ".cotal", "seat-records", space), files = seats ? readdirSync(seats) : [];
  if (files.length > leftReferences(files).length) return;
  writeSecretFileAtomic(join(realDirNoSymlink(root, ".cotal")!, STOP_FILE), JSON.stringify(Stop.parse({ schemaVersion: 1, kind: "fresh-team-stop", operation }), null, 2) + "\n");
}

/** Whether the record of this same completed stop says that it ended every agent its manager had. A stop that was asked to
 *  end them counts no more than another: its manager may not have found one. Without a readable record, as after a stop by
 *  an earlier version, the answer is no. */
export function freshTeamAgentsEnded(root: string, stop: { id: string }): boolean {
  try {
    const dir = realDirNoSymlink(root, ".cotal");
    if (!dir) return false;
    protectedLocalDirectory(dir);
    return Stop.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readPrivate(join(dir, STOP_FILE))))).operation === stop.id;
  } catch { return false; }
}

/** The bytes of one of these records: an owned, private, bounded regular file. */
function readPrivate(path: string): Buffer {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) throw new Error("not an owned private bounded regular record file");
  const bytes = readFileSync(path);
  if (bytes.length > MAX_BYTES) throw new Error("record file changed or exceeds its limit");
  return bytes;
}

/** Publish one private intent before the launch spec or broker changes. A matching summary settles
 * the command's returned outcome; an intent without one remains a visible unknown, not authority
 * to retry or stop. The already prepared `.cotal` is fsynced before the first native effect. */
export function writeFreshTeamAttempt(root: string, attempt: FreshTeamAttempt): void {
  const valid = BootAttempt.parse(attempt);
  if (canonicalRoot(valid.root) !== canonicalRoot(root)) throw new Error("fresh boot attempt root changed before recording");
  const dir = realDirNoSymlink(root, ".cotal");
  if (!dir) throw new Error("fresh boot attempt requires a real prepared control directory");
  protectedLocalDirectory(dir);
  const body = JSON.stringify(valid, null, 2) + "\n";
  if (Buffer.byteLength(body) > MAX_BYTES) throw new Error("fresh boot attempt exceeds its record limit");
  const path = attemptFile(dir, valid.deploymentId);
  writeSecretFileCreateOnly(path, body);
  const file = openSync(path, "r");
  try { fsyncSync(file); } finally { closeSync(file); }
  const directory = openSync(dir, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function readAttempt(path: string, id: string, root: string): FreshTeamAttempt {
  const parsed = BootAttempt.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readPrivate(path))));
  if (!parsed.success || parsed.data.deploymentId !== id || canonicalRoot(parsed.data.root) !== canonicalRoot(root)) throw new Error("attempt schema, root or full deployment ID differs from its file");
  return parsed.data;
}

/** All root-local boot attempts. Invalid records remain visible and block any new fresh boot. */
export function listFreshTeamAttempts(root: string): { valid: FreshTeamAttempt[]; refused: { path: string; why: string }[] } {
  const dir = realDirNoSymlink(root, ".cotal");
  if (!dir) return { valid: [], refused: [] };
  protectedLocalDirectory(dir);
  const valid: FreshTeamAttempt[] = [], refused: { path: string; why: string }[] = [];
  for (const name of readdirSync(dir).filter((file) => file.startsWith("team-boot-attempt-") && file.endsWith(".json")).sort()) {
    const path = join(dir, name), id = name.slice("team-boot-attempt-".length, -5);
    try {
      if (!ID.test(id)) throw new Error("not a full fresh deployment ID");
      valid.push(readAttempt(path, id, root));
    } catch { refused.push({ path, why: "the fresh boot attempt is unreadable or does not match this root" }); }
  }
  return { valid, refused };
}

export function findFreshTeamAttempt(root: string, id: string): FreshTeamAttempt | undefined {
  if (!ID.test(id)) throw new Error("a fresh boot attempt requires its complete recorded run ID");
  const dir = realDirNoSymlink(root, ".cotal");
  if (!dir) return undefined;
  protectedLocalDirectory(dir);
  try { return readAttempt(attemptFile(dir, id), id, root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

/** A creation-only report of the native fresh boot command, not an additive ownership ledger.
 *  No agent incarnation, grant, live process or current broker health is inferred from it. */
export function writeFreshTeamSummary(root: string, summary: FreshTeamSummary): void {
  const valid = Summary.parse(summary);
  if (canonicalRoot(valid.root) !== canonicalRoot(root)) throw new Error("fresh team summary root changed before recording");
  const dir = ensureDirNoSymlink(root, ".cotal", "team-summaries");
  const body = JSON.stringify(valid, null, 2) + "\n";
  if (Buffer.byteLength(body) > MAX_BYTES) throw new Error("fresh team summary exceeds its record limit");
  protectedLocalDirectory(dir);
  const path = join(dir, `${valid.deploymentId}.json`);
  writeSecretFileCreateOnly(path, body);
  const file = openSync(path, "r");
  try { fsyncSync(file); } finally { closeSync(file); }
  const directory = openSync(dir, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function readSummary(path: string, name: string): FreshTeamSummary {
  const result = Summary.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readPrivate(path))));
  if (!result.success || result.data.deploymentId !== name) throw new Error("summary schema or full deployment ID does not match its file");
  return result.data;
}

export function findFreshTeamSummary(root: string, id: string): FreshTeamSummary | undefined {
  if (!ID.test(id)) throw new Error("a fresh deployment requires its complete recorded run ID");
  const dir = realDirNoSymlink(root, ".cotal", "team-summaries");
  if (!dir) return undefined;
  let record: FreshTeamSummary;
  try { record = readSummary(join(dir, `${id}.json`), id); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  if (canonicalRoot(record.root) !== canonicalRoot(root)) throw new Error("summary names a different root");
  return record;
}

/** Never read a source manifest or launch spec to infer what a fresh boot did. Invalid native
 *  summary files stay visible as refused, rather than disappearing from the inventory. A readable
 *  summary that names another root, as one does after its folder was moved or copied, is listed in
 *  `elsewhere`: it settles nothing here and reports only that root's earlier boot. */
export function listFreshTeamSummaries(root: string): { valid: FreshTeamSummary[]; refused: { path: string; why: string }[]; elsewhere: { path: string; deploymentId: string; root: string }[] } {
  const dir = realDirNoSymlink(root, ".cotal", "team-summaries");
  if (!dir) return { valid: [], refused: [], elsewhere: [] };
  const valid: FreshTeamSummary[] = [], refused: { path: string; why: string }[] = [], elsewhere: { path: string; deploymentId: string; root: string }[] = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".json") && !file.startsWith(".")).sort()) {
    const path = join(dir, name), id = name.slice(0, -5);
    let record: FreshTeamSummary;
    try {
      if (!ID.test(id)) throw new Error("not a full fresh deployment ID");
      record = readSummary(path, id);
    } catch { refused.push({ path, why: "the fresh launch summary is unreadable" }); continue; }
    if (canonicalRoot(record.root) === canonicalRoot(root)) valid.push(record);
    else elsewhere.push({ path, deploymentId: id, root: record.root });
  }
  return { valid, refused, elsewhere };
}

/** The other root a readable summary for this ID names, so a refusal can say where it was recorded.
 *  Undefined when there is no such summary or the inventory cannot be read. */
export function freshTeamSummaryRecordedElsewhere(root: string, id: string): string | undefined {
  try { return listFreshTeamSummaries(root).elsewhere.find((row) => row.deploymentId === id)?.root; }
  catch { return undefined; }
}
