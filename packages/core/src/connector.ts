import type { SkillView } from "./agent-selection.js";
import type { Extension, ExtensionRef } from "./registry.js";
import type { McpServerSpec } from "./connector-config.js";
import type { StartupBlocker, StartupReply } from "./startup-confirm.js";
import type { ControlEndpoint } from "./control-exchange.js";
import type { PersonaEndpoint } from "./persona-endpoints.js";
import type { CommandTarget } from "./agent-endpoint.js";
import type { CommandCatalog, FirstCommand } from "./agent-command-list.js";
import type { FixedOptions } from "./fixed-options.js";

/** User-mode launch identity shared by the manager, connector and launch-material carrier. The
 *  sentinel is a file path, and the bearer command is argv. The material reader checks its rebuilt
 *  value against `UserAuthLaunch` with the identity fields required. */
export interface UserAuthLaunch {
  owner: string;
  actor: string;
  sentinelCredsPath: string;
  bearerCmd: string[];
  channelProfile?: "service-checked";
  /** Private Manager attestation that this seat and its hosted Manager have the same owner. */
  managerOwnerMatch?: boolean;
  /** The issuer and host have admitted this lifecycle to the dedicated Manager start profile. */
  mediatedManagerIngress?: true;
  checkedEndpointIngress?: true;
  /** The issuer and host have admitted this lifecycle to the dedicated file profile. */
  mediatedArtifacts?: true;
}

/** The managed skills a launch starts with. */
export interface LaunchSkills {
  /** Every skill the agent should offer, with the folder that holds it. */
  view: SkillView;
  /** The agent's own skill folder. The launcher writes a new `view.json` there when the list changes,
   *  and the connector answers with `report.json`. Absent on a launch that only checks its options. */
  dir?: string;
  /** The agent also has an Operating Model or limits, which reach it as standing guidance. */
  guided?: boolean;
}

/** Identity + mesh coordinates the manager hands a connector to launch an agent. */
export interface LaunchOpts {
  /** Manager-owned choice for an existing seat, or permission to choose the first-run mode for a new one. */
  claudeSeatMode?: ClaudeSeatMode | "choose-first-run";
  /** Validate options without creating launch files or changing session state. The returned spec
   * is not executable. Only set when the connector declares {@link Connector.supportsLaunchValidation}. */
  validateOnly?: boolean;
  /** The host's durable Node executable for a seat that needs to run a package CLI directly. */
  seatNode?: () => string;
  space: string;
  name: string;
  /** The display name the seat starts with, when `set-name` (SPEC 13.22) gave it one other than
   *  `name`. The connector forwards it (`COTAL_DISPLAY_NAME`) and keeps `name` as the launch name,
   *  which in user mode is also the actor. */
  displayName?: string;
  /** The seat labels itself from the first message it receives (SPEC 13.22): its launch
   *  {@link prompt}, else its first live direct message or mention. The connector forwards it
   *  (`COTAL_AUTO_NAME`). A seat started with a {@link displayName} keeps that name instead. */
  autoName?: boolean;
  role?: string;
  /** Stable agent id (the nkey public key). When set, the launched session adopts it
   *  as its `card.id` instead of generating a random one — so the id the launcher
   *  provisioned is the id the agent presents, and later ACLs key on it. */
  id?: string;
  /** Path to a minted creds file (auth mode). Passed to the session so it authenticates
   *  as `id`; absent when the mesh runs open. */
  creds?: string;
  /** USER-MODE launch (a user-auth mesh): the agent's owner+actor principal, the PATH to its
   *  sentinel-creds copy, and the argv it execs for a fresh bearer. The connector forwards these
   *  verbatim (`COTAL_OWNER` / `COTAL_ACTOR` / `COTAL_SENTINEL_CREDS` / `COTAL_BEARER_CMD` as JSON
   *  argv) — like {@link creds}, host-local pointers, opaque to core. Mutually exclusive with
   *  `creds`/`id` (the principal IS the identity; connectors throw on a conflicting combination). */
  userAuth?: UserAuthLaunch;
  /** The incarnation's lifecycle UID (SPEC §13.1), minted by the launcher at spawn. The connector
   *  forwards it (`COTAL_LIFECYCLE_UID`) so the session's endpoint binds its lifecycle-keyed
   *  dm/dlv/chathist durables — the same exact names its credential pins. */
  lifecycleUid?: string;
  /** The CHAT stream sequence this incarnation had reached before a preservation cut (manager-
   *  recorded). The connector forwards it (`COTAL_BACKFILL_FLOOR`) so the session's boot backfill
   *  reads only what came after it instead of the whole retained window. Absent on a fresh launch. */
  backfillFloor?: number;
  /** The accepted-row token of the credential's issuance (SPEC 13.15), chosen by the launcher at
   *  mint. The connector forwards it (`COTAL_ACCEPTED_TOKEN`) so the session's endpoint reads the
   *  generation the issuer bound and pins it into its caller rails. Static issued launches only. */
  acceptedToken?: string;
  /** Stable instance id of the Manager issuing this launch. Supplied only to a connector whose
   *  registered build declares {@link Connector.staticManagerInstanceRoutes}. */
  managerInstanceId?: string;
  servers?: string;
  /** The agent's resolved access policy — the SAME read/post set the manager mints the agent's
   *  creds from. The connector forwards it (`COTAL_SUBSCRIBE` / `COTAL_ALLOW_SUBSCRIBE` /
   *  `COTAL_ALLOW_PUBLISH`) so the session's runtime read set matches its credentials. Essential
   *  for manifest spawns, whose materialized persona carries NO access frontmatter: without it the
   *  connector has nothing to read its channel set from, so the agent joins nothing even though its
   *  creds authorize channels. An absent list is omitted (the connector then defers to the persona
   *  file or the join link, and joins nothing if neither names a channel). An empty one is forwarded
   *  empty, so the session keeps the empty list the creds were minted from. */
  subscribe?: string[];
  allowSubscribe?: string[];
  allowPublish?: string[];
  /** Control-plane capabilities the manager granted this agent (e.g. `["spawn"]`) — the SAME set
   *  the creds were provisioned from. Forwarded as `COTAL_CAPABILITIES` so the connector exposes the
   *  matching control-plane tools (cotal_spawn / cotal_persona). Without it a manifest-spawned agent —
   *  whose materialized persona carries no `capabilities:` frontmatter — gets none, so those tools stay
   *  hidden even though its creds authorize them. */
  capabilities?: string[];
  /** The endpoint commands the agent was handed at launch (SPEC 13.15), the list its creds were
   *  minted from. Forwarded as `COTAL_ENDPOINTS` so the session can say what it was handed. */
  endpoints?: PersonaEndpoint[];
  /** Path to an agent definition file (`.cotal/agents/<name>.md`). The connector
   *  passes it through (`COTAL_AGENT_FILE`) so the joined session reads its own
   *  card from it, and applies the file's persona at launch. */
  configPath?: string;
  /** The model the launcher resolved: the `--model` flag, else the agent file's `model:`. The
   *  launcher checks and records this value, so a connector renders it as given in its host form
   *  (Claude `--model`, OpenCode `config.model`, Hermes `HERMES_MODEL`) and never re-reads it from
   *  {@link configPath}, which may have changed since. Absent means the harness default. */
  model?: string;
  /** The model variant the launcher resolved: the `--variant` flag, else the agent file's
   *  `variant:`. A connector-defined variant of the selected/default model (for example
   *  provider-specific reasoning effort), rendered as given like {@link model}. A connector that
   *  supports variants renders it in its host form; unsupported connectors fail loud rather than
   *  silently ignoring it. */
  variant?: string;
  /** The skills chosen for this agent, from packages the launcher checked and stored. The connector
   *  points its harness at them for this agent alone: nothing is copied into a person's own skill
   *  folders and nothing machine-global is written. An empty view means none, and the folder is still
   *  given, so skills can be chosen later. A connector that cannot load skills per launch throws at
   *  {@link Connector.buildLaunch} rather than starting an agent without them. */
  skills?: LaunchSkills;
  /** The modes the launcher resolved, by {@link ModeInfo.id}: a boolean for a toggle, an option id
   *  for a choice. A manager launches only modes the connector's catalog lists for the model, so a
   *  connector renders them as given. A mode the launch does not name runs at the harness default.
   *  Only set when the connector declares {@link Connector.supportsModes}. */
  modes?: LaunchModes;
  /** Opaque, connector-specific launch options — an arbitrary key→value map core forwards VERBATIM
   *  and never inspects. Connectors forward well-shaped keys raw into their own host form (CLI flags,
   *  config, env); a connector with no option surface fails loud. Fed by `--opt k=v`, a persona's
   *  `launchOptions:` mapping, or a manifest `launchOptions:` — merged per key. */
  launchOptions?: Record<string, unknown>;
  /** An initial message for the session to act on the moment it starts (`cotal spawn --prompt`).
   *  A connector delivers it as the harness's first turn or throws at launch; it never ignores it,
   *  because an operator who passed a prompt is waiting on the turn it starts. Gated upstream by
   *  {@link Connector.supportsPrompt}, so a prompt on a connector that cannot deliver one is
   *  refused before any provisioning. */
  prompt?: string;
  /** A harness command or skill the agent runs as its first turn, through its `agent` endpoint's
   *  command lane under `id` (SPEC 13.22). The connector hands it to the seat with
   *  `firstCommandEnv`. Only set when {@link Connector.commands} declares its target. */
  firstCommand?: FirstCommand;
  /** This seat is started for one `once` task, which the manager relays to it as a turn. A
   *  connector that launches processes outside the seat's own process records them from launch on,
   *  so {@link Connector.retireAfterExit} can prove them gone. */
  once?: boolean;
  /** An OPAQUE prior-session handle to FORK FROM when launching — never reused, never resolved by
   *  core. Like `creds` / `configPath`, this is a HOST-LOCAL pointer (into e.g. `~/.claude`), NOT a
   *  portable value like `model`: it only means something on the machine that produced it. A
   *  connector that honors it MUST fork a new session id from that transcript (Claude
   *  `--resume <id> --fork-session`), so the meshed agent gets a fresh session and the original is
   *  left untouched — resuming MUST NOT hijack the source session. A connector that can't fork
   *  THROWS at {@link Connector.buildLaunch} rather than silently spawning fresh. */
  resume?: string;
  /** Set only by the Manager after admitting a saved-session handle. The accompanying {@link resume}
   * is the resolved native id. Connectors can enforce handle-specific fork constraints without
   * changing legacy id resumes. This field is not a request option and is never persisted. */
  resumeFromHandle?: true;
  /** The source a local saved-session handle revalidated. A connector can check it again in the
   * read that forks the transcript. Set by the Manager only, never on a request or in a retained launch. */
  resumeSource?: SavedSessionSource;
  /** A carried {@link resume} (docs/design/resume-transfer.md section 7): the transcript was carried
   *  from another host and staged by the manager. `home` is the seat-private config home the manager
   *  created for this seat, `transcript` the staged copy the connector places into it, and `cwd` the
   *  seat's working directory, which the home must trust. Only a connector that declares
   *  {@link Connector.resumeTranscript} receives it. */
  carried?: { home: string; transcript: string; cwd: string };
  /** Exact session of THIS connector process to continue after a supervised process restart.
   *  Distinct from {@link resume}: `resume` forks FROM an existing transcript into a new session;
   *  `continueSession` reopens the already-meshed session itself. Manager-internal only, never a
   *  CLI/manifest/model-provided field. A connector that cannot preserve its mesh surface across
   *  same-session continuation throws rather than silently launching fresh. */
  continueSession?: string;
  /** Existing host session to reopen for a manifest `continuity: exact` agent. Unlike
   *  {@link continueSession}, the session must already exist: a connector that honors it fails the
   *  launch when the host has no such session, never creating an empty one under that id. Crash
   *  recovery keeps `continueSession`, because a seat that never took a turn has no stored session
   *  yet. Manager-internal only, never a CLI/manifest/model-provided field. */
  reopenSession?: string;
  /** Manager-only evidence for this one launch after a committed preservation cut.
   * Never accepted from a request or retained for subsequent restarts. */
  preservedExit?: true;
  /** This build comes from an existing managed lifecycle, even if it has no session ID to reopen.
   * Set by the Manager for the build only. Never accepted from a request or written to a record. */
  fromRetainedRecord?: true;
  /** Publish this session's AG-UI event plane to the agent's own event channel (see
   *  {@link Connector.eventChannel}), so an external observer or UI can read what the agent actually
   *  did as structured events rather than as prose (sets `COTAL_EVENTS`). Defaults to ON for a
   *  connector that declares an event channel; set `false` to opt out (`--no-events`).
   *
   *  The flag ARMS the emitter. It is deliberately separate from the grant the manager mints from
   *  {@link Connector.eventChannel}: holding publish rights on a channel is not a request to publish
   *  to it, so a hand-written `allowPublish` entry cannot turn events on for a session the launch
   *  path never armed. */
  events?: boolean;
  /** Publish tool inputs/results on the sibling rail. False retains names/times only. Defaults to true. */
  eventPayloads?: boolean;
  /** Launch the harness in its mode that asks before it uses a tool, so its permission prompts reach
   *  the agent's `agent` endpoint (SPEC 13.22) where the session serves one. Absent or false keeps
   *  the connector's own launch mode. Gated upstream by {@link Connector.supportsAskPermissions}. */
  askPermissions?: boolean;
  /** Publish the model's reasoning (`REASONING_*`) on the session's event plane. Absent or false
   *  publishes none. Gated upstream by {@link Connector.supportsReasoningEvents}. */
  reasoningEvents?: boolean;
  /** What the launcher allows the owner to choose for each setting that widens what the harness may
   *  do (SPEC 13.22 Settings). The connector writes it into the launch material, and the seat
   *  enforces it. A setting it does not name, and every setting when it is absent, stays as launched. */
  fixedOptions?: FixedOptions;
  /** The selected registration requires this session's structured event plane. A launcher sets this
   *  from trusted registration material; connectors carry it into launch material for session-side
   *  enforcement as well as arming the emitter. */
  eventsRequired?: boolean;
  /** Operator MCP servers to SHARE with this agent, resolved from the cotal config by the caller
   *  (see {@link connectorServers}). Keyed by server name, `.mcp.json`-shaped, with `${VAR}`
   *  secret refs intact. A connector renders them into its own host format. Host-native discovery
   *  remains the connector's default unless the caller requests an exclusive selection.
   *  Connectors that don't support sharing throw on a non-empty map. */
  mcpServers?: Record<string, McpServerSpec>;
  /** The caller explicitly narrowed MCP sharing, including an empty selection. A connector with
   *  native discovery uses this intent to retain its host's per-spawn isolation policy. */
  mcpServersExclusive?: boolean;
  /** Whether this computer's user allows MCP servers from Cloud, as the Manager read it for this
   *  launch (`cotal host mcp`). A connector passes saved servers from Cloud only when it is true.
   *  Absent for a launch with no Manager. */
  mcpFromCloud?: boolean;
  /** This launch may start in the mode where its harness asks for nothing, as the Manager decided it
   *  for this one launch from this computer's setting and from who asked for it (`cotal host
   *  full-access`). Set only where {@link Connector.needsFullAccess} says that the launch needs it.
   *  Never kept: every launch is decided again. */
  fullAccess?: true;
  /** Extra environment names an operator deliberately declared in `spawn.env`, resolved by the
   *  caller exactly as {@link mcpServers} is. The default supplies no extras: the child receives the
   *  fixed OS allow-list, the machine-wide `COTAL_*` operator knobs, and connector-declared inputs
   *  only. Connectors never read Cotal config themselves. Host-session markers are not forwarded unless
   *  named here. */
  envAllow?: readonly string[];
  /** Absolute harness executable paths resolved by the manager during boot, keyed by the connector's
   * declared `requires` names. Managed launches use these exact files rather than resolving PATH
   * again later. Absent for standalone/foreground launches that have no manager boot inventory. */
  resolvedBinaries?: Readonly<Record<string, string>>;
  /** The PATH {@link resolvedBinaries} were resolved on, for a run of one of them to start what it needs by name. Absent when
   *  no application PATH was read; a run then keeps its own PATH. */
  resolvedPath?: string;
  /** The host's rule for a local folder this launch trusts, set by the manager. A connector that must know
   *  that only this account can write a folder asks it about one its group can write. Without it, such a
   *  folder is refused. */
  folderWriterGap?: FolderWriterCheck;
  /** The manager's workspace root. Connectors that keep per-agent local state (e.g. the OpenCode
   *  connector's SQLite DB + serve pidfile) pin it here so a per-agent working directory ({@link cwd})
   *  — which can point at any repo — doesn't scatter that state into the target tree. */
  workspaceRoot?: string;
  /** The authorized directory a supervised seat runs in, set by the manager beside runtime spawn.
   *  A connector can declare native startup choices for that directory. A foreground launch runs
   *  in the operator's terminal and omits it. */
  cwd?: string;
}

/** The `once` seat a {@link Connector.retireAfterExit} call is about: the launch inputs that
 *  locate what the connector recorded for it. */
export interface OnceSeat {
  space: string;
  name: string;
  lifecycleUid: string;
  /** The manager's workspace root, as {@link LaunchOpts.workspaceRoot} carried it at launch. */
  workspaceRoot: string;
}

/** What {@link Connector.needsFullAccess} is asked about. The Manager also asks before the start, when a
 *  {@link LaunchOpts.carried} conversation has no home of its own yet. */
export type ClaudeSeatMode = "structured" | "first-run-structured";
export const CLAUDE_FIRST_RUN_NOTICE = "This agent runs without Claude Code's screen because Claude Code's first setup wasn't finished when it started. New agents get a terminal once you run claude in one and finish that setup.";

export type FullAccessLaunch = Pick<LaunchOpts, "cwd" | "launchOptions" | "claudeSeatMode"> & { carried?: Omit<NonNullable<LaunchOpts["carried"]>, "home"> };

/** A recipe for starting an agent as a mesh node — command, args, and extra env. */
export interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Non-secret notice the Manager logs and shows on the managed row after starting the process. */
  startupNotice?: string;
  /** Run a connector-owned controller on pipes, without an attachable terminal. */
  headless?: true;
  /** The Claude seat mode selected for this launch, retained for this same agent. */
  claudeSeatMode?: ClaudeSeatMode;
  /** Auto-clear a one-time spawn prompt: when this text appears in the agent's
   *  early output, the runtime presses Enter once so a supervised launch stays
   *  non-interactive. Matched after stripping ANSI + whitespace (TUIs position
   *  text with cursor moves, not spaces); a text with nothing left after stripping, `""` included,
   *  is refused before the seat starts. */
  confirm?: string;
  /** Optional native startup choices, answered in order before confirm. A choice marked
   * `optional` may be passed over for the next one. Only the startup watch may answer them;
   * ordinary tool permissions remain the harness's responsibility. */
  confirmBefore?: readonly StartupReply[];
  /** Optional texts that show the harness reached its input screen without showing confirm, for a
   * harness that shows that prompt only in some setups. Each is matched within one visible line,
   * normalized like confirm. Seen on two consecutive screen reads, it ends the startup watch with
   * no key. Requires confirm. */
  confirmReady?: readonly string[];
  /** Optional native startup screens the watch never answers, such as a harness's first-run setup or
   * a safety warning only its user may accept. Each is matched like a confirmBefore prompt. While one
   * is on screen no key is sent, and when the startup bound ends with one on screen the failure names
   * its reason. Requires confirm. */
  confirmBlockers?: readonly StartupBlocker[];
  /** A line the startup watch must see on a screen read after the Enter that answered
   *  {@link confirm}, before it records `confirmed`. It is read across consecutive lines however a
   *  narrow pane wraps it, ignoring whitespace and the box or bar marks at each line's edges. It has
   *  a bound of its own, as long as the prompt's. Use it when answering the prompt does not by itself
   *  show the state a launch needs, as Claude's registration notice shows its channel server was
   *  admitted. */
  confirmNotice?: string;
  /** This agent's local control endpoint: the OS path its lifecycle hooks connect to (the child
   *  env's `COTAL_CONTROL_SOCKET`), the key that both ends prove they hold without sending it, and
   *  the exchange version (both in the launch material). The connector mints it in `buildLaunch`;
   *  the manager keeps it IN MEMORY (never persisted) to send a cooperative `{op:"shutdown"}` on a
   *  runtime that can't deliver a clean exit signal (ConPTY/Windows) and to read Pi's session.
   *  Absent only for a connector with no control plane at all. */
  control?: ControlEndpoint;
  /** Connector-owned host-session state file. A supervised restart reads this exact manager-provided
   *  path after process exit, then verifies the successor reports the same session over `control`.
   *  Contains no transcript or credential; currently used by Pi for its current session id. */
  sessionStatePath?: string;
  /** Where a `resume` launch records its fork's provenance, for a connector whose seat makes the fork
   *  after launch: a JSON file the seat writes holding `source` (the session id it forked, or
   *  the opaque {@link resumeRecordSource}),
   *  `transcriptSha256` (SHA-256 over the source transcript as it read it) and `title` when the
   *  source has one. The manager records it on the seat's resume document, and `cotal ps` shows it.
   *  The manager keeps a title of at most 1024 characters, so the connector refuses before launch a
   *  source whose title is longer. */
  resumeRecordPath?: string;
  /** An opaque reference to the newly created local fork, in place of its native source ID. The
   * Manager records and passes it back as `resume` when recovering the seat. The connector must
   * resolve it only to that retained copy and refuse if the copy is gone. */
  resumeRecordSource?: string;
  /** Private temporary directories this launch wrote for its child to read (a persona carrier, an
   *  MCP config file), from `writeLaunchArtifact`. The launcher that spawns this spec owns them: it
   *  removes them with `discardLaunchArtifacts` once it has proved the child gone (see core
   *  launch-artifacts). */
  artifacts?: string[];
}

/** One provider-specific model variant. `options` is opaque connector metadata for UIs; core never
 *  interprets it or feeds it back into launch. */
export interface ModelVariantInfo {
  name: string;
  options?: Record<string, unknown>;
}

/** One option of a choice {@link ModeInfo}. `id` is the value a launch passes. */
export interface ModeOption {
  id: string;
  label: string;
}

/** A launch setting a model offers besides its variant, such as a fast tier or an agent. A toggle is
 *  on or off; a choice picks one option. `default` is what the harness runs when a launch does not
 *  name the mode. `unavailable` is set when the logged-in account cannot run the mode, and says why
 *  for a person to read; a manager refuses a launch that turns the mode on, a toggle to `true` or a
 *  choice to any option but `default`, and launches one that sets it off. */
export type ModeInfo =
  | { id: string; label: string; kind: "toggle"; default: boolean; unavailable?: string }
  | { id: string; label: string; kind: "choice"; options: ModeOption[]; default: string; unavailable?: string };

/** A launch's mode choices, by {@link ModeInfo.id}: a boolean for a toggle, an option id for a choice. */
export type LaunchModes = Record<string, boolean | string>;

/** One model a connector can launch. `id` is the value to pass as {@link LaunchOpts.model}; a variant
 *  and modes are selected separately via {@link LaunchOpts.variant} and {@link LaunchOpts.modes}, and
 *  a manager refuses either when this row does not list it. */
export interface ModelInfo {
  id: string;
  /** Other values the harness takes as {@link LaunchOpts.model} for this row, such as the full id an
   *  alias row resolves to today. A launch that names one is checked against this row. */
  aliases?: string[];
  name?: string;
  provider?: string;
  description?: string;
  /** The model the harness runs when a launch names none. At most one row of a catalog sets it. */
  isDefault?: boolean;
  variants?: ModelVariantInfo[];
  /** The variant the harness runs when a launch names none. It is the name of one of {@link variants}. */
  defaultVariant?: string;
  /** The modes this model offers, each marked `unavailable` when the account the harness is logged in
   *  as cannot run it. */
  modes?: ModeInfo[];
}

/** Connector-provided model catalog. Optional by design: some hosts have no local model-list API. */
export interface ModelCatalog {
  source?: string;
  models: ModelInfo[];
  /** Set by a connector whose install exposes no catalog it can list, saying why and what to pass
   *  instead. The manager reports that connector `supported: false` rather than as a failed read. */
  unavailable?: string;
  /** Set by a connector whose harness also runs models this list does not show, such as any model a
   *  custom endpoint serves, saying why. A launch that names only a model the list does not show is
   *  then left to the harness. */
  incomplete?: string;
}

export interface ModelCatalogOpts {
  refresh?: boolean;
  /** Absolute harness paths the manager resolved at boot, keyed by the connector's `requires` names.
   *  The same record a managed launch receives as {@link LaunchOpts.resolvedBinaries}. A catalog reads
   *  these files rather than resolving the bare name again, so it runs the binary a spawn will run.
   *  Absent when no manager boot inventory exists, as for a standalone call. */
  resolvedBinaries?: Readonly<Record<string, string>>;
  /** The PATH {@link resolvedBinaries} were resolved on, for a run of one of them to start what it needs by name. Absent when
   *  no application PATH was read; a run then keeps its own PATH. */
  resolvedPath?: string;
  /** The extra environment names the operator declared in `spawn.env`, read from the config a spawn
   *  would read now: what a managed launch receives as {@link LaunchOpts.envAllow}. A catalog that
   *  runs its harness passes them on as the launch does, so it lists the models a seat reaches.
   *  Absent when none are declared, or for a standalone call. */
  envAllow?: readonly string[];
}

/** What a seat on a connector runs on its `agent` endpoint (SPEC 13.22), and how the manager lists
 *  it before any seat exists. */
export interface ConnectorCommands {
  /** What a seat's `command` takes. A first command with any other target is refused at spawn. */
  readonly targets: readonly CommandTarget[];
  /** What a seat started in `cwd` would list, read from the harness the seat would run, so the names
   *  are the ones its `command` takes. Starts no seat, joins no mesh and keeps nothing. Resolves
   *  `supported: false` when this install runs no commands; rejects when the harness did not answer. */
  list(opts: CommandListOpts): Promise<CommandCatalog>;
}

export interface CommandListOpts {
  /** The canonical directory the seat would start in. */
  cwd: string;
  /** As {@link ModelCatalogOpts.resolvedBinaries}. */
  resolvedBinaries?: Readonly<Record<string, string>>;
  /** The PATH {@link resolvedBinaries} were resolved on, for a run of one of them to start what it needs by name. Absent when
   *  no application PATH was read; a run then keeps its own PATH. */
  resolvedPath?: string;
  /** The operator's spawn env allowlist, as {@link LaunchOpts.envAllow}, so the harness reads the
   *  configuration a seat's would. */
  envAllow?: readonly string[];
}

/** One value of a connector's `launchOptions["seat-mode"]`: how its seat runs the harness. `id` is
 *  the value a launch passes, `label` what a person reads. */
export interface SeatModeInfo {
  id: string;
  label: string;
}

/** The launch option key that selects a {@link SeatModeInfo}. The connector consumes it; it is never
 *  relayed to the harness as an argument. */
export const SEAT_MODE_OPTION = "seat-mode";

/** What a connector's {@link Connector.seatModes} reads before launch. */
export interface SeatModeOpts {
  /** As {@link ModelCatalogOpts.resolvedBinaries}. */
  resolvedBinaries?: Readonly<Record<string, string>>;
  /** The PATH {@link resolvedBinaries} were resolved on, for a run of one of them to start what it needs by name. Absent when
   *  no application PATH was read; a run then keeps its own PATH. */
  resolvedPath?: string;
}

/** One saved harness session a launcher may fork from. `id` is the harness's own session id, which
 *  stays on the Manager's host: a Manager hands callers an opaque handle for it, never this value. */
export interface SavedSessionInfo {
  id: string;
  /** The harness's own display title for the session. It must not carry the session id, a path, a
   *  store name or transcript text: a Manager shows it to callers, and replaces a title that holds
   *  the id, the directory, the store or the home directory with a neutral one. */
  title: string;
  /** When the session last changed, as an RFC 3339 UTC time. Absent when the harness does not say. */
  updatedAt?: string;
  /** The saved record's revision in its store, 1 to 512 characters: the same value while the record
   *  is unchanged, a different one after any write to it. It stays on the Manager's host. A Manager
   *  binds a handle to it and refuses the fork when the record's revision changed since the listing. */
  revision: string;
  /** The bytes that {@link ConnectorSessions.exportFile} writes for the session at this revision. A row without it
   *  can't move to another computer. No listing shows it: a Manager answers it to a person who asks to send it. */
  size?: number;
  state: "saved" | "active" | "archived" | "unknown";
}

/** A connector's saved sessions for one directory, or why it lists none. `store` names the native
 *  store the listing read, 1 to 512 characters: the same value each time the same store is read, and
 *  a different one for any other store, such as another profile, home or configuration directory. It
 *  stays on the Manager's host. A Manager binds each handle to it and refuses the fork when a later
 *  listing names another store or none. `reason` is for the Manager's host log only: callers
 *  receive the Manager's own text. */
export type SavedSessionList =
  | { supported: true; store: string; sessions: SavedSessionInfo[] }
  | { supported: false; reason: string };

/** Host-local coordinates checked when a saved-session handle is redeemed. */
export interface SavedSessionSource {
  readonly cwd: string;
  readonly store: string;
  readonly revision: string;
  /** Optional exact local export approved at this revision. One-shot launch input, not a request,
   * transport payload, or retained launch field. */
  readonly snapshot?: Uint8Array;
  /** One-shot live capture held open by the Manager until buildLaunch finishes. Never serialized. */
  readonly snapshotFile?: LocalForkSnapshotFile;
  /** For a session that another computer sent: the folder there, which its messages name in place of {@link cwd}. It
   *  stays on the Manager's host. */
  readonly recordedCwd?: string;
}

export interface LocalForkSnapshotFile {
  /** Read with an explicit position. Closing the descriptor belongs to the Manager. */
  readonly fd: number;
  readonly size: number;
  close(): void;
}

/** The host's rule for who may write a local folder: why another account could write the folder open as
 *  `fd`, as text that follows its path in a sentence, or nothing when none can. It reads its evidence at
 *  each call and from the descriptor, so the answer is about that folder whatever its path names later.
 *  Throws, with text of the same form, when it could not read that evidence. */
export type FolderWriterCheck = (fd: number) => string | undefined;

/** Largest raw snapshot returned inline by the local fork-source operation. */
export const LOCAL_FORK_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;

/** Local file captures need room for the Manager's stage and the connector's independent copy.
 * Bound each capture's disk footprint even when the host still has room for a larger transcript. */
export const LOCAL_FORK_FILE_MAX_BYTES = 256 * 1024 * 1024;

/** Host-only route negotiated by `fork-source`; a capture name is never a path. */
export const LOCAL_FORK_FILE_TOKEN = /^fork-[a-f0-9]{32}$/;

/** Fixed directory under the real user's home, independent of the seat's environment. */
export const LOCAL_FORK_FILE_DIR = ".cotal-live-forks";

/** Maximum UTF-8 byte length of one JSONL row verified for a local file fork. */
export const LOCAL_FORK_ROW_MAX_BYTES = 64 * 1024 * 1024;

export interface SavedSessionListOpts {
  /** The canonical directory whose sessions are listed. A connector lists only sessions recorded for
   *  exactly this directory, never a parent, a child, a worktree or another store. */
  cwd: string;
  /** As {@link ModelCatalogOpts.resolvedBinaries}. */
  resolvedBinaries?: Readonly<Record<string, string>>;
  /** The PATH {@link resolvedBinaries} were resolved on, for a run of one of them to start what it needs by name. Absent when
   *  no application PATH was read; a run then keeps its own PATH. */
  resolvedPath?: string;
  /** As {@link LaunchOpts.envAllow}, so the harness reads the store a seat would. */
  envAllow?: readonly string[];
  /** As {@link LaunchOpts.folderWriterGap}. */
  folderWriterGap?: FolderWriterCheck;
}

/** How a manager lists a harness's saved sessions before launch. */
export interface ConnectorSessions {
  /** The sessions saved for `cwd` in the store a seat started there would read, newest first, with
   *  that store's identity and each record's revision. Starts no model and changes no saved state.
   *  Resolves `supported: false` when this install keeps no sessions it can list; rejects when the
   *  harness did not answer. A rejection's text and a `supported: false` reason stay in the Manager's
   *  host log. */
  list(opts: SavedSessionListOpts): Promise<SavedSessionList>;
  /** The exact snapshot of one listed session at the store and revision it was listed at, for a
   *  connector whose launch cannot read its store itself. A manager calls it when it redeems that
   *  session's handle and hands the bytes to the launch as {@link SavedSessionSource.snapshot}, up to
   *  {@link LOCAL_FORK_SNAPSHOT_MAX_BYTES}. Starts no model and changes no saved state. Rejects when
   *  the store or the session changed since the listing, or the harness did not answer; the text
   *  stays in the Manager's host log. */
  capture?(opts: SavedSessionCaptureOpts): Promise<Uint8Array>;
  /** Read an explicitly named local source for an owner-authorized Manager `--resume` launch.
   *  No launch or source write is allowed here. The Manager passes the captured source to the
   *  connector as one-shot launch input, with the same custody as a saved-session handle. */
  captureResume?(opts: SavedSessionListOpts & { id: string }): Promise<SavedSessionSource>;
  /** Copy one listed session, at the store and revision it was listed at, byte for byte into an open
   *  empty file, for a move to another computer. Reads the session in pieces and gives way to the
   *  Manager's other work. Starts no model and changes no saved state. Rejects as {@link capture} does,
   *  and when it can't read the session whole. */
  exportFile?(opts: SavedSessionExportOpts): Promise<SavedSessionFile>;
  /** Read a session file that another computer sent, whole, before anything is offered from it. Rejects one
   *  that is not a whole session of this harness. A connector with it also launches a fork of that file: the
   *  Manager hands it over as {@link SavedSessionSource.snapshotFile} under {@link RECEIVED_SESSION_STORE}. */
  readReceived?(file: { fd: number; size: number; signal?: AbortSignal }): Promise<ReceivedSession>;
  /** Verify the exact saved chat reported by a stopped seat in its own launch store. */
  stoppedRevision?(opts: SavedSessionListOpts & { id: string; store: string }): Promise<string | undefined>;
}

/** The store that a received session is listed at: this and the ID of its transfer. No harness has such a store. */
export const RECEIVED_SESSION_STORE = "received:";

export interface SavedSessionExportOpts extends SavedSessionCaptureOpts {
  /** Where the bytes go: open for writing, empty and private. Closing it belongs to the Manager. */
  fd: number;
  /** Told how many bytes there are before the first one is written. A throw from it ends the copy. */
  begin?: (size: number) => void;
  signal?: AbortSignal;
}

/** The copy that {@link ConnectorSessions.exportFile} wrote: its size in bytes and its SHA-256 in hexadecimal digits. */
export interface SavedSessionFile { size: number; sha256: string }

/** What a received session file holds: the session's native id, the revision its launch checks the file against, and
 *  the folder of the other computer that its messages name. */
export interface ReceivedSession { sessionId: string; revision: string; recordedCwd: string }

/** The listed session {@link ConnectorSessions.capture} reads. */
export interface SavedSessionCaptureOpts extends SavedSessionListOpts {
  /** The listed row's native id. */
  id: string;
  /** The store and revision the row was listed at. */
  store: string;
  revision: string;
}

/** Manager-facing wrapper for one connector's catalog lookup. */
export interface ConnectorModelCatalog extends ModelCatalog {
  agent: string;
  supported: boolean;
  error?: string;
}

/** Which agent a launch is for, and the folder that its Manager keeps its agents' homes in. */
export interface LaunchSeat {
  readonly root: string;
  readonly space: string;
  readonly name: string;
  /** The life that goes on with this launch, at a restart, a wake or a resume. Absent for a new agent. */
  readonly lifecycleUid?: string;
}

/** How one agent gets a sign-in of its own. It lies in the agent's seat home, under `<root>/.cotal/<connector's name>/`, and the mark in
 *  seat-sign-in.ts says which agent may use it. None of these reads, returns or reports anything that the harness prints. */
export interface SeatOwnSignIn {
  /** The file in the seat home that the harness keeps its sign-in in. */
  readonly credentials: string;
  /** Why no agent can have one on this computer, in whole sentences, or undefined when one can. It changes nothing. */
  unavailable(): string | undefined;
  /** Let the person sign in. The harness gets this process's terminal directly. Throws unless its sign-in lies in `home` afterwards. */
  signIn(home: string, programs: Pick<LaunchOpts, "resolvedBinaries" | "resolvedPath">): Promise<void>;
  /** The harness's own sign-out, for this `home` only. It ends within seconds, whatever the maker's server answers. */
  signOut(home: string, programs: Pick<LaunchOpts, "resolvedBinaries" | "resolvedPath">): Promise<void>;
}

/** Why agents of one type can't start on this computer, or may not. */
export interface LaunchObstacle {
  /** What to tell the person, in whole sentences. */
  readonly reason: string;
  /** The system's setting that is certainly in the way. Absent: nobody could tell, and a launch finds out. */
  readonly setting?: "windows-developer-mode";
  /** What an administrator can run in a terminal to take the obstacle away, as it stands: the command, what it allows in one sentence, and
   *  the command that takes it back. The desktop app shows them to be copied and never runs them, and only from Cotal's own connectors. */
  readonly command?: { readonly run: string; readonly effect: string; readonly undo: string };
}

/** How a person installs the harness a connector runs, from its maker. It is data, cached in the
 *  extensions manifest beside {@link Connector.requires}, so an app can offer the install before it
 *  imports the connector. The app builds every command from these fields and from nothing else. */
export interface HarnessInstall {
  /** The harness as people know it, such as "Claude Code". */
  readonly title: string;
  /** Who makes it, such as "Anthropic". */
  readonly maker: string;
  /** The maker's installer for each operating system. A system left out has none. */
  readonly installers: Readonly<Partial<Record<"darwin" | "linux" | "win32", HarnessInstaller>>>;
  /** The harness's own sign-in, when it has a command that checks it and one that starts it in the
   *  browser. Each command starts with an executable from {@link Connector.requires}. */
  readonly signIn?: {
    readonly status: readonly string[];
    readonly login: readonly string[];
    readonly elsewhere?: { readonly kind: "device-code"; readonly argv: readonly string[] };
    /** The command that takes an API key on its standard input and keeps it as the harness's sign-in. */
    readonly key?: { readonly kind: "stdin"; readonly argv: readonly string[] };
  };
  /** The maker's documented update for each operating system. */
  readonly update?: Readonly<Partial<Record<"darwin" | "linux" | "win32", HarnessUpdate>>>;
  /** The maker's documented removal or paths created by its installer, by operating system. */
  readonly remove?: Readonly<Partial<Record<"darwin" | "linux" | "win32", HarnessRemove>>>;
}

/** A maker update either reruns its declared installer or invokes one fixed harness command. */
export type HarnessUpdate =
  | { readonly kind: "installer" }
  | { readonly kind: "command"; readonly argv: readonly string[] };

/** A maker removal invokes one fixed harness command or removes fixed account-relative paths. */
export type HarnessRemove =
  | { readonly kind: "command"; readonly argv: readonly string[] }
  | { readonly kind: "paths"; readonly paths: readonly string[] };

/** One installer script a harness's maker publishes. It runs for the person's own account, with no
 *  terminal and no administrator rights. */
export interface HarnessInstaller {
  /** The script's https address. macOS and Linux pipe it to {@link shell}; Windows runs it in
   *  PowerShell. */
  readonly script: string;
  /** The shell the maker's instructions pipe the script to on macOS and Linux. */
  readonly shell?: "sh" | "bash";
  /** Variables the maker documents for a run without a terminal. */
  readonly env?: Readonly<Record<string, string>>;
  /** The folder the installer puts the executables in: `~/` starts the home folder, and on Windows
   *  `%NAME%\` starts a folder variable. An app adds it to PATH when the installer does not. */
  readonly binDir: string;
  /** Executables the installer needs on PATH before it runs, such as `node`. */
  readonly needs?: readonly string[];
}

/**
 * A bridge that knows how to launch one agent type (Claude Code, OpenCode, the CLI
 * peer …) as a Cotal mesh node — an {@link Extension} of kind `"connector"`.
 * `name` is the agent type it handles — the key the manager resolves by.
 * Connectors self-register on import; the manager resolves them from the registry,
 * and core stays ignorant of which ones exist.
 */
export interface Connector extends Extension {
  /** This connector honors service-checked channel launch material before performing channel operations. */
  serviceCheckedChannels?: true;
  /** `buildLaunch` accepts `validateOnly` and does not write files or change state in that mode. */
  supportsLaunchValidation?: true;
  readonly kind: "connector";
  readonly name: string;
  /** Seats launched by this connector understand launcher-pinned static Manager self routes. The
   *  Manager records this declaration with the lifecycle and may issue instance-only baseline rows
   *  only when it is true. Absent is legacy/unknown and never inferred from a connector name. */
  readonly staticManagerInstanceRoutes?: true;
  /** Connector-owned setup surface. The base CLI resolves this through the extension registry and
   * never carries a harness's asset names or native install commands itself. */
  readonly setup?: ExtensionRef;
  /** Start an operator-selected host before the Manager admits seats. Return its async teardown.
   * The Manager supplies the scope and pinned executables. The connector validates its own settings. */
  startManagerHost?(opts: {
    workspace: string;
    space: string;
    /** Verified Manager owner for a dedicated signed-in host. Absent for static auth. */
    owner?: string;
    binaries: Readonly<Record<string, string>>;
    settings: Readonly<Record<string, unknown>>;
  }): Promise<() => Promise<void>>;
  /** The systems on which a Manager can't start this agent type, whatever is installed there. `terminal`: it still runs in a terminal
   *  that the person starts it in. A Manager lists the type as unavailable there and an app offers no install for it.
   *  {@link launchUnavailable} must refuse such a launch itself. Absent: a Manager can start it on every system. */
  readonly unmanagedOn?: Readonly<Partial<Record<"darwin" | "linux" | "win32", "never" | "terminal">>>;
  /** Return a host-specific refusal without taking action or writing anything. A defined `cwd`
   *  means a supervised Manager launch. `buildLaunch` must refuse the same conditions itself. */
  launchUnavailable?(opts?: Pick<LaunchOpts, "cwd" | "resume"> & { readonly seat?: LaunchSeat }): string | undefined;
  /** A sign-in that one agent has for itself, where the person's own can't be used. Absent: agents of this type never have one. */
  readonly ownSignIn?: SeatOwnSignIn;
  /** What on this computer keeps agents of this type from starting here with the options that Cotal starts them with by itself. The desktop
   *  app shows it before one is started. It asks only a connector that declares {@link setup}, once Cotal has set up its connectors, and
   *  names the programs it found. It speaks only of this process's own account and environment, and reads without changing anything. No
   *  answer says only that nothing is known to be in the way. It is no permission, and the launch still decides. */
  launchObstacle?(found?: Pick<LaunchOpts, "resolvedBinaries" | "resolvedPath">): LaunchObstacle | undefined | Promise<LaunchObstacle | undefined>;
  /** Refuse invalid launch options without inspecting the execution host or changing state. A
   *  Manager checks before accepting even a delegated launch. The builder checks direct launches. */
  validateLaunchOptions?(opts: Pick<LaunchOpts, "name" | "configPath" | "launchOptions">): void;
  buildLaunch(opts: LaunchOpts): LaunchSpec;
  /** Optional nonblocking builder for a Manager. It receives the same trusted input and honors
   *  `validateOnly`; direct launchers still use {@link buildLaunch}. */
  buildManagedLaunch?(opts: LaunchOpts): LaunchSpec | Promise<LaunchSpec>;
  /** Check a dependency on the execution host before a real launch builds, reserves or accepts anything. It leaves nothing behind, and a
   *  refusal is an {@link EpEnvelopeError} that says `not-executed`. Never used for previews. */
  preflightLaunch?(opts: LaunchOpts, cwd: string): Promise<void>;
  /** Whether this launch starts in a mode where the harness asks for nothing, and has no terminal to
   *  show its own warning about that in. The Manager then decides whether it may, and `buildLaunch`
   *  must refuse such a launch without {@link LaunchOpts.fullAccess}. Absent: no launch does. */
  needsFullAccess?(opts: FullAccessLaunch): boolean;
  /** Optional model catalog hook. The manager calls this for selector UIs and keeps the last answer.
   *  A launch's model, variant and modes are checked against the kept catalog, and one it does not
   *  list is refused. Without this hook, or with a catalog that reports none, is incomplete or cannot
   *  be read, a model named alone is left to the harness, and a variant or modes need a row. */
  listModels?(opts?: ModelCatalogOpts): ModelCatalog | Promise<ModelCatalog>;
  /** The model the harness runs for `model`, a launch's value that the catalog lists neither as a row
   *  nor among a row's aliases, as the harness itself resolves it. An alias or spelling it takes comes
   *  back as the id of the model it runs, and a value it does not know comes back as given. The launch
   *  is then checked against the row of the answer. A failed answer counts as a catalog that cannot be
   *  read. Without this hook, such a value is checked as given. */
  resolveModel?(model: string, opts?: ModelCatalogOpts): string | Promise<string>;
  /** The harness commands and skills its seats run. Absent: they run none, and the manager answers
   *  `supported: false` before launch. */
  readonly commands?: ConnectorCommands;
  /** The values this connector takes in `launchOptions["seat-mode"]` ({@link SEAT_MODE_OPTION}) on
   *  this host, the default first. Absent: it takes none, and a manager refuses a launch that names
   *  one before anything is provisioned. A value other than the first is refused on a runtime that
   *  does not run the seat as a local child. `buildLaunch` must refuse a value this does not list. */
  seatModes?(opts?: SeatModeOpts): readonly SeatModeInfo[];
  /** Resolve the default for a managed launch before its permission decision. */
  chooseClaudeSeatMode?(opts: LaunchOpts): ClaudeSeatMode | undefined;
  /** The saved sessions a launch on this connector may fork from. Absent: the manager answers
   *  `supported: false` before launch. Only a connector that also sets {@link supportsResume} or
   *  {@link supportsSnapshotFork} offers them; one that sets only the second forks a listed row
   *  through its handle and still refuses a raw id. */
  readonly sessions?: ConnectorSessions;
  /** Can capture a process-pinned local fork source and accept its approved snapshot at launch.
   * Does not enable raw-ID resume. A closed store is listed only through {@link sessions}. */
  readonly supportsSnapshotFork?: true;
  /** This local connector can redeem and launch an authenticated live `fork-source` file capture. */
  readonly supportsFileSnapshotFork?: true;
  /** The channel this connector publishes an agent's AG-UI event plane to (see
   *  {@link LaunchOpts.events}). OPTIONAL: only connectors that actually emit implement it, and
   *  asking for `events` from one that does not FAILS LOUD in the manager rather than minting a
   *  grant nothing will ever use.
   *
   *  It takes the agent's PRINCIPAL, never its display name. A display name is UI convenience and is
   *  not an identity: this mesh permits two live agents to carry one name, so a name-keyed channel
   *  fuses two principals' streams onto one subject and authorizes both onto it from the same
   *  name-only value. The principal is the address. Connectors derive the channel with core's own
   *  `eventChannel`, so the grant the manager mints here and the subject the session publishes to
   *  are the same derivation and cannot drift. */
  eventChannel?(principal: { owner: string; actor: string }): string;
  /** A session this connector launches serves its harness's tool permissions on the agent's
   *  `agent` endpoint (SPEC 13.22) when the mesh is user-auth. A launch capability and nothing more:
   *  it does not say a given session's endpoint will open. */
  readonly prompts?: true;
  /** External executables this connector invokes beyond `LaunchSpec.command` (e.g. the
   *  `claude` / `opencode` CLI). A preflight PATH hint, not a full environment validator: the
   *  manager resolves each at boot, passes the absolute path through {@link LaunchOpts.resolvedBinaries},
   *  and fails with a clear error naming a missing one. Optional — omit for connectors
   *  whose harness runs in-process. */
  readonly requires?: readonly string[];
  /** How a person installs what {@link requires} names, from its maker. Absent: no app offers to
   *  install it. */
  readonly install?: HarnessInstall;
  /** Directory of installable editor-plugin assets shipped with the connector
   *  (e.g. a Claude Code plugin dir), when the agent type needs a one-time
   *  plugin install. Consumers (like `cotal setup`) resolve it via the registry
   *  so they never import the extension package directly. */
  readonly pluginRoot?: string;
  /** Whether this connector can honor {@link LaunchOpts.resume} (fork an existing session into the
   *  mesh). The manager reads this as a PRE-MINT preflight: when `resume` is requested for a connector
   *  that doesn't declare support, it fails loud BEFORE any provisioning side effect (mirrors the
   *  {@link requires} PATH preflight) — so an unsupported resume can never mint-then-orphan creds +
   *  durables. Default-deny: absent/false → not supported, and `buildLaunch` throwing on `resume`
   *  stays as the backstop. Only a connector that forks-from a prior session (never hijacks it) sets
   *  this `true`. */
  readonly supportsResume?: boolean;
  /** Where this connector's host keeps resumable transcripts, so the CLI can carry one to a manager
   *  on another host (docs/design/resume-transfer.md section 10). A connector without it never receives
   *  a carried transcript: its resume id resolves on the manager's host. */
  readonly resumeTranscript?: ResumeTranscriptLocator;
  /** Whether this connector can reopen the exact host session named by
   *  {@link LaunchOpts.continueSession} after a supervised process crash. Default-deny. */
  readonly supportsSessionContinuation?: boolean;
  /** Whether a seat on this connector can sleep and continue the same conversation on wake,
   *  serving `quiesce` and `unquiesce` on its control endpoint from its driver state. Default-deny. */
  readonly supportsSleep?: boolean;
  /** Whether this connector sees every change of conversation inside its harness, so that the session it
   *  names is the harness's own id of the conversation the agent holds. Default-deny. */
  readonly confirmsSession?: true;
  /** Whether this connector honors {@link LaunchOpts.reopenSession}: it reopens that existing host
   *  session or fails the launch when it does not exist. Default-deny. */
  readonly supportsSessionReopen?: boolean;
  /** Whether a launch without {@link LaunchOpts.resume}, {@link LaunchOpts.continueSession} or
   * {@link LaunchOpts.reopenSession} creates a new host session. This is the first-cutover
   * continuity declaration: a manager may describe it as `fresh`, but must never infer it by
   * connector name or by probing a live host. */
  readonly supportsFreshStart?: boolean;
  /**
   * Whether this connector can tell its host that the advertised `cotal_*` list changed.
   *
   * Default-deny. The advertised `cotal_*` list is a function of the session's mesh
   * config (spawn tools appear or vanish with the connection). A session that changes
   * connection therefore changes the advertised surface. Some hosts can tell the
   * session the list changed; some take a tool map once and cannot. Consumers above
   * this boundary branch on THIS FLAG, never on the connector's name and never on
   * the transport. A connection-changing op against a connector that does not declare
   * this MUST fail loud ({@link refuseUnannouncedToolListChange}) rather than leave a
   * stale list that still accepts the call and is denied at the wire.
   */
  readonly supportsToolListAnnounce?: boolean;
  /** Whether this connector can honor {@link LaunchOpts.variant}. Default-deny so a variant request
   *  fails before provisioning side effects in the manager. */
  readonly supportsModelVariant?: boolean;
  /** Whether this connector renders {@link LaunchOpts.modes}. Default-deny so a modes request fails
   *  before provisioning side effects in the manager. */
  readonly supportsModes?: boolean;
  /** Whether this connector can honor {@link LaunchOpts.prompt} as the harness's first turn.
   *  Default-deny, so a prompt on a connector that does not declare it fails before any
   *  provisioning rather than being accepted and never submitted. */
  readonly supportsPrompt?: boolean;
  /** Whether this connector can honor {@link LaunchOpts.askPermissions}. Default-deny, so a launch
   *  that asks for it fails before any provisioning rather than running without asking. */
  readonly supportsAskPermissions?: boolean;
  /** Whether this connector can honor {@link LaunchOpts.reasoningEvents}. Default-deny, so a launch
   *  that asks for it fails before any provisioning rather than publishing no reasoning. */
  readonly supportsReasoningEvents?: boolean;
  /** The settings whose allowed values this connector's seats enforce from
   *  {@link LaunchOpts.fixedOptions} on every path with that effect. Default-deny: a spawn that names
   *  a setting not listed here is refused before any provisioning, rather than started with a limit
   *  nothing enforces. */
  readonly fixedOptions?: readonly string[];
  /** The bytes a terminal sends for the key that interrupts the harness's live turn, such as
   *  `"\x1b"` for Escape. The manager's `interrupt` command writes them into a seat's terminal.
   *  Declare it only after a live check shows the key ending a turn. Absent, the command refuses
   *  seats on this connector. */
  readonly interruptKey?: string;
  /** Whether a seat on this connector takes a relayed turn on an idle fresh session, hands it to
   *  the harness at most once, and yields when the turn ends. A `once` spawn needs it. Declare it
   *  only after a live check shows the harness doing all three; serving `turn-pending` is not
   *  enough. Default-deny. */
  readonly supportsTurnRelay?: boolean;
  /** The managed self-wake path checks the current Manager before native dispatch and retains a dispatch claim. */
  readonly supportsManagedParticipantRelay?: true;
  /** Why this connector cannot take a relayed turn, in a clause the manager appends to its
   *  refusal of a `once` spawn. Only meaningful without {@link supportsTurnRelay}. */
  readonly turnRelayRefusal?: string;
  /** A `once` seat on this connector is served its task only when its startup watch ended
   *  `confirmed` (the runtime's {@link AgentHandle.startupOutcome}), or ended `ready` and the seat
   *  gave the proof {@link idleWakeProofRequired} asks for. The value is the clause the manager's
   *  failure gives for any other outcome. A runtime that does not report the outcome refuses such a
   *  spawn. */
  readonly onceNeedsConfirmed?: string;
  /** A seat on this connector is woken while idle by mesh traffic only when its startup watch ended
   *  `confirmed`. A plain spawn whose watch ended `ready` still succeeds; its reply carries this
   *  clause as `startupNotice` and the seat's `ps` row carries it, so the spawner and the operator
   *  learn that the seat does not wake on its own. A runtime that does not report the outcome
   *  carries no notice. */
  readonly idleWakeNeedsConfirmed?: string;
  /** A seat on this connector whose startup watch ended `ready` must prove another idle-wake path.
   *  The value names that requirement. A manager that reports startup outcome refuses the launch
   *  when no other path is proven. A connector that declares {@link idleWakeNeedsConfirmed} keeps
   *  that legacy behavior instead: a plain spawn succeeds with the notice, a `once` spawn is refused. */
  readonly idleWakeProofRequired?: string;
  /** The most once task text one turn frame of this connector carries, in UTF-16 code units, as
   *  {@link renderOnceTask} renders it. A `once` spawn whose rendered task is longer is refused at
   *  admission. Absent means the connector's frames carry any length. */
  readonly turnFrameLimit?: number;
  /** For a `once` seat whose process has exited: prove that nothing the connector can tie to the
   *  seat's launches is still running outside that process, stopping what it ties. Resolves only with
   *  that proof, and again with the same proof when asked after it was given; throws whenever it
   *  cannot prove it, and the manager keeps the task's debt and asks again. The manager calls
   *  `discard` once the debt is cleared. The proof covers only what the connector can tie to a
   *  launch, so its implementation states what that is and what falls outside, such as a process
   *  that hides its environment and detaches from its parent and group. A connector whose seat
   *  launches nothing outside its own process does not implement it. */
  retireAfterExit?(seat: OnceSeat): Promise<{ discard(): Promise<void> }>;
  /**
   * Connector-specific upper bound for reaching mesh presence after its process is launched.
   *
   * The manager's generic readiness window applies when absent. A connector whose documented
   * bootstrap legitimately exceeds that generic window must declare a positive safe integer here,
   * so a live slow boot is not terminalized `uncertain` before it can join. This is a bounded wait,
   * not an application-health promise: presence still means only that the seat joined the mesh.
   */
  readonly readinessTimeoutMs?: number;
  /** Whether to leave model-only launch validation to the harness's starting session. */
  deferModelOnlyPreflight?(opts: ModelCatalogOpts): boolean | Promise<boolean>;
  /** One short clause telling the operator what to expect on a FOREGROUND spawn, appended to the
   *  "spawning <name> on the mesh" line. What happens next differs per harness — one opens on an
   *  interactive gate, another paints a full-screen UI after a pause — and a hint naming the wrong
   *  one is worse than none: someone waits for a prompt that will never appear and reads the
   *  startup as hung. Omit when there is nothing specific to say. */
  readonly launchHint?: string;
  /** The screen, named for the operator, at which a launch with these options waits for the
   *  operator before its session joins the mesh, such as Claude's session picker for a resume with
   *  no session id. Undefined when the launch joins on its own. The manager reports such a launch
   *  ready once its process runs, without waiting for presence. */
  waitsForOperator?(launchOptions: Record<string, unknown> | undefined): string | undefined;
}

/** Finds the transcript of a resumable session on this host. */
export interface ResumeTranscriptLocator {
  /** The transcript file of session `id` under the host configuration `env` names, with the session's
   *  title when it has one, or `undefined` when this host holds no session `id`. Throws when the id is
   *  ambiguous or names a session by title rather than by id. */
  find(id: string, env: NodeJS.ProcessEnv): { path: string; title?: string } | undefined;
}

/** The only continuity classes a maintenance report may promise for a connector. */
export type SessionContinuityClass = "exact" | "fork" | "fresh" | "drain-only";

/**
 * Classify continuity from declared connector capabilities only. A host throwing while probed is
 * not capability evidence, and connector names are deliberately not part of this decision.
 */
export function sessionContinuityClass(
  connector: Pick<Connector, "supportsResume" | "supportsSessionContinuation" | "supportsFreshStart">,
): SessionContinuityClass {
  if (connector.supportsSessionContinuation) return "exact";
  if (connector.supportsResume) return "fork";
  return connector.supportsFreshStart ? "fresh" : "drain-only";
}

/**
 * Refuse a connection-changing op when the connector cannot announce the resulting
 * tool-list change. Name-blind: callers pass the connector they resolved, never a
 * string of known harnesses, and the refusal itself names none. Default-deny:
 * absent/false throws. Returns void when the connector declared
 * {@link Connector.supportsToolListAnnounce}.
 */
export function refuseUnannouncedToolListChange(connector: Pick<Connector, "supportsToolListAnnounce">): void {
  if (connector.supportsToolListAnnounce === true) return;
  throw new Error(
    "this connector cannot announce a tool-list change, so a connection change is refused rather than leaving a stale advertised surface",
  );
}
