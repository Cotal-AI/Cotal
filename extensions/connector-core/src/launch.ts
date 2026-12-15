/**
 * The spawned-agent env (P3) - the single chokepoint for what a child process sees.
 *
 * Connectors build the child's env as `{ ...launchEnv(...), <COTAL_* identity>, <connector vars> }`
 * and runtimes pass only that env. The default is a fixed OS allow-list, the machine-wide
 * {@link OPERATOR_ENV_KEEP} knobs, connector-declared provider keys, and `mcpKeys` — never the
 * manager's ambient environment. This is both a capability and a session-identity boundary:
 * sockets, temporary credentials, and host markers such as `CLAUDE_CODE_CHILD_SESSION` must not
 * become properties of every seat merely because an ancestor ran `cotal up` inside a host.
 * An operator deliberately expands the boundary only through `spawn.env`.
 *
 * Scope this is HONEST about (P6). This does not close filesystem secret access: HOME / XDG /
 * platform config dirs are forwarded, so a child with a shell reads ~/.aws, ~/.ssh, ~/.config and
 * ~/.cotal straight off disk. An allow-list stops env-ONLY secrets - an `aws-vault exec` or
 * `op run` shell, CI-injected values - and nothing that has a file behind it. Nor does it close
 * model-key exfil: a key-based agent holds its provider key in its own process in order to do
 * inference. Cotal's own connection material is not in the environment at all: {@link materialEnv}
 * moved the credential, the broker address and the control token behind a 0600 file.
 */
import {
  eventChannel,
  type PersonaEndpoint,
  LAUNCH_MATERIAL_ENV,
  parsePrincipalKey,
  principalKey,
  writeLaunchMaterial,
  discardLaunchArtifacts,
  type ControlEndpoint,
  type LaunchMaterial,
  type McpServerSpec,
  type UserAuthLaunch,
  type FixedOptions,
} from "@cotal-ai/core";
import { dirname } from "node:path";

/** OS env a coding-agent TUI genuinely needs to run — find its binary (PATH), render (TERM /
 *  COLORTERM), resolve home/config/data roots (HOME / XDG_*_HOME on Unix,
 *  USERPROFILE / APPDATA / LOCALAPPDATA on Windows), locale (LANG / LC_*), timezone (TZ), temp
 *  dirs, session/runtime dir (XDG_RUNTIME_DIR), and the shell it may invoke. NOT a model key,
 *  NOT an operator secret. A fixed, named allow-list; each entry is forwarded only when present,
 *  so the Unix-only and Windows-only names below coexist harmlessly on either OS. Names are matched
 *  case-insensitively against the source env and copied under the source's own key (see
 *  {@link launchEnv}), so Windows casing (`Path`, `ComSpec`, `windir`) is forwarded without ever
 *  emitting a case-duplicate (`Path` AND `PATH`) that Windows process creation would choke on. */
const OS_ENV_ALLOW = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "COMSPEC",
  "PATHEXT",
  "TERM",
  "COLORTERM",
  "COLORFGBG",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "TEMP",
  "TMPDIR",
  "TMP",
  // Trust-store paths, not credentials or TLS verification overrides. Node reads the extra CA
  // at process startup, so a seat must receive it before its connector first dials the broker.
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_RUNTIME_DIR",
  // The usage opt-out and the CI marker other tools read too: a seat's own `cotal` commands then
  // report, or stay silent, as the run that launched it does (docs/telemetry.mdx).
  "DO_NOT_TRACK",
  "CI",
  // Windows system env. SystemRoot is mandatory: without it a spawned process aborts at startup
  // (node `InitializeOnce`, winsock/ICU can't load) — and a `pty`-runtime (ConPTY) child does NOT
  // inherit it the way a plain child_process does, so a manager-spawned agent dies before its first
  // line. The rest let agents resolve the system drive, arch, and Program/Data roots they shell out
  // to. Absent on POSIX (skipped); present only on Windows.
  "SystemRoot",
  "windir",
  "SystemDrive",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "ALLUSERSPROFILE",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "CommonProgramFiles",
  "PUBLIC",
] as const;

/** Model-provider API keys a key-based connector may forward to its child. Other connectors extend
 *  this list locally when their supported provider surface is broader. */
export const MODEL_PROVIDER_KEYS = [
  "OPENCODE_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "NOUS_API_KEY",
] as const;

/** The `COTAL_*` an operator sets MACHINE-WIDE, which a child legitimately needs. The qualifying
 *  property is not "harmless" but "no connector assigns it per spawn": a name no launch path writes
 *  cannot carry one agent's grant into another, which is why this list stays correct as connectors
 *  are added and a deny-list of per-session names would not. `COTAL_HOME` is the load-bearing entry
 *  - it redirects the mesh registry, and a child that shells out to `cotal` must resolve the one
 *  its parent did. `COTAL_CODEX_BIN` and its siblings are operator binary overrides, and sit here
 *  precisely BECAUSE the neighbouring per-launch `COTAL_CODEX_HOME`/`_CONFIG`/`_TUI`/`_PROMPT` do
 *  not. Host-session markers (`CLAUDE_CODE_CHILD_SESSION`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`,
 *  and the analogous names other hosts use to mark a nested session) are never on this list: a
 *  seat's transcript/resume behaviour is a property of the seat, never of how many layers up
 *  someone once ran `cotal up` inside an agent. Connector-declared auth vars such as
 *  `CLAUDE_CODE_OAUTH_TOKEN` are not operator knobs and live on the connector's providerKeys. */
export const OPERATOR_ENV_KEEP = [
  "COTAL_HOME",
  "COTAL_FEEDBACK_KEY",
  "COTAL_FEEDBACK_EMAIL",
  "COTAL_FEEDBACK_URL",
  "COTAL_DEFAULT_AGENT",
  "COTAL_DEFAULT_PERSONA",
  "COTAL_SKIP_CONNECTOR_SEED",
  "COTAL_SKIP_ASSIST",
  "COTAL_DETACH_KEY",
  "COTAL_COMPLETE_DEBUG",
  "COTAL_DEBUG",
  "COTAL_SERVE_HEADLESS",
  "COTAL_MEMBERSHIP_INTERVAL_MS",
  "COTAL_DELIVERY_BROKER_GONE_MS",
  "COTAL_IDP_TIMEOUT_MS",
  "COTAL_CODEX_BIN",
  "COTAL_OPENCODE_BIN",
  "COTAL_ORCA_BIN",
  "COTAL_TELEMETRY",
  "COTAL_TELEMETRY_DISABLED",
  "COTAL_TELEMETRY_URL",
] as const;

/** Build the base env a spawned agent runs with.
 *
 *  The child receives the OS allow-list, {@link OPERATOR_ENV_KEEP}, connector-declared provider
 *  keys, `mcpKeys` (the `${VAR}` secrets a shared MCP server references), and names deliberately
 *  added by `spawn.env`. There is no inherit mode: omitting `envAllow` adds no extras, never the
 *  manager's ambient environment. Host-session markers therefore cannot leak unless a persona or
 *  operator names them on `spawn.env`. `source` is the environment copied from, this process's by
 *  default.
 *
 *  Allow-list matching is CASE-INSENSITIVE and each value is copied under the OS's OWN key casing:
 *  Windows spells these `Path`/`ComSpec`/`windir`, so a canonical-only copy would either miss them
 *  (a plain read of `process.env.SystemRoot` differs from `process.env.systemroot`) or, worse, emit
 *  BOTH `Path` and `PATH` - a case-duplicate Windows process creation chokes on. Keying off the
 *  source env's actual casing (one entry per lowercased name) forwards each var exactly once.
 *
 *  An `envAllow` or `mcpKeys` name in the `COTAL_` namespace outside {@link OPERATOR_ENV_KEEP}
 *  throws. A connector sets those names per seat and only when the launch has a value, so a
 *  forwarded one would stand in for a role, model or read set this launch never had. */
export function launchEnv(
  opts: { providerKeys?: readonly string[]; mcpKeys?: readonly string[]; envAllow?: readonly string[]; path?: string } = {},
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  for (const [source, keys] of [["spawn.env", opts.envAllow], ["MCP environment references", opts.mcpKeys]] as const) {
    for (const k of keys ?? []) {
      const name = k.toUpperCase();
      if (name.startsWith("COTAL_") && !OPERATOR_ENV_KEEP.some((keep) => keep === name))
        throw new Error(`${source} cannot list "${k}": the launcher sets COTAL_ names for each seat, and only the machine-wide ones such as COTAL_HOME cross from the spawning process`);
    }
  }
  const env: Record<string, string> = {};
  const sourceKey = new Map<string, string>();
  for (const k of Object.keys(source)) sourceKey.set(k.toLowerCase(), k);
  const copy = (name: string): void => {
    const src = sourceKey.get(name.toLowerCase());
    if (src === undefined) return;
    const v = source[src];
    if (v !== undefined) env[src] = v;
  };
  for (const k of OS_ENV_ALLOW) copy(k);
  for (const k of OPERATOR_ENV_KEEP) copy(k);
  for (const k of [...(opts.providerKeys ?? []), ...(opts.mcpKeys ?? []), ...(opts.envAllow ?? [])]) copy(k);
  // The PATH a resolved program was found on replaces only the PATH this copied, under the same name.
  const pathKey = sourceKey.get("path");
  if (opts.path !== undefined && pathKey !== undefined && pathKey in env) env[pathKey] = opts.path;
  return env;
}

/** The seat's names as `COTAL_*` env: the launch name, the display name a relaunch restores when
 *  the seat was renamed, and whether the seat labels itself from its first message. Every connector
 *  forwards them, so a seat keeps its actor and shows its last name. */
export function nameEnv(opts: { name: string; displayName?: string; autoName?: boolean }): Record<string, string> {
  const env: Record<string, string> = {};
  env.COTAL_NAME = opts.name;
  if (opts.displayName !== undefined) env.COTAL_DISPLAY_NAME = opts.displayName;
  if (opts.autoName === true) env.COTAL_AUTO_NAME = "1";
  return env;
}

/** The agent's resolved access policy as `COTAL_*` env, when present. Forwarded by each connector
 *  so the spawned session's runtime read/post set matches the creds the manager minted from the
 *  same policy. Without it a manifest-spawned agent — whose materialized persona carries no access
 *  frontmatter — has no channel set to read, so it joins nothing even though its creds authorize
 *  channels. An absent read or post list is omitted, so the connector defers to the persona file or
 *  the join link. An empty one is forwarded as an empty value: the launcher resolved no channels and
 *  minted the creds from that, so the session must not fall back to the persona's list. */
export function aclEnv(opts: {
  subscribe?: string[];
  allowSubscribe?: string[];
  allowPublish?: string[];
  capabilities?: string[];
  endpoints?: PersonaEndpoint[];
}): Record<string, string> {
  const env: Record<string, string> = {};
  if (opts.subscribe) env.COTAL_SUBSCRIBE = opts.subscribe.join(",");
  if (opts.allowSubscribe) env.COTAL_ALLOW_SUBSCRIBE = opts.allowSubscribe.join(",");
  if (opts.allowPublish) env.COTAL_ALLOW_PUBLISH = opts.allowPublish.join(",");
  // Control-plane capabilities (e.g. `spawn`) gate cotal_spawn/cotal_persona in the connector's tool
  // list. Forward them on the same rail as the read/post ACL, or a manifest-spawned agent (no persona
  // file) gets `config.capabilities = []` and the tools stay hidden even though its creds authorize them.
  if (opts.capabilities?.length) env.COTAL_CAPABILITIES = opts.capabilities.join(",");
  // The endpoint commands the seat was handed at launch, as JSON, so the session can say what it holds.
  // An empty list is written too: the session then reads the launch's answer, not the persona file.
  if (opts.endpoints !== undefined) env.COTAL_ENDPOINTS = JSON.stringify(opts.endpoints);
  return env;
}

/** Property names that, assigned onto a plain object as `obj[k] = v`, corrupt its prototype chain
 *  (`__proto__`) or shadow a built-in the connector relies on (`constructor`/`prototype`). Refused
 *  for every connector — a launch option is a flag/config field, never these. This is process
 *  integrity (don't corrupt the JS config object a connector builds), not flag policy. */
const UNSAFE_LAUNCH_OPTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** A launch-option key must name ONE flag / config field: a letter-led token of letters, digits,
 *  `-` and `_`. This rejects, in particular, a key that embeds `=` — the CLI `--opt k=v` parser
 *  splits on the first `=`, but the map sources (persona `launchOptions:`, manifest, MCP `cotal_spawn`)
 *  do not, so a key like `"mcp-config=/tmp/evil.json"` would otherwise render as the single argv token
 *  `--mcp-config=/tmp/evil.json` — a garbled flag rather than the intended `--mcp-config /tmp/...`. It
 *  also rejects whitespace, control characters, and the empty key. */
const LAUNCH_OPTION_KEY = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** Validate a connector's opaque {@link LaunchOpts.launchOptions} bag and return its entries for the
 *  connector to render into its host form (CLI flags / config / env). This is a RAW passthrough: the
 *  connector forwards every option as-is. The trust boundary is the spawn capability itself — WHO may
 *  spawn (the caller's authenticated identity), not WHICH flags a spawn carries. An operator running
 *  `cotal spawn --opt` on their own host can already run the agent binary directly with any flag, so
 *  capping their flags is theater; a mesh peer's `cotal_spawn` is bounded by whether it holds the
 *  spawn capability at all. So no allow-list, no deny-list — the only check is a key-SHAPE guard for
 *  process integrity (see {@link LAUNCH_OPTION_KEY}, {@link UNSAFE_LAUNCH_OPTION_KEYS}): a key must
 *  name one flag / config field, never a prototype-polluting name or an `=`-embedding token that
 *  would corrupt the config object or garble a rendered flag. Core never sees this; each connector
 *  calls it for the surface IT renders. */
export function connectorLaunchOptions(
  connector: string,
  launchOptions: Record<string, unknown> | undefined,
): [string, unknown][] {
  if (!launchOptions) return [];
  for (const k of Object.keys(launchOptions))
    if (UNSAFE_LAUNCH_OPTION_KEYS.has(k) || !LAUNCH_OPTION_KEY.test(k))
      throw new Error(`${connector} connector: launch option key ${JSON.stringify(k)} is not a valid flag name`);
  return Object.entries(launchOptions);
}

/**
 * The launch's CONNECTION MATERIAL as a private file, and one env entry naming it.
 *
 * This replaces `userAuthEnv` and the per-connector `COTAL_CREDS` / `COTAL_SERVERS` /
 * `COTAL_CONTROL_TOKEN` assignments it used to sit beside. Those put the broker address, the
 * credential and a control-plane bearer into the seat's process environment, which every descendant
 * of the seat inherits: the build it runs, the linter, the third-party CLI, the test suite that
 * reads its broker from the environment. Nothing in that chain asked for any of it, and there is no
 * moment where a human sees a credential being handed over, so there is no natural moment to object.
 *
 * Now they ride a 0600 file (see `writeLaunchMaterial`) and only its PATH is exported. The identity
 * that is not secret - space, name, role, id, lifecycle uid, the ACLs, the control SOCKET path -
 * stays in the environment where the launcher's contract has always put it, because a descendant
 * learning the seat's name is not the failure.
 *
 * The file's private directory is appended to `artifacts`, the launch's artifact list (core
 * launch-artifacts), so the launcher that spawns the spec removes it once the child has exited, the
 * same way it removes a persona carrier. Call it after the connector's last refusal: a launch that
 * throws returns no spec, and then nothing owns the directory. When it fails, it removes every
 * artifact recorded so far (the control socket's directory included) before the error propagates,
 * as `writeLaunchArtifact` does.
 *
 * Refuses a creds+userAuth combination here (one launch, one identity plane - U10), which is where
 * `userAuthEnv` refused it.
 */
export function materialEnv(
  opts: {
    creds?: string;
    servers?: string;
    token?: string;
    control?: ControlEndpoint;
    eventsRequired?: boolean;
    eventPayloads?: boolean;
    askPermissions?: boolean;
    reasoningEvents?: boolean;
    fixedOptions?: FixedOptions;
    userAuth?: UserAuthLaunch;
  },
  artifacts: string[],
): Record<string, string> {
  try {
    return writeMaterial(opts, artifacts);
  } catch (e) {
    discardLaunchArtifacts(artifacts);
    throw e;
  }
}

function writeMaterial(opts: Parameters<typeof materialEnv>[0], artifacts: string[]): Record<string, string> {
  if (opts.userAuth && opts.creds)
    throw new Error("launch: creds (static auth) and userAuth (user-mode auth) are mutually exclusive — one launch carries one identity plane");
  const material: LaunchMaterial = {};
  if (opts.creds) material.creds = opts.creds;
  if (opts.servers) material.servers = opts.servers;
  if (opts.token) material.token = opts.token;
  if (opts.control) {
    material.controlKey = opts.control.token;
    material.controlVersion = opts.control.version;
  }
  if (opts.eventsRequired) material.eventsRequired = true;
  if (opts.eventPayloads === false) material.eventPayloadsWithheld = true;
  if (opts.askPermissions) material.askPermissions = true;
  if (opts.reasoningEvents) material.reasoningEvents = true;
  if (opts.fixedOptions && Object.keys(opts.fixedOptions).length) material.fixedOptions = opts.fixedOptions;
  if (opts.userAuth) material.userAuth = opts.userAuth;
  // Nothing to hand over (an open mesh launched with no control endpoint) → no file and no env
  // entry, rather than a file that says nothing. writeLaunchMaterial refuses the empty case too;
  // this is the caller-side half of the same rule.
  if (Object.keys(material).length === 0) return {};
  const path = writeLaunchMaterial(material);
  artifacts.push(dirname(path));
  return { [LAUNCH_MATERIAL_ENV]: path };
}

/** Whether a launch arms the event plane. `events: false` opts out only when the registration
 *  allows it: the session arms from `eventsRequired` in the material whatever the flag says, so a
 *  launch that honoured the opt-out would hand an armed session no workspace root. */
export function launchArmsEvents(opts: { events?: boolean; eventsRequired?: boolean }): boolean {
  return opts.events !== false || opts.eventsRequired === true;
}

/** The per-agent EVENT channel and its classifier, RE-EXPORTED FROM CORE.
 *
 *  They were defined here, and they moved. The convention is one every connector publishes to and
 *  every reader has to recognise, so it is a protocol shape rather than an adapter's choice, and it
 *  now lives beside the frame's identity in `packages/core/src/event-channel.ts`. The comment that
 *  used to sit here argued the opposite in those words: that an agent event stream is a connector
 *  feature and a classifier for the convention belongs beside its constructor. The second half was
 *  right and is why they moved TOGETHER; the first half was wrong, and the evidence is that the two
 *  surfaces which most need to classify, the console's mesh view and the dashboard, cannot reach
 *  this package at all.
 *
 *  `isEventChannel` is no longer a prefix test. It derives the principal and refuses a name that
 *  does not resolve to one, which is what retires the known limit this file used to document. The
 *  reasoning for that direction is on the core function.
 *
 *  Re-exported rather than relocated silently, so every existing importer of `../src/launch.js`
 *  keeps working and the move is not a breaking change to this package's surface. */
export {
  EVENT_CHANNEL_PREFIX,
  eventChannel,
  eventChannelPrincipal,
  isEventChannel,
} from "@cotal-ai/core";

/** The event channel for a LIVE session, derived from the endpoint's own principal — what the
 *  broker will actually enforce against, never `config.name` and never the launch env.
 *
 *  REFUSES AN EPHEMERAL ACTOR LOUDLY, and that refusal is the whole point. An endpoint with neither
 *  a declared `card.id` nor creds SELF-MINTS a random actor per process ({@link CotalEndpoint} dev
 *  branch), so its channel would differ on every restart and could never match a grant minted in
 *  advance. The tempting repair — fall back to the display name for that one mode — would reinstate
 *  the fused-channel defect on the single path that has no credential to grade it against, which is
 *  where it would live forever. So the mode fails closed: events are unavailable without a stable
 *  identity, and the operator is told which.
 *
 *  Structurally typed rather than importing `CotalEndpoint`, so the three connectors' publish paths
 *  and a test can drive the SAME refusal. */
export function eventChannelForSession(
  ep: { principal: { owner: string; actor: string }; actorIsEphemeral: boolean },
): string {
  if (ep.actorIsEphemeral)
    throw new Error(
      "events are not available for a session with a self-minted identity: this endpoint has no " +
        "declared id and no credentials, so its actor is a fresh random token per process and its " +
        "event channel could never match a grant. Launch it with an identity (an authed mesh, or " +
        "an explicit id) to publish events.",
    );
  return eventChannel(ep.principal);
}

/**
 * Resolve a DISPLAY NAME to its event channel, against the presence records a reader already holds.
 *
 * **THIS EXISTS BECAUSE THE RE-KEY MADE THE CHANNEL UNGUESSABLE, AND THAT COST IS REAL.** While the
 * channel was `events.<sanitised name>`, a viewer holding a roster row could construct it by string
 * arithmetic. It now carries the principal — in the dev default that is `events.local.<56-char
 * nkey>` — which nothing about a display name predicts. The isolation defect the re-key fixed was
 * worth that; leaving every reader to invent its own lookup would not be, because each one would
 * invent a different answer to the ambiguity below and most would invent the wrong one.
 *
 * **AMBIGUITY IS REFUSED, NOT RESOLVED, AND IT IS THE WHOLE POINT OF THE FUNCTION.** Display names
 * are not unique and never were: `assertValidName` permits two agents to carry the same one, and
 * this mesh runs duplicate lane names routinely. A resolver that returned the FIRST match would
 * reinstate the exact defect the re-key removed — two distinct principals fused onto one answer —
 * except now at the READ end, where it is worse: a viewer would silently display one agent's stream
 * under another agent's name, and nothing on the wire would look wrong. So a name matching two
 * DIFFERENT principals throws and names both.
 *
 * **Rows that agree on the principal are ONE agent, not an ambiguity.** A roster carries stale
 * presence within its TTL, so the same agent legitimately appears more than once; refusing that
 * would make the function useless exactly when a reader most needs it. The test is on the resolved
 * principal, never on the row count.
 *
 * **It resolves from `owner`/`actor` when present and falls back to parsing `id`** — both are the
 * same principal by construction (`card.id` is `principalKey(owner, actor).key`), and `id` is the
 * field every peer is guaranteed to carry. It does NOT guess: a row whose principal cannot be
 * determined from either is reported as such rather than skipped, because silently skipping the one
 * row that mattered turns a wrong answer into a confident wrong answer.
 *
 * @throws naming the failure, never returning a sentinel — a reader that got `undefined` would show
 *   an empty pane, and an empty pane is indistinguishable from a correctly-empty one.
 */
export function eventChannelForName(
  name: string,
  peers: readonly { name: string; id?: string; owner?: string; actor?: string }[],
): string {
  const matches = peers.filter((p) => p.name === name);
  if (matches.length === 0)
    throw new Error(
      `no peer named "${name}" in the ${peers.length} presence record(s) given, so its event ` +
        `channel cannot be resolved. Event channels are keyed on the agent's PRINCIPAL ` +
        `(events.<owner>.<actor>) and cannot be derived from a display name alone — the name has to ` +
        `be matched against presence first.`,
    );

  const seen = new Map<string, { owner: string; actor: string }>();
  const unresolvable: string[] = [];
  for (const p of matches) {
    const principal =
      p.owner && p.actor ? { owner: p.owner, actor: p.actor } : parsePrincipalKey(p.id ?? "");
    if (!principal) {
      unresolvable.push(p.id ?? "<no id>");
      continue;
    }
    seen.set(principalKey(principal.owner, principal.actor).key, principal);
  }

  if (seen.size > 1)
    throw new Error(
      `"${name}" is ambiguous: it matches ${seen.size} distinct principals (${[...seen.keys()]
        .map((k) => `"${k}"`)
        .join(", ")}), and they are different agents with different event channels. Display names ` +
        `are not identities and are not unique, so resolving this to any one of them would show one ` +
        `agent's stream under another's name. Address the principal you mean.`,
    );

  const only = [...seen.values()][0];
  if (!only)
    throw new Error(
      `"${name}" matched ${matches.length} presence record(s) but none carries a resolvable ` +
        `principal (saw ${unresolvable.map((u) => `"${u}"`).join(", ")}). An event channel is keyed ` +
        `on <owner>.<actor>, so a record with neither an owner/actor pair nor a principal-shaped id ` +
        `names no channel.`,
    );
  return eventChannel(only);
}

/** A `${VAR}` or `${VAR:-default}` reference, the form Claude expands in an MCP server config. */
export const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;

/** The environment-variable NAMES a set of shared MCP server specs reference via `${VAR}` /
 *  `${VAR:-default}` (in command/args/env/url/headers). The single source of which operator vars
 *  a shared server needs: forwarded BY NAME through {@link launchEnv} (`mcpKeys`), never
 *  `...process.env`, so secret keys keep living in the operator's env (and the `.mcp.json`-style
 *  config stays a `${VAR}` reference, not a plaintext secret). */
export function mcpServerEnvKeys(servers: Record<string, McpServerSpec>): string[] {
  const names = new Set<string>();
  const scan = (s: string | undefined): void => {
    if (!s) return;
    for (const m of s.matchAll(ENV_REFERENCE)) names.add(m[1]);
  };
  for (const spec of Object.values(servers)) {
    scan(spec.command);
    spec.args?.forEach(scan);
    if (spec.env) for (const v of Object.values(spec.env)) scan(v);
    scan(spec.url);
    if (spec.headers) for (const v of Object.values(spec.headers)) scan(v);
  }
  return [...names];
}
