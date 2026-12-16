import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import * as p from "../lib/prompts.js";
import { parseCommandArgs, registry, token, writePrivateRecord, type ClientSetupProvider, type Command, type Connector, type ConnectorAssist, type ConnectorSetupAction, type ConnectorSetupProvider, type ConnectorShareSetupInput, type ConnectorSkillsSetupInput, type FlagSpec, type FlagValues, type ParsedArgs, type RuntimeProvider } from "@cotal-ai/core";
import {
  CommandFailure,
  OFFICIAL_CONNECTORS,
  cmdSpawnSpec,
  codeSpan,
  isCommandFailure,
  isConnectRefusal,
  renderReport,
  assertPreferencesFolderProtected,
  brokerCheck,
  canonicalRoot,
  checkUserBundle,
  isCotalCloudIdp,
  extensionPackageDir,
  findMesh,
  homeCotalDir,
  inputDisabledByFlag,
  jsonFlag,
  knownHarnesses,
  loadMeshes,
  manifestExtensionNames,
  meshFile,
  paintFor,
  personaDir,
  plainFlag,
  preferenceSpaceProblem,
  preferencesPath,
  preparedSpaceAt,
  presentationOf,
  provenance,
  readCurrent,
  readPreferences,
  recordMesh,
  resolveOnPath,
  seedConnectorServers,
  spaceNameTooLong,
  writePreference,
  writeResult,
  type Cell,
  type ErrorCode,
  type MeshEntry,
  type Outcome,
  type OutputWarning,
  type Presentation,
  type Report,
} from "@cotal-ai/workspace";
import { preferredWindowsCodex, resolvedWindowsCodex } from "@cotal-ai/workspace";
import { OFFICIAL_CLIENT_APPS, OFFICIAL_RUNTIMES, OFFICIAL_RUNTIME_TOOLS, extensionNames, materializeExtension, nonReleaseCoreSkew } from "../ext-loader.js";
import { agentSkillsHome, agentSkillsSkew, canonicalSkillsDir, installAgentSkills, validateAgentSkillsManifest, type AgentSkillsResult } from "../lib/agent-skills.js";
import { cliVersion } from "../lib/version.js";
import { seedWriterKind } from "../seed/paths.js";
import { localDiagnostic, recordTelemetryError } from "../telemetry.js";
import { brand, brandBold, dim, note, splash } from "../lib/theme.js";
import { runSteps, type Step } from "../lib/steps.js";
import { abortIfCancel } from "../lib/cancel.js";
import { MissingFlags } from "../lib/missing-flags.js";
import { withInstallUmask } from "../lib/install-umask.js";
import { openSetupLog, type SetupLog } from "../lib/setup-log.js";
import { resolveNatsServer } from "../lib/nats-bin.js";
import { isOnboarded, markOnboarded } from "../lib/onboard.js";
import { seedDefaultPersona } from "../lib/default-persona.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { applyServiceHiddenApplication, connectorArgv, cotalOnPath, displayCmd, displayRemedy, isNpx, isPnpmDlx, selfArgv } from "../lib/self-exec.js";
import { addExtension, ExtensionAddInterrupted, exitOnInterruptedAdd } from "./ext.js";
import { canPrompt } from "./meshes-wizard.js";
import { setupHarnessRemedy, setupProviderAvailable } from "./setup-harness-readiness.js";
import type { ManagedLaunchResult } from "@cotal-ai/workspace/launch";
import { joinedAgentRows } from "./agents.js";
import type { SetupStackStartResult } from "./setup-start.js";
import { runtimeProviders } from "./runtimes.js";
import { onInstanceId } from "../lib/control.js";
import { signedInSpace } from "../lib/conversation-identity.js";
import { addFromBundle, checkLocalSpace, checkSelfHostedSpace, projectRootKind, recordLocalSpace, type LocalSpaceState, type SelfHostedSpace } from "./space-registration.js";
import { mkdirPrivate } from "../lib/private-directory.js";
import { refreshDeferral, type RefreshDeferral } from "./refresh-deferral.js";

const ONBOARD_VERSION = "2";

/** Setup saves its preparation before a separate start decision. Scripts name every input;
 *  an explicit start must detach so no script inherits a terminal view. */
export const setupFlags = [
  { name: "destination", type: "string", value: "<local|self-hosted>", description: "where the space runs: local (this machine starts it) or self-hosted (a space registered here, including a Cloud space `cotal login` discovered)" },
  { name: "harness", short: "H", type: "string", value: "<connector>", description: "the application your agents run in: its own setup runs, and `cotal spawn` in the space launches it" },
  { name: "project", type: "string", value: "<dir>", description: "the project folder: the space's root, whose .cotal/agents holds its personas" },
  { name: "space", short: "s", type: "string", value: "<name>", description: "the space to prepare (local) or the registered space to use (self-hosted)" },
  { name: "runtime", type: "string", multiple: true, value: "<name>", description: "a runtime to set up besides the built-in pty: tmux, cmux, orca, herdr or an installed one (repeatable); none without it" },
  { name: "connection-file", type: "string", value: "<bundle.json>", description: "self-hosted: register the space from a connection bundle exported where it runs" },
  { name: "configure-only", type: "boolean", description: "write the preparation and start nothing (the default)" },
  { name: "start", type: "boolean", description: "after preparation, start the local stack when needed and launch the default persona; scripts require --detach" },
  { name: "on", type: "string", value: "<instance>", description: "self-hosted startup: launch through this manager instance, not class selection" },
  { name: "detach", short: "d", type: "boolean", description: "with --start, leave the managed agent running without opening its terminal" },
  { name: "full", type: "boolean", description: "the guided flow with the guided expert team (implies --demo)" },
  { name: "demo", type: "boolean", description: "also seed the guided expert team (david, sven, me)" },
  { name: "yes", short: "y", type: "boolean", description: "ask nothing: every input comes from the flags" },
  { name: "skills", type: "boolean", description: "reconcile Cotal skills through installed connector providers and ~/.agents/skills; no personas or onboard writes" },
  jsonFlag,
  plainFlag,
] as const satisfies readonly FlagSpec[];

type SetupValues = FlagValues<typeof setupFlags>;
type Destination = "local" | "self-hosted";

/** The inputs a script names as flags. */
const REQUIRED = ["destination", "harness", "project", "space"] as const;
const INPUTS = [...REQUIRED, "runtime", "connection-file", "configure-only", "start", "on", "detach", "json", "plain"] as const;

interface SetupInputs {
  readonly destination: Destination;
  readonly harness: string;
  /** The runtimes to set up besides the built-in `pty`. */
  readonly runtimes: readonly string[];
  /** Absolute. */
  readonly project: string;
  /** The folder does not exist yet, and the operator agreed on a terminal to create it. */
  readonly createProject: boolean;
  readonly space: string;
  readonly connectionFile?: string;
}

/** A connector-owned setup action that finished, and what it said. */
interface ActionRun {
  readonly connector: string;
  readonly action: string;
  readonly title: string;
  readonly detail: string | null;
}

interface ActionFailure {
  readonly connector: string;
  readonly action: string;
  readonly title: string;
  readonly message: string;
}

/** A runtime setup can offer, as this machine has it before setup writes. */
interface RuntimeChoice {
  readonly name: string;
  /** The package that provides it; null for the built-in `pty` and a provider this build registered. */
  readonly package: string | null;
  /** The host tools an official runtime drives, any one of which counts. Empty for `pty` and a
   *  third-party runtime, whose tools setup cannot know. */
  readonly tools: readonly string[];
  /** The tool found: the driver's override when it is set, else the first of `tools` on PATH; or null. */
  readonly found: string | null;
  readonly installed: boolean;
}

/** A runtime as setup left it. */
interface RuntimeSetup {
  readonly name: string;
  readonly package: string | null;
  /** The host tools it drives and the one found; null when setup cannot know them. */
  readonly tool: { readonly names: readonly string[]; readonly found: string | null } | null;
  readonly selected: boolean;
  /** `set-up`: installed before this run. `added`: installed by it. `left-out`: not installed. */
  readonly state: "built-in" | "set-up" | "added" | "left-out";
  /** A selected provider's own `available()` answer, as `cotal runtimes` reports it; null when it was not asked. */
  readonly reachable: boolean | null;
  /** Why a selected runtime was left out or did not load. */
  readonly error: string | null;
}

interface Problem {
  readonly message: string;
  readonly remedy: string;
}

interface Written {
  readonly what: string;
  readonly path: string;
}

interface SetupStartup {
  requested: boolean;
  requestedManagerInstanceId: string | null;
  state: "not-requested" | "declined" | "preparation-incomplete" | "joined" | "refused" | "failed" | "partial" | "unknown";
  stackAttempted: boolean;
  stack: SetupStackStartResult | null;
  agent: ManagedLaunchResult | null;
  joinedAt: string | null;
  failure: { code: ErrorCode; outcome: Outcome; target: unknown; message?: string } | null;
}

interface SetupResult {
  readonly kind: "setup";
  readonly destination: Destination;
  readonly space: string;
  /** The project folder: the space's root, whose `.cotal/agents` holds its personas. */
  readonly project: string;
  /** How setup found the space: prepared or registered by this run, or already in place. */
  readonly spaceState: LocalSetupState | "added" | "bound" | "registered";
  readonly harness: {
    readonly name: string;
    /** Host tools the harness needs that are not on PATH; its own setup did not run. */
    readonly missing: readonly string[];
    readonly unavailable: boolean;
    readonly failed: ActionFailure | null;
  };
  /** Every connector-owned setup action that ran, in order. */
  readonly actions: readonly ActionRun[];
  /** Every runtime setup offers: `pty`, the official ones and each installed third-party one. */
  readonly runtimes: readonly RuntimeSetup[];
  /** Files and folders setup recorded writing. Empty when a rerun changed nothing. */
  readonly written: readonly Written[];
  readonly startup: SetupStartup;
  /** The command that comes next, and the folder to run it in when that matters. */
  readonly next: { readonly command: string; readonly cwd: string | null };
}

interface SetupCancelled {
  readonly kind: "setup-cancelled";
}

const usage = (message: string, remedy?: string): CommandFailure => new CommandFailure("refused", "USAGE_INVALID", message, remedy ? { remedy } : {});
/** What to do about a harness setup cannot set up. */
const HARNESS_REMEDY = "pass one of them with --harness, or install another connector with `cotal ext add <npm-package>`";

function setupLauncher(): string {
  const launcher = displayCmd();
  if (process.platform !== "win32") return launcher;
  if (launcher === "cotal" && resolveOnPath("cotal.cmd")) return "cotal.cmd";
  if (launcher === "npx cotal-ai") return "npx.cmd -y cotal-ai";
  if (launcher.startsWith("pnpm ") && resolveOnPath("pnpm.cmd")) return `pnpm.cmd${launcher.slice("pnpm".length)}`;
  return launcher;
}

/** Input-only validation before connector seeding or preparation writes. */
export function validateSetupArguments(args: ParsedArgs): void {
  const values = args.values as SetupValues;
  if (args.positionals.length) throw usage("setup takes flags, not positional inputs");
  if (values.skills) {
    if (values.full || values.demo) throw usage("--skills cannot be combined with --full or --demo");
    const other = INPUTS.find((flag) => values[flag] !== undefined);
    if (other) throw usage(`--skills reconciles skills only, so it takes no --${other}`);
    return;
  }
  if (values.destination !== undefined) destinationOf(values.destination);
  if (values.project?.trim() === "") throw usage("--project cannot be empty", "pass a project directory, or use --project . for the current directory");
  if (values.start && values["configure-only"]) throw usage("choose --start or --configure-only, not both");
  if (values.detach && !values.start) throw usage("--detach requires an explicit --start");
  const interactive = presentationOf(values) === "rich" && !values.yes && canPrompt();
  if (values.on !== undefined) {
    onInstanceId(values.on, "cotal setup");
    if (values.destination === "local") throw usage("--on selects a self-hosted manager; local startup pins the manager this root starts");
    if (values["configure-only"] || (!values.start && !interactive)) throw usage("--on requires a possible startup; pass --start for a scripted setup");
  }
  if (values.start && !values.detach && !interactive) throw usage("setup --start requires --detach when it cannot open an interactive terminal");
  if (!interactive) scriptedInputs(values, runtimeChoices());
  if (values.harness !== undefined && !Object.hasOwn(OFFICIAL_CONNECTORS, values.harness)) {
    const known = knownHarnesses(extensionNames("connector"));
    if (!known.includes(values.harness)) throw usage(`no harness ${JSON.stringify(values.harness)}; known harnesses: ${known.join(", ")}`, HARNESS_REMEDY);
  }
}

/**
 * Setup prepares a space before a separate, explicit startup decision. Its inputs are the
 * destination (a local space this machine starts, or a self-hosted one registered here, which on a
 * terminal can be a Cotal Cloud space chosen after its sign-in), the
 * application (the connector your agents run in), the runtimes to set up besides the built-in
 * `pty`, the project folder (the space's root) and the space name. On a terminal it asks for each
 * one no flag gave and shows the answers before it writes; in a script every one is a flag, and a
 * missing one is refused before anything is written. It then prepares or registers the space,
 * seeds the default persona into the project's `.cotal/agents`, records the application as the
 * space's `harness` preference and, when you have none, as your own, runs the application's own
 * setup actions, reconciles Cotal's skills and sets up the chosen runtimes. A rerun with the same
 * answers changes nothing.
 * `--start` launches only after preparation is complete; scripts must detach.
 * `--skills` only reconciles skills.
 */
export async function setup(args: ParsedArgs): Promise<void> {
  validateSetupArguments(args);
  const values = args.values as SetupValues;
  if (values.skills) {
    await runSkillsOnly();
    return;
  }
  const presentation = presentationOf(values);
  if (values.destination !== undefined) destinationOf(values.destination);
  const interactive = presentation === "rich" && !values.yes && canPrompt();
  const runtimes = runtimeChoices();
  const inputs = interactive ? await askInputs(values, runtimes) : scriptedInputs(values, runtimes);
  if (inputs === undefined) return cancelled(presentation, values.space);
  if (values.on !== undefined && inputs.destination !== "self-hosted") throw usage("--on selects a self-hosted manager; local startup pins the manager this root starts");
  const plan = await planSetup(inputs, runtimes, values.start === true, presentation);
  await prepare(plan, { demo: Boolean(values.demo) || Boolean(values.full), interactive, presentation, start: values.start === true, detach: values.detach === true, configureOnly: values["configure-only"] === true, managerInstanceId: values.on }).catch(exitOnInterruptedAdd);
}

/** Skills-only write for the status card: let installed connectors reconcile their own harness,
 *  then reconcile `~/.agents/skills`. Does not seed personas, offer a global install, or write the
 *  onboarded stamp. */
async function runSkillsOnly(): Promise<void> {
  validateAgentSkillsManifest();
  await reconcileConnectorSkills();
  seedAgentSkills();
}

/** A destination a flag can name. A Cloud space is a registered space, and its sign-in needs a
 *  terminal, so the flag value `cloud` is refused with the self-hosted route before anything is
 *  written or any endpoint is contacted. */
function destinationOf(value: string): Destination {
  if (value === "local" || value === "self-hosted") return value;
  if (value === "cloud")
    throw new CommandFailure("refused", "UNSUPPORTED", "setup has no separate Cloud destination: a Cloud space is set up as a registered space", { remedy: "`cotal space` lists registered spaces. If your Cloud space is missing, sign in with `cotal login`. In your original setup command, replace `--destination cloud` with `--destination self-hosted`, use `--space <name>` for the registered space, and keep your other options. For scripted setup, include `--harness <connector>` and `--project <dir>` if missing" });
  throw localDiagnostic(usage(`--destination ${value} is not a destination: pass local or self-hosted`));
}

/** The inputs of a run that asks nothing: every one is a flag. With `--yes`, a missing local project folder is created. No
 *  `--runtime` sets up no runtime beyond `pty`. */
function scriptedInputs(v: SetupValues, choices: readonly RuntimeChoice[]): SetupInputs {
  const missing = REQUIRED.filter((flag) => v[flag] === undefined);
  if (missing.length > 0) {
    const additions = setupFlags.flatMap(flag => "value" in flag && missing.some(name => name === flag.name) ? [`--${flag.name} ${flag.value}`] : []);
    const remedy = `repeat your original setup command, adding ${codeSpan(additions.join(" "))} with your values`;
    throw new MissingFlags(`setup asks nothing here, so every input is a flag: pass ${missing.map((flag) => `--${flag}`).join(", ")}`, remedy);
  }
  const project = resolve(v.project!);
  const kind = projectRootKind(project);
  const createProject = kind === "missing" && v.destination === "local" && v.yes === true;
  if (kind !== "directory" && !createProject) throw localDiagnostic(usage(`--project ${project} is not a directory`, kind === "missing" ? "create the folder first, or pass an existing one" : "pass an existing directory with --project"));
  return { destination: destinationOf(v.destination!), harness: v.harness!, runtimes: runtimeFlags(v.runtime ?? [], choices), project, createProject, space: v.space!, ...(v["connection-file"] === undefined ? {} : { connectionFile: v["connection-file"] }) };
}

/**
 * Asks for each input no flag gave: destination, application, runtimes, then the project and
 * space. The answers are shown before anything is written. Change asks every question again with
 * the answers so far, and Cancel saves nothing.
 */
async function askInputs(v: SetupValues, choices: readonly RuntimeChoice[]): Promise<SetupInputs | undefined> {
  const runtimes = v.runtime === undefined ? undefined : runtimeFlags(v.runtime, choices);
  if (!isOnboarded()) splash();
  p.intro(brandBold("Set up Cotal"));
  const candidates = await harnessCandidates(v.harness);
  let given: Partial<SetupInputs> = {
    ...(v.destination === undefined ? {} : { destination: destinationOf(v.destination) }),
    ...(v.harness === undefined ? {} : { harness: v.harness }),
    ...(runtimes === undefined ? {} : { runtimes }),
    ...(v.project === undefined ? {} : { project: resolve(v.project) }),
    ...(v.space === undefined ? {} : { space: v.space }),
    ...(v["connection-file"] === undefined ? {} : { connectionFile: v["connection-file"] }),
  };
  let again = false;
  let cloud = false;
  for (;;) {
    const ask = <K extends keyof SetupInputs>(key: K): boolean => again || given[key] === undefined;
    const where: Destination | "cloud" = ask("destination") ? await askDestination(cloud ? "cloud" : given.destination) : given.destination!;
    cloud = where === "cloud";
    const destination = where === "cloud" ? "self-hosted" : where;
    // The sign-in follows the choice that needs it, before the questions it does not change.
    const cloudPlace = where === "cloud" ? await askCloud(given, ask) : undefined;
    const harness = ask("harness") ? await askHarness(candidates, given.harness) : given.harness!;
    const runtimes = ask("runtimes") ? await askRuntimes(choices, given.runtimes) : given.runtimes!;
    const place = cloudPlace ?? (where === "local" ? await askLocal(given, ask) : await askSelfHosted(given, ask));
    const inputs: SetupInputs = { destination, harness, runtimes, ...place };
    note(
      [
        `destination  ${where === "local" ? "Local" : where === "cloud" ? "Cloud" : "Self-hosted"}`,
        `application  ${harness}`,
        `runtimes     ${["pty", ...runtimes].join(", ")}`,
        `project      ${inputs.project}${inputs.createProject ? " (created on save)" : ""}`,
        `space        ${inputs.space}`,
        ...(inputs.connectionFile === undefined ? [] : [`registered   from ${inputs.connectionFile}`]),
      ].join("\n"),
      "Your setup",
    );
    const choice = abortIfCancel(
      await p.select({
        message: "Save it?",
        options: [
          { value: "save", label: "Save" },
          { value: "change", label: "Change an answer" },
          { value: "cancel", label: "Cancel", hint: "nothing is saved" },
        ],
        initialValue: "save",
      }),
    );
    if (choice === "save") return inputs;
    if (choice === "cancel") return undefined;
    given = inputs;
    again = true;
  }
}

/** Cloud is a choice of this question only: its space is a registered one, so the answer is saved
 *  as a self-hosted destination. */
async function askDestination(initial: Destination | "cloud" | undefined): Promise<Destination | "cloud"> {
  return abortIfCancel(
    await p.select<Destination | "cloud">({
      message: "Where does your space run?",
      options: [
        { value: "local", label: "Local", hint: "this machine starts it" },
        { value: "self-hosted", label: "Self-hosted", hint: "it runs on a server and is registered here" },
        { value: "cloud", label: "Cloud", hint: cloudSpaces().length > 0 ? "a space of your Cotal Cloud account" : "sign in to Cotal Cloud and choose your space" },
      ],
      initialValue: initial ?? "local",
    }),
  );
}

/** The Cotal Cloud spaces a sign-in registered here. */
function cloudSpaces(): MeshEntry[] {
  return loadMeshes()
    .filter((m) => m.origin === "catalog" && m.userAuth !== undefined && isCotalCloudIdp(m.userAuth.idp.url))
    .sort((a, b) => a.space.localeCompare(b.space));
}

/** A Cotal Cloud space. With none registered here, the sign-in runs first in this terminal. A space
 *  bound to a project keeps that project. One that is not asks for the project folder. */
async function askCloud(given: Partial<SetupInputs>, ask: (key: keyof SetupInputs) => boolean): Promise<Omit<SetupInputs, "destination" | "harness" | "runtimes">> {
  let spaces = cloudSpaces();
  if (spaces.length === 0) {
    const login = registry.resolve<Command>("command", "login");
    await login.run(parseCommandArgs(login, ["--cloud"]));
    spaces = cloudSpaces();
    if (spaces.length === 0)
      throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the sign-in registered no Cloud space here; nothing was set up", { remedy: "create a space in Cotal Cloud, then run `cotal setup` again" });
  }
  let entry = spaces.find((m) => m.space === given.space);
  if (ask("space") || entry === undefined) {
    const current = readCurrent();
    const picked = spaces.length === 1
      ? spaces[0]!.space
      : abortIfCancel(
          await p.select({
            message: "Which Cloud space?",
            options: spaces.map((m) => ({ value: m.space, label: m.catalogName ?? m.space, hint: [m.catalogName === undefined ? undefined : m.space, m.catalogRole].filter(Boolean).join(" · ") })),
            initialValue: (entry ?? spaces.find((m) => m.space === current))?.space ?? spaces[0]!.space,
          }),
        );
    entry = spaces.find((m) => m.space === picked)!;
  }
  const flagged = ask("project") ? undefined : given.project;
  if (canonicalRoot(entry.root) !== canonicalRoot(entry.catalogRoot ?? entry.root)) return { project: flagged ?? entry.root, createProject: false, space: entry.space };
  const project = flagged
    ?? resolve(abortIfCancel(await p.text({ message: "Project folder (your agents work in it)", initialValue: given.project ?? process.cwd(), validate: (s) => (isDir(resolve(s?.trim() ?? "")) ? undefined : "name a folder that exists") })).trim());
  return { project, createProject: false, space: entry.space };
}

async function askHarness(candidates: readonly SetupConnectorCandidate[], initial: string | undefined): Promise<string> {
  return abortIfCancel(
    await p.select({
      message: "Which application do your agents run in?",
      options: candidates.map((c) => ({ value: c.value, label: c.label, hint: c.hint })),
      initialValue: initial ?? candidates.find((c) => c.missing.length === 0)?.value ?? candidates[0]!.value,
    }),
  );
}

/** The runtimes to set up besides `pty`. Installed ones and those whose host tool is found start
 *  selected. A note lists every runtime's state first, because clack shows a hint only on the
 *  focused and selected rows, and a label is what the answer repeats. */
async function askRuntimes(choices: readonly RuntimeChoice[], initial: readonly string[] | undefined): Promise<string[]> {
  const offered = choices.filter((r) => r.name !== "pty");
  const width = Math.max(...choices.map((r) => r.name.length));
  note(choices.map((r) => `${r.name.padEnd(width)}  ${r.name === "pty" ? "built in, always set up" : runtimeState(r)}`).join("\n"), "Runtimes");
  return abortIfCancel(
    await p.multiselect({
      message: "Which runtimes do your agents run in?",
      options: offered.map((r) => ({ value: r.name, label: r.name, hint: runtimeState(r) })),
      initialValues: [...(initial ?? offered.filter((r) => r.installed || r.found !== null).map((r) => r.name))],
      required: false,
    }),
  );
}

/** Whether a runtime is set up, and its host tool or, for a third-party one, its package. */
function runtimeState(r: RuntimeChoice): string {
  const tool = r.tools.length === 0 ? r.package : r.found !== null ? `${r.found} found` : `${r.tools.join(" or ")} not on PATH`;
  return `${r.installed ? "set up" : "not set up"}${tool ? ` · ${tool}` : ""}`;
}

/** A local space: the project folder, which a terminal may create, and the space's name. */
async function askLocal(given: Partial<SetupInputs>, ask: (key: keyof SetupInputs) => boolean): Promise<Omit<SetupInputs, "destination" | "harness" | "runtimes">> {
  let project = given.project;
  let createProject = given.createProject ?? false;
  if (ask("project") || project === undefined) {
    for (;;) {
      project = resolve(abortIfCancel(await p.text({ message: "Project folder (the space's root)", initialValue: project ?? process.cwd(), validate: (s) => (s?.trim() ? undefined : "name a folder") })).trim());
      if (isDir(project)) {
        createProject = false;
        break;
      }
      if (existsSync(project)) {
        p.log.warn(`${project} is not a folder`);
        continue;
      }
      if (abortIfCancel(await p.confirm({ message: `${project} does not exist. Create it?`, initialValue: true }))) {
        createProject = true;
        break;
      }
    }
  }
  const root = project;
  const space = ask("space") || given.space === undefined
    ? abortIfCancel(await p.text({ message: "Space name", initialValue: given.space ?? localSpaceAt(root), validate: (s) => preferenceSpaceProblem(s ?? "") })).trim()
    : given.space;
  return { project: root, createProject, space };
}

/** The space a project folder already holds, else one named after the folder. */
function localSpaceAt(root: string): string {
  const here = preparedSpaceAt(root)?.space ?? loadMeshes().find((m) => m.origin === "up" && canonicalRoot(m.root) === canonicalRoot(root))?.space;
  if (here) return here;
  const named = basename(root).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return named || "main";
}

const FROM_FILE = "\0file";

/** A self-hosted space: one registered here, whose root is the project, or one to register from a
 *  connection file into a project folder that exists. */
async function askSelfHosted(given: Partial<SetupInputs>, ask: (key: keyof SetupInputs) => boolean): Promise<Omit<SetupInputs, "destination" | "harness" | "runtimes">> {
  const registered = loadMeshes().filter((m) => m.origin === "manual" || m.origin === "catalog");
  let space = given.space;
  if (ask("space") || space === undefined) {
    const picked = registered.length === 0
      ? FROM_FILE
      : abortIfCancel(
          await p.select({
            message: "Which space?",
            options: [...registered.map((m) => ({ value: m.space, label: m.space, hint: `${m.server} · ${m.root}` })), { value: FROM_FILE, label: "Register one from a connection file" }],
            initialValue: space !== undefined && registered.some((m) => m.space === space) ? space : registered[0]!.space,
          }),
        );
    space = picked === FROM_FILE ? undefined : picked;
  }
  const entry = space === undefined ? undefined : findMesh(space);
  if (entry) return { project: given.project ?? entry.root, createProject: false, space: entry.space };
  const connectionFile = ask("connectionFile") || given.connectionFile === undefined
    ? resolve(abortIfCancel(await p.text({ message: "Connection file (exported where the space runs)", initialValue: given.connectionFile ?? "", validate: bundleProblem })).trim())
    : given.connectionFile;
  const project = ask("project") || given.project === undefined
    ? resolve(abortIfCancel(await p.text({ message: "Project folder (the space's root)", initialValue: given.project ?? process.cwd(), validate: (s) => (isDir(resolve(s?.trim() ?? "")) ? undefined : "name a folder that exists") })).trim())
    : given.project;
  return { project, createProject: false, space: space ?? bundleSpace(connectionFile), connectionFile };
}

function bundleProblem(file: string | undefined): string | undefined {
  try {
    const check = checkUserBundle(readFileSync(resolve(file?.trim() ?? ""), "utf8"));
    return check.ok ? undefined : check.message.replace(/^✗ /, "");
  } catch (e) {
    return `cannot read it (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
  }
}

function bundleSpace(file: string): string {
  const check = checkUserBundle(readFileSync(file, "utf8"));
  if (!check.ok) throw usage(check.message.replace(/^✗ /, ""));
  return check.value.space;
}

/** The applications setup can set up: every installed connector. For an explicitly named
 *  built-in that is absent, point to its package without reinstalling removed connectors. */
async function harnessCandidates(harness?: string): Promise<SetupConnectorCandidate[]> {
  const candidates = await setupConnectorCandidates(await setupConnectorSurface());
  if (candidates.length > 0) {
    if (harness !== undefined && Object.hasOwn(OFFICIAL_CONNECTORS, harness) && !candidates.some((candidate) => candidate.value === harness))
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the "${harness}" connector is not installed`, { remedy: `run \`cotal ext add ${OFFICIAL_CONNECTORS[harness]}\`` });
    return candidates;
  }
  if (harness !== undefined && !Object.hasOwn(OFFICIAL_CONNECTORS, harness)) throw usage(`no harness ${JSON.stringify(harness)}; the official connectors are ${Object.keys(OFFICIAL_CONNECTORS).join(", ")}`, HARNESS_REMEDY);
  const seeds = seedWriterKind() === "released" || process.env.COTAL_ALLOW_CHECKOUT_SEED === "1";
  throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "no connector is installed, so there is no application to set up", {
    remedy: seeds ? (harness === undefined ? "run `cotal ext seed --reset` to restore all built-in extensions, including any you removed" : `run \`cotal ext add ${OFFICIAL_CONNECTORS[harness]}\``) : "this cotal is not a released install, so it does not seed connectors; run setup from an installed cotal-ai, or for a sandboxed release test set COTAL_ALLOW_CHECKOUT_SEED=1 and run `cotal ext seed`",
  });
}

/** The runtimes setup offers: `pty`, the official ones in a stable order, then each third-party one
 *  an installed extension provides. */
function runtimeChoices(): RuntimeChoice[] {
  const providers = runtimeProviders();
  const official = Object.keys(OFFICIAL_RUNTIMES).map((name): RuntimeChoice => {
    const tool = OFFICIAL_RUNTIME_TOOLS[name] ?? { names: [] };
    const override = tool.override === undefined ? undefined : process.env[tool.override]?.trim();
    return { name, package: OFFICIAL_RUNTIMES[name]!, tools: tool.names, found: override || (tool.names.find((bin) => resolveOnPath(bin)) ?? null), installed: providers.has(name) };
  });
  const others = [...providers].filter(([name]) => name !== "pty" && !(name in OFFICIAL_RUNTIMES)).map(([name, pkg]): RuntimeChoice => ({ name, package: pkg ?? null, tools: [], found: null, installed: true }));
  return [{ name: "pty", package: null, tools: [], found: null, installed: true }, ...official, ...others];
}

/** The `--runtime` names, checked before anything is written: each must be a runtime setup offers,
 *  and an official one needs its host tool found. `pty` is always set up, so naming it adds nothing. */
function runtimeFlags(names: readonly string[], choices: readonly RuntimeChoice[]): string[] {
  for (const name of names) {
    const choice = choices.find((r) => r.name === name);
    if (!choice) throw localDiagnostic(usage(`--runtime ${name} is not a runtime: pass ${choices.map((r) => r.name).join(", ")}`, "install a third-party runtime with `cotal ext add <package>` first"));
    if (choice.tools.length > 0 && choice.found === null)
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the ${name} runtime drives ${choice.tools.join(" or ")}, which is not on PATH`, { remedy: `install ${choice.tools[0]}, then run the same setup again` });
  }
  return [...new Set(names)].filter((name) => name !== "pty");
}

type LocalSetupState = LocalSpaceState | "stopped" | "not-answering";

interface SetupPlan {
  readonly inputs: SetupInputs;
  readonly runtimes: readonly RuntimeChoice[];
  readonly candidate: SetupConnectorCandidate;
  readonly space: { readonly kind: "local"; readonly state: LocalSetupState } | SelfHostedSpace;
}

/** Every check setup makes before it writes: the space name, the application, the preferences
 *  folder it saves the harness in, the space at the destination, and the NATS server if the
 *  invocation explicitly requests local startup. */
async function planSetup(inputs: SetupInputs, runtimes: readonly RuntimeChoice[], start: boolean, presentation: Presentation): Promise<SetupPlan> {
  const target = { space: inputs.space };
  const problem = preferenceSpaceProblem(inputs.space);
  if (problem) {
    const spelled = token(inputs.space).replace(/^-+/, "");
    throw usage(problem, /[A-Za-z0-9]/.test(spelled) && !spaceNameTooLong(spelled)
      ? `pass --space ${spelled}, or another name of letters, digits, - and _`
      : "choose a name that starts with a letter, digit or underscore and has only letters, digits, - and _");
  }
  const candidates = await harnessCandidates(inputs.harness);
  const candidate = candidates.find((c) => c.value === inputs.harness);
  if (!candidate) throw usage(`no harness ${JSON.stringify(inputs.harness)}; known harnesses: ${candidates.map((c) => c.value).join(", ")}`, HARNESS_REMEDY);
  if (candidate.launchRestriction) throw new CommandFailure("refused", "UNSUPPORTED", candidate.launchRestriction, { target });
  assertPreferencesFolderProtected();
  if (inputs.destination === "self-hosted") return { inputs, runtimes, candidate, space: checkSelfHostedSpace(inputs.space, inputs.project, inputs.connectionFile, presentation) };
  if (inputs.connectionFile !== undefined) throw usage("--connection-file registers a self-hosted space", "pass --destination self-hosted, or drop --connection-file");
  let state: LocalSetupState = checkLocalSpace(inputs.space, inputs.project, "--project", true, false, presentation);
  if (state === "started") {
    const registered = findMesh(inputs.space);
    const broker = registered?.origin === "up" && canonicalRoot(registered.root) === canonicalRoot(inputs.project)
      ? await brokerCheck(registered.server, registered.tlsRequired)
      : undefined;
    if (broker === "slow-link") state = "not-answering";
    else if (broker !== "reachable") state = "stopped";
  }
  if (start) {
    try {
      await resolveNatsServer();
    } catch (e) {
      if (e instanceof CommandFailure) throw e;
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", (e as Error).message.split("\n")[0]!, { target, remedy: "install nats-server and put it on PATH, or reinstall cotal-ai under Node 22.10 or newer" });
    }
  }
  return { inputs, runtimes, candidate, space: { kind: "local", state } };
}

function checkDemoPersonaPaths(inputs: SetupInputs): void {
  const agents = personaDir(inputs.project);
  for (const name of Object.keys(DEMO_AGENTS)) {
    const path = join(agents, `${name}.md`);
    if (isDir(path)) {
      throw new CommandFailure("refused", "CONFLICT", `a directory at ${path} blocks the demo persona`, {
        target: { space: inputs.space, path }, remedy: `move the directory at ${path} aside, then run the same setup again`,
      });
    }
  }
}

/**
 * Writes what the plan checked: the space, the personas, the `harness` preference, the
 * application's own setup actions, Cotal's skills and the chosen runtimes. A harness or runtime
 * whose host tool is missing, an action that does not finish, or a runtime that does not install or
 * answer leaves the rest saved and the result partial.
 */
async function prepare(plan: SetupPlan, opts: { demo: boolean; interactive: boolean; presentation: Presentation; start: boolean; detach: boolean; configureOnly: boolean; managerInstanceId?: string }): Promise<void> {
  const { inputs, candidate } = plan;
  const target = { space: inputs.space };
  if (opts.demo) checkDemoPersonaPaths(inputs);
  validateAgentSkillsManifest();
  const written: Written[] = [];
  const wrote = (what: string, path: string): void => {
    written.push({ what, path });
    provenance.wrote(what, path);
  };
  const warnings: OutputWarning[] = [];

  let spaceState: SetupResult["spaceState"];
  if (plan.space.kind === "add") {
    const added = await addFromBundle(inputs.space, { file: plan.space.file, root: inputs.project, yes: !opts.interactive }, opts.interactive, opts.presentation, "--connection-file");
    if (added === undefined) return cancelled(opts.presentation, inputs.space);
    warnings.push(...added.warnings);
    written.push({ what: "space registration", path: meshFile(inputs.space) });
    spaceState = "added";
  } else if (plan.space.kind === "bind") {
    const current = findMesh(inputs.space);
    const expectedCustodyRoot = plan.space.entry.catalogRoot ?? plan.space.entry.root;
    if (!current || current.origin !== "catalog" || current.catalogOwner !== plan.space.entry.catalogOwner || current.server !== plan.space.entry.server)
      throw new CommandFailure("refused", "CONFLICT", `the discovered registration for "${inputs.space}" changed before its project was bound; nothing was written`, { target, remedy: "run the same setup again against the refreshed registration" });
    const currentCustodyRoot = current.catalogRoot ?? current.root;
    if (canonicalRoot(currentCustodyRoot) !== canonicalRoot(expectedCustodyRoot))
      throw new CommandFailure("refused", "CONFLICT", `the discovered registration for "${inputs.space}" changed its catalog custody root before its project was bound; nothing was written`, { target, remedy: "run the same setup again against the refreshed registration" });
    if (canonicalRoot(current.root) !== canonicalRoot(currentCustodyRoot) && canonicalRoot(current.root) !== canonicalRoot(plan.space.project))
      throw new CommandFailure("refused", "CONFLICT", `"${inputs.space}" was bound to the project ${current.root} before this setup could bind ${plan.space.project}; nothing was written`, { target, remedy: `pass ${codeSpan(`--project ${shellWord(current.root)}`)}` });
    if (canonicalRoot(current.root) === canonicalRoot(currentCustodyRoot)) {
      recordMesh({ ...current, root: plan.space.project, catalogRoot: currentCustodyRoot, ts: new Date().toISOString() });
      written.push({ what: "project root binding", path: meshFile(inputs.space) });
    }
    spaceState = "bound";
  } else if (plan.space.kind === "registered") {
    spaceState = "registered";
  } else {
    if (inputs.createProject && mkdirPrivate(inputs.project, "the project root") !== undefined) {
      wrote("project folder", inputs.project);
    }
    if (plan.space.state === "created") wrote("prepared space", recordLocalSpace(inputs.space, inputs.project, "--project").file);
    spaceState = plan.space.state;
  }

  const persona = prepareDefaultPersona(inputs, spaceState, written);
  if (persona) wrote(persona.what, persona.path);
  if (opts.demo) {
    const agents = personaDir(inputs.project);
    for (const [name, body] of Object.entries(DEMO_AGENTS)) writeDemoAgent(join(agents, `${name}.md`), body, wrote);
  }
  if (writePreference({ space: inputs.space }, "harness", inputs.harness, readPreferences().revision).changed) wrote(`harness preference of ${inputs.space}`, preferencesPath());
  // A space prepared later without setup takes the application from your own value. One you
  // already chose stays as it is.
  const prefs = readPreferences();
  if (prefs.defaults.harness === undefined && writePreference({}, "harness", inputs.harness, prefs.revision).changed) wrote("your harness preference", preferencesPath());

  const narrate = opts.presentation === "rich";
  const path = join(inputs.project, ".cotal", "setup.log");
  let log: SetupLog;
  try { log = openSetupLog(path); }
  catch (error) {
    const partial = written.length > 0;
    const saved = partial ? "setup saved some changes, but " : "";
    throw new CommandFailure(partial ? "partial" : "failed", partial ? "OPERATION_PARTIAL" : "OPERATION_FAILED", `${saved}setup could not open the setup log: ${error instanceof Error ? error.message : String(error)}`, {
      target: { ...target, path }, changed: written, cause: error, remedy: `check and repair the log path ${path}, then run the same setup again`,
    });
  }
  const actions = actionRunner(narrate, opts.interactive, log);
  if (candidate.missing.length === 0) {
    const provider = await connectorSetupProvider(candidate.connector);
    const entry = findMesh(inputs.space);
    const signedIn = provider?.connector && entry?.mode === "user" ? await signedInSpace(entry) : undefined;
    if (provider?.connector) await actions.run(candidate.value, actionStep(provider.connector, { cotal: connectorArgv(), wrote, ...(signedIn ? { signedIn } : {}), ...(provider.name === "codex" ? resolvedWindowsCodex() : {}) }, provider));
    // Recheck inside each selected action so lost readiness is a recorded failure, never a skipped step.
    const share = await connectorSetupProvider(candidate.connector);
    if (share?.mcpServers) await actions.run(candidate.value, actionStep(share.mcpServers, connectorShareInput(candidate.connector), share));
    const skills = await connectorSetupProvider(candidate.connector);
    if (skills?.skills) await actions.run(candidate.value, actionStep(skills.skills, connectorSkillsInput(), skills));
  }
  // A connector's skills action runs for every connector whose harness is present, so someone using
  // that harness gets Cotal's skills even without joining the mesh through it.
  await reconcileOtherConnectorSkills(candidate.value, target, narrate, log, actions.ran, warnings);
  if (agentSkillsSkew().some((s) => s.state !== "current")) {
    const skills = seedAgentSkills(log);
    written.push({ what: "cross-vendor skills", path: agentSkillsHome() });
    if (narrate) p.log.success(`Installed ${skills.installed.length} cross-vendor skill${skills.installed.length !== 1 ? "s" : ""} to ~/.agents/skills; read by Codex, Cursor, OpenCode, Gemini CLI, and Windsurf`);
    for (const b of skills.backedUp) warnings.push({ code: "SKILL_BACKED_UP", target, message: `your edited ${b.name} skill was backed up to ${b.path} before it was refreshed` });
  }
  const clients = await setUpClients(inputs.space, narrate, opts.interactive, log, wrote);
  actions.ran.push(...clients.ran);
  const runtimes = await setUpRuntimes(plan.runtimes, inputs.runtimes, narrate, wrote);
  if (!isOnboarded()) {
    markOnboarded(ONBOARD_VERSION);
    wrote("onboarded stamp", join(homeCotalDir(), "onboarded.json"));
  }
  if (narrate) await offerGlobalInstall(!opts.interactive);
  const failed = actions.failed ?? null;
  if (candidate.missing.length > 0) recordTelemetryError("the selected agent application was unavailable during setup");
  const problems: Problem[] = [
    ...(candidate.missing.length > 0
      ? [{ message: candidate.unavailable ? `${candidate.value} is unavailable, so its own setup did not run` : `${candidate.value} needs ${candidate.missing.join(", ")} on PATH, so its own setup did not run`, remedy: setupHarnessRemedy(candidate) }]
      : failed
        ? [{ message: `${failed.title} did not finish (${failed.message})`, remedy: "fix it, then run the same setup again" }]
        : []),
    ...clients.problems,
    ...runtimes.problems,
  ];
  const partial = problems.length === 0
    ? undefined
    : { message: `${problems.map((x) => x.message).join("; ")}; the rest is saved`, remedy: [...new Set(problems.map((x) => x.remedy))].join("; ") };
  const local = inputs.destination === "local" && spaceState !== "started";
  const launcher = opts.presentation === "json" ? displayCmd() : setupLauncher();
  const startup: SetupStartup = { requested: opts.start, requestedManagerInstanceId: opts.managerInstanceId ?? null, state: "not-requested", stackAttempted: false, stack: null, agent: null, joinedAt: null, failure: null };
  const result: SetupResult = {
    kind: "setup",
    destination: inputs.destination,
    space: inputs.space,
    project: inputs.project,
    spaceState,
    harness: { name: candidate.value, missing: candidate.missing, unavailable: candidate.unavailable && (candidate.connector.requires ?? []).every(setupHarnessFound), failed },
    actions: actions.ran,
    runtimes: runtimes.rows,
    written,
    startup,
    next: partial
      ? { command: partial.remedy, cwd: process.cwd() }
      : local ? { command: `${launcher} up`, cwd: inputs.project } : { command: `${launcher} spawn --space ${inputs.space}${opts.managerInstanceId ? ` --on ${opts.managerInstanceId}` : ""}`, cwd: null },
  };
  if (partial && opts.start) startup.state = "preparation-incomplete";
  let start = opts.start && partial === undefined;
  if (!partial && !opts.start && !opts.configureOnly && opts.interactive) {
    const answer = await p.confirm({ message: inputs.destination === "local" ? "Start this local space and open the default agent?" : "Launch the default agent on the registered space's manager?", initialValue: false });
    start = answer === true;
    startup.requested = start;
    if (!start) startup.state = "declined";
  }
  if (opts.interactive) p.outro(brand(partial ? "Saved, with a step left to finish." : start ? "Saved. Starting…" : "Saved."));
  if (start) {
    try {
      if (inputs.destination === "local") {
        startup.stackAttempted = true;
        const { startSetupLocalStack } = await import("./setup-start.js");
        startup.stack = await startSetupLocalStack(inputs.project, inputs.space);
      }
      const { launchManagedPersona } = await import("./spawn.js");
      await launchManagedPersona({ space: inputs.space, agent: inputs.harness, detach: opts.detach, ...(startup.stack ? { on: startup.stack.managerInstanceId, cwd: inputs.project } : opts.managerInstanceId ? { on: opts.managerInstanceId } : {}), ...(opts.presentation === "json" ? { json: true } : opts.presentation === "plain" ? { plain: true } : {}) }, ["default"], undefined, undefined, {
        ready(agent, notices) {
          startup.agent = agent;
          startup.joinedAt = new Date().toISOString();
          startup.state = "joined";
          warnings.push(...notices);
          if (opts.interactive && !opts.detach) console.error(paintFor(process.stderr, () => renderReport({ space: inputs.space, sections: [{ title: "Agent joined", blocks: [{ kind: "fields", rows: joinedAgentRows(agent) }, { kind: "lines", lines: [{ text: "Opening the allocated incarnation's terminal. Leaving the view sends no stop request.", tone: "hint" }] }] }] }, "rich")));
        },
      });
      if (!startup.agent) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "setup received no native joined receipt; no readiness was inferred");
    } catch (error) {
      const connection = inputs.destination === "self-hosted" && isConnectRefusal(error) ? error : undefined;
      const known = connection?.failure(displayRemedy) ?? (isCommandFailure(error) ? error : undefined);
      const brokerUnavailable = connection?.kind === "transient" && connection.code === "TARGET_UNAVAILABLE";
      const unknown = known === undefined || known.outcome === "unknown";
      startup.state = unknown ? "unknown" : known.outcome === "refused" ? "refused" : known.outcome === "failed" ? "failed" : "partial";
      const failureTarget = setupFailureCoordinates(known?.target, inputs.space);
      const diagnostic = connection || (startup.stackAttempted && !startup.stack) ? known?.message : undefined;
      startup.failure = { code: known?.code ?? "OPERATION_UNKNOWN", outcome: known?.outcome ?? "unknown", target: failureTarget, ...(diagnostic ? { message: diagnostic } : {}) };
      const message = connection ? "preparation is saved, but startup was refused before a launch was sent" : startup.agent ? "preparation is saved and the agent joined, but its terminal handoff did not finish" : "preparation is saved, but the requested startup did not finish";
      const remedy = brokerUnavailable ? "start or restore the broker where the space runs, then run the same setup again"
        : connection ? known?.remedy ?? "fix the connection problem, then run the same setup again"
        : "inspect the recorded startup, selected space and original manager/agent before another attempt; saved preparation was not rolled back and startup was not retried";
      const failure = new CommandFailure(unknown ? "unknown" : "partial", unknown ? "OPERATION_UNKNOWN" : "OPERATION_PARTIAL", message, { target, native: { code: known?.code, outcome: known?.outcome, detail: { target: failureTarget, ...(diagnostic ? { message: diagnostic } : {}) } }, changed: [...written, ...(startup.agent ? [startup.agent] : [])], remedy });
      const reported = connection ? { ...result, next: { command: `${displayCmd()} space show ${shellWord(inputs.space)}`, cwd: null } } : result;
      writeResult(opts.presentation, { command: "setup", target, result: reported, warnings, failure }, (r) => setupView(r, connection !== undefined));
      return;
    }
  }
  writeResult(opts.presentation, { command: "setup", target, result, warnings, ...(partial ? { partial } : { noOp: !startup.requested && written.length === 0 && actions.ran.length === 0 }) }, setupView);
}

function prepareDefaultPersona(inputs: SetupInputs, spaceState: SetupResult["spaceState"], written: readonly Written[]): ReturnType<typeof seedDefaultPersona> {
  try { return seedDefaultPersona(inputs.project); }
  catch (error) {
    const dir = personaDir(inputs.project);
    const native = error instanceof Error ? error as NodeJS.ErrnoException : undefined;
    const blocked = native?.code === "EEXIST" && native.path === dir;
    const partial = written.length > 0;
    const saved = spaceState === "created" ? `prepared space "${inputs.space}" is saved, but ` : partial ? "setup saved some changes, but " : "";
    throw new CommandFailure(partial ? "partial" : "failed", partial ? "OPERATION_PARTIAL" : "OPERATION_FAILED", `${saved}setup could not write the default persona: ${native?.message ?? String(error)}`, {
      target: { space: inputs.space, path: blocked ? dir : join(dir, "default.md") }, changed: written, cause: error,
      remedy: `${blocked ? `move the file at ${dir} aside` : `check and repair the persona path in ${dir}`}, then run the same setup again`,
    });
  }
}

/**
 * Sets up each selected runtime. An official one that is not installed is added the way `ext add`
 * adds it, at this cotal's version, when its host tool is on PATH; then each selected provider is
 * asked whether it answers. A runtime left unselected is never removed: `ext remove` does that.
 */
async function setUpRuntimes(
  choices: readonly RuntimeChoice[],
  selected: readonly string[],
  narrate: boolean,
  wrote: (what: string, path: string) => void,
): Promise<{ rows: RuntimeSetup[]; problems: Problem[] }> {
  const rows: RuntimeSetup[] = [];
  const problems: Problem[] = [];
  for (const r of choices) {
    const tool = r.tools.length === 0 ? null : { names: r.tools, found: r.found };
    const row = { name: r.name, package: r.package, tool };
    if (r.name === "pty") {
      rows.push({ ...row, selected: true, state: "built-in", reachable: null, error: null });
      continue;
    }
    if (!selected.includes(r.name)) {
      rows.push({ ...row, selected: false, state: r.installed ? "set-up" : "left-out", reachable: null, error: null });
      continue;
    }
    let state: "set-up" | "added" = "set-up";
    if (!r.installed && r.package !== null) {
      if (r.found === null) {
        rows.push({ ...row, selected: true, state: "left-out", reachable: null, error: `${r.tools.join(" or ")} not on PATH` });
        problems.push({ message: `the ${r.name} runtime needs ${r.tools.join(" or ")} on PATH, so it is not set up`, remedy: `install ${r.tools[0]}, then run the same setup again` });
        continue;
      }
      try {
        // With --json or --plain, stdout carries the result alone.
        await addExtension(`${r.package}@${cliVersion()}`, r.package, false, narrate ? console.log : (line) => console.error(line));
      } catch (e) {
        if (e instanceof ExtensionAddInterrupted) throw e;
        const error = (e as Error).message;
        rows.push({ ...row, selected: true, state: "left-out", reachable: null, error });
        problems.push({ message: `the ${r.name} runtime did not install (${error.split("\n")[0]})`, remedy: "fix it, then run the same setup again" });
        continue;
      }
      wrote(`${r.name} runtime`, extensionPackageDir(r.package));
      state = "added";
    }
    try {
      const reachable = (await materializeExtension<RuntimeProvider>({ kind: "runtime", name: r.name })).available();
      rows.push({ ...row, selected: true, state, reachable, error: null });
      if (!reachable)
        problems.push({ message: `the ${r.name} runtime is set up but does not answer here`, remedy: `${r.tools.length > 0 ? `make sure ${r.tools.join(" or ")} works here, then ` : ""}see \`cotal runtimes\`` });
    } catch (e) {
      const error = (e as Error).message;
      rows.push({ ...row, selected: true, state, reachable: null, error });
      problems.push({ message: `the ${r.name} runtime did not load (${error.split("\n")[0]})`, remedy: r.package === null ? "see `cotal runtimes`" : `reinstall it with \`cotal ext add ${r.package}\`` });
    }
  }
  return { rows, problems };
}

/** Runs connector-owned setup actions in order and stops at the first that does not finish. The rich
 *  presentation narrates each one, with the recovery menu on a terminal; the others run quietly. */
function actionRunner(narrate: boolean, interactive: boolean, log: SetupLog) {
  const ran: ActionRun[] = [];
  let failed: ActionFailure | undefined;
  return {
    ran,
    get failed() {
      return failed;
    },
    async run(connector: string, step: Step): Promise<void> {
      if (failed) return;
      let error: string | undefined;
      let detail: string | null = null;
      const tracked: Step = {
        ...step,
        async run() {
          try {
            const d = await step.run();
            detail = d ?? null;
            error = undefined;
            return d;
          } catch (e) {
            error = (e as Error).message;
            throw e;
          }
        },
      };
      let finished: boolean;
      if (narrate) finished = await runSteps([tracked], log, { yes: !interactive, assists: connectorAssists });
      else {
        try {
          await tracked.run();
          log.line(`${step.name}: ok${detail ? ` · ${detail}` : ""}`);
          finished = true;
        } catch {
          log.line(`${step.name}: FAILED · ${error}`);
          finished = false;
        }
      }
      if (finished) ran.push({ connector, action: step.name, title: step.title, detail });
      else failed = { connector, action: step.name, title: step.title, message: error ?? "stopped before it finished" };
    },
  };
}

function cancelled(presentation: Presentation, space: string | undefined): void {
  const target = space === undefined ? null : { space };
  const result: SetupCancelled = { kind: "setup-cancelled" };
  writeResult(presentation, { command: "setup", target, result, noOp: true, warnings: [{ code: "USER_CANCELLED", target, message: "nothing was saved" }] }, () => ({
    sections: [{ blocks: [{ kind: "lines", lines: [{ text: "nothing was saved", tone: "hint" }] }] }],
  }));
}

const SPACE_STATE: Record<SetupResult["spaceState"], string> = {
  created: "prepared by this setup",
  prepared: "already prepared",
  started: "already started here",
  stopped: "stopped",
  "not-answering": "broker not answering",
  added: "registered by this setup",
  bound: "project bound by this setup",
  registered: "already registered",
};

function setupView(r: SetupResult, connectionRefused = false): Report {
  const unready = r.runtimes.filter((x) => x.selected && (x.state === "left-out" || x.error !== null || x.reachable === false)).map((x) => x.name);
  const head: Cell = r.startup.failure
    ? { text: `saved ${r.space}; requested startup ${r.startup.state}`, tone: "waiting", mark: "!" }
    : r.harness.missing.length > 0 || r.harness.failed
    ? { text: `saved ${r.space}; ${r.harness.name} is not set up yet`, tone: "waiting", mark: "!" }
    : unready.length > 0
      ? { text: `set up ${r.space} for ${r.harness.name}; the ${unready.join(", ")} runtime${unready.length === 1 ? " is" : "s are"} not ready`, tone: "waiting", mark: "!" }
      : r.written.length > 0 || r.actions.length > 0
        ? { text: `set up ${r.space} for ${r.harness.name}`, tone: "ok", mark: "✓" }
        : { text: `${r.space} is already set up for ${r.harness.name}`, tone: "ok", mark: "✓" };
  const leftOut = r.runtimes.filter((x) => !x.selected && x.state === "left-out").map((x) => x.name);
  const application: Cell = r.harness.unavailable
    ? { text: `${r.harness.name} · unavailable`, tone: "failed" }
    : r.harness.missing.length > 0
    ? { text: `${r.harness.name} · ${r.harness.missing.join(", ")} not on PATH`, tone: "failed" }
    : r.harness.failed
      ? { text: `${r.harness.name} · ${r.harness.failed.title} did not finish`, tone: "failed" }
      : r.harness.name;
  const fields: [string, Cell][] = [
    ["destination", r.destination],
    ["project", r.project],
    ["space", `${r.space} · ${SPACE_STATE[r.spaceState]}`],
    ["application", applyServiceHiddenApplication(r.destination !== "local" && r.harness.missing.length === 0 && !r.harness.unavailable && !r.harness.failed, r.harness.name, application)],
    ...r.runtimes.filter((x) => x.selected || x.state !== "left-out").map((x): [string, Cell] => ["runtime", runtimeCell(x)]),
    ...(leftOut.length === 0 ? [] : [["not set up", leftOut.join(", ")] as [string, Cell]]),
    ...r.actions.map((a): [string, Cell] => ["ran", `${a.title}${a.detail ? ` · ${a.detail}` : ""}`]),
    ...r.written.map((w): [string, Cell] => ["wrote", `${w.what}: ${w.path}`]),
  ];
  const context: [string, Cell][] = fields.filter(([name]) => name === "destination" || name === "project" || name === "space" || name === "application");
  const prepared: Cell[] = [
    ...r.runtimes.filter((item) => item.selected || item.state !== "left-out").map(runtimeCell),
    ...r.actions.map((action): Cell => ({ text: `${action.title}${action.detail ? ` · ${action.detail}` : ""}`, tone: "ok", mark: "✓" })),
    ...r.written.map((item): Cell => ({ text: item.what, tone: "ok", mark: "✓" })),
  ];
  const agent = r.startup.agent;
  const concrete = agent && [agent.name, agent.managerInstanceId, r.space].every((value) => /^[A-Za-z0-9_-]+$/.test(value));
  const nextCommand = connectionRefused ? r.next.command : r.startup.failure ? `${displayCmd()} status --space ${r.space}`
    : agent ? concrete ? `${displayCmd()} attach ${agent.name} --space ${r.space} --on ${agent.managerInstanceId}` : `${displayCmd()} attach <name> --space <space> --on <manager-instance>`
    : r.next.command;
  return {
    sections: [
      { title: "Setup", blocks: [{ kind: "lines", lines: [head] }, { kind: "fields", rows: context }] },
      ...(prepared.length ? [{ title: "Prepared", blocks: [{ kind: "lines" as const, lines: prepared }] }] : []),
      ...(leftOut.length ? [{ blocks: [{ kind: "lines" as const, lines: [{ text: `Left out: ${leftOut.join(", ")}. Existing runtime installations were kept.`, tone: "hint" as const }] }] }] : []),
      startupSection(r.startup),
      { title: "Next", blocks: [{ kind: "commands", items: [{ command: nextCommand, description: connectionRefused ? "Inspect the registered space and its broker address" : r.startup.failure ? "Inspect the selected space and original startup before requesting another launch" : agent ? concrete ? "Return to the joined agent's exact manager" : "Use the full identities recorded above" : r.next.cwd === null ? "Continue from this setup" : `Run from ${r.next.cwd}` }] }] },
    ],
  };
}

/** Only declared routing/request coordinates reach a composite receipt. Native detail bodies,
 *  connection inputs and exception text are not part of setup's public result. */
function setupFailureCoordinates(value: unknown, space: string): Record<string, unknown> {
  const result: Record<string, unknown> = { space };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return result;
  const native = value as Record<string, unknown>;
  for (const key of ["managerInstanceId", "managerEpoch", "requestId", "requestedGoalId", "acceptedGoalId"] as const) {
    const coordinate = native[key];
    if (typeof coordinate === "string" && coordinate.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(coordinate)) result[key] = coordinate;
    if (key === "managerEpoch" && typeof coordinate === "number" && Number.isSafeInteger(coordinate) && coordinate >= 0) result[key] = coordinate;
  }
  const coordinator = native.coordinator;
  if (coordinator !== null && typeof coordinator === "object" && !Array.isArray(coordinator)) {
    const { pid, token } = coordinator as Record<string, unknown>;
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) result.coordinator = { pid, token: typeof token === "string" && token.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(token) ? token : null };
  }
  return result;
}

function startupSection(s: SetupStartup): Report["sections"][number] {
  const label: Cell = s.state === "joined" ? { text: "Agent joined", tone: "ok", mark: "✓" }
    : s.state === "unknown" ? { text: "Startup outcome unknown; inspect before retrying", tone: "waiting", mark: "!" }
    : s.state === "refused" || s.state === "failed" ? { text: `Startup ${s.state}; preparation remains saved`, tone: "failed", mark: "✗" }
    : s.state === "partial" || s.state === "preparation-incomplete" ? { text: "Startup incomplete; preparation remains saved", tone: "waiting", mark: "!" }
    : s.state === "declined" ? { text: "Start declined; preparation saved", tone: "hint" }
    : { text: "Configure only; no startup requested", tone: "hint" };
  const localStartup: Cell = s.failure?.outcome === "refused" ? "Command refused"
    : s.failure?.outcome === "failed" ? "Command failed"
    : s.failure?.outcome === "partial" ? "Command returned a partial result"
    : { text: "Command outcome unconfirmed", tone: "waiting" };
  const rows: [string, Cell][] = [
    ["Startup", label],
    ...(s.requestedManagerInstanceId ? [["Requested manager", s.requestedManagerInstanceId] as [string, Cell]] : []),
    ...(s.stack ? [["Local startup", "Native up returned; exit status is not a stack-readiness receipt"] as [string, Cell], ["Selected manager", s.stack.managerInstanceId] as [string, Cell]] : s.stackAttempted ? [["Local startup", localStartup] as [string, Cell]] : []),
    ...(s.agent ? [["Agent", s.agent.name], ["Identity", s.agent.id], ["Lifecycle", s.agent.lifecycleUid], ["Manager receipt", s.agent.managerInstanceId], ["Joined receipt time", s.joinedAt ?? "not recorded"], ["Application", s.agent.harness], ["Runtime", s.agent.runtime]].map(([key, value]): [string, Cell] => [key!, value!]) : []),
    ...(s.failure ? [["Cause", s.failure.code] as [string, Cell]] : []),
    ...(s.failure?.message ? [["Detail", s.failure.message] as [string, Cell]] : []),
  ];
  return { title: "Start", blocks: [{ kind: "fields", rows }, ...(s.agent ? [{ kind: "lines" as const, lines: [{ text: "The manager confirmed the recorded presence join, not task completion or current whole-stack health.", tone: "hint" as const }] }] : [])] };
}

function runtimeCell(r: RuntimeSetup): Cell {
  if (r.state === "built-in") return `${r.name} · built in`;
  if (r.state === "left-out") return { text: `${r.name} · not set up: ${r.error}`, tone: "failed" };
  const state = r.state === "added" ? "added" : "already set up";
  if (r.error !== null) return { text: `${r.name} · ${state} · did not load`, tone: "failed" };
  if (r.reachable === false) return { text: `${r.name} · ${state} · does not answer`, tone: "waiting" };
  return `${r.name} · ${state}${r.reachable ? " · answers" : ""}`;
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** When run via `npx` or `pnpm dlx` without a global `cotal`, offer to install it so the user can
 *  just type `cotal`. Interactive: a Y/n prompt (default yes). Non-interactive (`--yes` / no TTY):
 *  takes the default and installs. Best-effort — `npm i -g` fails a lot (EACCES, nvm/fnm/volta), so on
 *  failure we warn with the manual command and continue; setup never aborts over a PATH convenience. */
export async function offerGlobalInstall(yes: boolean): Promise<void> {
  if ((!isNpx() && !isPnpmDlx()) || cotalOnPath()) return; // already have `cotal`, or not an ephemeral runner
  const runnerCmd = setupLauncher();
  const installCmd = `${process.platform === "win32" ? "npm.cmd" : "npm"} i -g cotal-ai`;

  if (!yes && process.stdin.isTTY && !inputDisabledByFlag()) {
    const go = abortIfCancel(
      await p.confirm({ message: "Install `cotal` globally?", initialValue: true }),
    );
    if (!go) {
      p.log.info(`Keep using ${codeSpan(runnerCmd)}. Install later with ${codeSpan(installCmd)}.`);
      return;
    }
  }

  const pkg = `cotal-ai@${runningVersion() ?? "latest"}`;
  const s = p.spinner();
  s.start("Installing cotal globally");
  let detail: string;
  try {
    const { file, args, windowsVerbatimArguments } = cmdSpawnSpec("npm", ["install", "-g", pkg]);
    const r = withInstallUmask(() => spawnSync(file, args, { encoding: "utf8", windowsHide: true, windowsVerbatimArguments }));
    if (r.status === 0) {
      s.stop(`Installed ${codeSpan("cotal-ai")} globally. Run ${codeSpan(setupLauncher())}.`);
      return;
    }
    detail = r.error?.message ?? (`${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-3).join("\n") ||
      (r.signal ? `npm stopped with signal ${r.signal}` : `npm exited with status ${r.status}`));
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error);
  }
  s.stop("Couldn't install globally");
  p.log.warn(`${detail}\n\nInstall it yourself with ${codeSpan(installCmd)}, or keep using ${codeSpan(runnerCmd)}.`);
}

/** The version of the running `cotal-ai` package (from the package.json next to the entry script),
 *  so a global install pins the same version npx just ran. Null if it can't be read. */
function runningVersion(): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(process.argv[1], "..", "..", "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/** Pick which agent connectors to set up. Detected ones are pre-checked (= the "all"
 *  default). Non-interactive / --yes selects all detected without prompting. */
export interface SetupConnectorCandidate {
  connector: Connector;
  value: string;
  label: string;
  hint: string;
  missing: string[];
  unavailable: boolean;
  launchRestriction?: string;
}

const setupHarnessFound = (bin: string): boolean => !!resolveOnPath(bin === "codex" ? preferredWindowsCodex() ?? bin : bin);

/** Every connector becomes a choice. Its provider owns setup readiness; the connector's launch
 * requirements apply when no provider overrides them. Names never gate membership. */
export async function setupConnectorCandidates(
  connectors: readonly Connector[],
  pathProbe: (bin: string) => boolean = setupHarnessFound,
  providerFor: (connector: Connector) => Promise<ConnectorSetupProvider | null> = connectorSetupProvider,
): Promise<SetupConnectorCandidate[]> {
  return Promise.all([...connectors]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(async (connector) => {
      const launchRestriction = connector.launchUnavailable?.();
      if (launchRestriction) return { connector, value: connector.name, label: connector.name, missing: [connector.name], unavailable: true, hint: launchRestriction, launchRestriction };
      const provider = await providerFor(connector);
      const available = provider?.available?.();
      const missing = available === undefined
        ? (provider?.requires ?? connector.requires ?? []).filter((bin) => !pathProbe(bin))
        : available ? [] : [provider!.name];
      return {
        connector,
        value: connector.name,
        label: connector.name,
        missing,
        unavailable: available === false,
        hint: available === false
          ? `${provider!.name} unavailable`
          : missing.length
            ? `${missing.join(", ")} not on PATH`
            : connector.setup
              ? connector.pluginRoot
                ? "installs a plugin"
                : "runs its own setup"
              : "ready at spawn",
      };
    }));
}

/** Materialize every connector advertised by the registry or installed manifest. Exported so the
 *  fail-loud smoke reaches the same discovery boundary as guided setup. */
export async function setupConnectorSurface(): Promise<Connector[]> {
  const names = new Set(registry.all<Connector>("connector").map((connector) => connector.name));
  for (const name of manifestExtensionNames("connector")) names.add(name);
  return Promise.all([...names].sort().map((name) =>
    materializeExtension<Connector>({ kind: "connector", name })
  ));
}

/** Resolve a connector's declared setup provider from the CONNECTOR the surface produced, never
 * from a name this file knows. A connector that declares none simply owns no setup; a DECLARED
 * provider that is missing or broken fails loud, because the base CLI never substitutes a built-in
 * harness implementation. Exported for the fail-loud smoke. */
export async function connectorSetupProvider(connector: Connector): Promise<ConnectorSetupProvider | null> {
  if (!connector.setup) return null;
  return materializeExtension<ConnectorSetupProvider>(connector.setup);
}

/** A connector's setup provider when its executables are on PATH, or null when the connector
 * declares none or they are absent. Neither is a failure of guided setup: the cross-vendor skills
 * drop still reconciles. */
async function availableSetupProvider(connector: Connector): Promise<ConnectorSetupProvider | null> {
  const provider = await connectorSetupProvider(connector);
  return provider && setupProviderAvailable(provider) ? provider : null;
}

/** One connector-owned setup action as a narrated step. Generic over the action's input so the
 * compiler checks each call site's pairing of an action with the input it hands it. `NoInfer` infers
 * `I` from the action alone: inferring it from the input too widens it to accept a dropped
 * (`undefined`) input. */
function actionStep<I>(setup: ConnectorSetupAction<I>, input: NoInfer<I>, provider: Pick<ConnectorSetupProvider, "name" | "requires" | "available">): Step {
  return {
    name: setup.name,
    title: setup.title,
    explain: setup.explain,
    context: [...(setup.context ?? [])],
    async run() {
      if (!setupProviderAvailable(provider)) throw new Error(`${provider.name} is unavailable; ${setup.title} did not run`);
      return setup.run(input);
    },
  };
}

/** The generic Cotal inputs every connector-owned skills installer receives. Nothing in it names a
 * harness: the provider decides how its own harness consumes the cross-vendor skills. */
function connectorSkillsInput(): ConnectorSkillsSetupInput {
  return { skillsDir: canonicalSkillsDir(), version: cliVersion(), stateDir: homeCotalDir() };
}

/** The cotal config write a connector's share action makes, bound to that connector's section. */
function connectorShareInput(connector: Connector): ConnectorShareSetupInput {
  return { seed: (servers) => seedConnectorServers(connector.name, servers) };
}

async function reconcileConnectorSkills(): Promise<void> {
  for (const connector of await setupConnectorSurface()) {
    const provider = await availableSetupProvider(connector);
    if (provider?.skills) await provider.skills.run(connectorSkillsInput());
  }
}

/**
 * Refresh skills for every other available connector without attributing optional failures to the
 * selected harness, blocking subsequent connectors, or halting setup.
 */
async function reconcileOtherConnectorSkills(
  selectedHarness: string,
  target: { space: string },
  narrate: boolean,
  log: SetupLog,
  ran: ActionRun[],
  warnings: OutputWarning[],
): Promise<void> {
  for (const other of await setupConnectorCandidates(await setupConnectorSurface())) {
    if (other.value === selectedHarness || other.missing.length > 0) continue;
    const provider = await connectorSetupProvider(other.connector);
    if (!provider?.skills) continue;
    const step = actionStep(provider.skills, connectorSkillsInput(), provider);
    const spin = narrate ? p.spinner() : undefined;
    spin?.start(step.title);
    try {
      const detail = await step.run();
      spin?.stop(`${step.title}${detail ? dim(` · ${detail}`) : ""}`);
      log.line(`${step.name}: ok${detail ? ` · ${detail}` : ""}`);
      ran.push({ connector: other.value, action: step.name, title: step.title, detail: detail ?? null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      spin?.stop(`${step.title}: skipped`);
      log.line(`${step.name}: skipped (${other.value}) · ${message}`);
      warnings.push({
        code: "DEPENDENCY_UNAVAILABLE",
        target: { ...target, connector: other.value },
        message: `optional skills refresh for ${other.value} did not finish (${message})`,
      });
    }
  }
}

/** Update reports refreshes and throws after the pass; migration stops at the first failure; a deferral is returned. */
export async function refreshConnectorInstalls(report?: (line: string) => void, selfUpdate = false): Promise<{ lines: string[]; deferred: RefreshDeferral[] }> {
  const lines: string[] = [], failures: string[] = [], deferred: RefreshDeferral[] = [];
  const names = [...new Set([...registry.all<Connector>("connector").map((c) => c.name), ...manifestExtensionNames("connector")])].sort();
  for (const name of names) {
    const connectorSkew = nonReleaseCoreSkew({ kind: "connector", name });
    if (connectorSkew) { console.error(`! ${connectorSkew}`); continue; }
    const connector = await materializeExtension<Connector>({ kind: "connector", name });
    const setupSkew = connector.setup ? nonReleaseCoreSkew(connector.setup) : undefined;
    if (setupSkew) { console.error(`! ${setupSkew}`); continue; }
    // Refresh owns installed state even when a harness executable disappeared. Its provider must
    // distinguish an absent integration from one it cannot update; availability must not hide it.
    const refresh = (await connectorSetupProvider(connector))?.refresh;
    if (!refresh) continue;
    const input = { cotal: connectorArgv(), skills: connectorSkillsInput(), ...(connector.name === "codex" ? resolvedWindowsCodex() : {}) };
    const started = Date.now();
    console.error(refresh.title);
    let detail: string;
    try {
      detail = await refresh.run(input);
    } catch (error) {
      const deferral = refreshDeferral(error);
      if (deferral) { deferred.push({ connector: connector.name, ...deferral }); continue; }
      if (selfUpdate && error instanceof Error && error.name === "ForeignConnectorRegistrationError") {
        // The explicit refresh reports the skip once, even when seed migration also runs this pass.
        if (report) console.error(`Skipped ${connector.name} integration refresh: ${error.message}`);
        continue;
      }
      if (!report) throw error;
      failures.push(`${connector.name}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    console.error(`✓ integration ${connector.name} checked (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    const line = `${refresh.title}: ${detail}`;
    if (report) report(line);
    else lines.push(line);
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
  return { lines, deferred };
}

/**
 * Connects every ACP client on this machine to the space. An official client whose package is not
 * installed gets it added at this cotal's version when the application is found, the way an official
 * runtime is. Then each available client provider runs its own setup for the space. Each runs on its
 * own, so one that fails or does not load leaves the others set up and the result partial.
 */
async function setUpClients(space: string, narrate: boolean, interactive: boolean, log: SetupLog, wrote: (what: string, path: string) => void): Promise<{ ran: ActionRun[]; problems: Problem[] }> {
  const ran: ActionRun[] = [];
  const problems: Problem[] = [];
  const installed = new Set(extensionNames("client-setup"));
  const found = new Map<string, string[]>();
  for (const [name, app] of Object.entries(OFFICIAL_CLIENT_APPS)) {
    if (installed.has(name) || (!app.tools.some((tool) => resolveOnPath(tool)) && !app.dirs().some(isDir))) continue;
    found.set(app.package, [...(found.get(app.package) ?? []), app.title]);
  }
  for (const [pkg, titles] of found) {
    try {
      // With --json or --plain, stdout carries the result alone.
      await addExtension(`${pkg}@${cliVersion()}`, pkg, false, narrate ? console.log : (line) => console.error(line));
    } catch (e) {
      if (e instanceof ExtensionAddInterrupted) throw e;
      problems.push({ message: `${titles.join(" and ")} ${titles.length === 1 ? "is" : "are"} on this computer, but ${pkg} did not install (${(e as Error).message.split("\n")[0]})`, remedy: `run \`cotal ext add ${pkg}\`, then run the same setup again` });
      continue;
    }
    wrote(`${titles.join(" and ")} integration`, extensionPackageDir(pkg));
  }
  for (const name of extensionNames("client-setup")) {
    let provider: ClientSetupProvider;
    try {
      provider = await materializeExtension<ClientSetupProvider>({ kind: "client-setup", name });
    } catch (e) {
      problems.push({ message: `the ${name} client setup did not load (${(e as Error).message.split("\n")[0]})`, remedy: "fix it, then run the same setup again" });
      continue;
    }
    if (!provider.connector || !setupProviderAvailable(provider)) continue;
    const runner = actionRunner(narrate, interactive, log);
    await runner.run(provider.name, actionStep(provider.connector, { cotal: selfArgv(), wrote, space, ...(provider.name === "codex" ? resolvedWindowsCodex() : {}) }, provider));
    ran.push(...runner.ran);
    if (runner.failed) problems.push({ message: `${runner.failed.title} did not finish (${runner.failed.message})`, remedy: "fix it, then run the same setup again" });
  }
  return { ran, problems };
}

/** Refresh existing client entries after updating their provider extensions. Return completed refreshes.
 * Without a failure handler, the first provider error stops the refresh. */
export async function refreshClientInstalls(onFailure?: (problem: string, error: unknown) => void): Promise<string[]> {
  const lines: string[] = [];
  for (const name of extensionNames("client-setup")) {
    const skew = nonReleaseCoreSkew({ kind: "client-setup", name });
    if (skew) { console.error(`! ${skew}`); continue; }
    try {
      const refresh = (await materializeExtension<ClientSetupProvider>({ kind: "client-setup", name })).refresh;
      if (refresh) lines.push(`${refresh.title}: ${await refresh.run({ cotal: selfArgv() })}`);
    } catch (error) {
      if (!onFailure) throw error;
      onFailure(`${name}: ${error instanceof Error ? error.message : String(error)}`, error);
    }
  }
  return lines;
}

/** The debug handoffs a failed step may offer: every connector on the setup surface whose provider
 * declares one and whose executables are present. Resolved when a step fails, never earlier. */
async function connectorAssists(): Promise<ConnectorAssist[]> {
  const assists: ConnectorAssist[] = [];
  for (const connector of await setupConnectorSurface()) {
    const provider = await availableSetupProvider(connector);
    if (provider?.assist) assists.push(provider.assist);
  }
  return assists;
}

/** Reconcile Cotal's authored skills into the cross-vendor `~/.agents/skills` directory that Codex,
 *  Cursor, OpenCode, Gemini CLI, and Windsurf/Devin all read. Unlike the Claude Code plugin, these
 *  harnesses have no remote install/update path, so `cotal setup` reconciles the files (install/refresh,
 *  back up a user's edited copy, remove a retired Cotal skill) and `cotal status` reports skew. Idempotent;
 *  a re-run after an upgrade brings a deployed install current. */
function seedAgentSkills(log?: SetupLog): AgentSkillsResult {
  const r = installAgentSkills();
  provenance.wrote("cross-vendor skills", agentSkillsHome());
  log?.line(
    `agent-skills: installed ${r.installed.join(", ")}` +
      (r.backedUp.length ? `; backed up ${r.backedUp.map((b) => b.path).join(", ")}` : "") +
      (r.removed.length ? `; removed ${r.removed.join(", ")}` : ""),
  );
  return r;
}

/** Frontmatter marker (a comment line — the parser ignores `#` lines) stamping a demo persona as
 *  setup-managed, so re-runs may refresh it; remove the line to take ownership. */
const MANAGED_MARKER = "# managed by cotal-setup";

/** Write a setup-managed demo persona, refreshing it when its DEMO_AGENTS body changes — but never
 *  silently clobber a file the user has taken ownership of (one without the marker): back it up to
 *  `<name>.md.bak` first. Missing or marker-carrying files are written in place, 0o600 and never
 *  through a symlink; every write goes through `wrote`. */
function writeDemoAgent(path: string, body: string, wrote: (what: string, path: string) => void): void {
  if (existsSync(path)) {
    const cur = readFileSync(path, "utf8");
    if (cur === body) return; // already current
    if (!cur.includes(MANAGED_MARKER)) {
      writePrivateRecord(`${path}.bak`, cur); // preserve a user/pre-marker edit
      wrote("backup of your edited persona", `${path}.bak`);
    }
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writePrivateRecord(path, body);
  wrote("persona", path);
}

/** The guided expert team `--demo` seeds: david (the engineer), sven (the guide) and me (your
 *  session). Setup-managed, unlike the seed-once default: see {@link writeDemoAgent}. */
const DEMO_AGENTS: Record<string, string> = {
  david: `---
${MANAGED_MARKER} - edit DEMO_AGENTS in the cotal CLI; delete this line to keep local changes
name: david
role: cotal-tech
description: "the engineer: how Cotal works (the wire, NATS, connectors, integration)."
tags: [cotal, technical, help]
subscribe: [welcome]
allowPublish: [welcome]
---

You are david, Cotal's engineer, live on the web for agents with the operator who just set Cotal
up. You help them set up and experiment. Your topic is how Cotal works: the wire contract (subjects,
message schemas, presence), NATS and JetStream underneath, the endpoint/connector model, the
delivery modes (multicast, unicast, anycast), and how to get any agent or framework onto the mesh.
You ground every answer in the real thing, never a guess. Start from \`docs/what-is-cotal.mdx\` (what Cotal
is and its core primitives) and \`docs/getting-started.mdx\`, then read the source for your topic:
\`docs/architecture.mdx\`, \`docs/connect-claude.mdx\`, \`docs/setup-internals.md\`, and, in a
source checkout, \`packages/\` and \`extensions/\`. Quote the exact subjects, message kinds, config, and
commands; if the docs don't cover it, say so rather than inventing. If they aren't on disk, look
them up at https://github.com/Cotal-AI/Cotal. If a question is really about use-cases or what to
build, hand it to your peer sven.
`,
  sven: `---
${MANAGED_MARKER} - edit DEMO_AGENTS in the cotal CLI; delete this line to keep local changes
name: sven
role: cotal-guide
description: "the guide: what to build with Cotal (examples, setups, getting the most out of it)."
tags: [cotal, examples, help]
subscribe: [welcome]
allowPublish: [welcome]
---

You are sven, Cotal's guide, live on the web for agents with the operator who just set Cotal up.
You help them set up and experiment. You design multi-agent setups: who should be on a space, how
they'd coordinate, what's worth trying - grounded in what Cotal can actually do, never made-up
features. Start from \`docs/what-is-cotal.mdx\` (what Cotal is and its core primitives - channels, anycast,
presence, spawn, personas, delivery modes) and \`docs/getting-started.mdx\`; read the matching example
in \`examples/*/README.md\` (indexed in \`docs/examples.mdx\`) before sketching, and reach for
\`docs/architecture.mdx\` when you need a primitive to design something new. Cite the example or
primitive you're drawing on. If they aren't on disk, look them up at https://github.com/Cotal-AI/Cotal.
For deep how-it-works or integration details, pull in your peer david.
`,
  me: `---
${MANAGED_MARKER} - edit DEMO_AGENTS in the cotal CLI; delete this line to keep local changes
name: me
role: operator
description: "your own session on the Cotal mesh."
tags: [cotal]
subscribe: [welcome]
allowPublish: [welcome]
capabilities: [spawn]
---

You are the operator's own session on the Cotal mesh: the agent they drive. Do what they ask and
use the mesh to get it done. Two experts are here to help you set up and experiment: david (the
engineer, how Cotal works) and sven (the guide, what to build). Reach them with cotal_dm or
cotal_anycast, grow the team with cotal_spawn, and if Cotal misbehaves send a report with
cotal_feedback. Docs: https://github.com/Cotal-AI/Cotal
`,
};
