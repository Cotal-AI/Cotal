import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  registry,
  type Command,
  type Extension,
  type ExtensionRef,
  type Registry,
  type RuntimeProvider,
} from "@cotal-ai/core";
import {
  SEEDED_EXTENSIONS,
  CommandFailure,
  runtimeInstallHint,
  jsonFlag,
  plainFlag,
  connectorInstallHint,
  extensionCorePeerProblem,
  extensionLocalProcesses,
  extensionProvides,
  extensionReinstallAdvice,
  importInstalledExtension,
  installedProviderPackage,
  installedExtensionPackage,
  isBundledDesktopRuntime,
  isSeededCommand,
  isReleaseExtension,
  loadExtensionsManifest,
  materializeFromManifest,
  pinConnectorConfig,
  type CachedCommand,
  type InstalledExtension,
  type LocalProcess,
} from "@cotal-ai/workspace";
import { c } from "./ui.js";
import { completeSurface } from "./lib/surface-completion.js";
import { cliVersion } from "./lib/version.js";

/** The official runtimes and the name list live in workspace, beside the connector table, so the
 *  manager phrases the same refusal without importing the CLI. Re-exported for this package's readers. */
export { OFFICIAL_RUNTIMES, knownRuntimeNames } from "@cotal-ai/workspace";

/** The host tool each official runtime drives, for `cotal setup` to show before the package is
 *  installed: any one of `names` on PATH counts, and the driver's `override` variable, when set,
 *  names the tool instead. Kept beside {@link OFFICIAL_RUNTIMES} because an uninstalled provider
 *  cannot be asked. */
export const OFFICIAL_RUNTIME_TOOLS: Readonly<Record<string, { readonly names: readonly string[]; readonly override?: string }>> = {
  orca: { names: ["orca-ide", "orca"], override: "COTAL_ORCA_BIN" },
  tmux: { names: ["tmux"] },
  cmux: { names: ["cmux"], override: "CMUX_BUNDLED_CLI_PATH" },
  herdr: { names: ["herdr"] },
};

/** The ACP clients `cotal setup` connects, client-setup provider name → the package that registers it
 *  and how to tell the application is on this machine before that package is installed: any one of
 *  `tools` on PATH, or one of `dirs` present. Once installed, the provider's own `available()`
 *  decides. Kept beside {@link OFFICIAL_RUNTIME_TOOLS} because an uninstalled provider cannot be asked. */
export const OFFICIAL_CLIENT_APPS: Readonly<Record<string, { readonly package: string; readonly title: string; readonly tools: readonly string[]; readonly dirs: () => readonly string[] }>> = {
  // T3 Code's base directory (its `resolveBaseDir`).
  t3: { package: "@cotal-ai/acp", title: "T3 Code", tools: ["t3"], dirs: () => [process.env.T3CODE_HOME?.trim() ? resolve(process.env.T3CODE_HOME.trim().replace(/^~(?=$|[/\\])/, homedir())) : join(homedir(), ".t3")] },
  // Zed's config directory (its `paths::config_dir`).
  zed: {
    package: "@cotal-ai/acp",
    title: "Zed",
    tools: ["zed", "zeditor"],
    dirs: () => [process.platform === "win32" ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Zed")
      : process.platform === "linux" && process.env.XDG_CONFIG_HOME?.trim() ? join(process.env.XDG_CONFIG_HOME.trim(), "zed")
      : join(homedir(), ".config", "zed")],
  },
};

/** The commands official first-party extensions add that the binary does not seed, command name →
 *  npm package, so running one before its extension is added names the package. Not authority, as
 *  for {@link OFFICIAL_RUNTIMES}: the command exists only once `cotal ext add` installs it. */
export const OFFICIAL_COMMANDS: Readonly<Record<string, string>> = {
  acp: "@cotal-ai/acp",
  linear: "@cotal-ai/linear",
};

/**
 * The installed-extensions loader — opt-in for the PUBLISHED binary only (`runCli(…, { extensions:
 * true })`); library composition roots keep the explicit-import model.
 *
 * Discipline (design-review conditions):
 *  - Help and `__complete` see extension commands as manifest-cached STUBS (display surface only;
 *    a <TAB> or `--help` never imports an extension).
 *  - Running one imports its package lazily, which self-registers the LIVE command; parsing then
 *    uses the live specs — the cache never drives `run`'s input.
 *  - The pinned `name@version` is verified before the import; skew is a loud error prescribing
 *    `cotal ext add` again.
 *  - A cached name shadowed by a builtin (a base upgrade claimed it) is dropped from the surface
 *    with a loud stderr warning naming both sides and the fix — the builtin wins; the user's typed
 *    builtin command NEVER throws over the collision.
 */

/** A metadata stub for help, completion and the read-only seed decision. Running it resolves the
 *  real command: verify pin → import (self-registers) → re-resolve → parse live specs → run. */
function stubFor(ext: InstalledExtension, cached: CachedCommand): Command {
  return {
    kind: "command",
    name: cached.name,
    summary: cached.summary,
    aliases: cached.aliases,
    group: cached.group ?? "Extensions",
    usage: cached.usage,
    hidden: cached.hidden,
    flags: cached.flags,
    flagNames: cached.flagNames,
    positionals: cached.positionals,
    subcommands: cached.subcommands,
    outputs: cached.outputs,
    examples: cached.examples,
    reads: cached.reads,
    // Marker consumed by runCli: dispatch must swap the stub for the live command before parsing.
    extension: ext.pkg,
    async run(): Promise<void> {
      throw new Error(`extension stub for ${ext.pkg}:${cached.name} was run directly - dispatcher bug`);
    },
  } as Command & { extension: string };
}

/** The dispatch surface runCli resolved this invocation (registered commands, plus extension
 *  stubs when the root opted in). The completion dispatcher reads it so <TAB> sees the same
 *  surface help does — set once per invocation by runCli, before any command runs. */
let surface: Command[] | undefined;
let installedEnabled = false;

/** The published binary enables installed-package resolution; library roots retain explicit imports. */
export function setInstalledExtensionsEnabled(enabled: boolean): void {
  installedEnabled = enabled;
}
export function setCommandSurface(commands: Command[]): void {
  surface = commands;
}
export function commandSurface(): Command[] {
  return surface ?? registry.all<Command>("command");
}

/** Whether this composition root authorizes metadata reads from the installed extension prefix. */
export function installedExtensionsEnabled(): boolean { return installedEnabled; }

/** Registered and installed provider names without importing packages (safe for help/completion). */
export function extensionNames(kind: string): string[] {
  const names = new Set(registry.all().filter((ext) => ext.kind === kind && (kind !== "local-process" || (ext as LocalProcess).controllerOnly !== true)).map((ext) => ext.name));
  if (installedEnabled) {
    for (const ext of loadExtensionsManifest().extensions) {
      if (kind === "local-process") {
        for (const process of extensionLocalProcesses(ext)) if (!process.controllerOnly) names.add(process.name);
      } else {
        for (const ref of extensionProvides(ext)) if (ref.kind === kind) names.add(ref.name);
      }
    }
  }
  return [...names].sort();
}

/** Base + cached installed process descriptors. No extension package is imported. */
export function localProcessSurface(): LocalProcess[] {
  const processes = registry.all<LocalProcess>("local-process").filter((process) => !process.controllerOnly);
  const owners = new Map(processes.map((process) => [process.name, "this CLI"]));
  if (!installedEnabled) return processes;
  for (const ext of loadExtensionsManifest().extensions) {
    for (const process of extensionLocalProcesses(ext)) {
      if (process.controllerOnly) continue;
      const owner = owners.get(process.name);
      if (owner) throw new Error(`local process "${process.name}" is provided by both ${owner} and ${ext.pkg}@${ext.version}`);
      owners.set(process.name, `${ext.pkg}@${ext.version}`);
      processes.push(process);
    }
  }
  return processes;
}

/** True when this command is a manifest stub that must be materialized before parsing/running. */
export function isExtensionStub(cmd: Command): boolean {
  return typeof (cmd as Command & { extension?: string }).extension === "string";
}

/** Overlay the manifest's cached commands onto the registered surface. Returns the combined
 *  command list for help/complete/dispatch. Loud on builtin collisions; never imports an extension.
 *  An extension's command may have the name of a built-in command that this process has not loaded, so
 *  one that no built-in extension ships completes the surface first. The same read of the manifest
 *  decides that and is overlaid. */
export async function overlayExtensions(reg: Registry, warn = (message: string) => console.error(c.red(message))): Promise<Command[]> {
  const { extensions } = loadExtensionsManifest();
  const words = extensions.flatMap((ext) => ext.commands.flatMap((command) => [command.name, ...(command.aliases ?? [])]));
  if (!words.every(isSeededCommand)) await completeSurface();
  const commands = [...reg.all<Command>("command")];
  const owner = new Map<string, string>(); // command name or alias → "" for a builtin, else the owning ext pkg
  for (const cm of commands) for (const word of [cm.name, ...(cm.aliases ?? [])]) owner.set(word, installedProviderPackage(cm) ?? "");
  for (const ext of extensions) {
    for (const cached of ext.commands) {
      const words = [cached.name, ...(cached.aliases ?? [])];
      const clash = words.find((word) => owner.has(word));
      const holder = clash === undefined ? undefined : owner.get(clash);
      if (holder === ext.pkg) continue; // That package already supplied the live command.
      if (holder !== undefined) {
        // add() refuses fresh collisions, so this install predates the clash: a base upgrade
        // shipped the name (builtin case), or the sibling was added under an older base that
        // allowed it. First holder wins; the loser leaves the surface until the operator resolves.
        warn(holder === ""
          ? `! command "${clash}" is provided by both this CLI and extension ${ext.pkg}@${ext.version} - the built-in wins; run \`cotal ext remove ${ext.pkg}\` (or update the extension) to clear this`
          : `! command "${clash}" is provided by both extensions ${holder} and ${ext.pkg}@${ext.version} - ${holder} (installed first) wins; \`cotal ext remove\` one of them to clear this`);
        continue;
      }
      for (const word of words) owner.set(word, ext.pkg);
      commands.push(ext.pkg === "@cotal-ai/web" && cached.name === "web" ? obsoleteWebCommand() : stubFor(ext, cached));
    }
  }
  return commands;
}

/** An obsolete first-party descriptor is diagnostic only. Preserve normal collision ownership,
 *  but never import its old command, repair the installation, or suggest removing the dashboard. */
function obsoleteWebCommand(): Command {
  const refuse = (): never => { throw new CommandFailure("refused", "CONFLICT", "this installed dashboard still declares the retired web command; no package was loaded, removed or reinstalled", { remedy: "run `cotal update` to refresh the matching @cotal-ai/web service preset; then use `cotal service add web --preset web` with its explicit options" }); };
  return { kind: "command", name: "web", hidden: true, rawArgs: true,
    summary: "outdated dashboard descriptor; refresh it with `cotal update`",
    flags: [jsonFlag, plainFlag], outputs: ["json", "plain"], prepareMeshTarget: false,
    validate: refuse, run: refuse,
  };
}

/** An installed first-party extension at another release than this binary. `fix` is the cotal
 *  command that brings it to this version, when this installation can run one. */
export class ExtensionVersionSkew extends Error {
  constructor(message: string, readonly fix?: readonly string[]) {
    super(message);
  }
}

/** What this start did to bring an older extension up. `stopped` is the reconcile's own message when it threw.
 *  Otherwise it returned without bringing the extension up, and `warned` says whether it printed a line that names why. */
type Attempt = { readonly stopped: string } | { readonly warned: boolean };

/** One full stop ends a stop message. A message that already ends a sentence keeps its own mark. */
function endSentence(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return /[.!?]$/.test(one) ? one : `${one}.`;
}

/** The refusal for an official extension at another release than this binary. `older` is set when it is strictly lower,
 *  and `attempt` when this start ran the reconcile for it. `dryRun` says that a dry run, which could be run for real, is
 *  why it did not. An extension ahead keeps its text and its fix as they were. */
function versionSkew(ext: InstalledExtension, older: boolean, attempt?: Attempt, dryRun = false): ExtensionVersionSkew {
  const seeded = Object.values(SEEDED_EXTENSIONS).some((item) => item.pkg === ext.pkg);
  const app = !seeded && isBundledDesktopRuntime();
  const is = `${ext.pkg} is ${ext.version} and ${app ? "this Cotal app runs" : "this cotal is"} ${cliVersion()}`;
  if (older && attempt) {
    const tried = `${is}. Cotal tried to bring ${ext.pkg} up to ${cliVersion()} and`;
    if ("stopped" in attempt) return new ExtensionVersionSkew(`${tried} was stopped: ${endSentence(attempt.stopped)}`);
    return new ExtensionVersionSkew(`${tried} could not${attempt.warned ? " (see the line above)" : ""}. Run the command again once that is fixed.`);
  }
  // Older, and this start did not run the reconcile: a dry run, the gate's skip by environment, a command that is not a
  // read, or the Windows app. The plain layout keeps its text and fix; the app layout says that this command does not update.
  if (older && app) return new ExtensionVersionSkew(dryRun
    ? `${is}. A dry run does not update extensions; run it without the dry run to bring ${ext.pkg} up to ${cliVersion()}.`
    : `${is}. This command does not update extensions, so it cannot start.`);
  if (!seeded && app)
    return new ExtensionVersionSkew(`this Cotal app runs ${cliVersion()}, and another Cotal install on this account moved the shared extension ${ext.pkg} to ${ext.version}`);
  return new ExtensionVersionSkew(
    `${ext.pkg} is ${ext.version} and this cotal is ${cliVersion()} - run \`${seeded ? "cotal ext seed" : "cotal update --self"}\` to ${seeded ? "bring it to this version" : "reconcile this installation"}`,
    seeded ? ["ext", "seed"] : ["update", "--self"],
  );
}

async function isBehind(version: string): Promise<boolean> {
  const { compareSemver } = await import("./seed/reconcile.js");
  try { return compareSemver(version, cliVersion()) < 0; } catch { return false; } // a version that does not order keeps the refusal
}

/** A command that declares `reads` skips the start gate, so an official extension left behind this binary by a package
 *  replacement that ran no reconcile would refuse for good. Run the gate's own reconcile once for it, and read the
 *  manifest again. Only a strictly lower version reaches this. The gate's own skip by environment is honoured, and then
 *  nothing was tried. A reconcile that throws is reported as stopped, with its own message.
 *  `warned` is true only for the return that is certain to have printed its reason first: the reconcile ran and did not
 *  list this package among those it brought up, which is `reconcileOperators` returning false after one of its four
 *  failure warnings (reconcile.ts, the `operators.length` branch). A no-op return is not claimed: several of them print
 *  nothing. A built-in's own name is not this package, so none is claimed for it. */
async function healBehind(ext: InstalledExtension): Promise<{ ext: InstalledExtension; attempt?: Attempt }> {
  if (process.env.COTAL_SKIP_CONNECTOR_SEED === "1") return { ext };
  const { reconcileSeededConnectors } = await import("./seed/reconcile.js");
  let result;
  try {
    result = await reconcileSeededConnectors();
  } catch (error) {
    return { ext, attempt: { stopped: error instanceof Error ? error.message : String(error) } };
  }
  const read = loadExtensionsManifest().extensions.find((e) => e.pkg === ext.pkg);
  if (!read) throw new Error(`extension ${ext.pkg} vanished from the manifest - \`cotal ext add\` it again`);
  const seeded = Object.values(SEEDED_EXTENSIONS).some((item) => item.pkg === ext.pkg);
  return { ext: read, attempt: { warned: !seeded && !result.noop && !result.refreshed.includes(ext.pkg) } };
}

/** Swap an extension STUB for its live command: verify the version pin, import the package (it
 *  self-registers), and return the freshly-registered command. Every failure is loud and names
 *  the package. */
export async function materializeExtensionCommand(stub: Command, words: readonly string[] = []): Promise<Command> {
  const pkg = (stub as Command & { extension?: string }).extension;
  if (!pkg) return stub; // not a stub — already live
  let ext = loadExtensionsManifest().extensions.find((e) => e.pkg === pkg);
  if (!ext) throw new Error(`extension ${pkg} vanished from the manifest - \`cotal ext add\` it again`);
  if (isReleaseExtension(ext) && ext.version !== cliVersion()) {
    const older = await isBehind(ext.version);
    let attempt: Attempt | undefined;
    // The app's runtime on Windows is left out until it has been run there: a held file or a loaded native module cannot be
    // replaced, so a reconcile under a running Manager could stop partway and leave a mixed shared folder. Lift this after one
    // run on Windows with a hosted Manager running and the extension behind, that leaves agents running and no folder mixed.
    const windowsApp = process.platform === "win32" && isBundledDesktopRuntime();
    const dryRun = words.includes("--dry-run") && !windowsApp;
    // Only a command that reads skipped the start gate, and a dry run never changes the installation, as at the gate.
    if (older && stub.reads === true && !dryRun && !windowsApp) ({ ext, attempt } = await healBehind(ext));
    if (ext.version !== cliVersion()) throw versionSkew(ext, older, attempt, dryRun);
  }
  // The dispatch seed gate, or the heal above for a command that reads, already had its chance to reconcile. Pin before import, then verify the
  // same manifest entry still holds so a publication racing this check can't change the package.
  pinConnectorConfig();
  const pinned = loadExtensionsManifest().extensions.find((entry) => entry.pkg === pkg);
  if (!pinned || pinned.version !== ext.version || pinned.spec !== ext.spec || pinned.source !== ext.source)
    throw new Error(`extension ${pkg} changed while its connector set was being selected; retry the command`);
  await importInstalledExtension(pinned, { kind: "command", name: stub.name });
  return registry.resolve<Command>("command", stub.name);
}

/** Resolve a provider, lazily importing the installed package that advertised it when necessary.
 *  The registered short-circuit and the composition-root gate stay here (CLI process state); the
 *  actual manifest read + transactional import is the shared workspace primitive. */
export async function materializeExtension<T extends Extension = Extension>(ref: ExtensionRef): Promise<T> {
  const registered = registry.all().find((ext) => ext.kind === ref.kind && ext.name === ref.name);
  if (registered) return registered as T;
  if (!installedEnabled)
    throw new Error(`no ${ref.kind} registered for "${ref.name}" - import its integration in this composition root`);
  const skew = seededVersionSkew(ref);
  if (skew) throw new Error(skew);
  return materializeFromManifest<T>(ref, {
    expectedGeneration: cliVersion(),
    hint: (r) =>
      r.kind === "runtime"
        ? runtimeInstallHint(r.name)
        : r.kind === "connector"
          ? connectorInstallHint(r.name)
          : `no installed extension provides ${r.kind} "${r.name}" - install it with \`cotal ext add <npm-package>\``,
  });
}

/** Why the first-party package that provides `ref` must not load: the binary seeds it at its own
 *  version, and the installed one differs, as after an upgrade until a command seeds again. A read
 *  does not seed, so it reaches this. Loading it would pair this core with another version's package. */
function seededVersionSkew(ref: ExtensionRef): string | undefined {
  const ext = loadExtensionsManifest().extensions.find((candidate) =>
    extensionProvides(candidate).some((provided) => provided.kind === ref.kind && provided.name === ref.name),
  );
  if (!ext || ext.version === cliVersion() || !isReleaseExtension(ext)) return undefined;
  const seeded = Object.values(SEEDED_EXTENSIONS).some((item) => item.pkg === ext.pkg);
  if (!seeded && isBundledDesktopRuntime()) {
    return `this Cotal app runs ${cliVersion()}, and another Cotal install on this account moved the shared extension ${ext.pkg} to ${ext.version}`;
  }
  return `${ext.pkg} is ${ext.version} and this cotal is ${cliVersion()} - run \`${seeded ? "cotal ext seed" : "cotal update --self"}\` to ${seeded ? "bring it to this version" : "reconcile this installation"}`;
}

/** Why a non-release `@cotal-ai/*` package providing `ref` cannot load against this core, or undefined. */
export function nonReleaseCoreSkew(ref: ExtensionRef): string | undefined {
  if (!installedEnabled) return undefined;
  const ext = loadExtensionsManifest().extensions.find((candidate) =>
    extensionProvides(candidate).some((provided) => provided.kind === ref.kind && provided.name === ref.name),
  );
  if (!ext || !ext.pkg.startsWith("@cotal-ai/") || isReleaseExtension(ext)) return undefined;
  const onDisk = installedExtensionPackage(ext.pkg);
  if (!onDisk) return undefined;
  const problem = extensionCorePeerProblem(ext.pkg, onDisk.peerDependencies?.["@cotal-ai/core"]);
  return problem ? `${problem} ${extensionReinstallAdvice(ext)}` : undefined;
}

/** Resolve and probe an extension runtime before a manifest command mutates local or mesh state. */
export async function preflightRuntime(name: string): Promise<void> {
  if (name === "pty") return;
  const provider = await materializeExtension<RuntimeProvider>({ kind: "runtime", name });
  if (!provider.available()) throw new Error(`${name} runtime requested but it is not reachable`);
}
