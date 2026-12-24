import type { McpServerSpec } from "./connector-config.js";
import type { Extension } from "./registry.js";

/** One connector-owned setup action. The CLI supplies only generic Cotal inputs; every
 * harness-specific executable, asset layout, scope, and verification rule stays in the provider. */
export interface ConnectorSetupAction<Input = void> {
  readonly name: string;
  readonly title: string;
  readonly explain: string;
  readonly context?: readonly string[];
  /** Declared as a property because TypeScript checks method parameters bivariantly: as a method, a
   * provider whose action narrows `Input` past what the CLI sends would still compile. */
  readonly run: (input: Input) => Promise<string> | string;
}

/** What a connector's install action receives. */
export interface ConnectorSetupInput {
  /** The argv that runs this Cotal CLI, `[node, ...loaderFlags, entry]` by absolute path, so an asset
   *  the action installs can run the CLI without `cotal` on its PATH. */
  readonly cotal: readonly string[];
  /** Finds the Node, by absolute path, that runs the integration's own server and helpers for as long as a chat is open, when
   *  it must not be the one in `cotal`. Only an integration that keeps such a process calls it, before it writes anything. It
   *  throws when that Node can't be made or trusted: setup then fails, and a refresh is deferred. */
  readonly chatNode?: () => string | undefined;
  /** Report a setup write for the command's receipt after it succeeds. */
  readonly wrote?: (what: string, path: string) => void;
  /** Prepare an unattended machine host without changing its Desktop or project integration. */
  readonly machineHost?: boolean;
  /** Absolute harness paths that the machine Manager already resolved and pinned. */
  readonly resolvedBinaries?: Readonly<Record<string, string>>;
  /** The host's application PATH for looking up the harness and running its commands. Absent when the host uses its own PATH. */
  readonly resolvedPath?: string;
  /** Current authored skills for refreshing an already installed skills integration. */
  readonly skills?: ConnectorSkillsSetupInput;
  /** The space setup is for, when its members sign in. */
  readonly signedIn?: SignedInSpace;
  /** The space this setup run is for. A refresh has none: it keeps the spaces an earlier setup wrote. */
  readonly space?: string;
}

/** A space whose members sign in. A chat app that cannot join it through this computer's server
 *  joins through the hosted connector the space's discovery document advertises. */
export interface SignedInSpace {
  readonly space: string;
  /** The hosted connector's URL. Absent when the space advertises none or `unread` says why it is
   *  unknown. */
  readonly hostedConnector?: string;
  /** Why the space's discovery document could not be read. */
  readonly unread?: string;
}

/** Inputs shared by connector-specific skills installers. The authored skills themselves use the
 * cross-vendor Agent Skills format; a provider decides how its harness consumes them. */
export interface ConnectorSkillsSetupInput {
  readonly skillsDir: string;
  readonly version: string;
  readonly stateDir: string;
}

/** What a connector's share action receives: the one cotal config write it makes. The CLI binds it to
 * the connector's section and serializes it across processes, so two setups cannot both seed. */
export interface ConnectorShareSetupInput {
  /** Record `servers` as what this connector shares, unless the cotal config already declares a list
   * for it. Returns whether it wrote. */
  seed(servers: Record<string, McpServerSpec>): boolean;
}

/** An interactive debug session a connector's harness can host when a setup step fails. The CLI
 * builds the prompt and owns the menu; the provider owns the executable, its flags, and any session
 * it keeps across handoffs in one setup run. */
export interface ConnectorAssist {
  /** Harness name the recovery menu shows ("Debug it with <title>"). */
  readonly title: string;
  /** Hand the terminal to the harness primed with `prompt`. Resolves when the operator exits it;
   * rejects when the harness cannot be launched. A property so a narrowed `prompt` fails to compile,
   * as {@link ConnectorSetupAction.run} explains. */
  readonly run: (prompt: string) => Promise<void>;
}

/** Generic Cotal inputs a provider's status check compares against. */
export interface ConnectorStatusInput {
  /** Application search path used by the host to discover this harness. */
  readonly resolvedPath?: string;
  /** Executables the host already resolved for this connector, keyed by harness; report on supplied executables instead of looking them up on PATH. */
  readonly resolvedBinaries?: Readonly<Record<string, string>>;
  /** The running CLI's release, the version connector-installed assets are expected at. */
  readonly version: string;
  /** The command that repairs connector skills on this machine. */
  readonly skillsRemedy: string;
  /** The selected space, when its members sign in. */
  readonly signedIn?: SignedInSpace;
}

/** One machine-status row a provider reports for its harness. `ok` renders green, `warn` yellow,
 * `error` red and `off` dim. */
export interface ConnectorStatusRow {
  /** Rows required for personal chat setup. Unmarked diagnostics do not establish readiness. */
  readonly action?: "connector";
  readonly label: string;
  readonly state: "ok" | "warn" | "error" | "off";
  readonly text: string;
}

/** Optional setup surface declared by a connector through {@link Connector.setup}. A missing or
 * broken declared provider is always a loud registry error; the CLI never substitutes a built-in
 * harness implementation. */
export interface ConnectorSetupProvider extends Extension {
  readonly kind: "connector-setup";
  readonly name: string;
  /** Native executables required to run this provider. If none are present on PATH, setup skips this
   * provider while still reconciling the cross-vendor skills drop. */
  readonly requires?: readonly string[];
  /** Optional bounded native readiness check, including an app-bundled executable outside PATH.
   * Overrides the setup executable check, not the connector's managed-launch requirements. Evaluated
   * at setup discovery/action boundaries, never during registration. Refresh obligations bypass it. */
  readonly available?: (resolvedPath?: string) => boolean;
  readonly connector?: ConnectorSetupAction<ConnectorSetupInput>;
  /** Brings what {@link connector} installed earlier up to this release and installs nothing new. A
   * repeat `cotal setup` and `cotal update` run it, so an upgrade reaches the harness's own copy. */
  readonly refresh?: ConnectorSetupAction<ConnectorSetupInput>;
  readonly skills?: ConnectorSetupAction<ConnectorSkillsSetupInput>;
  /** Shares the MCP servers the user's own harness sessions load with the agents this connector
   * spawns. First-run setup runs it; a share list the cotal config already declares is kept. */
  readonly mcpServers?: ConnectorSetupAction<ConnectorShareSetupInput>;
  readonly assist?: ConnectorAssist;
  /** Read-only health of what this provider installs, for `cotal status` and the setup card. A
   * property so a narrowed `input` fails to compile, as {@link ConnectorSetupAction.run} explains. */
  readonly status?: (input: ConnectorStatusInput) => readonly ConnectorStatusRow[];
  /** Whether {@link refresh} has work to do: `true` when an installed integration is stale or its installed files are
   * missing, `false` when every one is current or none is installed, `undefined` when it cannot tell. An automatic
   * update or service start runs the refresh only on `true`; `undefined` starts nothing and writes nothing. Read-only and
   * synchronous: it starts no process, writes nothing, takes no lock, never throws and never waits. A property for the
   * reason {@link status} is one. */
  readonly refreshOwed?: (input: ConnectorStatusInput) => boolean | undefined;
}

/** The setup surface of an application people drive Cotal agents from, such as an ACP client, rather
 * than one agents run in. The contract is {@link ConnectorSetupProvider}'s. No connector declares it,
 * so it is never the harness setup asks for: setup runs its `connector` action for the space it sets
 * up whenever the provider is available, `cotal update` runs its `refresh`, and `cotal status` shows
 * its `status`. Its package registers it under this kind, and the CLI finds it in the installed
 * manifest. */
export interface ClientSetupProvider extends Omit<ConnectorSetupProvider, "kind"> {
  readonly kind: "client-setup";
}
