import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertValidName, parseAgentUid, parseFixedOptions, parsePersonaEndpoints, parseShareSelection, rejectionText, writeSecretFileAtomic } from "@cotal-ai/core";
import { heldSeatRecordRemedies, seatRecordPath } from "@cotal-ai/workspace";
import { z } from "zod";
import type { ManagerResumeAgent, ManagerResumeInventory } from "./manager.js";

export const MAX_RESUME_CONTROL_BYTES = 512 * 1024;
export const MAX_RESUME_COMMIT_BYTES = 1024;
const TOKEN = /^[A-Za-z0-9_]+$/;
const SHA256 = /^[a-f0-9]{64}$/;

const token = z.string().min(1).max(128).regex(TOKEN, "must be a safe identity token");
const label = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, "must be a safe token");
const attemptId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, "must be a safe attempt token");
const short = z.string().max(512);
const path = z.string().min(1).max(4096);
const digest = z.string().regex(SHA256, "must be a lowercase SHA-256 digest");
const stringList = z.array(z.string().min(1).max(512)).max(256);
const fileRef = z.strictObject({ kind: z.literal("file"), path, sha256: digest });
const agentUid = z.string().superRefine((value, ctx) => {
  try { parseAgentUid(value); } catch (error) { ctx.addIssue({ code: "custom", message: rejectionText(error) }); }
}).optional();

// The original incarnation UID (`[a-z0-9]{26,32}`, mirrors core assertLifecycleToken). A resumed
// agent MUST recover it: its dm/dlv durables are keyed by it, so a fresh mint would orphan them.
const lifecycleUid = z.string().regex(/^[a-z0-9]{26,32}$/, "must be a lifecycle uid token");
const identity = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("open"), id: token, lifecycleUid }),
  z.strictObject({
    mode: z.literal("static"),
    id: token,
    lifecycleUid,
    credential: fileRef,
    // The SPEC 13.15 issuance the credential was minted under; a resumed static agent renews
    // under this generation, and a pre-issuance inventory carries none (its renewal refuses).
    // `listing` records that the ceiling carries the registry's endpoints row, so the renewal
    // mints that same ceiling; an incarnation spawned before the registry has none.
    issued: z.strictObject({ generation: z.string().regex(/^[a-f0-9]{32}$/), acceptedToken: z.string().regex(/^[a-f0-9]{32}$/), listing: z.literal(true).optional() }).optional(),
  }),
  z.strictObject({
    mode: z.literal("user"),
    owner: token,
    actor: token,
    lifecycleUid,
    actorToken: fileRef,
    sentinelCredential: fileRef,
    health: z.strictObject({ kind: z.literal("file"), path }),
  }),
]);

const source = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("persona"),
    ref: label,
    configPath: path,
    configSha256: digest,
  }),
  // An inline persona's seat, launched from its lifecycle's snapshot.
  z.strictObject({
    kind: z.literal("inline"),
    ref: label,
    configPath: path,
    configSha256: digest,
  }),
  z.strictObject({
    kind: z.literal("manifest"),
    runId: label,
    requested: label,
    hash: z.string().min(1).max(256).regex(/^[A-Za-z0-9]+$/),
    configPath: path,
    configSha256: digest,
    manifestSha256: digest,
  }),
]);

const agent = z.strictObject({
  space: label,
  name: label,
  // Absent when the seat kept its launch name, which every inventory written before the field means.
  displayName: z.string().superRefine((v, ctx) => {
    try { assertValidName(v); } catch (e) { ctx.addIssue({ code: "custom", message: (e as Error).message }); }
  }).optional(),
  role: label.optional(),
  identity,
  launch: z.strictObject({
    connector: label,
    runtime: label,
    cwd: path,
    source,
    model: short.optional(),
    variant: short.min(1).optional(),
    // Absent on a launch that chose no modes, which is every inventory written before the field.
    modes: z.record(z.string().min(1).max(128), z.union([z.boolean(), z.string().min(1).max(256)]))
      .refine((v) => Object.keys(v).length >= 1 && Object.keys(v).length <= 32, "must name 1 to 32 modes").optional(),
    subscribe: stringList.optional(),
    allowSubscribe: stringList,
    allowPublish: stringList.optional(),
    capabilities: z.array(z.string().min(1).max(256)).max(64).optional(),
    // The persona's endpoint commands as the seat was minted with them (SPEC 13.15), read under the
    // same rule a persona is, so renewal re-mints exactly these rows. Absent means none, which is
    // what every inventory written before the field describes.
    endpoints: z.array(z.strictObject({ endpoint: z.string(), commands: z.array(z.string()), instanceId: z.string().optional() })).optional()
      .superRefine((v, ctx) => {
        // Read under the persona's own rule, so a malformed or reserved retained entry is refused here.
        try { parsePersonaEndpoints(v, "launch"); } catch (e) { ctx.addIssue({ code: "custom", message: (e as Error).message }); }
      }),
    // Absent means OFF, and that is the field's meaning rather than a fallback: an inventory
    // written before the event plane existed describes a session that was not publishing one. A
    // required field here would refuse every inventory the previous version wrote, so an upgrade
    // that restarts the manager would lose the agents it was supposed to preserve.
    events: z.boolean().default(false),
    // Older inventories and seat records carry no payload choice. Preserve that absence so the
    // connector applies its publication default, while an explicit false survives a restart.
    eventPayloads: z.boolean().optional(),
    // Kept only when the spawn asked, so a record written before these fields reads as not asked.
    askPermissions: z.literal(true).optional(),
    reasoningEvents: z.literal(true).optional(),
    // A seat recorded before fixed options existed has none, and relaunches handing its seat `{}`.
    fixedOptions: z.record(z.string(), z.array(z.string())).optional()
      .superRefine((v, ctx) => {
        try { if (v !== undefined) parseFixedOptions(v, "launch.fixedOptions"); } catch (e) { ctx.addIssue({ code: "custom", message: (e as Error).message }); }
      }),
    // Start takes any declared server key as written, empty or long, so a bound per name here would
    // refuse to preserve an agent that launched. The args byte cap bounds the list.
    shareTools: z.array(z.string()).optional(),
    forkSource: z.string().min(1).max(4096).optional(),
    // Optional: a seat that was not resumed, or has not recorded its fork yet, has none, and an
    // inventory written before this field existed must still resume.
    resumed: z.strictObject({ source: z.string().min(1).max(4096), title: z.string().min(1).max(1024).optional(), transcriptSha256: digest }).optional(),
    sessionId: z.string().min(1).max(4096).optional(),
    // The connector's session pointer file. Optional because a seat whose connector declares no
    // continuation has none, and because an inventory written before this field existed must still
    // resume rather than be refused by a stricter reader.
    sessionStatePath: path.optional(),
    unresolvedLaunchOptionKeys: z.array(label).max(64).optional(),
  }),
  dependencies: z.array(path).max(16),
  spawner: z.string().min(1).max(256),
  authorityParent: z.string().min(1).max(256).optional(),
  startedAt: z.string().min(1).max(64),
  // The CHAT stream frontier at the preservation cut (issue #545). Optional because an inventory
  // written before this field existed must still resume rather than be refused, exactly as
  // sessionStatePath's absence means no pointer rather than a stricter refusal.
  backfillFloor: z.number().int().nonnegative().optional(),
});

const inventory = z.discriminatedUnion("version", [
  z.strictObject({
    version: z.literal("cotal-manager-resume/v3"),
    space: label,
    createdAt: z.string().min(1).max(64),
    agents: z.array(agent.extend({ agentUid })),
  }),
  z.strictObject({
    version: z.literal("cotal-manager-resume/v2"),
    space: label,
    createdAt: z.string().min(1).max(64),
    agents: z.array(agent),
  }),
  // v1 stored shareTools as the `--share-tools` flag string. A cut taken before the upgrade still
  // resumes: its selection is parsed here, once, into the list v2 carries.
  z.strictObject({
    version: z.literal("cotal-manager-resume/v1"),
    space: label,
    createdAt: z.string().min(1).max(64),
    agents: z.array(agent.extend({ launch: agent.shape.launch.extend({ shareTools: z.string().max(4096).optional() }) })),
  }).transform(({ agents, ...rest }) => ({
    ...rest,
    version: "cotal-manager-resume/v2" as const,
    agents: agents.map((a) => ({ ...a, launch: { ...a.launch, shareTools: parseShareSelection(a.launch.shareTools) } })),
  })),
]);

const argsSchema = z.strictObject({
  attemptId,
  inventory,
});
const commitArgsSchema = z.strictObject({
  attemptId,
});
const finalizeArgsSchema = z.strictObject({
  attemptId,
  durableCommitToken: z.string().regex(SHA256, "must be a lowercase 32-byte token"),
});

export interface ResumeControlArgs {
  attemptId: string;
  inventory: ManagerResumeInventory;
}

function parseBounded<T>(op: string, capBytes: number, schema: z.ZodType<T>, value: unknown): T {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new Error(`${op} args must be JSON-serializable`);
  }
  if (encoded === undefined) throw new Error(`${op} args must be a JSON object`);
  if (Buffer.byteLength(encoded, "utf8") > capBytes) throw new Error(`${op} args exceed ${capBytes} bytes`);
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Error(`${op}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
  return parsed.data;
}

/** Strict, bounded wire parser. Unknown fields are rejected so secrets cannot hitchhike in inventory. */
export function parseResumeControlArgs(value: unknown): ResumeControlArgs {
  return parseBounded("resumePreserved", MAX_RESUME_CONTROL_BYTES, argsSchema, value) as ResumeControlArgs;
}

export function parseResumeCommitArgs(value: unknown): { attemptId: string } {
  return parseBounded("commitResume", MAX_RESUME_COMMIT_BYTES, commitArgsSchema, value);
}

export function parseResumeFinalizeArgs(value: unknown): { attemptId: string; durableCommitToken: string } {
  return parseBounded("finalizeResume", MAX_RESUME_COMMIT_BYTES, finalizeArgsSchema, value);
}

/** A spawn's `supervise` restart budget. Admission and the seat record read this one rule, so a
 *  policy the record would refuse is never admitted and launched first. */
export const supervisePolicy = z.strictObject({ restarts: z.number().int().min(1), windowMs: z.number().int().min(1) });

/** What a successor manager needs to take back one seat this manager runs, should this manager's
 *  process end without stopping it: the seat's resume entry, and for a supervised seat the restart
 *  policy its spawn carried and the deaths already counted against it (#4094). One file per seat,
 *  written by the manager that runs it. The entry carries file references and digests only, never a
 *  secret value. */
const seatRecordV1 = z.strictObject({
  version: z.literal("cotal-seat-record/v1"),
  instanceId: z.string().min(1).max(256),
  supervise: supervisePolicy.optional(),
  crashes: z.array(z.number().int().nonnegative()).max(1024),
  agent,
});

const keeperEntry = z.strictObject({
  credentialId: z.string().min(1).max(256),
  holderPrincipal: z.string().min(1).max(256),
  exp: z.number().int().positive(),
});

const seatSleep = z.strictObject({
  at: z.number(),
  sessionId: z.string(),
  reopen: z.boolean(),
  sessionDigest: digest.optional(),
  wakeBy: z.number().optional(),
  keptUntil: z.number().optional(),
  reason: z.string().optional(),
  keepers: z.array(keeperEntry).max(64).optional(),
}).refine((sleep) => sleep.reopen || sleep.sessionDigest === undefined, {
  path: ["sessionDigest"], message: "requires reopen to be true",
}).refine((sleep) => sleep.keptUntil === undefined || (sleep.wakeBy !== undefined && sleep.wakeBy <= sleep.keptUntil), {
  path: ["wakeBy"], message: "required with keptUntil and must not be later than it",
});
const seatRecordV2 = seatRecordV1.extend({
  version: z.literal("cotal-seat-record/v2"),
  state: z.enum(["live", "asleep", "waking", "ended"]),
  agentUid,
  sleep: seatSleep.optional(),
  wakeProcess: z.strictObject({ boot: z.string().min(1), pid: z.number().int().positive(), start: z.string().regex(/^\d+$/) }).optional(),
}).refine((record) => (record.state === "asleep" || record.state === "waking") === (record.sleep !== undefined), {
  path: ["sleep"], message: "required on an asleep or waking seat and forbidden otherwise",
}).refine((record) => record.wakeProcess === undefined || record.state === "waking", {
  path: ["wakeProcess"], message: "allowed only during wake",
}).refine((record) => record.agent.identity.mode !== "static" || record.sleep?.wakeBy === record.sleep?.keptUntil, {
  path: ["sleep", "wakeBy"], message: "must equal keptUntil for a static-auth seat",
});

export type PersistedKeeperEntry = z.infer<typeof keeperEntry>;
export type SeatSleepRecord = z.infer<typeof seatSleep>;
type SeatRecordV1 = Omit<z.infer<typeof seatRecordV1>, "agent"> & { agent: ManagerResumeAgent };
export type SeatRecordV2 = Omit<z.infer<typeof seatRecordV2>, "agent"> & { agent: ManagerResumeAgent };
export type AsleepSeatRecord = Omit<SeatRecordV2, "state" | "sleep"> & { state: "asleep" | "waking"; sleep: SeatSleepRecord };
export type SeatRecord = (SeatRecordV1 & { state: "live"; agentUid?: undefined }) | SeatRecordV2;

export class HeldSeatRecordError extends Error {
  constructor(path: string, reason: string) {
    super(`seat record ${path} is held: ${reason}`);
  }
}

const heldDiagnostics = new WeakMap<object, Set<string>>();

export function heldSeatDiagnosticReported(manager: object, message: string): boolean {
  return heldDiagnostics.get(manager)?.has(message) ?? false;
}

export function reportHeldSeatRecord(manager: object, error: HeldSeatRecordError): void {
  let seen = heldDiagnostics.get(manager);
  if (!seen) heldDiagnostics.set(manager, seen = new Set());
  if (seen.has(error.message)) return;
  seen.add(error.message);
  console.error(`! ${error.message}`);
}

function seatRecordHold(record: SeatRecord): string | undefined {
  if (record.state === "asleep") return "it describes an asleep seat";
  if (record.state === "waking") return "its wake may have left a live process";
  if (record.agentUid === undefined) return undefined;
  if (record.state !== "ended") return "its agent ID cannot be verified";
  return "its ended agent ID cannot be verified for compaction. The record was kept and nothing was deleted. " +
    heldSeatRecordRemedies;
}

function sameSeatIdentity(left: SeatRecord["agent"]["identity"], right: SeatRecord["agent"]["identity"]): boolean {
  if (left.lifecycleUid !== right.lifecycleUid || left.mode !== right.mode) return false;
  return left.mode === "user"
    ? right.mode === "user" && left.owner === right.owner && left.actor === right.actor
    : right.mode !== "user" && left.id === right.id;
}

export { seatRecordPath };

/** Values can change at refresh; every object member must remain representable at the same path.
 * Arrays can grow or shrink, such as crash history. Check the shape of retained elements. */
function keepsSeatRecordMembers(before: unknown, after: unknown): boolean {
  if (Array.isArray(before)) return Array.isArray(after) &&
    before.slice(0, after.length).every((value, index) => keepsSeatRecordMembers(value, after[index]));
  if (!before || typeof before !== "object") return true;
  return !!after && typeof after === "object" && !Array.isArray(after) &&
    Object.entries(before).every(([key, value]) => Object.hasOwn(after, key) &&
      keepsSeatRecordMembers(value, (after as Record<string, unknown>)[key]));
}

function v1LiveFields(record: SeatRecord): unknown {
  const { state: _state, ...retained } = record;
  return { ...retained, version: "cotal-seat-record/v1" };
}

/** Destructive stop may remove only a plain live v2 file that v1 can fully describe. */
function seatRecordCanRemove(record: SeatRecord, lifecycleUid: string): boolean {
  if (record.state !== "live" || record.agentUid !== undefined || record.agent.identity.lifecycleUid !== lifecycleUid) return false;
  if (record.version === "cotal-seat-record/v1") return true;
  const fields = v1LiveFields(record);
  const v1 = seatRecordV1.safeParse(fields);
  return v1.success && keepsSeatRecordMembers(fields, JSON.parse(JSON.stringify(v1.data)));
}

/** Replace the record atomically, so a crash mid-write leaves the previous one. */
export function writeSeatRecord(root: string, record: SeatRecordV1): void {
  const path = seatRecordPath(root, record.agent.space, record.agent.name);
  const current = readSeatRecordIgnoringDamagedV1(root, record.agent.space, record.agent.name);
  if (current?.version === "cotal-seat-record/v2") {
    const reason = seatRecordHold(current);
    if (reason) throw new HeldSeatRecordError(path, reason);
    if (current.state === "live" &&
        (current.instanceId !== record.instanceId || !sameSeatIdentity(current.agent.identity, record.agent.identity)))
      throw new HeldSeatRecordError(path, "it describes a different live lifecycle");
  }
  // A version 1 record is always live. A released seat's record is the next Manager's only way back
  // to it, and a spawn may take the name while that seat is still held, so its record is not replaced.
  if (current?.version === "cotal-seat-record/v1" && !sameSeatIdentity(current.agent.identity, record.agent.identity))
    throw new HeldSeatRecordError(path, "it describes a different live lifecycle");
  const next = seatRecordV1.safeParse(record);
  if (!next.success) {
    if (current?.version === "cotal-seat-record/v2" && current.state === "live")
      throw new HeldSeatRecordError(path, "a version 1 refresh would drop a retained field");
    throw next.error;
  }
  const bytes = `${JSON.stringify(next.data)}\n`;
  if (current?.version === "cotal-seat-record/v2" && current.state === "live" &&
      !keepsSeatRecordMembers(v1LiveFields(current), JSON.parse(bytes)))
    throw new HeldSeatRecordError(path, "a version 1 refresh would drop a retained field");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSecretFileAtomic(path, bytes);
}

/** Undefined when no record exists. An unreadable v1 record is damage; a suspect newer record is held. */
export function readSeatRecord(root: string, space: string, name: string): SeatRecord | undefined {
  const path = seatRecordPath(root, space, name);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  const value: unknown = JSON.parse(text);
  const version = value && typeof value === "object" && "version" in value ? value.version : undefined;
  if (version !== undefined && version !== "cotal-seat-record/v1") {
    if (version !== "cotal-seat-record/v2")
      throw new HeldSeatRecordError(path, "unsupported version");
    const parsed = seatRecordV2.safeParse(value);
    if (!parsed.success)
      throw new HeldSeatRecordError(path, parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; "));
    if (parsed.data.agent.space !== space || parsed.data.agent.name !== name)
      throw new HeldSeatRecordError(path, "its agent space or name does not match the path");
    return parsed.data as SeatRecord;
  }
  const parsed = seatRecordV1.safeParse(value);
  if (!parsed.success)
    throw new Error(`seat record ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
  return { ...parsed.data, state: "live" } as SeatRecord;
}

/** A seat cannot start from an unsupported record or replace a sleeping or unverified linked seat. */
export function checkSeatRecordLaunch(root: string, space: string, name: string, lifecycleUid?: string): void {
  const record = readSeatRecordIgnoringDamagedV1(root, space, name);
  if (record?.version !== "cotal-seat-record/v2") return;
  checkV2SeatRecordLaunch(seatRecordPath(root, space, name), record, lifecycleUid);
}

export function checkV2SeatRecordLaunch(path: string, record: SeatRecord, lifecycleUid?: string): void {
  const exact = record.agent.identity.lifecycleUid === lifecycleUid;
  const reason = seatRecordHold(record) ?? (record.state === "ended"
    ? exact ? "it describes an ended lifecycle" : undefined
    : exact ? undefined : "it describes a different live lifecycle");
  if (reason) throw new HeldSeatRecordError(path, reason);
}

function readSeatRecordIgnoringDamagedV1(root: string, space: string, name: string): SeatRecord | undefined {
  try {
    return readSeatRecord(root, space, name);
  } catch (error) {
    if (error instanceof HeldSeatRecordError) throw error;
    return undefined;
  }
}

/** Remove the record of one incarnation. A record of another incarnation under the same name is left. */
export function removeSeatRecord(root: string, space: string, name: string, lifecycleUid: string): void {
  const path = seatRecordPath(root, space, name);
  const current = readSeatRecordIgnoringDamagedV1(root, space, name);
  if (current === undefined) {
    // An unreadable record names no incarnation, so it cannot be another one's: remove it.
    rmSync(path, { force: true });
    return;
  }
  if (seatRecordCanRemove(current, lifecycleUid)) rmSync(path, { force: true });
}

/** Write or update an asleep v2 seat record atomically for the same instance and lifecycle. */
export function writeAsleepSeatRecord(root: string, record: AsleepSeatRecord): void {
  const path = seatRecordPath(root, record.agent.space, record.agent.name);
  const current = readSeatRecordIgnoringDamagedV1(root, record.agent.space, record.agent.name);
  if (current?.version === "cotal-seat-record/v2") {
    if (current.agentUid !== undefined && current.agentUid !== record.agentUid)
      throw new HeldSeatRecordError(path, "its agent ID cannot be verified");
    if (current.instanceId !== record.instanceId || !sameSeatIdentity(current.agent.identity, record.agent.identity))
      throw new HeldSeatRecordError(path, `it describes a different ${current.state} lifecycle`);
  }
  const parsed = seatRecordV2.safeParse(record);
  if (!parsed.success)
    throw new Error(`asleep seat record ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSecretFileAtomic(path, `${JSON.stringify(parsed.data)}\n`);
}

/** Transition an asleep seat record back to live for the exact same instance and lifecycle after keeper fencing succeeds. */
export function clearAsleepSeatRecordToLive(root: string, record: SeatRecordV1 & { agentUid?: string }): void {
  const path = seatRecordPath(root, record.agent.space, record.agent.name);
  const current = readSeatRecordIgnoringDamagedV1(root, record.agent.space, record.agent.name);
  if (current?.version === "cotal-seat-record/v2") {
    if (current.instanceId !== record.instanceId || !sameSeatIdentity(current.agent.identity, record.agent.identity))
      throw new HeldSeatRecordError(path, `it describes a different ${current.state} lifecycle`);
    if (current.agentUid !== undefined || record.agentUid !== undefined) {
      const nextV2 = seatRecordV2.parse({
        ...record,
        version: "cotal-seat-record/v2",
        state: "live",
        agentUid: record.agentUid ?? current.agentUid,
      });
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeSecretFileAtomic(path, `${JSON.stringify(nextV2)}\n`);
      return;
    }
  }
  const nextV1 = seatRecordV1.parse(record);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSecretFileAtomic(path, `${JSON.stringify(nextV1)}\n`);
}

/** Remove an asleep seat record only after its keepers and lifecycle are verified retired. */
export function removeAsleepSeatRecord(root: string, space: string, name: string, instanceId: string, lifecycleUid: string): void {
  const path = seatRecordPath(root, space, name);
  const current = readSeatRecordIgnoringDamagedV1(root, space, name);
  if (!current) return;
  if (current.instanceId !== instanceId || current.agent.identity.lifecycleUid !== lifecycleUid) return;
  if (current.version === "cotal-seat-record/v2" && current.agentUid !== undefined) return;
  rmSync(path, { force: true });
}

/** The runtime reference of a seat a default stop released while it was still running. The seat
 *  record names the lifecycle. This file names the seat the next manager adopts, or retires once
 *  the runtime proves it gone. It carries no secret. */
const releasedSeatReference = z.strictObject({
  version: z.literal("cotal-released-seat/v1"),
  lifecycleUid: z.string().min(1).max(256),
  kind: label,
  id: z.string().min(1).max(512),
});

export type ReleasedSeatReference = z.infer<typeof releasedSeatReference>;

function releasedSeatReferencePath(root: string, space: string, name: string): string {
  return join(root, ".cotal", "seat-records", space, `${name}.runtime-ref`);
}

export function writeReleasedSeatReference(root: string, space: string, name: string, reference: ReleasedSeatReference): void {
  const path = releasedSeatReferencePath(root, space, name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSecretFileAtomic(path, `${JSON.stringify(releasedSeatReference.parse(reference))}\n`);
}

/** Undefined when this manager released no seat under that name. A file that does not parse throws. */
export function readReleasedSeatReference(root: string, space: string, name: string): ReleasedSeatReference | undefined {
  const path = releasedSeatReferencePath(root, space, name);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  const parsed = releasedSeatReference.safeParse(JSON.parse(text));
  if (!parsed.success)
    throw new Error(`released seat ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
  return parsed.data;
}

/** Remove the reference of one incarnation. A reference of another incarnation under the same name is left. */
export function removeReleasedSeatReference(root: string, space: string, name: string, lifecycleUid: string): void {
  const path = releasedSeatReferencePath(root, space, name);
  let current: ReleasedSeatReference | undefined;
  try {
    current = readReleasedSeatReference(root, space, name);
  } catch {
    rmSync(path, { force: true });
    return;
  }
  if (current?.lifecycleUid === lifecycleUid) rmSync(path, { force: true });
}
