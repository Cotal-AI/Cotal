/**
 * Apply helpers shared by `up -f` / `spawn -f`: turn a {@link PreparedManifest} into the artifacts
 * the launch needs — the channel-registry seed, the resolved launch spec (written for the manager's
 * `supervise --launch`), and the connector-availability preflight. No broker lifecycle here (that's
 * the command), so this stays reusable across both verbs.
 */
import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { ARTIFACTS_CAPABILITY, ensureDirNoSymlink, heldFileCapability, realDirNoSymlink, type AuthProvider, type ChannelConfig, type ChannelRegistryFile, type Connector, type MeshLaunchAgent, type MeshLaunchSpec } from "@cotal-ai/core";
import { CLI_USER_ACTOR, desktopAppPrograms, installedProviderPackage, preferredWindowsCodex, resolveOnPath } from "@cotal-ai/workspace";
import { materializeExtension } from "../../ext-loader.js";
import type { PreparedManifest } from "./preflight.js";
import type { PreparedAgent } from "./prepare.js";
import type { ResolvedChannel } from "./model.js";
import { seedBeforeLaunch } from "../../seed/launch.js";

/** A path-safe run id naming the transient `.cotal/run/<runId>/` dir and tying to the ledger. */
export function genRunId(): string {
  return randomBytes(8).toString("hex");
}

/** Stable content hash of the resolved launch fields — connector + behavior + ACLs. A change here
 *  means a re-declared running agent is stale/restart-required (drift detection). */
export function hashAgent(a: PreparedAgent): string {
  const stable = JSON.stringify({
    agent: a.agentType,
    // Preserve hashes of existing manifests that omit cwd. A directory change requires restart.
    ...(a.cwd !== undefined ? { cwd: a.cwd } : {}),
    // `none` is the default and keeps the pre-`continuity:` hash; switching to `exact` is a restart.
    ...(a.continuity === "exact" ? { continuity: a.continuity } : {}),
    model: a.model ?? null,
    variant: a.variant ?? null,
    // Sort keys so an identical option set hashes identically (map insertion order must not drift).
    launchOptions: a.launchOptions ? Object.fromEntries(Object.entries(a.launchOptions).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : null,
    ...(a.skills?.length ? { skills: a.skills } : {}),
    ...(a.operatingModel ? { operatingModel: a.operatingModel } : {}),
    role: a.role ?? null,
    body: a.body ?? null,
    // Only when set: a prompt-less agent must keep its pre-`prompt:` hash, or upgrading flips
    // every already-deployed manifest agent to stale.
    ...(a.prompt !== undefined ? { prompt: a.prompt } : {}),
    ...(a.events !== undefined ? { events: a.events } : {}),
    capabilities: [...a.capabilities].sort(),
    subscribe: [...a.policy.subscribe].sort(),
    allowSubscribe: [...a.policy.allowSubscribe].sort(),
    allowPublish: [...a.policy.allowPublish].sort(),
  });
  return createHash("sha256").update(stable).digest("hex").slice(0, 16);
}

/** Project a prepared agent into the resolved launch-spec form the manager consumes. */
function toLaunchAgent(a: PreparedAgent, files: TeamFiles | undefined): MeshLaunchAgent {
  // A list that already holds the permission, or sending, which covers opening, takes nothing from the starter.
  const given = a.starterFiles && files !== undefined && ![files.permission, ARTIFACTS_CAPABILITY].some((held) => a.capabilities.includes(held));
  const capabilities = given ? [...a.capabilities, files.permission] : a.capabilities;
  return {
    name: a.name,
    agent: a.agentType,
    cwd: a.cwd,
    ...(a.continuity === "exact" ? { continuity: a.continuity } : {}),
    role: a.role,
    model: a.model,
    variant: a.variant,
    launchOptions: a.launchOptions,
    ...(a.skills?.length ? { skills: a.skills } : {}),
    ...(a.operatingModel ? { operatingModel: a.operatingModel } : {}),
    description: a.description,
    body: a.body,
    prompt: a.prompt,
    events: a.events,
    capabilities: capabilities.length ? capabilities : undefined,
    ...(given && files.grant !== undefined ? { filesFromStarter: files.grant } : {}),
    subscribe: a.policy.subscribe,
    allowSubscribe: a.policy.allowSubscribe,
    allowPublish: a.policy.allowPublish,
    personaPath: a.persona,
    hash: hashAgent(a),
  };
}

/** What {@link teamFilePermission} answers: the permission and, for a signed-in person, the lifecycle of the grant it is from. */
export interface TeamFiles { permission: string; grant?: string }

/** The file permission a person hands to an agent they start that names no capabilities: the operator of a static
 *  mesh hands on sending and opening, a signed-in person what their own grant holds now. None on an open mesh, none
 *  where the grant cannot be read, and none from a managed agent that carries the person's actor name. */
export async function teamFilePermission(mode: string, user?: { provider: Pick<AuthProvider, "actorGrant">; dir: string; owner: string }): Promise<TeamFiles | undefined> {
  if (mode === "auth") return { permission: ARTIFACTS_CAPABILITY };
  if (mode !== "user" || !user) return undefined;
  const grant = await user.provider.actorGrant({ dir: user.dir, owner: user.owner, actor: CLI_USER_ACTOR }).catch(() => undefined);
  const permission = grant?.kind === "interactive" && grant.lifecycleUid !== undefined ? heldFileCapability(grant.scope) : undefined;
  return permission === undefined ? undefined : { permission, grant: grant!.lifecycleUid };
}

/** Build the launch spec the manager boots from. `owner` (user-auth meshes) is the logged-in
 *  operator every launched agent runs under — resolved by the caller at apply time. `files` is what
 *  {@link teamFilePermission} answered. It stays out of each agent's hash, so it makes no running agent stale. */
export function buildLaunchSpec(prepared: PreparedManifest, runId: string, owner?: string, files?: TeamFiles): MeshLaunchSpec {
  return {
    apiVersion: "cotal-launch/v1",
    space: prepared.manifest.space,
    runId,
    ...(owner ? { owner } : {}),
    agents: prepared.agents.map((agent) => toLaunchAgent(agent, files)),
  };
}

/** Write the launch spec to `<root>/.cotal/run/<runId>.json` (0600 — it carries persona text +
 *  policy) and return its path. A fresh run is exclusive-create (`wx`); a `spawn -f` re-apply reuses
 *  the runId, so `update` rewrites it atomically (temp-then-rename, exclusive temp — never follows a
 *  pre-planted symlink). Both refuse a symlinked `.cotal`/`run` parent. */
export function writeLaunchSpec(root: string, spec: MeshLaunchSpec, opts: { update?: boolean } = {}): string {
  const dir = ensureDirNoSymlink(root, ".cotal", "run");
  const path = join(dir, `${spec.runId}.json`);
  const body = JSON.stringify(spec, null, 2);
  if (opts.update) {
    const tmp = join(dir, `.${spec.runId}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } else {
    writeFileSync(path, body, { mode: 0o600, flag: "wx" });
  }
  return path;
}

/** The owner stamped on the launch spec of an earlier run, or undefined when that spec is gone, unreadable or names none. */
export function launchSpecOwner(root: string, runId: string): string | undefined {
  try {
    const dir = realDirNoSymlink(root, ".cotal", "run"), path = dir && join(dir, `${runId}.json`);
    if (!path || !lstatSync(path).isFile()) return undefined;
    const spec = JSON.parse(readFileSync(path, "utf8")) as Partial<MeshLaunchSpec>;
    return spec.runId === runId && typeof spec.owner === "string" && spec.owner ? spec.owner : undefined;
  } catch { return undefined; }
}

/** A channel's registry card (description/instructions/replay…) in the shape `seedChannelRegistry`
 *  writes. Oversize description/instructions are rejected at the write path. */
export function cardOf(ch: ResolvedChannel): ChannelConfig {
  return {
    ...(ch.description !== undefined ? { description: ch.description } : {}),
    ...(ch.instructions !== undefined ? { instructions: ch.instructions } : {}),
    ...(ch.replay !== undefined ? { replay: ch.replay } : {}),
    ...(ch.replayWindow !== undefined ? { replayWindow: ch.replayWindow } : {}),
    ...(ch.deliveryClass !== undefined ? { deliveryClass: ch.deliveryClass } : {}),
  };
}

/** The channel-registry seed (defaults + every per-channel card) — used by `up -f`, which owns the
 *  whole space. */
export function manifestToChannels(prepared: PreparedManifest): ChannelRegistryFile {
  const channels: Record<string, ChannelConfig> = {};
  for (const ch of prepared.manifest.channels) channels[ch.name] = cardOf(ch);
  return { ...(prepared.manifest.defaults ? { defaults: prepared.manifest.defaults } : {}), channels };
}

/** Preflight the connectors: MATERIALIZE every distinct connector type from the manifest (seeded or
 *  `ext add`ed — nothing static-imports them on the published binary) and require the programs that the
 *  Manager will look for: on PATH, or inside the maker's desktop app. Fail before any mutation (no fallback). Returns an error sentence, or "". */
export async function preflightConnectors(prepared: PreparedManifest): Promise<string> {
  const types = [...new Set(prepared.agents.map((a) => a.agentType))];
  // The connectors it reads are the ones `up` seeds, so an `up` that deferred its seed runs it here.
  if (types.length) await seedBeforeLaunch();
  const problems: string[] = [];
  for (const type of types) {
    let connector: Connector;
    try {
      connector = await materializeExtension<Connector>({ kind: "connector", name: type });
    } catch (e) {
      problems.push((e as Error).message);
      continue;
    }
    const codex = connector.name === "codex" ? preferredWindowsCodex() : undefined;
    const { missing, unread } = desktopAppPrograms({ name: connector.name, pkg: installedProviderPackage(connector) }, (connector.requires ?? []).filter((bin) => !resolveOnPath(bin === "codex" && codex ? codex : bin)));
    if (missing.length) problems.push(`${type} needs ${missing.join(", ")} on PATH`, ...unread);
    const variantUsers = prepared.agents.filter((a) => a.agentType === type && a.variant);
    if (variantUsers.length && !connector.supportsModelVariant)
      problems.push(`${type} does not support model variants (used by ${variantUsers.map((a) => a.name).join(", ")})`);
    const promptUsers = prepared.agents.filter((a) => a.agentType === type && a.prompt !== undefined);
    if (promptUsers.length && !connector.supportsPrompt)
      problems.push(`${type} does not support a kickoff prompt (used by ${promptUsers.map((a) => a.name).join(", ")})`);
    const exactUsers = prepared.agents.filter((a) => a.agentType === type && a.continuity === "exact");
    if (exactUsers.length && !(connector.supportsSessionReopen && connector.supportsSessionContinuation))
      problems.push(`${type} does not support exact session continuity (used by ${exactUsers.map((a) => a.name).join(", ")})`);
  }
  return problems.join("; ");
}
