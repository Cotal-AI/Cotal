import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { registry, type ConnectorSetupInput, type Extension } from "@cotal-ai/core";
import { chatNode, cmdSpawnSpec, codeSpan, executionIdentity, isWorkspaceTargetError, logicalExecutionEntry, resolveOnPath, windowsShellWord } from "@cotal-ai/workspace";
import { cliPackageRoot, entryScript, seedWriterKind } from "../seed/paths.js";
import { shellWord } from "./endpoint-errors.js";
import { workingFolderRemoved } from "./paths.js";

/** Is this process running the CLI's own entry? Decided on the RESOLVED file, never on its name.
 *
 *  The entry is `process.argv[1]` through every symlink ({@link entryScript}), and it counts only
 *  when the package that owns it ({@link cliPackageRoot}) is `cotal-ai` and the file is one of that
 *  package's two entries: the `bin.cotal` its package.json declares (`dist/cotal.js`, which is what
 *  an install and npx run), or `cotal.ts` beside that package.json (a checkout's `bin/cotal.ts`,
 *  which `bin/tsconfig.json` compiles to that bin). `npm i -g` leaves `process.argv[1]` on
 *  `<prefix>/bin/cotal`, a symlink into the package, and resolving it is what admits that shape.
 *
 *  A filename rule admitted any file NAMED `cotal.ts` or `cotal.js`, and one that reaches a detached
 *  starter on load re-execs itself exactly as #1629 describes. Anything unresolvable is not the entry. */
function runsCliEntry(): boolean {
  try {
    const entry = entryScript();
    const root = cliPackageRoot();
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown; bin?: { cotal?: unknown } | null };
    const bin = pkg.bin?.cotal;
    if (pkg.name !== "cotal-ai" || typeof bin !== "string") return false;
    return [bin, "cotal.ts"].some((file) => {
      try { return realpathSync(join(root, file)) === entry; } catch { return false; }
    });
  } catch {
    return false;
  }
}

/** This CLI's own invocation as argv: `[node, ...loaderFlags, entryScript]`. The loader flags carry
 *  tsx in dev (so a re-exec can run the `.ts` entry) and are empty in prod (entry = compiled JS).
 *  A daemon is started from {@link daemonArgv} instead.
 *  Re-execed children (web, manager) and cmux pane commands use this so they never depend on
 *  `cotal` being on PATH — works the same via `npx`, `npm i -g`, and a dev clone.
 *
 *  A RE-EXEC IS ONLY VALID FROM THE CLI'S OWN ENTRY, and that is checked here rather than at each
 *  spawn site. Every caller appends a cotal subcommand (`supervise`, `deliver`, `ext add`) to this
 *  argv and detaches the child, so the entry has to be the file that READS a subcommand. Started
 *  from anything else the child re-runs THAT file with an argument it ignores, and a file that
 *  reaches this on load spawns its own successor.
 *
 *  #1629 measured that: a smoke fixture calling `ensureControlPlane` under tsx had `process.argv[1]`
 *  pointing at the suite, so the detached "manager" was the suite, which ran to the same call and
 *  spawned the next generation. 970 generations in 4.7 hours on a persistent host, each holding a
 *  nats-server and a delivery holder, until the chain was killed by pid. The guard cannot live in
 *  the smoke harness: `startManagerDetached` unrefs its child on purpose, so nothing that owns the
 *  suite's children can own it. It is a THROW rather than a skipped spawn, because a re-exec that
 *  silently does not happen reports a healthy control plane over nothing. */
export function selfArgv(): string[] {
  const entry = process.argv[1];
  if (entry === undefined || !runsCliEntry())
    throw new Error(
      `refusing to re-exec this process as \`cotal\`: it was started from ${entry === undefined ? "no entry file" : entry}, which is not the CLI's own entry (\`bin/cotal.ts\` in a checkout, or the \`cotal-ai\` package's \`dist/cotal.js\`, directly or through a symlink).\n` +
        "A child spawned from that entry re-runs it with a cotal subcommand appended, which it does not read; if that file reaches this call on load, every child spawns the next one.\n" +
        "NEXT: reach this through the `cotal` binary. A fixture that means to start a real daemon points `process.argv[1]` at the cotal entry first; one that does not must not call ensureManager, ensureDelivery, ensureControlPlane or ensureAuthService.",
    );
  // The daemon heap flags belong to the daemon a launcher started, not to the CLI's invocation, so
  // a daemon's own re-exec of an ordinary command does not pass them on.
  return [process.execPath, ...process.execArgv.filter((flag) => !DAEMON_NODE_FLAGS.includes(flag)), entry];
}

/** The node flags every daemon launcher puts on the daemon it starts: the manager, delivery and
 *  auth daemons `cotal up` starts, every service the controller launches through this CLI, and the
 *  unit entry `service install` writes. A 1 MB semi-space caps V8's young generation at 2 MB, where
 *  Node 24 otherwise lets it grow to 64 MB; a daemon allocates little per second, so it gives up
 *  little speed for that memory. One value, set here only; the container entry in deploy/docker
 *  passes the same flag. */
export const DAEMON_NODE_FLAGS: readonly string[] = ["--max-semi-space-size=1"];

/** Choose an alias that can follow an upgrade without binding persistent launchers to a shell's PATH. */
function durableNode(running: string, installedAliases: boolean): string {
  let node = running;
  // A macOS service on Homebrew's Node runs under its fixed path, where the aliases below are found by the file behind it.
  if (installedAliases && process.platform === "darwin") try { node = realpathSync(running); } catch { /* A Node that is gone has no alias. */ }
  const matches = (path: string): boolean => {
    try { return resolveOnPath(path) !== undefined && realpathSync(path) === node; }
    catch { return false; }
  };
  const prefix = installedAliases && process.env.COTAL_LAUNCHER === "1" ? process.env.npm_config_prefix : undefined;
  if (prefix && isAbsolute(prefix)) {
    const pinned = join(prefix, "nodebin", "node");
    if (matches(pinned)) return pinned;
  }
  // Homebrew keeps the running Node in a versioned keg and its stable entry in the prefix's bin.
  const keg = dirname(dirname(node));
  const formula = dirname(keg);
  const cellar = dirname(formula);
  if (installedAliases && process.platform !== "win32" && basename(cellar) === "Cellar" && /^node(?:@\d+)?$/.test(basename(formula))) {
    const linked = join(dirname(cellar), "bin", "node");
    if (matches(linked)) return linked;
  }
  const invoked = resolveOnPath(process.argv0);
  // Only preserve a sibling alias, never a directory alias such as fnm's per-shell PATH entry.
  // A custom argv0 or another runtime on PATH is not authority to change the running runtime.
  return invoked && dirname(invoked) === dirname(node) && matches(invoked) ? invoked : node;
}

function persistentArgv(installedAliases: boolean): string[] {
  const [node, ...self] = selfArgv();
  return [durableNode(node!, installedAliases), ...self.slice(0, -1), logicalExecutionEntry() ?? self.at(-1)!];
}

/** The CLI invocation recorded by connector assets that run with an application's own PATH. */
export function connectorArgv(): string[] {
  return persistentArgv(true);
}

/** The programs a connector's setup records: this CLI, and on request the Node an open chat keeps running when that is another file. */
export function connectorPrograms(): Pick<ConnectorSetupInput, "cotal" | "chatNode"> {
  const cotal = connectorArgv();
  let found: { node: string | undefined } | undefined;
  return { cotal, chatNode: () => (found ??= { node: chatNode(cotal[0]!, cotal.at(-1)!) }).node };
}

/** {@link selfArgv} for a long-lived daemon: the same verified entry, under {@link DAEMON_NODE_FLAGS}.
 *  The flags come before any inherited loader flag, so a node flag the operator passed explicitly
 *  still wins. */
export function daemonArgv(): string[] {
  const [node, ...self] = persistentArgv(false);
  return [executionIdentity()?.daemonRuntimeNode ?? node!, ...DAEMON_NODE_FLAGS, ...self];
}

/** Another program than this installation that a part of a space starts from, kept in place until `release`. */
export interface SpaceProgramCopy {
  /** {@link daemonArgv} for it. */
  readonly argv: readonly string[];
  /** Where a file of this installation lies in it. */
  readonly file: (path: string) => string;
  release(): void;
}

/** Gives the parts that a space leaves running another program than this installation, where the installation can't be replaced while one runs from it. */
export interface SpaceProgram extends Extension {
  readonly kind: "space-program";
  /** Nothing where a part may run from this installation. Throws where it may not and there is no copy it could start from. `whole` is asked before
   *  a space starts: the refusal then stands for the whole space. */
  hold(whole: boolean): Promise<SpaceProgramCopy | undefined>;
}

/** What the next part of a space starts from, when that isn't this installation. The caller releases it once the part runs. */
export async function holdSpaceProgram(whole = false): Promise<SpaceProgramCopy | undefined> {
  if (!registry.provides("space-program", "private-copy")) return undefined;
  return (await registry.load<SpaceProgram>("space-program", "private-copy")).hold(whole);
}

/** Start one part of a space: `start` gets the start line to use in place of {@link daemonArgv}, if there is one. */
export async function withSpaceProgram<T>(start: (argv?: readonly string[]) => T): Promise<T> {
  const copy = await holdSpaceProgram();
  try { return start(copy?.argv); } finally { copy?.release(); }
}

/** True when launched via `npx` — the package is unpacked under `~/.npm/_npx/<hash>/…`. */
export function isNpx(): boolean {
  return /[/\\]_npx[/\\]/.test(process.argv[1] ?? "");
}

/** True when launched from pnpm's default or configured dlx cache. */
export function isPnpmDlx(): boolean {
  const entry = process.argv[1] ?? "";
  return inPnpmDlxCache(entry, process.env) || linkedFromPnpmDlx(entry, process.env);
}

/** pnpm 11 runs a dlx package from its global virtual store, so the entry's path names the store
 *  rather than the dlx cache. The cache's bin directory, which pnpm puts first on PATH, still links
 *  the package the entry belongs to. */
function linkedFromPnpmDlx(entry: string, env: NodeJS.ProcessEnv): boolean {
  const bin = (env.PATH ?? "").split(delimiter)[0];
  if (!entry || !bin || !env.npm_config_user_agent?.startsWith("pnpm/") || !bin.endsWith(`${sep}node_modules${sep}.bin`) || !inPnpmDlxCache(bin, env)) return false;
  try { return realpathSync(entry).startsWith(realpathSync(join(bin, "..", "cotal-ai")) + sep); }
  catch { return false; }
}

function inPnpmDlxCache(path: string, env: NodeJS.ProcessEnv): boolean {
  if (/[/\\]pnpm[/\\]dlx[/\\]/.test(path)) return true;
  const cache = env.npm_config_cache_dir;
  if (!cache || !path) return false;
  // Relative paths cannot be compared against the configured cache without a working folder.
  if ((!isAbsolute(cache) || !isAbsolute(path)) && workingFolderRemoved()) return false;
  // pnpm uses <cache>/dlx/<hash>/<id>/node_modules for both the entry and its PATH shim.
  const withinCache = relative(join(cache, "dlx"), path);
  const [hash, id, modules, child] = withinCache.split(sep);
  return !isAbsolute(withinCache) && Boolean(hash && hash !== ".." && id && modules === "node_modules" && child);
}

/** Is a *durable* `cotal` executable resolvable on PATH? A pure PATH scan (no exec):
 *  User-facing hints also only resolve files. The `--version` exec probe stays in
 *  {@link verifiedCotalExecutables} for the recovery path.
 *  Skips npx's transient shim: `npm exec` (npx) prepends the package's own
 *  `<cache>/_npx/<hash>/node_modules/.bin` to PATH, and since `cotal-ai` declares a `cotal` bin,
 *  that dir holds a throwaway `cotal`. Counting it would make a bare `npx cotal-ai setup` conclude
 *  `cotal` is already installed — skipping the global-install offer and printing `cotal …` hints
 *  the user can't run once npx exits. That shim is exactly what we're offering to make permanent. */
export function cotalOnPath(): boolean {
  return durableCotalsOnPath(process.env).length > 0;
}

export interface CotalExecutable {
  readonly path: string;
  readonly version: string;
}

/**
 * Concrete durable `cotal` executables this host can prove exist and identify. This is deliberately
 * NOT part of ordinary startup: it executes each candidate's side-effect-free `--version` surface,
 * with a short timeout, only when a recovery path needs an executable rather than another bare
 * `cotal` command that may resolve straight back to the failing binary.
 *
 * PATH entries are checked in order after transient npx bins are skipped, then the POSIX installer's
 * default `~/.local/bin/cotal` is checked even when a service supplied a reduced PATH. Candidates
 * are deduped by real path. A file counts only when it exits cleanly and its first line is exactly
 * `cotal-ai <numeric semver>`.
 */
export function verifiedCotalExecutables(env: NodeJS.ProcessEnv = process.env): CotalExecutable[] {
  const candidates = durableCotalsOnPath(env);
  if (process.platform !== "win32") candidates.push(join(env.HOME || homedir(), ".local", "bin", "cotal"));

  const seen = new Set<string>();
  const verified: CotalExecutable[] = [];
  for (const path of candidates) {
    let identity: string;
    try {
      accessSync(path, constants.X_OK);
      identity = realpathSync(path);
    } catch {
      continue;
    }
    if (seen.has(identity)) continue;
    seen.add(identity);

    try {
      const spec = cmdSpawnSpec(path, ["--version"], env);
      const result = spawnSync(spec.file, spec.args, {
        encoding: "utf8",
        env,
        timeout: 2000,
        windowsVerbatimArguments: spec.windowsVerbatimArguments, windowsHide: true,
      });
      if (result.status !== 0 || result.error) continue;
      const firstLine = `${result.stdout ?? ""}`.split(/\r?\n/, 1)[0];
      const match = /^cotal-ai ([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(firstLine);
      if (match) verified.push({ path, version: match[1] });
    } catch {
      // A recovery hint is optional. An unlaunchable candidate is not evidence and is omitted.
    }
  }
  return verified;
}

/** Every durable `cotal` executable on `env`'s PATH, in PATH order. Each entry is probed as an
 *  absolute path because `join(".", "cotal")` is the bare name `cotal`, which {@link resolveOnPath}
 *  would scan the whole PATH for, npx and pnpm dlx transient bins included. A relative entry is
 *  unusable when the working folder has been removed. */
function durableCotalsOnPath(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir && (isAbsolute(dir) || !workingFolderRemoved()))
    .filter((dir) => !/[/\\]_npx[/\\]/.test(dir) && !inPnpmDlxCache(dir, env))
    .flatMap((dir) => resolveOnPath(resolve(dir, "cotal"), env) ?? []);
}

/** The copy-paste command prefix for user-facing hints: prefer PATH, npx, or pnpm dlx, then the
 *  installed entry under this Node runtime. A dev clone uses pnpm unless the command must run
 *  from another folder. Re-execs use {@link selfArgv}. */
export function displayCmd({ fromAnyFolder = false } = {}): string {
  const [launcher] = durableCotalsOnPath(process.env);
  if (launcher) return process.platform === "win32" && launcher.toLowerCase().endsWith(".cmd") ? "cotal.cmd" : "cotal";
  if (isNpx()) return "npx cotal-ai";
  if (isPnpmDlx()) return "pnpm dlx cotal-ai";
  if (runsCliEntry() && (fromAnyFolder || seedWriterKind() === "released")) {
    const released = seedWriterKind() === "released";
    const argv = released ? [process.execPath, entryScript()] : selfArgv();
    if (process.platform === "win32") return windowsDisplayCommand(argv) ?? argv.map(shellWord).join(" ");
    const command = argv.map(shellWord).join(" ");
    if (released && process.env.COTAL_LAUNCHER === "1") {
      const prefix = process.env.npm_config_prefix;
      if (!prefix) throw new Error("the installer launcher did not provide its npm prefix");
      // Match install.sh's pinned runtime and install destination without copying the whole PATH.
      return `PATH=${shellWord(join(prefix, "nodebin"))}:"$PATH" npm_config_prefix=${shellWord(prefix)} COTAL_LAUNCHER=1 ${command}`;
    }
    return command;
  }
  return "pnpm cotal";
}

/** Format a Windows `[executable, ...args]` prefix so PowerShell and Command Prompt run it directly. */
function windowsDisplayCommand([file, ...args]: readonly string[]): string | undefined {
  // A fully quoted executable is a string in PowerShell, `[` or `]` in the executable token is a
  // PowerShell wildcard, and PowerShell 5.1 splits a bare `-name.ext` parameter token at `.`.
  const ascii = (value: string) => {
    const word = /^[\x20-\x7e]+$/.test(value) ? windowsShellWord(value) : undefined;
    return word === value && value.startsWith("-") && value.includes(".") ? `"${value}"` : word;
  };
  const commandToken = (exe: string) => {
    const split = /^([A-Za-z]:)([^\[\]]+)$/.exec(exe);
    return split && ascii(exe) !== undefined ? `${split[1]}"${split[2]}"` : undefined;
  };
  const exe = commandToken(file!);
  const words = args.map(ascii);
  if (exe !== undefined && words.every(word => word !== undefined)) {
    return [exe, ...words].join(" ");
  }

  const systemRoot = Object.entries(process.env).find(([key]) => key.toLowerCase() === "systemroot")?.[1];
  const psFile = systemRoot ? win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : undefined;
  const ps = psFile ? commandToken(psFile) : undefined;
  if (ps === undefined) return undefined;
  try {
    accessSync(psFile!);
  } catch {
    return undefined;
  }

  // Encode `$`, `"`, `%`, `!`, `^`, backticks, control characters, and non-ASCII code units as `[char]`
  // values so neither outer shell expands `-Command`, wrap each array element in `(...)` so `+` binds
  // before `,`, escape wildcards on `&`, and end with `#` so PowerShell reads appended CLI words from
  // the OS argv instead of re-parsing them as script.
  const literal = (value: string) => {
    const parts = value.split(/(["$`%!^\x00-\x1f\x7f-\uffff])/)
      .flatMap((part, i) => part ? [i % 2 === 0 ? `'${part.replaceAll("'", "''")}'` : `[char]${part.charCodeAt(0)}`] : []);
    if (parts.length === 0) return "''";
    return `${parts[0]!.startsWith("[char]") ? "''+" : ""}${parts.join("+")}`;
  };
  const prefix = args.length ? `@(${args.map(arg => `(${literal(arg)})`).join(",")}) + ` : "";
  const body = `Set-Variable ErrorActionPreference Stop; Set-Variable a (${prefix}@([Environment]::GetCommandLineArgs() | Select-Object -Skip 4)); & ([WildcardPattern]::Escape(${literal(file!)})) @a; exit (Get-Variable LASTEXITCODE -ValueOnly) #`;
  return `${ps} -NoProfile -Command "${body}"`;
}

/** Give the ticked commands in a workspace remedy the CLI's launcher, keeping each command whole. */
export function displayRemedy(remedy: string, cmd?: string): string {
  return remedy.replace(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, (span, _fence, command: string) =>
    command.startsWith("cotal ") ? codeSpan(`${cmd ??= displayCmd()}${command.slice("cotal".length)}`) : span);
}

/** Render commands the operator will run outside the invoking folder. */
export const crossFolderRemedy = (remedy: string): string => displayRemedy(remedy, displayCmd({ fromAnyFolder: true }));

/** Adapt the project-trust command for human output without changing the machine-readable error. */
export function displayProjectTrustFailure(message: string): string {
  return message.replace(/(?<=If you trust this folder, run `)cotal(?= trust )/g, () => displayCmd());
}

export function hasMovedStackRemedy(error: unknown): boolean {
  return isWorkspaceTargetError(error) && error.code === "not-started" && error.details.home === undefined && error.details.stackRemedy !== undefined;
}

/** The self-invocation as a shell-ready, double-quoted command prefix (for cmux pane commands).
 *  Tokens are absolute paths with no single quotes, so the surrounding `bash -lc '…'` single-quote
 *  wrapping stays intact through a login shell (e.g. nushell) before bash. */
export function selfCotal(): string {
  return selfArgv()
    .map((a) => `"${a}"`)
    .join(" ");
}

/**
 * The applications sentence for the background service, filled by the composition root from the
 * service's own cached status. Empty unless that read found names and a command that can refresh
 * this installation. A command never fills this itself.
 */
let serviceHiddenNote: { readonly command: string; readonly names: readonly string[] } | undefined;
let serviceWorkflowUpdateNote: string | undefined;

export function noteServiceWorkflowUpdate(reason: string | undefined): void { serviceWorkflowUpdateNote = reason; }
export function serviceWorkflowUpdate(): string | undefined { return serviceWorkflowUpdateNote; }

/** Record the applications the service's cached report says this shell can see and the service cannot,
 *  with the command that refreshes this installation. No command means the line stays as it is. */
export function noteServiceHiddenApplications(command: string | undefined, names: readonly string[]): void {
  serviceHiddenNote = command && names.length ? { command, names: Object.freeze([...new Set(names)].sort()) } : undefined;
}

/** The applications recorded by {@link noteServiceHiddenApplications}, or none. */
export function serviceHiddenApplicationNames(): readonly string[] {
  return serviceHiddenNote?.names ?? [];
}

/** The sentence suffix for one application the service cannot see, or empty when this command names none. */
export function serviceHiddenApplicationSuffix(name: string): string {
  if (!serviceHiddenNote || !serviceHiddenNote.names.includes(name)) return "";
  return ` · the background service cannot see ${name}; run \`${displayCmd()} ${serviceHiddenNote.command}\` in this terminal when no agent is running on this computer`;
}

/** The setup application cell, with the service sentence when this command may name it. */
export function applyServiceHiddenApplication(
  show: boolean,
  name: string,
  application: string | { readonly text: string },
): string | { readonly text: string } {
  const hidden = show ? serviceHiddenApplicationSuffix(name) : "";
  if (hidden === "") return application;
  if (typeof application === "string") return `${application}${hidden}`;
  return { ...application, text: `${application.text}${hidden}` };
}
