/** The Manager's resume inventory: one schema and one strict, bounded parser, shared by the Manager that resumes
 *  agents and the CLI that admits their checkpoints, so both read the same document the same way. */
import { assertValidName, parseAgentUid, parseFixedOptions, parsePersonaEndpoints, parseShareSelection, rejectionText } from "@cotal-ai/core";
import { z } from "zod";
import { RESTORE_EXACT_RESUME_DOCUMENT } from "./maintenance-journal.js";
import { CommandFailure } from "./output.js";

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
    // Manager-recorded declaration of the exact connector build launched for this lifecycle.
    // Absent on old records means unknown and must not authorize instance-only credentials.
    staticManagerInstanceRoutes: z.literal(true).optional(),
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
    seatMode: z.enum(["structured", "first-run-structured"]).optional(),
    unresolvedLaunchOptionKeys: z.array(label).max(64).optional(),
  }),
  dependencies: z.array(path).max(16),
  spawner: z.string().min(1).max(256),
  spawnerLifecycleUid: lifecycleUid.optional(),
  authorityParent: z.string().min(1).max(256).optional(),
  startedAt: z.string().min(1).max(64),
  // The CHAT stream frontier at the preservation cut. Optional because an inventory written before
  // this field existed must still resume rather than be refused: its absence means no frontier was
  // recorded, as sessionStatePath's absence means no pointer.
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

/** The field schemas the Manager's seat records share with the resume inventory, under names that say so. */
export { agent as resumeAgentSchema, agentUid as resumeAgentUidSchema, digest as resumeDigestSchema, label as resumeLabelSchema };

/** The resume inventory as the schema reads it. The Manager reads it as its own interfaces. */
export type ResumeInventory = z.output<typeof inventory>;

function assertBounded(op: string, capBytes: number, value: unknown): void {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new Error(`${op} args must be JSON-serializable`);
  }
  if (encoded === undefined) throw new Error(`${op} args must be a JSON object`);
  if (Buffer.byteLength(encoded, "utf8") > capBytes) throw new Error(`${op} args exceed ${capBytes} bytes`);
}

function schemaError(op: string, error: z.ZodError): Error {
  return new Error(`${op}: ${error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
}

function parseBounded<T>(op: string, capBytes: number, schema: z.ZodType<T>, value: unknown): T {
  assertBounded(op, capBytes, value);
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw schemaError(op, parsed.error);
  return parsed.data;
}

/** Strict, bounded wire parser. Unknown fields are rejected so secrets cannot hitchhike in inventory. */
export function parseResumeControlArgs(value: unknown): { attemptId: string; inventory: ResumeInventory } {
  return parseBounded("resumePreserved", MAX_RESUME_CONTROL_BYTES, argsSchema, value);
}

/** The one parse of a resume document's inventory, for every reader that uses its fields. It applies the Manager's
 *  control parse, so a cut the CLI admits is one the Manager accepts. An entry with no lifecycle uid is refused by name,
 *  and an inventory the schema rejects is refused as unreadable: every release wrote both, so the document is not the
 *  one its cut wrote. A size or serialization failure and a rejected attempt id stay plain errors. */
export function parseResumeInventory(attemptId: string, inventory: unknown): ResumeInventory {
  const agents = (inventory as { agents?: unknown } | null)?.agents;
  const unidentified = Array.isArray(agents)
    ? agents.find((entry: { identity?: { lifecycleUid?: unknown } } | null) => typeof entry?.identity?.lifecycleUid !== "string")
    : undefined;
  if (unidentified !== undefined) {
    const name = typeof unidentified?.name === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(unidentified.name) ? unidentified.name : undefined;
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED",
      `${name === undefined ? "A retained agent" : `Retained agent "${name}"`} has no recorded identity, so it cannot be resumed. No retained agent was started.`,
      { remedy: RESTORE_EXACT_RESUME_DOCUMENT, ...(name === undefined ? {} : { target: { name } }) });
  }
  const args = { attemptId, inventory };
  assertBounded("resumePreserved", MAX_RESUME_CONTROL_BYTES, args);
  const parsed = argsSchema.safeParse(args);
  if (parsed.success) return parsed.data.inventory;
  const cause = schemaError("resumePreserved", parsed.error);
  if (!parsed.error.issues.every((issue) => issue.path[0] === "inventory")) throw cause;
  throw new CommandFailure("refused", "LIFECYCLE_BLOCKED",
    "The resume document kept with this maintenance cut does not hold a readable agent inventory, so its retained agents cannot be resumed. No retained agent was started.",
    { remedy: RESTORE_EXACT_RESUME_DOCUMENT, cause });
}

export function parseResumeCommitArgs(value: unknown): { attemptId: string } {
  return parseBounded("commitResume", MAX_RESUME_COMMIT_BYTES, commitArgsSchema, value);
}

export function parseResumeFinalizeArgs(value: unknown): { attemptId: string; durableCommitToken: string } {
  return parseBounded("finalizeResume", MAX_RESUME_COMMIT_BYTES, finalizeArgsSchema, value);
}
