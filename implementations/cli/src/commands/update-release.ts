import { lookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isIP, SocketAddress } from "node:net";
import { join } from "node:path";
import { macStartEvidence, runningTimer } from "@cotal-ai/core";
import { isCommandFailure, isReleaseExtension, oneLine, processStartToken, recordUpdateDeferral, timeUpdatePart, updateStep, type OutputWarning } from "@cotal-ai/workspace";
import { displayRemedy } from "../lib/self-exec.js";
import { archiveDigests, archiveMatchesIntegrity, releaseArchiveMetadata } from "../lib/release-archive.js";
import { readUpdatePending } from "../lib/update-pending.js";
import { leaveOutUnusedPrograms } from "../lib/unused-programs.js";
import { readStamp } from "../seed/authority.js";
import { platformExcludesHost } from "../seed/verify.js";
import { recordTelemetryFailure } from "../telemetry.js";
import { c } from "../ui.js";
import { updateCacheInstallKey } from "./update-caches.js";
import { failUpdate } from "./update-failure-note.js";
import { recordUpdateStop, updateStopReason } from "./update-refusal-record.js";
import { type CommandResult, FORWARDED_SIGNALS, RegistryUnavailable, StagingTimeout, finishInterrupt, parseNpmVersion, failure, message, rawStagingDiagnostic } from "./update-process.js";
import type { UpdateRuntime } from "./update.js";

export const MISSING_NPM_REMEDY = "Install npm or add it to this command's PATH, then retry.";
export const OFFLINE_CHECK_REMEDY = "Disable npm offline mode for this invocation and repeat update --check if you want a live registry check.";
export const REGISTRY_CHECK_REMEDY = "Check registry access and repeat update --check.";

type LatestVersionFailure = { ok: false; error: string; missingNpm?: true; offline?: true; npmResult?: CommandResult };

export function latestVersionCheckWarning(latest: LatestVersionFailure): OutputWarning {
  if (latest.missingNpm) return { code: "NPM_UNAVAILABLE", target: null, message: "npm is not on PATH. Update availability is unknown." };
  if (latest.offline) return { code: "LATEST_VERSION_UNAVAILABLE", target: null, message: "npm is in offline mode. Update availability is unknown." };
  return { code: "LATEST_VERSION_UNAVAILABLE", target: null, message: "The registry did not return a valid latest version. Update availability is unknown." };
}

export function latestVersionCheckRemedy(latest: { ok: true; version: string } | LatestVersionFailure, inventoryReadable: boolean): string {
  if (!latest.ok && latest.missingNpm) return MISSING_NPM_REMEDY;
  if (!latest.ok && latest.offline) {
    return inventoryReadable
      ? OFFLINE_CHECK_REMEDY
      : "Disable npm offline mode for this invocation, check the unreadable inventory, and repeat update --check.";
  }
  if (inventoryReadable) return REGISTRY_CHECK_REMEDY;
  return latest.ok ? "Check the unreadable inventory and repeat update --check." : "Check registry access or the unreadable inventory and repeat update --check.";
}

/** The registry's latest tag, read through a throwaway npm cache with npm's log files and update
 *  notifier off, so the read leaves nothing in npm's own cache, log directory or notifier stamp. */
export function latestVersion(rt: UpdateRuntime): { ok: true; version: string } | LatestVersionFailure {
  const cache = mkdtempSync(join(tmpdir(), "cotal-npm-view-"));
  try {
    const result = rt.npm(["view", "cotal-ai@latest", "version", "--json", "--cache", cache, "--logs-max=0", "--update-notifier=false", "--fetch-retries=0", "--fetch-timeout=15000"]);
    if (result.errorCode === "ENOENT") return { ok: false, error: "npm is not on PATH", missingNpm: true };
    if (result.status !== 0) {
      if (npmOfflineCacheMiss(result)) return { ok: false, error: "npm is in offline mode", offline: true };
      return { ok: false, error: failure(result), npmResult: result };
    }
    try {
      return { ok: true, version: parseNpmVersion(result.stdout) };
    } catch (e) {
      return { ok: false, error: message(e) };
    }
  } finally {
    rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
  }
}

function npmOfflineCacheMiss(result: CommandResult): boolean {
  if (result.status === null || result.error) return false;
  try { return JSON.parse(result.stdout)?.error?.code === "ENOTCACHED"; }
  catch { return false; }
}

export function reportConnectorAccessRestored(rt: UpdateRuntime, permissionsRestored: boolean, offline = false): void {
  if (permissionsRestored) rt.out(`Restored owner access to the Cotal connector configuration${offline ? "; no installed packages were replaced." : "."}`);
}

export function reportRestartAdmission(error: unknown, targetVersion: string, rt: UpdateRuntime): number {
  if (isCommandFailure(error) && error.native?.code === "GENERATION_PENDING") {
    const reason = error.remedy ?? error.message;
    recordUpdateDeferral(targetVersion, reason);
    rt.out(reason);
    return 0;
  }
  recordUpdateStop(targetVersion, updateStopReason("the service restart check", error), error, "the service restart check");
  failUpdate(rt, "update admission refused", `update admission refused: ${message(error)}`);
  return 1;
}

function offlineGenerationMismatch(current: string): boolean {
  if (readUpdatePending(current).kind === "version-mismatch") return true;
  // The package-only repair does not commit the seed or refresh harness integrations.
  try {
    const seed = readStamp();
    return seed !== undefined && seed.generation !== current;
  } catch { return false; }
}

export async function handleLatestVersionFailure(latest: LatestVersionFailure, current: string, rt: UpdateRuntime, unavailable: string, promotionRecovered: boolean, permissionsRestored = false, repair?: (skewed: boolean) => Promise<void>): Promise<number> {
  if (latest.missingNpm) {
    recordTelemetryFailure("failed", "DEPENDENCY_UNAVAILABLE", "npm is not on PATH");
    if (rt.env.COTAL_AUTO_UPDATE === "1") recordUpdateDeferral(current, "waiting for npm availability", true);
    reportConnectorAccessRestored(rt, permissionsRestored);
    failUpdate(rt, "cotal-ai version check failed", c.red(`✗ cotal-ai version check failed: ${latest.error}. ${MISSING_NPM_REMEDY}`));
    return 1;
  }
  if (latest.offline) {
    const skewed = repair !== undefined && offlineGenerationMismatch(current);
    if (rt.env.COTAL_AUTO_UPDATE === "1") recordUpdateDeferral(current, "waiting for npm offline mode to be disabled", true);
    rt.onOfflineVersionCheckSkipped?.();
    if (promotionRecovered) rt.out("Completed an interrupted extension promotion.");
    reportConnectorAccessRestored(rt, permissionsRestored, !skewed);
    rt.out(`${latest.error}. The latest-version check was skipped.`);
    if (repair) await repair(skewed);
    return 0;
  }
  reportConnectorAccessRestored(rt, permissionsRestored);
  if (!latest.npmResult || !(releaseReadError(latest.npmResult, "cotal-ai version check failed") instanceof RegistryUnavailable)) {
    recordTelemetryFailure("failed", "OPERATION_FAILED", latest.npmResult
      ? "npm could not read the latest release version"
      : "npm returned an invalid latest release version");
    failUpdate(rt, "cotal-ai version check failed", c.red(`✗ cotal-ai version check failed: ${oneLine(latest.error.split(/\r?\n/, 1)[0]!)}`));
    return 1;
  }
  if (rt.env.COTAL_AUTO_UPDATE === "1") recordUpdateDeferral(current, "waiting for registry availability", true);
  else {
    const setting = await npmProxyRefusal(latest.npmResult, rt);
    if (setting === "environment") {
      failUpdate(rt, "The npm proxy refused the connection (ECONNREFUSED)", "The npm proxy refused the connection (ECONNREFUSED). The update did not start. Check HTTP_PROXY and HTTPS_PROXY, then retry.");
      return 1;
    }
    if (setting) {
      rt.out(`The npm proxy refused the connection (ECONNREFUSED). No installed packages were replaced. Check \`${setting}\` in your npm configuration, then retry.`);
      return 0;
    }
  }
  if (repair && offlineGenerationMismatch(current)) {
    rt.onOfflineVersionCheckSkipped?.();
    rt.out("The registry cannot be reached. The latest-version check was skipped.");
    await repair(true);
    return 0;
  }
  rt.out(unavailable);
  return 0;
}

/** npm gives a generic proxy hint even for direct failures. Match the refused socket instead. */
async function npmProxyRefusal(result: CommandResult, rt: UpdateRuntime): Promise<"environment" | "https-proxy" | "proxy" | undefined> {
  if (result.status === null || result.error) return;
  let error: { code?: unknown; summary?: unknown } | undefined;
  try { error = JSON.parse(result.stdout)?.error; }
  catch { return; }
  if (error?.code !== "ECONNREFUSED" || typeof error.summary !== "string") return;
  const refused = /^(?:FetchError: )?request to (\S+) failed, reason: connect ECONNREFUSED (\S+):(\d+)$/.exec(error.summary);
  if (!refused) return;
  const [, request, address, port] = refused;
  const registry = URL.parse(request);
  if (!registry || (registry.protocol !== "https:" && registry.protocol !== "http:") || !isIP(address)) return;

  const portOf = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");
  const normalize = (ip: string) => isIP(ip) === 6 ? new SocketAddress({ address: ip, family: "ipv6" }).address : ip;
  const matches = async (url: URL) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map(item => item.address);
    return addresses.some(ip => normalize(ip) === normalize(address));
  };
  const confirmsProxy = async (setting: string | undefined) => {
    const proxy = setting ? URL.parse(setting) : null;
    if (!proxy || (proxy.protocol !== "http:" && proxy.protocol !== "https:") || portOf(proxy) !== port) return false;
    try {
      // If the registry could have refused the same socket directly, do not blame the proxy.
      return await matches(proxy) && (portOf(registry) !== port || !await matches(registry));
    } catch { return false; }
  };
  const { https_proxy, HTTPS_PROXY, http_proxy, HTTP_PROXY } = rt.env;
  if (await confirmsProxy(https_proxy || HTTPS_PROXY || (registry.protocol === "http:" ? http_proxy || HTTP_PROXY : undefined))) return "environment";

  // npm resolves config precedence and redacts the password in its text listing. Its JSON listing
  // omits authenticated proxy URLs, and commented-out settings are not effective.
  const config = rt.npm(["config", "list", "--json=false", "--long", "--logs-max=0", "--update-notifier=false"]);
  if (config.status !== 0 || config.error) return;
  for (const key of ["https-proxy", "proxy"] as const) {
    const value = new RegExp(`^${key} = ("[^\\r\\n]*")$`, "m").exec(config.stdout)?.[1];
    if (!value) continue;
    try { if (await confirmsProxy(JSON.parse(value))) return key; }
    catch { return; }
    return;
  }
}

/** Resolve installed first-party surfaces in a disposable prefix, including their npm dependencies.
 *  Await npm asynchronously so an interrupt can remove the private configuration while npm runs. */
export async function checkInstalledClosure(version: string, releasePackages: ReadonlySet<string>, rt: UpdateRuntime, platform = process.platform): Promise<void> {
  const names = [...new Set(rt.extensions().filter(isReleaseExtension).map(entry => entry.pkg))];
  if (!names.length) return;
  const staging = mkdtempSync(join(tmpdir(), "cotal-closure-check-"));
  let retain = false;
  const discard = () => { if (!retain) rmSync(staging, { recursive: true, force: true, maxRetries: 3 }); };
  try {
    // Reconciliation supplies first-party peers from the target CLI, not the registry's latest tag.
    // Constrain npm to that verified release graph without skipping third-party peers.
    writeFileSync(join(staging, "package.json"), JSON.stringify({
      overrides: Object.fromEntries([...releasePackages, ...names].map(name => [name, version])),
    }));
    leaveOutUnusedPrograms(staging);
    const specs = names.map(name => `${name}@${version}`);
    const args = ["install", "--prefix", staging, "--cache", join(staging, ".npm-cache"), "--json", "--logs-max=0", "--update-notifier=false", "--ignore-scripts", "--package-lock=false", "--no-audit", "--no-fund", "--fetch-retries=2", "--fetch-retry-mintimeout=1000", "--fetch-retry-maxtimeout=2000", "--fetch-timeout=15000", "--prefer-online", ...specs];
    const install = updateCacheInstallKey();
    let recorded = false;
    try {
      const start = install && processStartToken(process.pid);
      if (start) {
        writeFileSync(join(staging, ".owner"), `${process.pid}\n${start}\n${install}\n`, { mode: 0o600, flag: "wx" });
        recorded = true;
      }
    } catch { /* Without a readable owner record, a retry must leave this project alone. */ }
    const requireSuccess = (result: CommandResult) => {
      if (result.signal) throw new DependencyCheckInterrupted(`npm dependency check was terminated by ${result.signal}`);
      if (result.status === 0) return;
      const detail = `installed extension dependency closure is unavailable: ${failure(result.stderr.trim() ? { ...result, stdout: "" } : result)}`;
      if (/^npm (?:error|ERR!) code ENOSPC\s*$/m.test(result.stderr)) throw new DependencyCheckNoSpace(detail);
      throw releaseReadError(result, detail, { installedSpecs: specs });
    };
    if (platform === "win32") {
      const path = join(staging, "package.json"), manifest = readFileSync(path);
      const cancel = archiveCancel(), timeouts: { timedOut?: ReleaseCheckTimedOut } = {};
      const run = async (command: string[], names: string[]) => {
        try { return await limitedNpm(rt, command, staging, cancel, "cache", names, timeouts); }
        catch (error) { retain ||= error instanceof ReleaseCheckStopUnconfirmed; throw error; }
      };
      const completed = (result: CommandResult): boolean => {
        if (result.signal && !result.stopped) throw new DependencyCheckInterrupted(`npm dependency check was terminated by ${result.signal}`);
        return result.status === 0 && !result.stopped;
      };
      const checked = await withArchiveInterrupt(cancel, async () => {
        // npm defaults engine-strict to false. Let the full install enforce strict Node and npm ranges.
        const config = await run(["config", "get", "engine-strict", "--prefix", staging, "--cache", join(staging, ".npm-cache"), "--logs-max=0", "--update-notifier=false"], specs);
        if (!completed(config) || config.stdout.trim() !== "false") return false;
        const resolved = await run(args.map(arg => arg === "--package-lock=false" ? "--package-lock-only" : arg), specs);
        if (!completed(resolved)) return false;
        const archives = connectorLockArchives(staging, names, version);
        if (!archives) return false;
        const groups = Array.from({ length: Math.ceil(archives.length / 6) }, (_, index) => archives.slice(index * 6, index * 6 + 6));
        const options = args.slice(3, -specs.length).filter(arg => !["--package-lock=false", "--prefer-online", "--no-audit", "--no-fund"].includes(arg));
        const results = await settleBounded(groups, async group => {
          const names = group.map(archive => archive.spec);
          if (!completed(await run(["cache", "add", ...names, ...options, "--prefer-offline"], names))) return false;
          for (const archive of group) if (cancel.signal.aborted || !await cachedLockedArchive(staging, archive)) return false;
          return !cancel.signal.aborted;
        });
        if (results.some(result => result.status === "rejected" && result.reason instanceof ReleaseCheckStopUnconfirmed)) throw new ReleaseCheckStopUnconfirmed();
        return results.map(result => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        }).every(Boolean);
      }, discard);
      if (checked) return;
      rmSync(join(staging, "package-lock.json"), { force: true });
      writeFileSync(path, manifest);
    }
    requireSuccess(await rt.npmAsync(args, recorded ? staging : undefined, recorded));
  } finally { discard(); }
}

type LockedConnectorArchive = { spec: string; url: string; integrity: string };

function connectorLockArchives(staging: string, roots: readonly string[], version: string): LockedConnectorArchive[] | undefined {
  type Entry = Parameters<typeof platformExcludesHost>[0] & {
    name?: string; version?: string; resolved?: string; integrity?: string; optional?: boolean;
    link?: boolean; inBundle?: boolean; hasShrinkwrap?: boolean; bundleDependencies?: string[];
  };
  let entries: Record<string, Entry>;
  try { entries = JSON.parse(readFileSync(join(staging, "package-lock.json"), "utf8")).packages; } catch { return; }
  if (!entries || typeof entries !== "object") return;
  if (roots.some(name => entries[`node_modules/${name}`]?.version !== version)) return;
  const archives = new Map<string, LockedConnectorArchive>();
  for (const [path, entry] of Object.entries(entries)) {
    if (!path) continue;
    if (!path.startsWith("node_modules/") || !entry || entry.link || entry.inBundle || entry.hasShrinkwrap || entry.bundleDependencies?.length) return;
    if (platformExcludesHost(entry)) {
      if (entry.optional) continue;
      return;
    }
    const slot = path.slice("node_modules/".length).split("/node_modules/").at(-1)!;
    const name = entry.name ?? slot;
    if (entry.resolved === "file:unused-program.tgz" && name === "cotal-unused-program" && slot.startsWith("@anthropic-ai/claude-agent-sdk-")) continue;
    const url = typeof entry.resolved === "string" && URL.parse(entry.resolved);
    if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(name) || !entry.version || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(entry.version) || typeof entry.integrity !== "string" || !archiveDigests(entry.integrity).length || !url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
    const spec = `${name}@${entry.version}`;
    const pinned = archives.get(spec);
    if (pinned && (pinned.url !== url.href || pinned.integrity !== entry.integrity)) return;
    archives.set(spec, { spec, url: url.href, integrity: entry.integrity });
  }
  return [...archives.values()];
}

/** npm 10 through 12 store HTTP responses in cacache index-v5/content-v2. An unfamiliar or ambiguous cache is not proof. */
async function cachedLockedArchive(staging: string, archive: LockedConnectorArchive): Promise<boolean> {
  const cache = join(staging, ".npm-cache", "_cacache");
  const key = `make-fetch-happen:request-cache:${archive.url}`;
  const bucket = createHash("sha256").update(key).digest("hex");
  try {
    const entries = readFileSync(join(cache, "index-v5", bucket.slice(0, 2), bucket.slice(2, 4), bucket.slice(4)), "utf8").trim().split("\n");
    const entry = entries.at(-1)!;
    const tab = entry.indexOf("\t");
    if (tab < 0 || createHash("sha1").update(entry.slice(tab + 1)).digest("hex") !== entry.slice(0, tab)) return false;
    const indexed = JSON.parse(entry.slice(tab + 1)) as { key?: string; integrity?: string };
    if (indexed.key !== key || typeof indexed.integrity !== "string") return false;
    const [content, ...rest] = archiveDigests(indexed.integrity);
    const locked = archiveDigests(archive.integrity);
    if (!content || rest.length || !locked.some(digest => digest.algorithm === content.algorithm && digest.digest === content.digest)) return false;
    const digest = Buffer.from(content.digest, "base64").toString("hex");
    return await archiveMatchesIntegrity(join(cache, "content-v2", content.algorithm, digest.slice(0, 2), digest.slice(2, 4), digest.slice(4)), locked);
  } catch { return false; }
}

/** How long one npm call of the release archive check may run before it is stopped. These are a backstop against a process that never exits,
 *  not a speed limit: a read of one package's metadata can fail slowly on its own for about 49 seconds under the check's fetch options, and
 *  npm's fetch timeout does not bound a long download, so a download gets the length of the preflight's own wait. */
export const ARCHIVE_VIEW_LIMIT_MS = 60_000;
export const ARCHIVE_CACHE_LIMIT_MS = 10 * 60_000;

/** Stops every npm call of one check. A check owns one. `stop()` is for a check nobody wants any more; the timer of a call uses the same
 *  signal, so a call that ran out of time takes its siblings down with it and the check refuses once, after every call has settled. */
interface ArchiveCancel { readonly signal: AbortSignal; stop(): void }

function archiveCancel(): ArchiveCancel {
  const controller = new AbortController();
  return { signal: controller.signal, stop: () => controller.abort() };
}

/** What a stopped call was reading, in the words the refusal uses. */
function readingDetail(kind: "view" | "cache", specs: readonly string[]): string {
  return kind === "view" ? `metadata for ${specs[0]}` : `archives for ${specs.join(", ")}`;
}

function limitText(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}` : `${Math.round(ms / 1000)} seconds`;
}

/** Run one npm call of the check with its limit. When the limit comes the call and every other call of the check are stopped, and the result
 *  says which call ran out of time. A call that the check's own stop ended returns as stopped without a timeout of its own. */
async function limitedNpm(rt: UpdateRuntime, args: string[], cache: string, cancel: ArchiveCancel, kind: "view" | "cache", specs: readonly string[], timeouts: { timedOut?: ReleaseCheckTimedOut }): Promise<CommandResult> {
  // The limits apply where a stop can end the whole npm tree: the process group on Linux and macOS, the tree under cmd.exe on Windows.
  if (process.platform !== "linux" && process.platform !== "darwin" && process.platform !== "win32") return rt.npmAsync(args, cache);
  const limit = (kind === "view" ? rt.archiveViewLimitMs : rt.archiveCacheLimitMs) ?? (kind === "view" ? ARCHIVE_VIEW_LIMIT_MS : ARCHIVE_CACHE_LIMIT_MS);
  const timer = runningTimer(limit, () => {
    timeouts.timedOut ??= new ReleaseCheckTimedOut(`npm was still reading ${readingDetail(kind, specs)} after ${limitText(limit)}, so the release check was stopped`);
    cancel.stop();
  });
  try {
    const result = await rt.npmAsync(args, cache, false, cancel.signal);
    if (result.stopUnconfirmed) throw new ReleaseCheckStopUnconfirmed();
    return cancel.signal.aborted ? { ...result, stopped: true } : result;
  }
  finally { timer.clear(); }
}

/** npm processes running at once while release packages are read and downloaded, counting the target's check and the check of the
 *  release being left together. */
const ARCHIVE_CHECK_CONCURRENCY = 4;

/** The npm processes of the archive checks running now, and the calls waiting for one to end. One counter serves every check in this
 *  process, so two checks that run beside each other still keep to {@link ARCHIVE_CHECK_CONCURRENCY}. */
const archiveSlots = { running: 0, waiting: [] as (() => void)[] };

/** Run `work` once fewer than {@link ARCHIVE_CHECK_CONCURRENCY} archive-check npm processes are running, and free the slot when it
 *  ends, whatever the outcome. A waiting call is woken when a slot frees and looks again, so it can be passed by a call that arrives
 *  at that moment; every call still runs, and none is dropped. */
async function inArchiveSlot<R>(work: () => Promise<R>): Promise<R> {
  while (archiveSlots.running >= ARCHIVE_CHECK_CONCURRENCY) await new Promise<void>(resolve => archiveSlots.waiting.push(resolve));
  archiveSlots.running++;
  try { return await work(); }
  finally { archiveSlots.running--; archiveSlots.waiting.shift()?.(); }
}

/** Run `work` for every item, starting them in order, each in an archive slot. Resolves when every one has settled, in item order; a
 *  rejection is a settled result, so no started work is abandoned. */
async function settleBounded<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  return Promise.all(items.map(async (item): Promise<PromiseSettledResult<R>> => {
    try { return { status: "fulfilled", value: await inArchiveSlot(() => work(item)) }; }
    catch (reason) { return { status: "rejected", reason }; }
  }));
}

/** Read the metadata of the release's first-party packages, level by level from `cotal-ai`, with the reads of one level running at
 *  once. A level is validated in discovery order after every read of it has settled, so which failure is reported does not depend on
 *  which request finished first. `names` grows with each dependency found; `pending` is the set of names already queued. */
async function readReleaseMetadata(version: string, rt: UpdateRuntime, cache: string, options: readonly string[], pending: Set<string>, names: string[], cancel: ArchiveCancel, timeouts: { timedOut?: ReleaseCheckTimedOut }): Promise<void> {
  for (let offset = 0; offset < names.length;) {
    const level = names.slice(offset);
    const manifests = await settleBounded(level, name => limitedNpm(rt, ["view", `${name}@${version}`, "--json", ...options], cache, cancel, "view", [`${name}@${version}`], timeouts));
    // A call that was stopped is not an answer from npm. The check refuses with the limit's sentence, after every call of this level has settled.
    if (manifests.some(result => result.status === "rejected" && result.reason instanceof ReleaseCheckStopUnconfirmed)) throw new ReleaseCheckStopUnconfirmed();
    if (timeouts.timedOut) throw timeouts.timedOut;
    offset += level.length;
    for (const [index, name] of level.entries()) {
      const spec = `${name}@${version}`;
      const result = manifests[index]!;
      if (result.status === "rejected") throw new Error(`metadata for ${spec} is unavailable`);
      const manifest = result.value;
      // A stopped call carries no answer from npm, so it can never read as a pass, whatever its status is.
      if (manifest.stopped) throw new Error(`metadata for ${spec} was stopped before npm answered`);
      if (manifest.status !== 0) throw releaseReadError(manifest, `metadata for ${spec} is unavailable`, { metadataSpec: spec });
      const meta = releaseArchiveMetadata(manifest.stdout, name, version);
      for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
        const deps = meta[field];
        if (deps === undefined) continue;
        if (!deps || typeof deps !== "object" || Array.isArray(deps)) throw new Error(`invalid ${field} for ${spec}`);
        for (const [dependency, range] of Object.entries(deps)) {
          if (!dependency.startsWith("@cotal-ai/")) continue;
          if (!/^@cotal-ai\/[a-z0-9][a-z0-9._-]*$/.test(dependency) || typeof range !== "string" ||
              (field !== "peerDependencies" && range !== version)) throw new Error(`invalid first-party dependency in ${spec}`);
          if (!pending.has(dependency)) { pending.add(dependency); names.push(dependency); }
        }
      }
    }
  }
}

/** Download and verify every package's archive, in groups of six specs per npm process with the groups running at once. Every group
 *  settles before the first failure in group order is reported, so no download is left running against a cache that is about to be removed. */
async function cacheReleaseArchives(version: string, rt: UpdateRuntime, cache: string, options: readonly string[], names: readonly string[], cancel: ArchiveCancel, timeouts: { timedOut?: ReleaseCheckTimedOut }): Promise<void> {
  const groups: string[][] = [];
  for (let offset = 0; offset < names.length; offset += 6) groups.push(names.slice(offset, offset + 6).map(name => `${name}@${version}`));
  const archives = await settleBounded(groups, specs => limitedNpm(rt, ["cache", "add", ...specs, "--json", "--ignore-scripts", ...options], cache, cancel, "cache", specs, timeouts));
  if (archives.some(result => result.status === "rejected" && result.reason instanceof ReleaseCheckStopUnconfirmed)) throw new ReleaseCheckStopUnconfirmed();
  if (timeouts.timedOut) throw timeouts.timedOut;
  for (const [index, specs] of groups.entries()) {
    const result = archives[index]!;
    if (result.status === "rejected") throw new Error(`archives for ${specs.join(", ")} could not be downloaded and verified`);
    if (result.value.stopped) throw new Error(`archives for ${specs.join(", ")} were stopped before npm answered`);
    if (result.value.status !== 0) throw releaseReadError(result.value, `archives for ${specs.join(", ")} could not be downloaded and verified`);
  }
}

/** Fetch the target's first-party install closure through npm, including integrity verification.
 *  A private cache forces a registry read without changing the installed packages or running scripts. */
export async function checkReleaseArchives(version: string, rt: UpdateRuntime, timed = true, cancel: ArchiveCancel = archiveCancel()): Promise<ReadonlySet<string>> {
  const timeouts: { timedOut?: ReleaseCheckTimedOut } = {};
  let retainCache = false, refused = false;
  const cache = mkdtempSync(join(tmpdir(), "cotal-release-check-"));
  const options = ["--cache", cache, "--logs-max=0", "--update-notifier=false", "--fetch-retries=2", "--fetch-retry-mintimeout=1000", "--fetch-retry-maxtimeout=2000", "--fetch-timeout=15000", "--prefer-online"];
  const pending = new Set(["cotal-ai"]);
  const names = ["cotal-ai"];
  try {
    if (process.platform === "linux" || process.platform === "darwin") {
      const start = processStartToken(process.pid);
      if (!start) throw new Error("cannot identify the archive cache owner");
      const { darwinStartMs } = macStartEvidence(process.pid);
      // Older cleaners skip an unfamiliar third line instead of trusting the local time.
      const utc = darwinStartMs === undefined ? "" : `utc:${darwinStartMs}\n`;
      writeFileSync(join(cache, ".owner"), `${process.pid}\n${start}\n${utc}`, { mode: 0o600, flag: "wx" });
    }
    const part = <T>(name: "archives-view" | "archives-cache", work: () => Promise<T>): Promise<T> => timed ? timeUpdatePart(name, work) : work();
    await part("archives-view", () => readReleaseMetadata(version, rt, cache, options, pending, names, cancel, timeouts));
    // npm verifies each archive's integrity and applies registry, scoped auth and proxy/TLS policy.
    // Its cache add accepts multiple specs. Bound each group rather than starting npm per archive.
    await part("archives-cache", () => cacheReleaseArchives(version, rt, cache, options, names, cancel, timeouts));
    return pending;
  } catch (error) {
    refused = true;
    retainCache = error instanceof ReleaseCheckStopUnconfirmed;
    throw error;
  } finally {
    // A cache that cannot be removed, such as a file Windows still holds just after a stop, never replaces the check's own refusal.
    try { if (!retainCache) rmSync(cache, { recursive: true, force: true, maxRetries: 3 }); }
    catch (cause) { if (!refused) throw cause; }
  }
}

/** Start checking the archives of `version`, the release being left, while the caller checks the target's. The two checks read
 *  different packages into different private caches, so neither can change what the other verifies, and they share one limit on how
 *  many npm processes run. Only the target's check is timed into the update record: this one ends after the archives step has, and its
 *  time would put more in the parts than the step holds. `wait` reports
 *  this check's outcome, and is to be called only once the caller has accepted the target, so the target's refusal is still the one
 *  reported when both fail. `settle` stops an unwanted check and waits for it to finish. It reports an unconfirmed stop even when
 *  the caller has already decided without the check's answer. Call it on every path out. */
export function startRecoveryArchiveCheck(version: string, rt: UpdateRuntime): { wait(): Promise<void>; settle(): Promise<void> } {
  const cancel = archiveCancel();
  const outcome = interruptibleArchives(version, rt, false, cancel).then(() => undefined, (error: unknown) => ({ error }));
  let accepted = false;
  return {
    async wait() { accepted = true; const failed = await outcome; if (failed) throw failed.error; },
    // The caller has decided without this check's answer, so nobody wants it any more: stop its npm processes, then wait for the
    // check to finish its own cleanup. After wait() the answer is wanted, and settle() only waits.
    async settle() {
      if (!accepted) cancel.stop();
      const failed = await outcome;
      if (!accepted && failed?.error instanceof ReleaseCheckStopUnconfirmed) throw failed.error;
    },
  };
}

/** The archive checks of an update that are running now, and the signal that interrupted them. An interrupt that nothing else in this
 *  process handles stops every one; once each has stopped its npm processes and removed its private cache, the process ends as the
 *  signal would have ended it. From the replacement on the update handles interrupts itself, and then this leaves the signal alone. */
const liveArchiveChecks = new Set<ArchiveCancel>();
let archiveInterrupt: (typeof FORWARDED_SIGNALS)[number] | undefined;

function onArchiveInterrupt(signal: NodeJS.Signals): void {
  if (process.listenerCount(signal) > 1 || !(FORWARDED_SIGNALS as readonly string[]).includes(signal)) return;
  archiveInterrupt ??= signal as (typeof FORWARDED_SIGNALS)[number];
  for (const cancel of liveArchiveChecks) cancel.stop();
}

async function interruptibleArchives(version: string, rt: UpdateRuntime, timed: boolean, cancel: ArchiveCancel): Promise<ReadonlySet<string>> {
  return withArchiveInterrupt(cancel, () => checkReleaseArchives(version, rt, timed, cancel));
}

async function withArchiveInterrupt<T>(cancel: ArchiveCancel, work: () => Promise<T>, discard?: () => void): Promise<T> {
  // Where the check's npm calls take no stop, catching the interrupt would wait for npm instead of ending. On Windows a stop ends the
  // npm processes it finds under cmd.exe, and only Ctrl-C (SIGINT) and a console close (SIGHUP) can arrive: Windows never raises SIGTERM.
  if (process.platform !== "linux" && process.platform !== "darwin" && process.platform !== "win32") return work();
  if (liveArchiveChecks.size === 0) for (const signal of FORWARDED_SIGNALS) process.on(signal, onArchiveInterrupt);
  liveArchiveChecks.add(cancel);
  try { return await work(); }
  finally {
    liveArchiveChecks.delete(cancel);
    if (archiveInterrupt) try { discard?.(); } catch { /* Cleanup cannot swallow the interrupt. */ }
    // An interrupted check never answers: the last one to finish its cleanup ends the process for all of them.
    if (liveArchiveChecks.size > 0) { if (archiveInterrupt) await new Promise<never>(() => {}); }
    else {
      for (const signal of FORWARDED_SIGNALS) process.off(signal, onArchiveInterrupt);
      const signal = archiveInterrupt;
      archiveInterrupt = undefined;
      if (signal) await finishInterrupt(signal);
    }
  }
}

export class ReleaseNotAvailable extends Error {
  constructor(message: string, readonly scopedMetadataMissing = false) { super(message); }
}
export class ReleaseDateExcluded extends Error {}
export class DependencyCheckInterrupted extends Error {}
/** An npm call of the release archive check was still running when its limit came, and was stopped. The check refused; it never passed. */
export class ReleaseCheckTimedOut extends Error {}
export class ReleaseCheckStopUnconfirmed extends Error {
  constructor() { super("npm process group could not be confirmed stopped"); }
}
export class DependencyCheckNoSpace extends Error {}

const UNREACHABLE_ERROR_CODE = /^(?:ENETUNREACH|EHOSTUNREACH|ENETDOWN|EHOSTDOWN|ECONNREFUSED|EAI_AGAIN|ENOTFOUND)$/;
const NETWORK_TIMEOUT_CODE = /^(?:ETIMEDOUT|EIDLETIMEOUT|ESOCKETTIMEDOUT)$/;
const isNetworkErrorCode = (code: string): boolean => UNREACHABLE_ERROR_CODE.test(code) || NETWORK_TIMEOUT_CODE.test(code) || code === "ECONNRESET" || code === "ECONNABORTED";

/** npm's HTTP layer reports a response that never arrives as FETCH_ERROR, not a socket code. */
function registryFetchTimeout(code: unknown, text: unknown): boolean {
  return code === "FETCH_ERROR" && typeof text === "string" && /(?:^|\n)(?:npm (?:error|ERR!) )?network timeout at: \S/.test(text);
}

function npmErrorCode(detail: string): string | undefined {
  return /(?:^|\n|^target staging failed: )npm (?:error|ERR!) code ([A-Z0-9_]+)(?:\s|$)/.exec(detail)?.[1];
}

export function npmRegistryFailure(detail: string): "timeout" | "unreachable" | "uncached" | "transient" | undefined {
  const code = npmErrorCode(detail);
  if (registryFetchTimeout(code, detail)) return "timeout";
  if (code === "ENOTCACHED") return "uncached";
  const requestCode = /^npm (?:error|ERR!) request to \S+ failed: (?:connect |getaddrinfo )?([A-Z_]+)\b/m.exec(detail)?.[1];
  const networkCode = (code === "FETCH_ERROR" ? requestCode : code ?? requestCode) ?? "";
  if (UNREACHABLE_ERROR_CODE.test(networkCode)) return "unreachable";
  if (NETWORK_TIMEOUT_CODE.test(networkCode)) return "timeout";
  if (/^(?:ECONNRESET|ECONNABORTED|E408|E429|E5\d\d)$/.test(networkCode)) return "transient";
}

export function registryNetworkFailure(error: unknown): boolean {
  if (error instanceof RegistryUnavailable) return true;
  const detail = rawStagingDiagnostic(error);
  const code = npmErrorCode(detail);
  return code !== undefined && (isNetworkErrorCode(code) || !detail.startsWith("target staging failed: ") && registryFetchTimeout(code, detail));
}

export function offlineUpdateMessage(repaired: boolean): string {
  return repaired ? "The registry cannot be reached; no installed packages were replaced." : "The registry cannot be reached; nothing was changed.";
}

export function deferStagingFailure(error: unknown, version: string, rt: UpdateRuntime, repaired: boolean): boolean {
  const detail = rawStagingDiagnostic(error);
  const fetchTimedOut = /^target staging failed: npm (?:error|ERR!) code FETCH_ERROR\r?\n/.test(detail) &&
    registryFetchTimeout("FETCH_ERROR", detail);
  if (fetchTimedOut || (error instanceof RegistryUnavailable || error instanceof StagingTimeout || detail.startsWith("target staging failed: ")) && registryNetworkFailure(error)) {
    recordUpdateDeferral(version, "waiting for registry access", true);
    rt.out(fetchTimedOut
      ? displayRemedy("The registry fetch timed out during package staging. The previous version remains installed. Run `cotal update --self` again when the registry responds.")
      : offlineUpdateMessage(repaired));
  } else if (error instanceof StagingTimeout) {
    recordUpdateDeferral(version, error.message, true);
    rt.out(displayRemedy(`${error.message}. The previous version remains installed. Run \`cotal update --self\` again.`));
  } else return false;
  return true;
}

export function releaseReadError(result: CommandResult, detail: string, { installedSpecs, metadataSpec }: { installedSpecs?: readonly string[]; metadataSpec?: string } = {}): Error {
  if (result.status !== null && !result.error) {
    try {
      const error = (JSON.parse(result.stdout) as { error?: { code?: unknown; summary?: unknown; detail?: unknown } }).error;
      if (error?.code === "ETARGET" && [error.summary, error.detail].some(text => typeof text === "string" && /with a date before\b/i.test(text)))
        return new ReleaseDateExcluded(`${detail}: npm's min-release-age or before setting excludes this release. Adjust that date filter and run \`cotal update --self\` again`);
      // A timeout means the registry accepted the connection and never answered, including a
      // first-party scoped read. A refusal, a 4xx, or a TLS or authentication error on a scoped
      // read can still happen while the public registry answers, so those keep the scoped remedy.
      const registryDetail = installedSpecs ? failure(result.stderr.trim() ? { ...result, stdout: "" } : result, true) : detail;
      if (registryFetchTimeout(error?.code, error?.summary) || (!registryDetail.includes("@cotal-ai/") && typeof error?.code === "string" && isNetworkErrorCode(error.code))) return new RegistryUnavailable(detail);
      if (error?.code === "E404" || error?.code === "ETARGET") {
        if (error.code === "E404" && metadataSpec?.startsWith("@cotal-ai/")) {
          const request = typeof error.summary === "string" ? /\bGET (https?:\/\/\S+) - /.exec(error.summary)?.[1] : undefined;
          // Use only the origin so npm diagnostics cannot expose credentials or URL tokens.
          const origin = request ? URL.parse(request)?.origin : undefined;
          const registryDetail = `${metadataSpec} was not found (npm E404${origin ? ` from ${origin}` : ""}). Check @cotal-ai:registry in .npmrc`;
          return new ReleaseNotAvailable(registryDetail, true);
        }
        if (!installedSpecs) return new ReleaseNotAvailable(detail);
        // A scoped registry 404 or a missing third-party dependency does not prove release lag.
        const missing = error.code === "ETARGET" && installedSpecs.find(spec => error.summary === `No matching version found for ${spec}.`);
        return missing ? new ReleaseNotAvailable(`${missing} is not yet available in the registry`) : new Error(detail);
      }
      if (!installedSpecs && typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(error.code)) {
        const registry = detail.includes("@cotal-ai/") ? "the @cotal-ai:registry setting in .npmrc" : "your npm registry settings";
        return new Error(`${detail} (npm ${error.code}${error.code === "ECONNREFUSED" ? ": registry connection refused" : ""}); check ${registry}, authentication, proxy and TLS configuration`);
      }
    } catch { /* An unstructured failure is not evidence of registry propagation. */ }
  }
  if (result.error?.startsWith("missing POSIX update gate helper ")) return new Error(`${detail}: ${result.scrub?.(result.error) ?? result.error}`);
  const gateError = result.stderr.trim();
  if (/^[^\r\n]+: gate environment unreadable$/.test(gateError)) {
    const shown = result.scrub?.(gateError) ?? gateError;
    if (!detail.endsWith(shown)) return new Error(`${detail}: ${shown}`);
  }
  return registryNetworkFailure(new Error(failure(result, true))) ? new RegistryUnavailable(detail) : new Error(detail);
}

export async function waitForReleasePreflight(version: string, current: string, rt: UpdateRuntime, prepareExtensions: () => boolean): Promise<"ready" | "deferred" | "refused"> {
  const now = rt.now ?? Date.now;
  const deadline = now() + 10 * 60_000;
  rt.out(`Checking cotal-ai@${version} release archives`);
  let releasePackages: ReadonlySet<string> | undefined;
  for (;;) {
    try {
      if (!releasePackages) {
        updateStep("archives");
        releasePackages = await interruptibleArchives(version, rt, true, archiveCancel());
        if (!prepareExtensions()) return "refused";
        rt.out(`Checking installed extension dependencies for ${version}`);
      }
      updateStep("closure");
      await checkInstalledClosure(version, releasePackages, rt);
      return "ready";
    } catch (error) {
      if (!(error instanceof ReleaseNotAvailable)) throw error;
      const remaining = deadline - now();
      if (remaining <= 0) {
        if (releasePackages) throw error;
        recordUpdateDeferral(version, "waiting for registry or extension closure availability", true);
        const reason = error.scopedMetadataMissing ? `cotal-ai@${version} release archives are still unavailable. ${error.message}.` : `cotal-ai@${version} is still reaching the registry.`;
        rt.out(`${reason} Keeping cotal-ai@${current}; no global install was attempted. A later update check will try again.`);
        return "deferred";
      }
      const pending = releasePackages ? `an installed extension: ${error.message}`
        : `cotal-ai@${version} release archives${error.scopedMetadataMissing ? `: ${error.message}` : " to reach the registry"}`;
      rt.out(`Waiting for ${pending} (${Math.ceil(remaining / 1000)} s remaining); cotal-ai@${current} stays installed.`);
      await (rt.sleep ?? (milliseconds => new Promise(resolveSleep => setTimeout(resolveSleep, milliseconds))))(Math.min(15_000, remaining));
    }
  }
}
