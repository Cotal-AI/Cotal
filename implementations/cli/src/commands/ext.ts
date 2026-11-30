import { spawn } from "node:child_process";
import { closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, relative, sep } from "node:path";
import type { FlagSpec, FlagValues, ParsedArgs } from "@cotal-ai/core";
import { CommandFailure, beginExtensionNpmMutation, cmdSpawnSpec, extensionLocalProcesses, extensionPackageDir, extensionProvides, extensionsDir, extensionsManifestPath, installedExtensionPackage, loadExtensionsManifest, loadMeshes, localProcessPath, parsePid, probeLiveness, jsonFlag, plainFlag, presentationOf, provenance, saveExtensionsManifest, writeResult, type InstalledExtension, type LocalProcess, type LocalProcessContext, type Presentation, type Report } from "@cotal-ai/workspace";
import { c } from "../ui.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { assertExtensionServiceInstancesStopped } from "../lib/service-instances.js";
import { cotalRoot } from "../lib/paths.js";
import { resolveSpace } from "../lib/status.js";
import { claimExtensionMutation, extensionUpdatePassOwnedBy } from "../lib/ext-mutation.js";
import { withInstallUmask } from "../lib/install-umask.js";
import { npmInvocation, npmLifecycleEnvironment } from "../lib/npm-invocation.js";
import { runSeed } from "../seed/reconcile.js";
import { assertStageVerifier, stageExtensions } from "../lib/extension-stage.js";
import { connectorConfigDir, extensionReinstallAdvice, isExtensionPathSpec as isPathSpec, resolveExtensionEntry } from "@cotal-ai/workspace";
import { codeSpan, CorruptExtensionPackageError, CorruptExtensionsManifestError, inspectLock, extensionNpmMutationPath, oneLine, windowsShellWord, type OutputWarning } from "@cotal-ai/workspace";
import { displayCmd, selfArgv } from "../lib/self-exec.js";
import { spawnSync } from "node:child_process";
import { isAuthenticSeedChild, markSeedChildLive, clearChildMarker } from "../seed/lock.js";
import { cliVersion, seedStoreDir } from "../seed/paths.js";
import { generateExtensionManifest } from "../lib/extension-manifest-command.js";
import { declaredExtensionEntry, readExtensionDeclaration } from "../lib/extension-install-declaration.js";
import { BUILT_IN_PACKAGES, bindExtensionPeers, checkPluginCore, commandFailureReport, isCommandFailure, renderReport, type InstalledExtensionPackage } from "@cotal-ai/workspace";
import { builtInExtension, builtInWebAdd } from "../lib/built-in-extension.js";
import { assertLegacyExtensionCorePeer } from "../lib/extension-core-peer.js";
import { assertLegacyExtensionDependencies, legacyExtensionEntry } from "../lib/extension-install-legacy.js";
import { localDiagnostic } from "../telemetry.js";

export const extFlags = [
  jsonFlag,
  plainFlag,
  { name: "repair", type: "boolean", description: "seed: recover a lost ever-seeded authority from its durable backup" },
  { name: "reset", type: "boolean", description: "seed: discard the authority and re-seed all built-in connectors (resurrects removed ones)" },
  { name: "force", type: "boolean", description: "seed: re-seed the built-in connectors even when the stamp is current or a downgrade" },
] as const satisfies readonly FlagSpec[];

const usage = (message: string): CommandFailure => new CommandFailure("refused", "USAGE_INVALID", message);
const REGISTRY_SPEC = /^(@[^/@]+\/[^/@]+|[^/@]+)(@.*)?$/;
const EXT_USAGE = "usage: cotal ext [list] [--json|--plain] | ext add <npm-package> | ext remove <name> | ext root | ext seed [--repair|--reset|--force] | ext manifest [<dir>]";

/** Parent binding for update's internal isolated re-add. Ordinary `ext add` never reads it. */
export const EXT_UPDATE_PARENT_ENV = "COTAL_EXT_UPDATE_PARENT";

export { isPathSpec };

/** A first-party package named without a version installs this cotal's own version, as setup and
 *  `update` install it: the official packages release in lockstep with their bundled core, so the
 *  registry's newest may be a release this binary does not match. A version or tag given is kept. */
function atThisVersion(spec: string): string {
  return /^@cotal-ai\/[^/@]+$/.test(spec) ? `${spec}@${cliVersion()}` : spec;
}

export function validateExtArguments(args: ParsedArgs): void {
  const [sub, operand] = args.positionals;
  const v = args.values as FlagValues<typeof extFlags>;
  presentationOf(v);
  if (sub !== "seed" && (v.repair || v.reset || v.force)) {
    const flag = v.repair ? "--repair" : v.reset ? "--reset" : "--force";
    throw usage(`${flag} belongs to \`cotal ext seed\``);
  }
  if (sub === "seed" && [v.repair, v.reset, v.force].filter(Boolean).length > 1) {
    throw usage("cotal ext seed takes only one of --repair, --reset, or --force");
  }
  // `ext root` stays a raw path for `$(cotal ext root)`.
  if (sub !== undefined && (sub !== "list" || args.positionals.length !== 1) && (v.json || v.plain) &&
      !(sub === "add" && args.positionals.length === 2 && v.json && builtInWebAdd(operand))) {
    throw usage(sub === "root" ? "ext root prints its path raw and has no --json or --plain" : `ext ${sub}: --json and --plain are taken by the listing only`);
  }
  if ((sub === "add" || sub === "remove") && (args.positionals.length !== 2 || !operand)) throw usage(EXT_USAGE);
  if (sub === "add" && operand && !isPathSpec(operand) && !REGISTRY_SPEC.test(operand))
    throw usage("unsupported extension spec - use a local path or a registry name[@version]; prefix a relative folder with ./");
  // A scope can start with a dot. The package after the slash cannot.
  if (sub === "remove" && operand && !/^(?:[a-z0-9-]|@[a-z0-9._-][a-z0-9._~-]*\/[a-z0-9_-])[a-z0-9._~-]*$/i.test(operand)) {
    throw usage(`invalid extension package name "${oneLine(operand)}". Give the package name as shown by \`cotal ext list\``);
  }
  if (sub === "seed" && args.positionals.length !== 1) throw usage("cotal ext seed takes no operands");
  if (sub === "manifest" && args.positionals.length > 2) throw usage("cotal ext manifest takes at most one directory");
}

/** Install and list metadata in the Cotal prefix. Only dispatch loads a plugin factory. */
export async function ext(args: ParsedArgs): Promise<void> {
  validateExtArguments(args);
  const [sub, ...rest] = args.positionals;
  const v = args.values as FlagValues<typeof extFlags>;
  // Bare `cotal ext` lists the inventory: it is the most natural probe for "what's installed / where",
  // and these extensions never appear in `npm list -g` (they live in a cotal-owned prefix, not npm's
  // global tree), so erroring here left the honest answer undiscoverable.
  if (sub === undefined || (sub === "list" && !rest.length)) return list(presentationOf(v));
  const web = sub === "add" ? builtInWebAdd(rest[0]) : undefined;
  if (web) {
    const message = `${web} is built into this CLI.`;
    if (!v.json) { console.log(message); return; }
    return writeResult("json", {
      command: "ext add", target: null, result: { kind: "built-in-extension", pkg: web, message }, noOp: true,
    }, (result) => ({ sections: [{ blocks: [{ kind: "lines", lines: [result.message] }] }] }));
  }
  const builtin = sub === "add" || sub === "remove" ? builtInExtension(rest[0]) : undefined;
  if (builtin) {
    console.log(`${builtin} is built into this CLI.`);
    return;
  }
  if (sub === "add") return addExtension(atThisVersion(rest[0]!)).catch(exitOnInterruptedAdd);
  if (sub === "__update-add" && rest[0] && rest[1]) {
    if (Number(process.env[EXT_UPDATE_PARENT_ENV]) !== process.ppid)
      throw new Error("internal update extension replay must be launched by its recorded parent");
    if (!extensionUpdatePassOwnedBy(process.ppid))
      throw new Error("internal update extension replay requires its parent to own the extension update pass");
    return addExtension(rest[1], rest[0], true).catch(exitOnInterruptedAdd);
  }
  if (sub === "__stage-verify" && rest.length === 6) {
    const [pkg, spec, ownerConfig, nonce, parent, source] = rest as [string, string, string, string, string, string];
    assertStageVerifier(Number(parent), ownerConfig, nonce);
    const lines = await verifyCandidate(pkg, spec, extensionsDir(), loadExtensionsManifest().extensions, source === "seeded");
    for (const line of lines) console.log(line);
    return;
  }
  if (sub === "remove") return remove(rest[0]!);
  if (sub === "manifest") return generateExtensionManifest(rest[0]);
  // `cotal ext root` prints just the prefix path — a one-line scripting primitive (cf. `npm root -g`,
  // `brew --prefix`) so tooling can locate the store without parsing the human inventory.
  if (sub === "root" && !rest.length) {
    console.log(extensionsDir());
    return;
  }
  if (sub === "seed") {
    const { repair, reset, force } = args.values as { repair?: boolean; reset?: boolean; force?: boolean };
    try { return await runSeed({ repair, reset, force }, false, process.connected === true && process.env.COTAL_SKIP_CONNECTOR_SEED === "1"); }
    catch (error) {
      if (!isCommandFailure(error) || error.code !== "PERMISSION_DENIED") throw error;
      // Seed's text maintenance surface keeps exit 1 while showing the permission remedy.
      const report = renderReport(commandFailureReport(error), "rich", process.stderr);
      process.stderr.write(`${report.replace(/^Next$/m, "  Next")}\n`);
      process.exitCode = 1;
      return;
    }
  }
  throw usage(EXT_USAGE);
}

interface ExtensionNpmResult { status: number | null; output: string; scrub?: (text: string) => string }

export async function runExtensionNpm(args: string[], prefix: string, seeding = false): Promise<{ status: number | null; output: string }> {
  const { status, output, scrub } = await npm(args, prefix, seeding);
  return { status, output: scrub?.(output) ?? output };
}

async function npm(args: string[], prefix: string, seeding = false): Promise<ExtensionNpmResult> {
  // On Windows `npm` is `npm.cmd`; Node refuses to spawn a `.cmd` without a shell (CVE-2024-27980),
  // and a naive shell re-parses cmd metachars, so run it through cmd.exe with a byte-for-byte command
  // line (shared with the manager's PtyRuntime launch).
  // Ignore npm peer installation. Only legacy extensions get shared host peer links after mutation.
  // The prefix verifier requires a current package-lock.json and every host-compatible dependency,
  // including native optional packages. CLI flags win over ambient package-lock=false or omit=optional,
  // also when npm removes a sibling.
  // Select the extension prefix explicitly so Corepack never treats its ancestors as a project.
  const env = { ...process.env };
  delete env[EXT_UPDATE_PARENT_ENV];
  const npm = npmInvocation(env, [...args, "--prefix", prefix, "--include=optional", "--package-lock=true", "--legacy-peer-deps"]);
  try {
    if (npm.missingOnPath && args[0] === "install" && !seeding)
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "npm is not on PATH; the extension install did not start", {
        remedy: "make npm available on PATH, check that `npm --version` works, then retry the original extension install",
      });
    // Rebuild runs the legacy hooks separately. Direct Node launches need the same
    // temporary `node` on PATH that a script-enabled install would have received.
    const rebuildViaNode = process.platform !== "win32" && args[0] === "rebuild" && npm.args[0] !== "rebuild";
    return await spawnExtensionNpm(rebuildViaNode ? { ...npm, lifecycleNode: true } : npm, prefix, seeding);
  } finally { npm.config?.dispose(); }
}

async function spawnExtensionNpm(npm: ReturnType<typeof npmInvocation>, prefix: string, seeding: boolean): Promise<ExtensionNpmResult> {
  const { file, args: spawnArgs, windowsVerbatimArguments } = cmdSpawnSpec(npm.file, npm.args, npm.env);
  const seedGroup = seeding && process.platform === "linux";
  const mutation = beginExtensionNpmMutation(undefined, seedGroup);
  let published = false;
  let preservePending = false;
  let stopForwarding = () => {};
  let lifecycle: ReturnType<typeof npmLifecycleEnvironment>;
  try {
    lifecycle = npmLifecycleEnvironment(npm, prefix);
    const child = withInstallUmask(() => spawn(file, spawnArgs, { cwd: npm.cwd, env: lifecycle?.env ?? npm.env, windowsVerbatimArguments, detached: seedGroup, windowsHide: true }));
    if (seedGroup && child.pid !== undefined) {
      const pid = child.pid;
      const forward = (signal: NodeJS.Signals) => {
        try { process.kill(-pid, signal); } catch { /* npm's process group may have already exited */ }
      };
      const onInt = () => forward("SIGINT"), onTerm = () => forward("SIGTERM");
      process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);
      stopForwarding = () => { process.off("SIGINT", onInt); process.off("SIGTERM", onTerm); };
    }
    let spawnError = "";
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (e) => { spawnError = `spawn error: ${e.message}\n`; });
    if (child.pid !== undefined) {
      try {
        mutation.markLive(child.pid);
        published = true;
      } catch (e) {
        spawnError = `could not journal npm child ${child.pid}: ${(e as Error).message}\n`;
        preservePending = true;
      }
    }
    let drain: ReturnType<typeof setTimeout> | undefined;
    if (seedGroup) child.once("exit", () => {
      // A descendant can keep npm's output pipes open after npm itself has exited. The
      // custody check below protects the prefix, so do not wait indefinitely on those pipes.
      drain = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, 1000);
      drain.unref();
    });
    const closed = await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolveClose) =>
      child.once("close", (status, signal) => { clearTimeout(drain); resolveClose({ status, signal }); }),
    );
    if (published) mutation.complete(
      closed.status,
      closed.signal,
      closed.signal !== null
        ? `npm intermediary terminated by ${closed.signal}`
        : `Windows npm intermediary exited ${closed.status}; descendant completion is unproved`,
    );
    const output = `${spawnError}${stdout}${stderr}`.trim();
    return { status: spawnError ? null : closed.status, output: output || (closed.signal ? `npm terminated by ${closed.signal}` : ""), scrub: npm.config?.scrub };
  } catch (e) {
    const message = (e as Error).message;
    return { status: null, output: `spawn error: ${message}`, scrub: npm.config?.scrub };
  } finally {
    stopForwarding();
    try {
      if (!published && !preservePending) mutation.clear();
    } finally { lifecycle?.dispose(); }
  }
}

async function rebuildLegacyCandidate(pkg: string, metadata: InstalledExtensionPackage, prefix: string, extra: string[], seeding = false, ownerConfig: string | null = process.env.XDG_CONFIG_HOME ?? null): Promise<void> {
  if (metadata.cotal !== undefined) return;
  if (Object.hasOwn(BUILT_IN_PACKAGES, pkg)) fail(pkg, "is built into this CLI.");
  assertLegacyExtensionDependencies(pkg, metadata);
  const physicalPrefix = realpathSync(prefix);
  const candidate = join(physicalPrefix, "node_modules", pkg);
  if (!lstatSync(candidate).isDirectory() || realpathSync(candidate) !== candidate)
    fail(pkg, "must be installed as a copy before running its npm lifecycle");
  relinkExtensionPeers([], pkg, metadata);
  // npm's absolute directory selector matches one installed node. Name/range selectors can
  // also match nested copies. Leave npm's configured ignore-scripts policy in effect.
  const verificationConfig = process.env.XDG_CONFIG_HOME;
  const setConfig = (config: string | undefined): void => {
    if (config === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = config;
  };
  setConfig(ownerConfig ?? undefined);
  const result = await npm(["rebuild", candidate, "--no-audit", "--no-fund", ...extra], physicalPrefix, seeding)
    .finally(() => setConfig(verificationConfig));
  if (result.status !== 0) fail(pkg, `npm rebuild failed: ${npmInstallFailure(result.output, result.scrub)}`);
  const rebuilt = readStagedPackage(pkg);
  if (!rebuilt || rebuilt.version !== metadata.version || rebuilt.cotal !== undefined)
    fail(pkg, "npm rebuild changed its installed package version or extension contract");
}

/** Keep malformed staged metadata and its raw npm path out of telemetry. */
function readStagedPackage(pkg: string): InstalledExtensionPackage | undefined {
  try { return installedExtensionPackage(pkg); }
  catch (error) {
    if (!(error instanceof CorruptExtensionPackageError)) throw error;
    throw localDiagnostic(new CommandFailure("refused", "SCHEMA_INVALID",
      `npm installed an invalid package.json for ${oneLine(pkg)}. No change to installed extensions was applied.`, {
        target: { package: pkg }, cause: error,
        remedy: "check the source package's package.json and install scripts, then retry with a corrected package or an intact release",
      }));
  }
}

/** Report retained manifest entries whose packages npm did not install. */
function warnAbsentExtensions(recorded: readonly InstalledExtension[], checkedPrefix: string, livePrefix: string, note: (line: string) => void): void {
  for (const entry of recorded) {
    const owner = entry.pkg;
    if (Object.hasOwn(BUILT_IN_PACKAGES, owner) || lstatSync(join(checkedPrefix, "node_modules", owner), { throwIfNoEntry: false })) continue;
    const reinstall = entry.source === "seeded" ? "cotal ext seed --repair" : "cotal ext add <original-spec>";
    const suffix = entry.installId ? "" : ", so its shared peers were not linked";
    note(c.yellow(`! ${owner} is in the extensions manifest but not installed at ${join(livePrefix, "node_modules", owner)}${suffix}`) +
      c.dim(` - \`${reinstall}\` reinstalls it, or \`cotal ext remove ${shellWord(owner)}\` drops the entry`));
  }
}

function relinkExtensionPeers(recorded: readonly InstalledExtension[], operationPkg: string, metadata?: InstalledExtensionPackage): void {
  const owners = recorded.filter(({ pkg, installId }) => !installId && !Object.hasOwn(BUILT_IN_PACKAGES, pkg) &&
    lstatSync(extensionPackageDir(pkg), { throwIfNoEntry: false }) !== undefined).map(({ pkg }) => pkg);
  if (metadata) owners.push(operationPkg);
  for (const link of bindExtensionPeers(owners, operationPkg, { force: true, operationMetadata: metadata }))
    provenance.wrote(`${link.peer} link (${link.owner} → this CLI's copy)`, link.destination);
}

/** `cotal ext add <spec>`: install one extension into the operator prefix and record what it provides.
 *  `announce` takes the closing `✓ added` line; `cotal setup` sends it to stderr when stdout carries
 *  a result. A signal during the add rolls it back and throws {@link ExtensionAddInterrupted}. */
export async function addExtension(spec: string, expectedPkg?: string, borrowMutation = false, announce: (line: string) => void = console.log): Promise<void> {
  const dir = extensionsDir();
  // A file:/path spec is resolved to an absolute path so the prefix install works from any cwd.
  const isPath = isPathSpec(spec);
  const resolved = isPath ? resolve(spec) : spec;
  // The installed NAME is known BEFORE npm runs — never recovered afterwards by diffing the prefix
  // dependencies (a heuristic that binds to the wrong key if the prefix ever drifted, and that made
  // re-adding an installed extension impossible).
  const pkg = packageNameFromSpec(resolved, isPath);
  if (expectedPkg !== undefined && pkg !== expectedPkg)
    throw new Error(`recorded extension ${expectedPkg} now resolves to ${pkg} from spec "${spec}" - refusing to install a different package`);
  // A seed child runs UNDER the reconcile's mutation lock (its parent already holds it for the whole
  // run); claiming again would deadlock against the parent's live PID. It skips the claim, records a
  // liveness marker (so a post-crash repair won't race it), and stamps its entry `source:"seeded"`.
  // Authenticated: only an `ext add` whose marker matches the LIVE reconcile lock AND whose spec is a
  // staged official-connector path qualifies — a forged `COTAL_EXT_SEEDING` can't skip the lock.
  const seeding = isAuthenticSeedChild() && isPath && resolved.startsWith(seedStoreDir() + sep);
  const releaseMutation = seeding
    ? () => {}
    : claimExtensionMutation(borrowMutation ? { borrowUpdateParent: process.ppid } : {});
  // Upgrade the parent's pending marker to a live one carrying this child's PID, as the first act — so
  // a repair after a parent SIGKILL sees the exact orphan identity and refuses to race it.
  if (seeding) markSeedChildLive(process.env.COTAL_EXT_SEEDING as string, Number(process.env.COTAL_EXT_SEEDING_PARENT));
  try {
    if (seeding || expectedPkg !== undefined) {
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      if (!existsSync(join(dir, "package.json"))) {
        // `wx`: a dangling link at the name passes the check above, and must not be followed.
        writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "cotal-extensions", private: true }, null, 2)}\n`, { flag: "wx", mode: 0o644 });
        provenance.wrote("extensions prefix", join(dir, "package.json"));
      }
    }
    if (seeding) await addTransaction(pkg, resolved, expectedPkg, true, announce);
    else {
      // Official registry releases can be pinned out of lockstep and reconciled by update.
      const selector = resolved.slice(pkg.length + 1);
      const officialRelease = !isPath && pkg.startsWith("@cotal-ai/") && /^[a-z0-9._~^*<>=|+ -]*$/i.test(selector)
        && !/\.(?:tgz|tar(?:\.gz)?)$/i.test(selector);
      await installExtensionSet([{ pkg, spec: resolved }], announce, { checkCoreVersion: expectedPkg === undefined && !officialRelease, ...(isPath ? { localOperand: spec } : {}) });
    }
  } finally {
    if (seeding) clearChildMarker();
    releaseMutation();
  }
}

export interface ExtensionInstallRequest {
  readonly pkg: string;
  readonly spec: string;
  readonly version?: string;
  readonly source?: "seeded";
}

// Out-of-prefix extraneous entries describe another tree, not dependencies of this prefix.
function dropForeignLockEntries(lock: { packages?: Record<string, { extraneous?: boolean }> }): void {
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (entry.extraneous === true && (key.startsWith("../") || isAbsolute(key))) delete lock.packages![key];
  }
}

/** Install a verified set off-line from readers, then promote its complete prefix once. Caller owns writer. */
export async function installExtensionSet(
  requests: readonly ExtensionInstallRequest[],
  announce: (line: string) => void = console.error,
  opts?: { isolate?: boolean; localOperand?: string; offline?: true; checkCoreVersion?: boolean },
): Promise<void> {
  if (!requests.length) return;
  const ownerConfig = connectorConfigDir();
  const owner = inspectLock(join(ownerConfig, ".extensions.lock"));
  if (owner.state !== "active" || owner.owner.pid !== process.pid) throw new Error("extension set requires its caller's prefix writer lock");
  const manifestBefore = loadExtensionsManifest();
  const stage = stageExtensions();
  const closing: string[] = [];
  const originalConfig = process.env.XDG_CONFIG_HOME;
  let interrupted = false;
  const interrupt = (): void => { interrupted = true; };
  process.on("SIGINT", interrupt); process.on("SIGTERM", interrupt);
  try {
    // npm reads installed package paths physically. Use that spelling for its prefix and local file specs.
    const npmPrefix = realpathSync(stage.prefix);
    const livePrefix = join(realpathSync(ownerConfig), "extensions");
    // npm's hidden lock describes the copied node_modules at its original path.
    rmSync(join(npmPrefix, "node_modules", ".package-lock.json"), { force: true });
    // Keep missing local extensions in the inventory for explicit repair/removal, but do not ask npm
    // to reinstall them while reconciling other packages. Their original download directory may be gone.
    const absent = manifestBefore.extensions.filter(entry =>
      !requests.some(request => request.pkg === entry.pkg) &&
      lstatSync(join(stage.prefix, "node_modules", entry.pkg), { throwIfNoEntry: false }) === undefined);
    // Make all local dependency specs independent of the stage directory's later promotion.
    for (const name of ["package.json", "package-lock.json"]) {
      const path = join(stage.prefix, name);
      if (!existsSync(path)) continue;
      const value = JSON.parse(readFileSync(path, "utf8"), (_key, item: unknown) =>
        typeof item === "string" && item.startsWith("file:") ? `file:${resolve(livePrefix, item.slice(5))}` : item) as {
          dependencies?: Record<string, string>;
          packages?: Record<string, { dependencies?: Record<string, string>; extraneous?: boolean }>;
        };
      if (name === "package-lock.json") dropForeignLockEntries(value);
      const dependencies = name === "package.json" ? value.dependencies : value.packages?.[""]?.dependencies;
      for (const entry of absent) {
        if (!dependencies?.[entry.pkg]?.startsWith("file:")) continue;
        delete dependencies[entry.pkg];
        for (const key of Object.keys(value.packages ?? {})) {
          if (key === `node_modules/${entry.pkg}` || key.startsWith(`node_modules/${entry.pkg}/node_modules/`)) delete value.packages![key];
        }
      }
      writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
    }
    for (const request of requests) {
      if (packageNameFromSpec(request.spec, isPathSpec(request.spec)) !== request.pkg) throw new Error("extension set spec does not match its package");
      rmSync(join(stage.prefix, "node_modules", request.pkg), { recursive: true, force: true });
    }
    const mutationPath = extensionNpmMutationPath();
    const specs = requests.map(({ spec }) => isPathSpec(spec) ? realpathSync(spec) : spec);
    // npm's own update notifier can query the registry even in offline mode.
    const cacheOnly = opts?.offline ? ["--offline", "--update-notifier=false"] : [];
    const result = await npm(["install", "--save", "--no-audit", "--no-fund", "--install-links", "--ignore-scripts", ...cacheOnly, ...specs], npmPrefix)
      .finally(() => { if (existsSync(mutationPath)) stage.retain(); });
    if (interrupted) throw new ExtensionAddInterrupted(requests[0]!.pkg);
    if (result.status !== 0) {
      const localFailure = opts?.localOperand === undefined ? undefined : localTarballFailure(result.output, npmPrefix, requests[0]!, opts.localOperand);
      if (localFailure !== undefined) throw new Error(result.scrub?.(localFailure) ?? localFailure);
      throw new Error(`extension set npm install failed: ${npmInstallFailure(result.output, result.scrub)}`);
    }
    process.env.XDG_CONFIG_HOME = stage.config;
    for (const request of requests) {
      const meta = readStagedPackage(request.pkg);
      if (!meta) throw localDiagnostic(new CommandFailure("failed", "OPERATION_FAILED",
        `npm completed without installing ${oneLine(request.pkg)} in the managed extensions folder. No change to installed extensions was applied.`, {
          target: { package: request.pkg },
          remedy: "check npm's `package-lock-only` and `dry-run` settings. Configure npm to install package files rather than only write a lockfile or report a dry run, then retry the original command",
        }));
      if (request.version !== undefined && meta.version !== request.version) throw new Error(`extension set installed an unexpected version of ${request.pkg}`);
      const dir = extensionPackageDir(request.pkg);
      if (opts?.checkCoreVersion) {
        if (meta.cotal === undefined) assertLegacyExtensionCorePeer(request.pkg, meta);
        else checkPluginCore(request.pkg, meta, readExtensionDeclaration(request.pkg, meta.cotal), resolveExtensionEntry(dir, meta, "factory"));
      }
      await rebuildLegacyCandidate(request.pkg, meta, npmPrefix, cacheOnly, false, originalConfig ?? null).finally(() => {
        if (existsSync(mutationPath)) stage.retain();
      });
      if (interrupted) throw new ExtensionAddInterrupted(request.pkg);
      const installed = installedExtensionPackage(request.pkg) ?? meta;
      const entry = resolveExtensionEntry(dir, installed, installed.cotal === undefined ? "public" : "factory");
      if (!existsSync(entry)) {
        const path = codeSpan(`./${oneLine(relative(dir, entry).split(sep).join("/"))}`);
        const message = `the installed npm package ${oneLine(request.pkg)} is missing its entry ${path}.`;
        const operand = opts?.localOperand;
        if (operand === undefined) throw new Error(message);
        const word = oneLine(operand) !== operand ? undefined : process.platform === "win32" ? windowsShellWord(operand) : shellWord(operand);
        const pack = codeSpan(`npm pack --dry-run ${word ?? "<local-path>"}`);
        const retry = codeSpan(`${displayCmd()} ext add ${word ?? "<local-path>"}`);
        throw new Error(`${message} Check the package with ${pack}, then include the entry in \`files\` or generate it before rerunning ${retry}.`);
      }
    }
    const invocation = requests.length > 1 || opts?.isolate ? selfArgv() : undefined;
    for (const request of requests) {
      if (!invocation) {
        closing.push(...await verifyCandidate(request.pkg, request.spec, stage.prefix, loadExtensionsManifest().extensions, request.source === "seeded"));
        continue;
      }
      const [file, ...argv] = invocation;
      const child = spawnSync(file!, [...argv, "ext", "__stage-verify", request.pkg, request.spec, ownerConfig, owner.owner.nonce, String(process.pid), request.source ?? "operator"], {
        encoding: "utf8", env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, windowsHide: true,
      });
      if (child.stderr) process.stderr.write(child.stderr);
      if (child.status !== 0) throw new Error(`extension set verification failed for ${request.pkg}: ${child.stderr || child.error?.message || child.status}`);
      if (child.stdout) closing.push(child.stdout.trimEnd());
    }
    warnAbsentExtensions(loadExtensionsManifest().extensions, stage.prefix, livePrefix, console.error);
    relinkExtensionPeers(loadExtensionsManifest().extensions, requests[0]!.pkg);
    for (const name of ["package.json", "package-lock.json"]) {
      const path = join(stage.prefix, name);
      if (!existsSync(path)) continue;
      const value = JSON.parse(readFileSync(path, "utf8"), (_key, item: unknown) => {
        if (typeof item !== "string" || !item.startsWith("file:")) return item;
        const destination = resolve(npmPrefix, item.slice(5));
        return `file:${relative(livePrefix, destination).split(sep).join("/")}`;
      });
      if (name === "package-lock.json") dropForeignLockEntries(value);
      writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
    }
    const verified = loadExtensionsManifest();
    const ordered = [...manifestBefore.extensions.map(entry => verified.extensions.find(candidate => candidate.pkg === entry.pkg)!).filter(Boolean),
      ...verified.extensions.filter(entry => !manifestBefore.extensions.some(prior => prior.pkg === entry.pkg))];
    saveExtensionsManifest({ extensions: ordered });
    if (originalConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfig;
    if (interrupted) throw new ExtensionAddInterrupted(requests[0]!.pkg);
    stage.promote();
    for (const line of closing) announce(line);
  } finally {
    process.off("SIGINT", interrupt); process.off("SIGTERM", interrupt);
    if (originalConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfig;
    stage.discard();
  }
}

/** An `ext add` stopped by SIGINT or SIGTERM. `addExtension` throws it once the prefix and manifest
 *  are back as they were and its lock is released. */
export class ExtensionAddInterrupted extends Error {
  override readonly name = "ExtensionAddInterrupted";
  constructor(readonly pkg: string) {
    super(`adding ${pkg} was interrupted, so the extensions are as they were before it`);
  }
}

/** Ends a command whose add was interrupted with exit 130, and rethrows any other error. */
export function exitOnInterruptedAdd(e: unknown): void {
  if (!(e instanceof ExtensionAddInterrupted)) throw e;
  console.error(c.yellow(`! ${e.message}`));
  process.exitCode = 130;
}

/** Node's native `cpSync` (seen on 22.23 and 24.22) will not copy a symlink onto a symlink the
 *  destination already has, whatever `force` says: it throws EEXIST naming the parent directory. A
 *  staged add often carries a `.bin` link the prefix already holds, so remove each destination link
 *  the promotion is about to replace. */
function unlinkReplacedLinks(src: string, dest: string): void {
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const target = join(dest, entry.name);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (entry.isSymbolicLink() && existing?.isSymbolicLink()) unlinkSync(target);
    else if (entry.isDirectory() && existing?.isDirectory()) unlinkReplacedLinks(join(src, entry.name), target);
  }
}

/** One add as a transaction over the prefix and its manifest: a failed or interrupted add leaves both
 *  as they were, and the add is announced only once it has committed. */
async function addTransaction(pkg: string, resolved: string, expectedPkg: string | undefined, seeding: boolean, announce: (line: string) => void): Promise<void> {
  const liveDir = extensionsDir();
  // Validate/read workstation state before npm can mutate the prefix; this snapshot also drives the
  // final replacement entry so the manifest and installed tree commit as one logical transaction.
  const manifest = loadExtensionsManifest();
  // npm installs in-place and may replace the package plus shared dependency/lock state before we
  // can validate it. A failed update must restore the previously working prefix byte-for-byte.
  const updating = manifest.extensions.some((entry) => entry.pkg === pkg) || existsSync(extensionPackageDir(pkg));
  const staging = !seeding && expectedPkg === undefined && !updating && !existsSync(extensionPackageDir(pkg));
  const rollbackRoot = updating ? mkdtempSync(join(dirname(liveDir), ".extensions.rollback-")) : undefined;
  const stageRoot = staging ? mkdtempSync(join(dirname(liveDir), ".extensions.stage-")) : undefined;
  const rollbackDir = rollbackRoot ? join(rollbackRoot, "extensions") : undefined;
  const stageDir = stageRoot ? join(stageRoot, "cotal", "extensions") : undefined;
  if (stageDir) {
    mkdirSync(stageDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(stageDir, "package.json"), `${JSON.stringify({ name: "cotal-extensions", private: true }, null, 2)}\n`);
  }
  if (rollbackDir) {
    // Snapshot beside the prefix (same filesystem), preserving npm's relative symlinks verbatim.
    // npm mutates the live tree; rollback removes it and atomically renames this snapshot back.
    cpSync(liveDir, rollbackDir, { recursive: true, verbatimSymlinks: true });
    // npm otherwise treats a same-spec/same-version re-add as already current, even when the
    // installed files are stale or damaged. Remove only the disposable copy's package so install
    // must materialize it again; the untouched snapshot remains the rollback source.
    rmSync(extensionPackageDir(pkg), { recursive: true, force: true });
  }

  const configHome = process.env.XDG_CONFIG_HOME;
  let interrupted = false;
  const interrupt = (): void => {
    interrupted = true;
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let added: string[];
  try {
    // The existing writer lock remains held while workspace helpers resolve into the stage.
    if (stageRoot) process.env.XDG_CONFIG_HOME = stageRoot;
    try {
      added = await installCandidate(pkg, resolved, stageDir ?? liveDir, manifest.extensions, seeding, liveDir, announce);
    } finally {
      if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = configHome;
    }
    if (interrupted) throw new ExtensionAddInterrupted(pkg);
    if (stageDir) {
      // npm records local specs relative to its prefix. Preserve their meaning after promotion.
      type NpmMetadata = { dependencies?: Record<string, string>; packages?: Record<string, { dependencies?: Record<string, string> }> };
      const metadata = (file: string, base = stageDir): NpmMetadata => JSON.parse(readFileSync(file, "utf8"), (_key, value: unknown) =>
        typeof value === "string" && value.startsWith("file:") ? "file:" + resolve(base, value.slice(5)) : value);
      const livePackage = metadata(join(liveDir, "package.json"), liveDir);
      const stagedPackage = metadata(join(stageDir, "package.json"));
      const dependencies = { ...livePackage.dependencies, ...stagedPackage.dependencies };
      const lockPath = join(liveDir, "package-lock.json");
      const liveLock = existsSync(lockPath) ? metadata(lockPath, liveDir) : {};
      const stagedLock = metadata(join(stageDir, "package-lock.json"));
      unlinkReplacedLinks(join(stageDir, "node_modules"), join(liveDir, "node_modules"));
      cpSync(join(stageDir, "node_modules"), join(liveDir, "node_modules"), { recursive: true, verbatimSymlinks: true });
      writeFileSync(join(liveDir, "package.json"), JSON.stringify({ ...livePackage, dependencies }, null, 2) + "\n");
      writeFileSync(lockPath, JSON.stringify({ ...liveLock, ...stagedLock,
        packages: { ...liveLock.packages, ...stagedLock.packages, "": { ...stagedLock.packages?.[""], dependencies } },
      }, null, 2) + "\n");
      copyFileSync(join(stageDir, "extensions.json"), extensionsManifestPath());
      rmSync(stageRoot!, { recursive: true, force: true });
    }
  } catch (e) {
    // Nothing has committed: put the prefix back the way the add found it.
    // A retained npm marker means the prefix may still have a writer. Do not roll it back underneath it.
    if (existsSync(extensionNpmMutationPath())) throw e;
    if (rollbackDir) {
      rmSync(liveDir, { recursive: true, force: true });
      renameSync(rollbackDir, liveDir);
      rmSync(rollbackRoot!, { recursive: true, force: true });
    } else if (stageRoot) {
      rmSync(stageRoot, { recursive: true, force: true });
    } else {
      await npm(["remove", "--no-audit", "--no-fund", "--ignore-scripts", "--install-links", pkg], liveDir, seeding);
      warnAbsentExtensions(manifest.extensions.filter((entry) => entry.pkg !== pkg), liveDir, liveDir, announce);
      relinkExtensionPeers(manifest.extensions, pkg);
    }
    throw interrupted ? new ExtensionAddInterrupted(pkg) : e;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
  for (const line of added) announce(line);
  if (!rollbackRoot) return;
  // The add has committed, so a snapshot that cannot be removed is left over, not a failed add.
  try {
    rmSync(rollbackRoot, { recursive: true, force: true });
  } catch (e) {
    console.error(c.yellow(`! could not remove the previous copy of the extensions at ${rollbackRoot} (${(e as Error).message}); remove it by hand`));
  }
}

/** Install and verify the package, then return lines for the caller to print after commit. */
async function installCandidate(pkg: string, resolved: string, dir: string, recorded: readonly InstalledExtension[], seeding: boolean, liveDir: string, note: (line: string) => void): Promise<string[]> {
  console.error(c.dim(`installing ${resolved} into ${dir} …`));
  // --install-links copies a file: package into the prefix so its entry stays within the install.
  const r = await npm(["install", "--save", "--no-audit", "--no-fund", "--install-links", "--ignore-scripts", resolved], dir, seeding);
  if (r.status !== 0) {
    fail(pkg, `npm install failed: ${npmInstallFailure(r.output, r.scrub)}`);
  }
  const metadata = installedExtensionPackage(pkg);
  if (metadata) await rebuildLegacyCandidate(pkg, metadata, dir, [], seeding);

  warnAbsentExtensions(recorded.filter((entry) => entry.pkg !== pkg), dir, liveDir, note);
  relinkExtensionPeers(recorded.filter((entry) => entry.pkg !== pkg), pkg);
  return verifyCandidate(pkg, resolved, dir, recorded, seeding);
}

async function verifyCandidate(pkg: string, resolved: string, dir: string, recorded: readonly InstalledExtension[], seeding: boolean): Promise<string[]> {
  // The spec's package must now be a prefix dependency — anything else is a failed install.
  let deps: Record<string, string>;
  try {
    deps = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {};
  } catch (e) {
    fail(pkg, `left unreadable prefix metadata: ${(e as Error).message}`);
  }
  if (!deps[pkg]) {
    fail(pkg, `npm install succeeded but it is not among the prefix dependencies - remove and retry`);
  }
  const pkgMeta = installedExtensionPackage(pkg);
  if (!pkgMeta) fail(pkg, `npm install left no package.json at ${extensionPackageDir(pkg)} - remove and retry`);
  if (Object.hasOwn(BUILT_IN_PACKAGES, pkg)) throw new Error(`${pkg} is built into this CLI.`);
  let entry: InstalledExtension;
  if (pkgMeta.cotal === undefined) {
    assertLegacyExtensionDependencies(pkg, pkgMeta);
    relinkExtensionPeers([], pkg, pkgMeta);
    entry = await legacyExtensionEntry(pkg, resolved, pkgMeta, recorded, seeding);
  } else {
    entry = declaredExtensionEntry(pkg, resolved, pkgMeta, recorded, seeding);
  }
  try {
    saveExtensionsManifest({ extensions: [...recorded.filter((item) => item.pkg !== pkg), entry] });
  } catch (e) {
    fail(pkg, `could not update the extensions manifest: ${(e as Error).message}`);
  }
  provenance.wrote(`extensions manifest (+${pkg}@${entry.version})`, extensionsManifestPath());
  const providers = (entry.provides ?? []).filter((item) => item.kind !== "commands");
  const pluralCommands = (entry.provides ?? []).filter((item) => item.kind === "commands");
  return [
    c.green(`✓ added ${pkg}@${entry.version}`) + (providers.length ? c.dim(` - provides: ${providers.map((item) => `${item.kind}:${item.name}`).join(", ")}`) : ""),
    ...(pluralCommands.length
      ? [c.yellow(`  Registered ${pluralCommands.map((item) => `commands:${oneLine(item.name)}`).join(", ")} in the registry only. Use kind \`command\` in the extension to add a CLI command.`)]
      : []),
    ...(!seeding && hasManagerProvider(entry) ? [managerExtensionRestartHint()] : []),
    ...(!entry.serviceMetadata && (entry.servicePresets?.length || entry.localProcesses?.some((component) => component.service !== undefined))
      ? [c.dim(`  its services cannot run on this platform: protected workstation file access is not available in this release`)]
      : []),
  ];
}

function hasManagerProvider(entry: InstalledExtension): boolean {
  return extensionProvides(entry).some(({ kind }) => kind === "connector" || kind === "runtime");
}

function managerExtensionRestartHint(): string {
  return c.dim("  A running manager that loaded this package needs a restart before it can use the change. Running seats are not stopped.");
}

/** Explain a missing tarball only when npm's path matches a relative file dependency of the candidate. */
function localTarballFailure(output: string, prefix: string, request: ExtensionInstallRequest, operand: string): string | undefined {
  if (!/^npm (?:error|ERR!) code ENOENT\s*$/m.test(output)) return;
  const missing = /^npm (?:error|ERR!) path ([^\r\n]+)/m.exec(output)?.[1];
  if (!missing || !/\.(?:tgz|tar\.gz|tar)$/i.test(missing)) return;
  let meta: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
  try {
    meta = JSON.parse(readFileSync(join(request.spec, "package.json"), "utf8"));
  } catch {
    return;
  }
  const installed = join(prefix, "node_modules", request.pkg);
  const match = Object.entries({ ...meta?.dependencies, ...meta?.optionalDependencies }).find(([, spec]) =>
    typeof spec === "string" && spec.startsWith("file:") && !isAbsolute(spec.slice(5)) && resolve(installed, spec.slice(5)) === missing);
  if (!match) return;
  const [dependency, spec] = match;
  const word = oneLine(operand) !== operand ? undefined : process.platform === "win32" ? windowsShellWord(operand) : shellWord(operand);
  const pack = codeSpan(`npm pack --dry-run ${word ?? "<local-path>"}`);
  const retry = codeSpan(`${displayCmd()} ext add ${word ?? "<local-path>"}`);
  return `npm could not install ${oneLine(request.pkg)}: it could not open the tarball for ${oneLine(dependency)} (${codeSpan(oneLine(spec))}). ` +
    `Check the source package with ${pack}. For local use, set the \`file:\` dependency to the absolute path of an existing archive, then rerun ${retry}. ` +
    "For distribution, use a dependency npm can install from a registry.";
}

/** Why `npm install` did not finish, as one line. A spawn that cannot find npm says so. Any other
 *  output keeps its last lines, joined, so a stored seed reason never carries a newline. */
function npmInstallFailure(output: string, scrub?: (text: string) => string): string {
  const lines = output.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.some((line) => /^spawn error: spawn npm ENOENT\b/.test(line))) return "npm is not on PATH";
  const tail = lines.slice(-8).join(" ");
  return tail ? scrub?.(tail) ?? tail : "npm install produced no output";
}

function fail(p: string, why: string): never {
  throw new Error(`${p} ${why}`);
}

/** The package NAME a spec installs, known BEFORE npm runs: a path spec reads its package.json;
 *  a registry spec carries the name (`name`, `name@range`, `@scope/name@range`). Exotic forms
 *  (git / tarball URLs) are refused rather than guessed at — there is no reliable way to know
 *  which prefix dependency such an install bound to. */
function packageNameFromSpec(resolved: string, isPath: boolean): string {
  if (isPath) {
    let meta: { name?: string };
    try {
      meta = JSON.parse(readFileSync(join(resolved, "package.json"), "utf8")) as { name?: string };
    } catch (e) {
      throw new Error(`can't read ${join(resolved, "package.json")}: ${(e as Error).message}`);
    }
    if (meta.name) return meta.name;
    throw new Error(`${join(resolved, "package.json")} declares no "name"`);
  }
  const m = REGISTRY_SPEC.exec(resolved);
  if (m) return m[1];
  throw new Error(`unsupported extension spec "${resolved}" - use a local path or a registry name[@version]`);
}

async function remove(pkg: string): Promise<void> {
  const releaseMutation = claimExtensionMutation();
  try {
    await removeUnlocked(pkg);
  } finally {
    releaseMutation();
  }
}

/** Check whether reconciliation has already removed the package and all its npm records. */
function extensionIsOnlyRecorded(pkg: string, prefix: string): boolean {
  if (lstatSync(extensionPackageDir(pkg), { throwIfNoEntry: false })) return false;
  try {
    const metadata = JSON.parse(readFileSync(join(prefix, "package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(join(prefix, "package-lock.json"), "utf8"));
    const key = `node_modules/${pkg}`;
    return lock.lockfileVersion >= 2 && lock.packages?.[""] !== undefined &&
      !Object.hasOwn(metadata.dependencies ?? {}, pkg) && !Object.hasOwn(lock.packages[""].dependencies ?? {}, pkg) &&
      !Object.hasOwn(lock.dependencies ?? {}, pkg) && !Object.keys(lock.packages).some(path => path === key || path.startsWith(`${key}/`));
  } catch { return false; }
}

async function removeUnlocked(pkg: string): Promise<void> {
  const manifest = loadExtensionsManifest();
  const entry = manifest.extensions.find((e) => e.pkg === pkg);
  if (!entry) {
    console.log(`${pkg} is already absent. Nothing was removed.`);
    return;
  }
  assertExtensionServiceInstancesStopped(pkg);
  const processes = await extensionProcesses(entry);
  const recorded = processes.filter(({ pidPath }) => {
    if (!existsSync(pidPath)) return false;
    const before = lstatSync(pidPath);
    if (!before.isFile()) return true;
    const raw = readFileSync(pidPath, "utf8");
    const pid = parsePid(raw);
    if (pid === undefined || probeLiveness(pid) !== "dead") return true;
    // A concurrent startup may have replaced the stale record. Reclaim only the file we probed;
    // the create-only reservations below still fence startup for the duration of uninstall.
    const current = lstatSync(pidPath);
    if (current.dev !== before.dev || current.ino !== before.ino || readFileSync(pidPath, "utf8") !== raw) return true;
    rmSync(pidPath);
    return false;
  });
  if (recorded.length)
    throw new Error(`${pkg} still owns recorded local processes: ${recorded.map(describeProcess).join("; ")}. Stop or clean them from the listed mesh roots before removing the extension.`);

  // Reserve every provider pidfile through uninstall. A concurrent extension startup then loses
  // its own atomic pid claim instead of coming online after the liveness scan but before removal.
  const reservations: string[] = [];
  try {
    for (const { context, pidPath } of processes) {
      // Only real mesh roots participate, but reserve nested provider state directories even when
      // the process has never run so startup cannot create-and-claim them during npm removal.
      if (!existsSync(join(context.root, ".cotal"))) continue;
      mkdirSync(dirname(pidPath), { recursive: true, mode: 0o700 });
      let fd: number;
      try {
        fd = openSync(pidPath, "wx", 0o600);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST")
          throw new Error(`${pkg} acquired process state while removal was starting - stop it and retry`);
        throw e;
      }
      try { writeFileSync(fd, `removing:${process.pid}`); } finally { closeSync(fd); }
      reservations.push(pidPath);
    }
    assertExtensionServiceInstancesStopped(pkg);
    const prefix = extensionsDir();
    if (!extensionIsOnlyRecorded(pkg, prefix)) {
      const r = await npm(["remove", "--no-audit", "--no-fund", "--ignore-scripts", "--install-links", pkg], prefix);
      if (r.status !== 0) {
        const output = r.output.split("\n").slice(-6).join("\n");
        throw new Error(`npm remove failed:\n${r.scrub?.(output) ?? output}`);
      }
    }
    const remaining = manifest.extensions.filter((e) => e.pkg !== pkg);
    warnAbsentExtensions(remaining, extensionsDir(), extensionsDir(), console.error);
    relinkExtensionPeers(remaining, pkg);
    saveExtensionsManifest({ extensions: remaining });
    provenance.wrote(`extensions manifest (−${pkg})`, extensionsManifestPath());
    console.log(c.green(`✓ removed ${pkg}`) + c.dim(` - removed: ${extensionProvides(entry).map((ref) => `${ref.kind}:${ref.name}`).join(", ")}`));
    if (hasManagerProvider(entry)) console.log(managerExtensionRestartHint());
  } finally {
    for (const pidPath of reservations) {
      try {
        if (readFileSync(pidPath, "utf8").trim() === `removing:${process.pid}`) rmSync(pidPath, { force: true });
      } catch {
        // A failed/racing startup may already have cleaned the reservation.
      }
    }
  }
}

interface ExtensionProcess {
  provider: LocalProcess;
  context: LocalProcessContext;
  pidPath: string;
}

/** Resolve every mesh-local pidfile owned by this extension. */
async function extensionProcesses(entry: InstalledExtension): Promise<ExtensionProcess[]> {
  const refs = extensionProvides(entry).filter((ref) => ref.kind === "local-process");
  if (!refs.length) return [];
  const providers = [...extensionLocalProcesses(entry)];
  const missing = refs.map((ref) => ref.name).filter((name) => !providers.some((provider) => provider.name === name));
  if (missing.length) {
    const reinstall = typeof entry.spec === "string" ? `\`cotal ext add ${entry.spec}\``
      : entry.source === "seeded" || entry.pkg.startsWith("@cotal-ai/") ? extensionReinstallAdvice(entry)
      : "use the original install spec";
    throw new Error(`${entry.pkg} predates cached local-process metadata for ${missing.join(", ")} - re-add it before removal: ${reinstall}`);
  }
  const currentRoot = cotalRoot();
  const contexts = new Map<string, LocalProcessContext>();
  contexts.set(currentRoot, { root: currentRoot, space: resolveSpace(currentRoot) });
  for (const mesh of loadMeshes()) contexts.set(mesh.root, { root: mesh.root, space: mesh.space });

  const processes: ExtensionProcess[] = [];
  for (const context of contexts.values()) {
    for (const provider of providers) {
      if (provider.controllerOnly) continue;
      processes.push({ provider, context, pidPath: localProcessPath(provider.pidFile, context) });
    }
  }
  return processes;
}

function describeProcess({ provider, context, pidPath }: ExtensionProcess): string {
  const raw = readFileSync(pidPath, "utf8").trim();
  if (raw.startsWith("removing:"))
    return `${provider.name} (extension-removal reservation) in ${context.root} - clean ${pidPath} if its owner is gone`;
  // "stale pidfile" is advice to delete the record, so only a pid proven dead gets it. Content
  // parsePid rejects and a pid whose liveness the kernel would not answer may each front a live
  // process, so they are named as such instead.
  const pid = parsePid(raw);
  const liveness = pid === undefined ? undefined : probeLiveness(pid);
  const state =
    pid === undefined ? `UNATTRIBUTABLE pidfile content ${JSON.stringify(raw)} - it may front a live process nobody can identify; inspect it, do not clean it blindly`
    : liveness === "alive" ? `pid ${pid}`
    : liveness === "unknown" ? `pid ${pid}, liveness INDETERMINATE - the kernel answered neither running nor gone (seccomp/LSM policy does this); verify before cleaning`
    : "stale pidfile";
  // A named `cotal down` is a service stop, and no command stops one extension's legacy process,
  // so the advice names the process or its record.
  const next =
    liveness === "alive" ? `stop pid ${pid}, then retry`
    : liveness === "dead" ? `delete ${pidPath}, then retry`
    : "resolve it, then retry";
  return `${provider.name} (${state}) in ${context.root} - ${next}`;
}

/** One recorded extension as the listing reports it. */
export interface ExtensionRow {
  readonly pkg: string;
  /** The manifest pin recorded at add time. */
  readonly version: string;
  /** What `ext add` was given, when recorded. */
  readonly spec?: string;
  /** Whether the built-in seed installed the entry. */
  readonly seeded: boolean;
  /** The `kind:name` refs the package registers. */
  readonly provides: readonly string[];
}

/** Keep every recorded pin, and check its on-disk metadata without loading the extension. */
function list(presentation: Presentation): void {
  let entries: readonly InstalledExtension[];
  try {
    entries = loadExtensionsManifest().extensions.filter((entry) => !Object.hasOwn(BUILT_IN_PACKAGES, entry.pkg));
  } catch (error) {
    if (presentation !== "json" || !(error instanceof CorruptExtensionsManifestError)) throw error;
    throw new CommandFailure("refused", "SCHEMA_INVALID", error.diagnosis, { remedy: error.remedy, cause: error });
  }
  const warnings = entries.flatMap((entry): OutputWarning[] => {
    const dir = extensionPackageDir(entry.pkg);
    const path = join(dir, "package.json");
    let problem: string;
    try {
      const installed = installedExtensionPackage(entry.pkg);
      if (installed && installed.version === entry.version) return [];
      if (installed) problem = `is ${oneLine(installed.version)} on disk at ${dir}, but the manifest pins ${oneLine(entry.version)}`;
      else problem = lstatSync(dir, { throwIfNoEntry: false })
        ? `has a corrupt package at ${dir}: ${path} is missing`
        : `is not installed at ${dir}`;
    } catch (error) {
      problem = error instanceof CorruptExtensionPackageError
        ? `has a corrupt package.json at ${path}`
        : `could not be checked: ${path} is unreadable`;
    }
    return [{ code: "DEPENDENCY_UNAVAILABLE", target: { pkg: entry.pkg }, message: `Extension ${entry.pkg} ${problem}. ${extensionReinstallAdvice(entry)}` }];
  });
  writeResult(presentation, {
    command: "ext", target: null, result: { kind: "extensions", root: extensionsDir(), items: entries.map(extensionRow) },
    warnings,
    ...(warnings.length ? { completeness: "partial", partial: { message: "Some recorded extension packages could not be verified." } } : {}),
  }, extensionsView);
}

function extensionsView(r: { readonly root: string; readonly items: readonly ExtensionRow[] }): Report {
  return {
    sections: [
      { title: "Extensions", blocks: r.items.length ? [{
        kind: "table",
        columns: [{ key: "pkg", label: "Package" }, { key: "version", label: "Version" }, { key: "source", label: "Source" }, { key: "provides", label: "Provides" }],
        rows: r.items.map((row) => ({ pkg: row.pkg, version: row.version, source: row.seeded ? "included" : "added", provides: { text: row.provides.join(", "), tone: "hint" } })),
      }] : [{ kind: "lines", lines: ["No extensions installed."] }] },
      { blocks: [{ kind: "lines", lines: [{ text: "Cotal manages these packages separately from npm's global installation.", tone: "hint" }] }] },
      { title: "Next", blocks: [{ kind: "commands", items: [
        { command: "cotal x add <package>", description: "Install an extension" },
        { command: "cotal x remove <name>", description: "Remove one" },
        { command: "cotal x root", description: "Show the extension directory" },
      ] }] },
    ],
  };
}

function extensionRow(e: InstalledExtension): ExtensionRow {
  return {
    pkg: e.pkg,
    version: e.version,
    ...(typeof e.spec === "string" ? { spec: e.spec } : {}),
    seeded: e.source === "seeded",
    provides: extensionProvides(e).map((ref) => `${ref.kind}:${ref.name}`),
  };
}
