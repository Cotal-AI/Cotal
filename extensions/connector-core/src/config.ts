import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { DEFAULT_SERVER, DEV_OWNER, LAUNCH_MATERIAL_ENV, MODEL_POLICY_ENV, assertValidName, brokerUrlHasUserinfo, discardLaunchMaterial, assertLifecycleToken, assertValidChannel, assertValidKind, channelInAllow, credsClaims, eventChannel, hasPinnedBaselineTurnPendingRoute, idFromCreds, isConcreteChannel, loadAgentFile, parseJoinLink, parsePersonaEndpoints, resolveReadAcl, type AgentDef, type EndpointKind, type FixedOptions, type PersonaEndpoint } from "@cotal-ai/core";
import { MCP_LOOK_AGAIN_ENV } from "./mcp-consent.js";
import { readMaterial } from "./session-env.js";
import { brokerLiveRightAsk } from "./live-rights-client.js";
import { seatGuidance } from "./skill-sync.js";
import { recoveredInbox } from "./agent-inbox-model.js";

/** Keyed beta intake — used when a `COTAL_FEEDBACK_KEY` is configured. */
export const FEEDBACK_URL = "https://broker.cotal.ai/v1/feedback";
/** Public hosted intake — used without a key; requires a contact email. */
export const PUBLIC_FEEDBACK_URL = "https://cotal.ai/v1/feedback";

/**
 * How a connector instance presents itself on the mesh. Everything is read from
 * the environment so the *launcher* (the manager spawning an agent, or a human
 * running `cotal join` / their own terminal) decides identity once and both the
 * MCP server and the lifecycle hooks inherit it.
 */
export interface AgentConfig {
  space: string;
  readonly [recoveredInbox]?: true;
  /** Stable agent id (nkey public key) from the launcher; falls back to a random
   *  uuid in the endpoint when absent (unmanaged sessions). */
  id?: string;
  /** Minted creds content, or a source that re-reads a managed seat's file for standing renewal. */
  creds?: string | (() => Promise<string>);
  /** The incarnation's lifecycle UID (SPEC §13.1) from the launcher (`COTAL_LIFECYCLE_UID`): the
   *  endpoint binds its lifecycle-keyed dm/dlv/chathist durables by it — the same exact names its
   *  credential pins, so a mismatch fails at the broker, never silently. */
  lifecycleUid?: string;
  /** The CHAT stream sequence this incarnation had reached before its preservation cut
   *  (`COTAL_BACKFILL_FLOOR`): the boot backfill reads only what came after it instead of the
   *  whole retained window. Absent on a fresh launch or when the manager holds no local space
   *  authority to read the frontier at the cut. */
  backfillFloor?: number;
  /** The accepted-row token of a static credential's issuance (SPEC 13.15, `COTAL_ACCEPTED_TOKEN`):
   *  the endpoint reads the issuer-bound generation under it and pins its caller rails. */
  acceptedToken?: string;
  /** Manager selected by the launcher. User-mode control calls request authority for this instance. */
  managerInstanceId?: string;
  /** What to read again before an MCP server from Cloud is added, as the Manager named it at launch. */
  mcpLookAgain?: string;
  /** The loaded static credential carries the launcher-pinned baseline self routes. Absent and false
   *  keep class-only credentials on their existing route. */
  staticManagerInstancePinned?: boolean;
  /** USER-MODE launch (a spawned agent on a user-auth mesh): the agent's owner+actor principal,
   *  the sentinel creds content it presents alongside its bearers, and the argv it EXECS for a
   *  fresh bearer (initial connect + every refresh — the exchange protocol stays behind that
   *  command). All four env vars come from the spawner together; mutually exclusive with creds.
   *  A host that runs agents in its own process passes `bearer` instead of `bearerCmd`. On that
   *  path manager operations require a separate `managerBearer` source. */
  userAuth?: { owner: string; actor: string; sentinelCreds: string } & (
    | { bearerCmd: string[]; bearer?: undefined; managerBearer?: undefined }
    | {
        bearer: () => Promise<string>;
        bearerCmd?: undefined;
        /** Obtain a fresh `manager-caller` bearer for this agent and the requested instance.
         *  With no instance, let the issuer select a manager or refuse with its candidates.
         *  Honor cancellation and keep secrets out of errors, which reach the caller. */
        managerBearer?: (opts: { managerInstanceId?: string; signal?: AbortSignal }) => Promise<string>;
      }
  );
  name: string;
  /** The display name the card starts with, when it differs from `name`: the name `set-name` last
   *  gave this seat, which its launcher restores on a restart (`COTAL_DISPLAY_NAME`). `name` stays
   *  the launch name, which in user mode is also the actor. */
  displayName?: string;
  /** Name the seat from its first message (`COTAL_AUTO_NAME`, SPEC 13.22). Off when the launcher
   *  restored a display name (`COTAL_DISPLAY_NAME`): the seat keeps the name it last showed. */
  autoName?: boolean;
  role?: string;
  description?: string;
  tags?: string[];
  /** The guidance of the agent's Operating Model for its role, and the owner's limits. Absent when the
   *  owner chose neither, and then no text about how to work reaches the agent from its list. */
  guidance?: string;
  /** Display-only metadata from unmodelled agent-file frontmatter keys (for example `theme`).
   *  Connector-owned keys such as `connector` and `model` are overlaid later and cannot be spoofed here. */
  meta?: Record<string, string>;
  /** Control-plane capabilities this session declares (from the agent file's `capabilities:`); today
   *  only `spawn`. Used to gate the manager-op tools (cotal_spawn / cotal_persona / cotal_personas) so the advertised
   *  surface matches what the agent can actually invoke. The auth layer is the real boundary on any
   *  AUTHED mesh ({@link isAuthed} — static creds or user-mode); open mode carries no identity plane,
   *  so the gate is permissive there. Same file the manager minted creds from, so the tool gate
   *  mirrors the wire grant exactly. */
  capabilities?: string[];
  /** The current connection can ask for one right. Only the live service discovery sets this. */
  liveRightsAsk?: boolean;
  /** Set by the host for a connection admitted to the dedicated file ingress. */
  mediatedArtifacts?: true;
  channelProfile?: "service-checked";
  /** Supplied by a host only for a connection whose issuer enables requests. Never read from env. */
  liveRightAskTransport?: import("./live-rights-client.js").LiveRightAskTransport;
  /** The host admits file and manager calls through live request ingress on this connection. */
  mediatedCapabilityIngress?: true;
  /** The issued profile admitting dedicated Manager starts on the session's connection. */
  mediatedManagerIngress?: true;
  checkedEndpointIngress?: true;
  /** Credential scope for Manager tools that have no dedicated live request route. */
  standingManagerCapabilities?: readonly string[];
  /** The endpoint commands this session was handed at launch. A launcher always writes
   *  `COTAL_ENDPOINTS`, `[]` included; only a session started with no such variable reads the agent
   *  file's `endpoints:`. Launch metadata, not a reading of the credential: `cotal_endpoints` lists
   *  what the credential's grants cover. */
  endpoints?: PersonaEndpoint[];
  servers: string;
  /** The *active* read set — channels this agent actually subscribes to (read). May include
   *  wildcard subtrees (`team.>`). Maps to the endpoint's live filter. ⊆ {@link allowSubscribe}. */
  subscribe: string[];
  /** The read ACL — channels this agent *may* read (auth mode → broker-enforced). Defaults to
   *  {@link subscribe}. Bounds runtime `cotal_join`. */
  allowSubscribe: string[];
  /** The post ACL — channels this agent may post to (auth mode → the minted publish ACL).
   *  **Default-deny** (empty): publishing must be declared. Informational only here; the broker
   *  enforces it under auth. */
  allowPublish: string[];
  /** A conversation gateway's connection is not a managed seat. Native personal participation may
   *  temporarily arm its turn relay through an exact, expiring host-authorized lease, but this flag
   *  still denies managed-seat custody such as self stop. */
  turnRelay?: false;
  /** The trusted registration requires this session's event plane. */
  eventsRequired?: boolean;
  /** Trusted or explicit local decision to retain status without tool payloads. */
  eventPayloadsWithheld?: boolean;
  /** The launcher asked the harness to ask before it uses a tool (launch material only). */
  askPermissions?: boolean;
  /** The launcher asked for the model's reasoning on the event plane (launch material only). */
  reasoningEvents?: boolean;
  /** What the launcher allows the owner to choose for each widening setting (launch material only,
   *  SPEC 13.22 Settings). A setting it does not name stays as launched. See `widenRefusal` in core. */
  fixedOptions?: FixedOptions;
  /** Per-channel attention DEFAULTS (operator, one-way from the agent file): channels to receive but
   *  never wake on ({@link quiet}) / to drop on receive ({@link muted}). Seeds {@link MeshAgent}'s
   *  runtime map; the runtime never writes them back. Concrete channels within {@link allowSubscribe}.
   *  Optional (absent ⇒ none), like the other discovery fields. */
  quiet?: string[];
  muted?: string[];
  kind: EndpointKind;
  /** The host connector this session runs under (`claude` / `opencode` / `hermes`). Set by the
   *  connector itself, never from user config — it rides the {@link AgentCard.meta}.connector on
   *  the wire as display-only discovery metadata (which harness an agent uses). */
  connector?: string;
  /** Buffer a live channel message that replies to another message (it carries `replyTo`) as
   *  pull-only unless it `@mention`s this seat. Set by the connector itself, for a host that posts
   *  every turn's output back to the channel the turn came from as a reply to the message that
   *  started it (Hermes): without it, two such seats on one channel start a turn on each other's
   *  output and never stop. */
  channelRepliesPullOnly?: boolean;
  /** Model the host runs this agent on (e.g. `claude-opus-4`), from `COTAL_MODEL`: the value the
   *  launcher resolved and the connector rendered, never a later read of the agent file. Rides
   *  {@link AgentCard.meta}.model as display-only discovery metadata; omitted when the operator
   *  didn't pin one (the harness default isn't knowable from here). */
  model?: string;
  /** Connector-defined model variant (for example reasoning effort), from `COTAL_VARIANT`, set the
   *  same way as {@link model}. Display-only discovery metadata. */
  variant?: string;
  /** The role whose `modelPolicy` this agent launched under, from `COTAL_MODEL_POLICY`
   *  ({@link MODEL_POLICY_ENV}). The policy is judged at launch, so the agent refuses `set-model`. */
  modelPolicy?: string;
  token?: string;
  user?: string;
  pass?: string;
  tls: boolean;
  /** Optional beta-feedback key — routes feedback to the keyed intake at {@link FEEDBACK_URL};
   *  without it, feedback goes to the public {@link PUBLIC_FEEDBACK_URL}. */
  feedbackKey?: string;
  /** Optional intake URL override (`COTAL_FEEDBACK_URL`) for self-hosted intakes. */
  feedbackUrl?: string;
  /** Durable-consumer `ack_wait` in ms (how long an un-acked chat message waits before JetStream
   *  redelivers). Threaded straight to the endpoint; defaults to its 60s when unset. INTERNAL/TEST-ONLY:
   *  deliberately NOT parsed from env by `configFromEnv` — a test shortens it to observe redelivery /
   *  ack-commit in seconds; normal launches should not tune durability from connector config. */
  ackWaitMs?: number;
}

/**
 * Does this session's broker ENFORCE its grants?
 *
 * Named for what it means, not for the cases it happens to cover today, because the cases have
 * grown once already and the rename is the part that gets skipped. It mirrors `CotalEndpoint`'s own
 * private `authed` — "the gate every open-vs-auth branch keys on" — so connector-core and core
 * cannot drift on the question of what an authenticated session is; when a third identity plane
 * lands, this expression is the one place it has to be added.
 *
 * TWO PLANES TODAY, and they are mutually exclusive by construction: a launch carries static creds
 * OR a user-mode bearer, refused as a pair at parse (above), at launch (`materialEnv`) and at
 * connect (the endpoint). So `!config.creds` is NOT "open mode" — on a user-auth agent it is always
 * true, which is what made the advertised tool surface claim manager-op tools to every agent on a
 * user-auth mesh.
 *
 * `token` / `user` / `pass` are deliberately NOT here. Soft-shared NATS auth off a join link carries
 * no owner+actor grant and no per-agent publish ACL, so the broker gates nothing per agent for it;
 * core groups it with open mode for exactly that reason. Counting it as authenticated would hide
 * tools an agent can genuinely call, which is the same untruth in the other direction.
 */
export function isAuthed(config: Pick<AgentConfig, "creds" | "userAuth">): boolean {
  return Boolean(config.creds) || Boolean(config.userAuth);
}

function splitList(v: string | undefined): string[] {
  if (!v) return [];
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** `COTAL_ENDPOINTS`, the JSON list the launcher wrote, read under the persona field's own rule. A
 *  value that is not a list, empty or `null` included, is refused rather than read as absent. */
function endpointsEnv(v: string): PersonaEndpoint[] {
  let raw: unknown;
  try {
    raw = JSON.parse(v);
  } catch {
    raw = undefined;
  }
  if (!Array.isArray(raw)) throw new Error("COTAL_ENDPOINTS: expected the JSON list the launcher writes");
  return parsePersonaEndpoints(raw, "COTAL_ENDPOINTS")!;
}

/** A launcher-resolved list: `undefined` only when the variable is unset. A set but empty one
 *  overrides the persona list. */
function envList(v: string | undefined): string[] | undefined {
  return v === undefined ? undefined : splitList(v);
}

/** A boolean `COTAL_*` flag with a value outside its spellings. Its own type because the message is
 *  only the variable and the operator's value, so a host that hides unclassified startup errors can
 *  still show it. */
export class EnvFlagError extends Error {}

/** One boolean `COTAL_*` flag: `1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off` in any case, and
 *  `undefined` when unset or blank so the caller keeps its own default. Any other value throws,
 *  because reading it as off starts the session with the feature quietly disabled. */
export function envFlag(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const value = env[name]?.trim();
  if (!value) return undefined;
  if (/^(1|true|yes|on)$/i.test(value)) return true;
  if (/^(0|false|no|off)$/i.test(value)) return false;
  throw new EnvFlagError(`COTAL config: ${name} must be 1/true/yes/on or 0/false/no/off, got "${env[name]}"`);
}

/**
 * Drop the reference to the launch material once this process has read it.
 *
 * Only correct where the caller is the process that RUNS THE SESSION'S TOOL CALLS and nothing starts
 * later that has to read the material again. That is pi and the codex host, whose sessions run in the
 * seat process, and the OpenCode plugin, which runs inside the `opencode serve` process the seat shim
 * starts (the server is also what executes the tool calls, so the shim keeping the reference costs
 * nothing). There the descendants that would otherwise inherit the reference are the session's own
 * tool calls, and after this they inherit nothing at all. It is NOT correct for the Claude connector, whose readers are short-lived child processes
 * (the MCP server, each lifecycle hook) that start after the session is already running and would
 * find the reference gone.
 */
export function scrubLaunchMaterial(env: NodeJS.ProcessEnv = process.env): void {
  const path = env[LAUNCH_MATERIAL_ENV]?.trim();
  delete env[LAUNCH_MATERIAL_ENV];
  // UNLINK IT TOO, where there is provably no later reader. Dropping the pointer stops the reference
  // being inherited; deleting the file stops a same-uid process finding it by any other means, which
  // is the one part of the residual boundary that CAN be closed here. It is the only place in this
  // change where the honest limit gets smaller rather than better documented.
  //
  // Best-effort on purpose, and this is the one swallowed error in the file. The scrub has already
  // succeeded by the time this runs: throwing here would turn a tidy-up failure (a read-only tmpdir,
  // a file already reaped) into a failed session, and the state it would fail into is exactly the
  // state every launch had before this line existed.
  // The removal itself lives beside the writer, in core, because deciding what is safe to delete
  // needs the rules the writer used, and a second copy of those rules here is how a cleanup ends up
  // deleting something it did not create. See discardLaunchMaterial: the file always goes, the
  // private directory only when it is provably this module's own, and never recursively.
  if (path) discardLaunchMaterial(path);
}

/** The launcher's `COTAL_BACKFILL_FLOOR`, a non-negative stream sequence, or undefined when it set
 *  none. Anything else is a broken launcher and throws. */
function backfillFloorFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  const backfillFloorRaw = env.COTAL_BACKFILL_FLOOR?.trim() || undefined;
  let backfillFloor: number | undefined;
  if (backfillFloorRaw !== undefined) {
    const n = Number(backfillFloorRaw);
    if (!Number.isInteger(n) || n < 0)
      throw new Error(`COTAL config: COTAL_BACKFILL_FLOOR must be a non-negative integer stream sequence, got "${backfillFloorRaw}" (a broken launcher, not a mode)`);
    backfillFloor = n;
  }
  return backfillFloor;
}

/** Read the launcher address and choose routing from the credential's claims. The broker's verified
 * rows remain the authority: this bit only chooses an attempted route, never authorizes or retries it. */
function staticManagerRouteFromEnv(
  env: NodeJS.ProcessEnv,
  initialCreds: string | undefined,
): Pick<AgentConfig, "managerInstanceId" | "staticManagerInstancePinned"> {
  const managerInstanceId = env.COTAL_MANAGER_INSTANCE?.trim() || undefined;
  if (managerInstanceId !== undefined) assertLifecycleToken(managerInstanceId, "COTAL_MANAGER_INSTANCE");
  const rows = initialCreds === undefined ? [] : credsClaims(initialCreds).nats?.pub?.allow ?? [];
  const pinned = managerInstanceId !== undefined && hasPinnedBaselineTurnPendingRoute(rows, managerInstanceId);
  return { managerInstanceId, ...(pinned ? { staticManagerInstancePinned: true } : {}) };
}

/** Build an {@link AgentConfig} from `COTAL_*` environment variables. Two refs
 *  fill many fields at once: `COTAL_LINK` (cotal://token@host/space) supplies the
 *  *where* (server, auth, space); `COTAL_AGENT_FILE` (.cotal/agents/<name>.md)
 *  supplies the *who* (name, role, kind, channels, description, tags).
 *  Individual `COTAL_*` vars override both. Identity is NOT silently defaulted
 *  unless a link is present — guard with {@link hasIdentity} first. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const link = env.COTAL_LINK?.trim() ? parseJoinLink(env.COTAL_LINK.trim()) : undefined;
  const def: AgentDef | undefined = env.COTAL_AGENT_FILE?.trim()
    ? loadAgentFile(env.COTAL_AGENT_FILE.trim())
    : undefined;
  const name = env.COTAL_NAME?.trim() || def?.name || (link ? userInfo().username : undefined);
  if (!name)
    throw new Error("COTAL_NAME, COTAL_AGENT_FILE or COTAL_LINK is required — a Cotal session needs an explicit identity from its launcher");
  const displayName = env.COTAL_DISPLAY_NAME || undefined;
  if (displayName !== undefined) {
    try {
      assertValidName(displayName);
    } catch (e) {
      throw new Error(`COTAL config: COTAL_DISPLAY_NAME: ${(e as Error).message}`);
    }
  }
  // Read set: env > persona file > join link. No implicit channel at the end of that chain — a
  // session whose launcher, persona and link all name none joins none (DM-reachable, not on `general`).
  const resolvedSubscribe = envList(env.COTAL_SUBSCRIBE) ?? def?.subscribe ?? link?.channels ?? [];
  const launcherAllowSub = envList(env.COTAL_ALLOW_SUBSCRIBE);
  // Resolved against the FINAL read set, not the file's: an env `COTAL_SUBSCRIBE` can replace the
  // persona's list, and the loader only checked the file against itself.
  let resolvedAllowSub: string[];
  try {
    resolvedAllowSub = resolveReadAcl(resolvedSubscribe, launcherAllowSub ?? def?.allowSubscribe);
  } catch (e) {
    throw new Error(`COTAL config: ${(e as Error).message}`);
  }
  const resolvedAllowPub = envList(env.COTAL_ALLOW_PUBLISH) ?? def?.allowPublish ?? [];
  // Reject channel names the wire layer would rewrite (env overrides bypass the file loader's check).
  for (const ch of [...resolvedSubscribe, ...resolvedAllowSub, ...resolvedAllowPub]) assertValidChannel(ch);
  // Per-channel attention defaults (env > agent-file). Re-validate here too — the loader checked them
  // against the file's read set, but an env override of allowSubscribe could have moved that boundary:
  // each must be a concrete channel within the (resolved) read ACL (allowSubscribe), and quiet/muted disjoint.
  const qEnv = splitList(env.COTAL_QUIET), mEnv = splitList(env.COTAL_MUTED);
  // A persona may name preferences for channels that the launch does not grant.
  const personaAttention = (channels: string[] = []) => launcherAllowSub === undefined
    ? channels : channels.filter((channel) => channelInAllow(resolvedAllowSub, channel));
  const resolvedQuiet = qEnv.length ? qEnv : personaAttention(def?.quiet);
  const resolvedMuted = mEnv.length ? mEnv : personaAttention(def?.muted);
  const bothModes = resolvedQuiet.filter((c) => resolvedMuted.includes(c));
  if (bothModes.length) throw new Error(`COTAL config: channel(s) [${bothModes.join(", ")}] are in both quiet and muted`);
  for (const [field, chans] of [["quiet", resolvedQuiet], ["muted", resolvedMuted]] as const)
    for (const ch of chans) {
      assertValidChannel(ch);
      if (!isConcreteChannel(ch)) throw new Error(`COTAL config: ${field} channel "${ch}" must be concrete (no wildcard)`);
      if (!channelInAllow(resolvedAllowSub, ch))
        throw new Error(`COTAL config: ${field} channel "${ch}" is not within allowSubscribe [${resolvedAllowSub.join(", ")}]`);
    }
  // CONNECTION MATERIAL. A launcher-spawned seat gets it as a private file it is pointed at; a
  // hand-driven session (an operator's own `claude` with the plugin, a custom launcher) still sets
  // the documented COTAL_CREDS/COTAL_SERVERS/... variables itself. Both carriers together is a
  // BROKEN LAUNCH, not a precedence question: two sources of identity for one session is exactly
  // the ambiguity that ends with a seat connected as something nobody chose, so it throws.
  const material = readMaterial(env);
  // The client would drop a user and password from the URL, and the session would then fail
  // authorization with nothing saying why, or print them back in a not-connected line.
  if (env.COTAL_SERVERS?.trim() && brokerUrlHasUserinfo(env.COTAL_SERVERS))
    throw new Error("COTAL config: COTAL_SERVERS must not embed credentials; name the broker URL without user:password@, and pass the credential in COTAL_CREDS, COTAL_TOKEN or a COTAL_LINK");
  const credsPath = material?.creds ?? env.COTAL_CREDS?.trim();
  // Read once to pin the connection identity at boot, then preserve the FILE as the endpoint's
  // standing-renewal source. Every later read is checked against this id by CotalEndpoint, so a
  // re-sign can extend the JWT window but can never swap the seat's nkey.
  const initialCreds = credsPath ? readFileSync(credsPath, "utf8") : undefined;
  const credsId = initialCreds ? idFromCreds(initialCreds) : undefined;
  // An unbounded cred has no renewal point. Preserve it as the endpoint's documented static-string
  // shape instead of manufacturing a standing-renewal source that core must refuse.
  const boundedCreds = initialCreds !== undefined && typeof credsClaims(initialCreds).exp === "number";
  const declaredId = env.COTAL_ID?.trim() || undefined;
  if (declaredId && credsId && declaredId !== credsId)
    throw new Error(`COTAL config: COTAL_ID ${declaredId} != creds identity ${credsId} - they must be the same nkey`);
  // USER-MODE identity: all-or-nothing — a partial set means a broken launcher, and connecting
  // with half an identity (or silently falling back to open) is exactly the U10 hazard.
  const { userVars, userSet } = launchUserVars(material, env);
  if (userSet && credsPath)
    throw new Error("COTAL config: COTAL_CREDS (static auth) and COTAL_OWNER/... (user-mode auth) are mutually exclusive");
  // FAIL-FAST at parse (SPEC 13.1): an AUTHED mesh agent (static creds OR user-mode) is a
  // consuming, presence-registering endpoint whose dm/dlv/chathist durable names are lifecycle-
  // keyed, so the launcher-minted uid is part of the identity set - a launch without it would
  // only die later at the endpoint's fail-before-presence gate with a worse operator signal.
  // Open mode stays uid-less here (the endpoint self-mints its per-session identity).
  const lifecycleUid = env.COTAL_LIFECYCLE_UID?.trim() || undefined;
  const backfillFloor = backfillFloorFromEnv(env);
  const acceptedToken = env.COTAL_ACCEPTED_TOKEN?.trim() || undefined;
  // The credential, not the environment variable, selects the static seat's route. The broker still
  // enforces its signed rows; refusal stays on that route and never falls back to the class rail.
  const { managerInstanceId, staticManagerInstancePinned } = staticManagerRouteFromEnv(env, initialCreds);
  if (acceptedToken && !credsPath)
    throw new Error("COTAL config: COTAL_ACCEPTED_TOKEN names a static issuance and needs COTAL_CREDS beside it (a broken launcher, not a mode)");
  if ((credsPath || userSet === 4) && !lifecycleUid)
    throw new Error(
      "COTAL config: an authed launch (COTAL_CREDS or user-mode) requires COTAL_LIFECYCLE_UID - the launcher mints it at provision time (a broken launcher, not a mode)",
    );
  let userAuth: AgentConfig["userAuth"];
  if (userSet === 4) {
    let bearerCmd: unknown;
    try {
      bearerCmd = JSON.parse(userVars.bearerCmd!);
    } catch {
      throw new Error("COTAL config: COTAL_BEARER_CMD must be a JSON argv array");
    }
    if (!Array.isArray(bearerCmd) || !bearerCmd.length || !bearerCmd.every((a) => typeof a === "string"))
      throw new Error("COTAL config: COTAL_BEARER_CMD must be a non-empty JSON array of strings");
    userAuth = {
      owner: userVars.owner!,
      actor: userVars.actor!,
      sentinelCreds: readFileSync(userVars.sentinel!, "utf8"),
      bearerCmd: bearerCmd as string[],
    };
  }
  const eventsRequired = material?.eventsRequired === true || (!material && envFlag(env, "COTAL_EVENTS_REQUIRED") === true);
  if (eventsRequired && !userAuth)
    throw new Error("COTAL config: COTAL_EVENTS_REQUIRED is valid only for a user-mode registration launch");
  if (eventsRequired) {
    const principal = userSet === 4
      ? { owner: userVars.owner!, actor: userVars.actor! }
      : { owner: DEV_OWNER, actor: credsId ?? declaredId ?? "" };
    if (!principal.actor)
      throw new Error("COTAL config: this space requires events, but the session has no stable principal to derive its event channel");
    const channel = eventChannel(principal);
    if (!channelInAllow(resolvedAllowPub, channel))
      throw new Error(
        `COTAL config: space "${env.COTAL_SPACE?.trim() || link?.space || "demo"}" requires events, but this session's grant does not cover its event channel "${channel}". ` +
          `Widen the whole user-auth actor row with \`cotal actor grant ${principal.actor} --owner ${principal.owner} --scope <current-scope> --allow-subscribe <current-read> --allow-publish '<current-post>,${channel}' --role <current-role> --label <current-label>\`; actor grant replaces the whole row, so preserve every current field.`,
      );
  }
  return {
    space: env.COTAL_SPACE?.trim() || link?.space || "demo",
    id: credsId ?? declaredId,
    lifecycleUid,
    ...(managerInstanceId && lifecycleUid && env.COTAL_RECOVERED_INBOX === `${managerInstanceId}:${lifecycleUid}`
      ? { [recoveredInbox]: true as const } : {}),
    backfillFloor,
    acceptedToken,
    managerInstanceId,
    ...(env[MCP_LOOK_AGAIN_ENV] ? { mcpLookAgain: env[MCP_LOOK_AGAIN_ENV] } : {}),
    ...(staticManagerInstancePinned ? { staticManagerInstancePinned: true } : {}),
    creds: boundedCreds ? async () => readFileSync(credsPath!, "utf8") : initialCreds,
    userAuth,
    ...(material?.userAuth?.mediatedManagerIngress ? { mediatedManagerIngress: true, mediatedCapabilityIngress: true, liveRightAskTransport: brokerLiveRightAsk } : {}),
    ...(material?.userAuth?.mediatedArtifacts ? { mediatedArtifacts: true } : {}),
    ...(material?.userAuth?.checkedEndpointIngress ? { checkedEndpointIngress: true } : {}),
    ...(material?.userAuth?.channelProfile ? { channelProfile: material.userAuth.channelProfile } : {}),
    name,
    ...(displayName !== undefined && displayName !== name ? { displayName } : {}),
    ...(envFlag(env, "COTAL_AUTO_NAME") === true && displayName === undefined ? { autoName: true } : {}),
    // Untrimmed: a role is an address, so the endpoint refuses a padded one rather than routing it.
    role: env.COTAL_ROLE === undefined ? def?.role : env.COTAL_ROLE || undefined,
    description: def?.description,
    tags: def?.tags,
    guidance: seatGuidance(env),
    meta: def?.meta,
    capabilities: envList(env.COTAL_CAPABILITIES) ?? def?.capabilities,
    endpoints: env.COTAL_ENDPOINTS !== undefined ? endpointsEnv(env.COTAL_ENDPOINTS) : def?.endpoints,
    model: env.COTAL_MODEL?.trim() || undefined,
    variant: env.COTAL_VARIANT?.trim() || undefined,
    modelPolicy: env[MODEL_POLICY_ENV] || undefined,
    servers: material?.servers || env.COTAL_SERVERS?.trim() || link?.servers || DEFAULT_SERVER,
    subscribe: resolvedSubscribe,
    allowSubscribe: resolvedAllowSub,
    // Post ACL is default-DENY: only what's explicitly declared (env > agent-file). The broker
    // enforces it under auth; in open mode posting is unrestricted regardless.
    allowPublish: resolvedAllowPub,
    eventsRequired,
    eventPayloadsWithheld: material?.eventPayloadsWithheld === true || envFlag(env, "COTAL_EVENT_PAYLOADS") === false,
    askPermissions: material?.askPermissions === true, reasoningEvents: material?.reasoningEvents === true,
    ...(material?.fixedOptions !== undefined ? { fixedOptions: material.fixedOptions } : {}),
    quiet: resolvedQuiet,
    muted: resolvedMuted,
    kind: assertValidKind(env.COTAL_KIND?.trim() || def?.kind || "agent"),
    token: material?.token || env.COTAL_TOKEN?.trim() || link?.token,
    user: link?.user,
    pass: link?.pass,
    tls: envFlag(env, "COTAL_TLS") || link?.tls || false,
    feedbackKey: env.COTAL_FEEDBACK_KEY?.trim() || undefined,
    feedbackUrl: env.COTAL_FEEDBACK_URL?.trim() || undefined,
  };
}

function launchUserVars(material: ReturnType<typeof readMaterial>, env: NodeJS.ProcessEnv) {
  const userAuth = material?.userAuth;
  const userVars = userAuth ? {
    owner: userAuth.owner,
    actor: userAuth.actor,
    sentinel: userAuth.sentinelCredsPath,
    bearerCmd: JSON.stringify(userAuth.bearerCmd),
  } : {
    owner: env.COTAL_OWNER?.trim(),
    actor: env.COTAL_ACTOR?.trim(),
    sentinel: env.COTAL_SENTINEL_CREDS?.trim(),
    bearerCmd: env.COTAL_BEARER_CMD?.trim(),
  };
  const userSet = Object.values(userVars).filter(Boolean).length;
  if (userSet > 0 && userSet < 4)
    throw new Error("COTAL config: user-mode launch needs ALL of COTAL_OWNER, COTAL_ACTOR, COTAL_SENTINEL_CREDS, COTAL_BEARER_CMD — a partial set is a broken launcher, not a mode");
  return { userVars, userSet };
}

/** Whether this session arms its event plane. The launch flag is optional, but a registration that
 *  requires events must arm even without it. */
export function eventPlaneArmed(config: Pick<AgentConfig, "eventsRequired">, env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env, "COTAL_EVENTS") === true || config.eventsRequired === true;
}

/** Beta-feedback guidance folded into connector instructions. */
export function feedbackLine(config: Pick<AgentConfig, "feedbackKey">): string {
  const dest = config.feedbackKey
    ? ""
    : `Without a feedback key it goes to the public cotal.ai intake and needs a contact email — ` +
      `the tool will tell you to ask the user for one if it can't find it. `;
  return (
    `Use cotal_feedback with origin="human" when the user asks you to ` +
    `send feedback or gives you feedback to pass along. If you independently hit a major Cotal ` +
    `issue — for example repeated Cotal tool failures, inability to connect, lost/incorrect mesh ` +
    `messages, or a workflow-blocking bug — send cotal_feedback yourself with origin="agent". ` +
    `Do not send minor noise or secrets; include diagnostics only when they help debug the Cotal issue. ` +
    dest
  );
}
