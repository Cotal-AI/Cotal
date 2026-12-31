/**
 * Prepare stage — resolve each agent's effective launch identity + ACLs by merging its persona
 * (read from disk) with the manifest. Pure: it takes already-loaded {@link AgentDef}s so it stays
 * unit-testable; the fs/live I/O lives in {@link ./preflight.js}.
 *
 * Behavior fields (model/variant/role/description/body) are persona-default + manifest-override. Access is
 * governed by {@link PersonaPermissions}: under `reject` the manifest is the sole source; under
 * `include` a persona's own grants are inherited **only for channels the manifest does not declare**
 * (one authority per channel), concrete-only (wildcards rejected), and surfaced loudly.
 */
import { isConcreteChannel, resolveReadAcl, takesStarterFiles, type AgentDef } from "@cotal-ai/core";
import { mergeLaunchOptions, personaSkillChoice } from "@cotal-ai/workspace";
import type { AgentPolicy, ResolvedAgent } from "./model.js";
import type { ManifestIssue } from "./errors.js";

/** Persona grants that fall outside the manifest's channels (unmanaged credential scopes) + the
 *  capabilities inherited from the persona — the data the loud dry-run section renders. */
export interface InheritedScopes {
  subscribe: string[];
  allowSubscribe: string[];
  allowPublish: string[];
  capabilities: string[];
}

/** A non-fatal diagnostic to surface in dry-run / topology view. `loud` = call it out prominently
 *  (e.g. an agent with capabilities but no channel access). */
export interface AgentWarning {
  agent: string;
  message: string;
  loud?: boolean;
}

/** The fully resolved launch form for one agent — what the spawn path needs. */
export interface PreparedAgent {
  name: string;
  agentType: string;
  /** Manager-host directory, forwarded without resolving on the deploying machine. */
  cwd?: string;
  /** Session continuity mode, forwarded to the manager (which owns the session id). */
  continuity?: "none" | "exact";
  /** Persona file path (or undefined for an inline agent). */
  persona?: string;
  /** Effective values (manifest override ?? persona default). */
  model?: string;
  variant?: string;
  /** Effective opaque connector launch options (manifest merged per key over persona). */
  launchOptions?: Record<string, unknown>;
  skills?: string[];
  operatingModel?: AgentDef["operatingModel"];
  role?: string;
  description?: string;
  /** Effective persona body (manifest `instructions` REPLACES the file body; sole body for inline). */
  body?: string;
  /** Kickoff prompt auto-submitted at session start (manifest-only; personas carry none). */
  prompt?: string;
  /** Explicit event-plane choice. `false` is the declarative opt-out. */
  events?: boolean;
  /** Effective merged capabilities. */
  capabilities: string[];
  capabilitySource: "manifest" | "persona" | "none";
  /** Neither the manifest nor the persona names capabilities, so the agent takes the file permission of the person
   *  who starts the team. `capabilities: []` in either turns that off. */
  starterFiles: boolean;
  /** Effective merged per-channel ACLs (manifest + persona-undeclared under `include`). */
  policy: AgentPolicy;
  /** Persona grants outside manifest channels + inherited caps (empty under `reject`/inline). */
  inherited: InheritedScopes;
}

export interface PreparedResult {
  prepared: PreparedAgent;
  issues: ManifestIssue[];
  warnings: AgentWarning[];
}

/** Merge one resolved agent with its (optional) loaded persona, given the set of channel names the
 *  manifest declares. Returns the launch form plus any errors/warnings. */
export function prepareAgent(agent: ResolvedAgent, persona: AgentDef | undefined, declared: Set<string>): PreparedResult {
  const issues: ManifestIssue[] = [];
  const warnings: AgentWarning[] = [];
  const at: (string | number)[] = ["agents", agent.name];

  // Behavior: persona default, manifest override wins. Inline `instructions` REPLACE the body.
  const model = agent.model ?? persona?.model;
  const variant = agent.variant ?? persona?.variant;
  const launchOptions = mergeLaunchOptions(persona?.launchOptions, agent.launchOptions);
  const role = agent.role ?? persona?.role;
  const description = agent.description ?? persona?.description;
  const body = agent.instructions ?? persona?.persona;
  const { skills, operatingModel } = personaSkillChoice(persona);

  // Capabilities: manifest wins; else inherited from the persona only under `include`.
  let capabilities: string[] = [];
  let capabilitySource: PreparedAgent["capabilitySource"] = "none";
  if (agent.capabilities?.length) {
    capabilities = [...agent.capabilities];
    capabilitySource = "manifest";
  } else if (agent.personaPermissions === "include" && persona?.capabilities?.length) {
    capabilities = [...persona.capabilities];
    capabilitySource = "persona";
  }

  // A persona's endpoint commands (SPEC 13.15) have no slot in a manifest launch, so a persona that
  // lists them is refused by name rather than started without them, whatever personaPermissions says.
  if (persona?.endpoints !== undefined)
    issues.push({ message: `persona "${agent.persona}" lists \`endpoints\`, which a manifest launch does not hand on; start this agent with \`cotal spawn --detach\` instead`, path: at });
  if (agent.personaPermissions === "include" && persona?.channelAccess === "starter")
    issues.push({ message: `persona "${agent.persona}" uses channelAccess: starter; declare its channel permissions in the manifest without including persona permissions, or start it with \`cotal spawn\``, path: at });

  // Access. Start from the manifest-inverted policy (all its channels are declared by construction).
  const policy: AgentPolicy = {
    subscribe: [...agent.policy.subscribe],
    allowSubscribe: [...agent.policy.allowSubscribe],
    allowPublish: [...agent.policy.allowPublish],
  };
  const inherited: InheritedScopes = { subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] };

  if (agent.personaPermissions === "include" && persona) {
    const personaAllowSub = resolveReadAcl(persona.subscribe ?? [], persona.allowSubscribe);
    // Reject persona WILDCARD grants in v1 (they'd re-introduce wildcards via the persona file and
    // break the per-channel partition).
    for (const [field, list] of [["subscribe", persona.subscribe], ["allowSubscribe", personaAllowSub], ["allowPublish", persona.allowPublish]] as const)
      for (const ch of list ?? [])
        if (!isConcreteChannel(ch))
          issues.push({ message: `persona ${field} "${ch}" is a wildcard - not supported in v1 (declare concrete channels)`, path: at });

    // Persona grants apply ONLY to channels the manifest does not declare (manifest owns its own).
    const undeclared = (list: string[] | undefined) => (list ?? []).filter((c) => isConcreteChannel(c) && !declared.has(c));
    inherited.subscribe = undeclared(persona.subscribe);
    inherited.allowSubscribe = undeclared(personaAllowSub);
    inherited.allowPublish = undeclared(persona.allowPublish);
    inherited.capabilities = capabilitySource === "persona" ? capabilities : [];

    policy.subscribe = dedupe([...policy.subscribe, ...inherited.subscribe]);
    policy.allowSubscribe = dedupe([...policy.allowSubscribe, ...inherited.allowSubscribe]);
    policy.allowPublish = dedupe([...policy.allowPublish, ...inherited.allowPublish]);
  }

  // Defensive: the merged read set must stay within the merged read ACL.
  const missing = policy.subscribe.filter((c) => !policy.allowSubscribe.includes(c));
  if (missing.length)
    issues.push({ message: `merged subscribe [${missing.join(", ")}] not within allowSubscribe`, path: at });

  // Warn on an agent the manifest declares but never grants channel access — likely a typo, but
  // valid (a DM/control-only peer). Loud when it nonetheless carries capabilities.
  const noAccess = !policy.subscribe.length && !policy.allowSubscribe.length && !policy.allowPublish.length;
  if (noAccess)
    warnings.push({
      agent: agent.name,
      loud: capabilities.length > 0,
      message: capabilities.length
        ? `declared with capabilities [${capabilities.join(", ")}] but NO channel access (DM/control-only - a powerful non-channel grant)`
        : `declared but has no channel access from the manifest (DM/control-only unless a persona under \`include\` grants scopes)`,
    });

  return {
    prepared: {
      name: agent.name,
      agentType: agent.agentType,
      cwd: agent.cwd,
      continuity: agent.continuity,
      persona: agent.persona,
      model,
      variant,
      launchOptions,
      ...(skills?.length ? { skills: [...skills] } : {}),
      ...(operatingModel ? { operatingModel } : {}),
      role,
      description,
      body,
      prompt: agent.prompt,
      events: agent.events,
      capabilities,
      capabilitySource,
      // Under `reject` a persona hands on nothing, `fileAccess` included. A list it names still switches the default off.
      starterFiles: agent.capabilities === undefined && takesStarterFiles(agent.personaPermissions === "include" ? persona ?? {} : { capabilities: persona?.capabilities }),
      policy,
      inherited,
    },
    issues,
    warnings,
  };
}

function dedupe<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}
