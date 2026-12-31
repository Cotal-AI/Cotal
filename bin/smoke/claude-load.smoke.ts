/**
 * The Claude Code plugin a release packs loads in a real Claude Code.
 *
 * It reads the plugin from the packed `cotal-ai` tarball, the bytes a release publishes, never the
 * working tree: `<pack>/cotal-ai-<version>.tgz`, its `package/seeded-connectors/claude`, copied into a
 * folder named after the plugin (`cotal`). Then, with the pinned Claude Code:
 *
 *  - load: `claude -p x --plugin-dir <plugin> --debug-file <file>` against a closed loopback endpoint and
 *    no credential. Claude Code writes one line per hooks module before any model call; the cell reads
 *    it and ends the process. Only "loaded" passes.
 *  - validate: `claude plugin validate <plugin>`. Its exit status also counts directory checks, so the
 *    cell grades only the count it prints after "Validating hooks".
 *  - red control: the same load on the plugin from the published cotal-ai 0.205.1, fetched from the
 *    registry and checked against the sha512 the pin file records for it before it is extracted. It must
 *    read "failed to load", or this Claude Code proves nothing and the run fails. A registry that cannot
 *    be reached, or a tarball that does not match, is NOT REACHED, never a pass.
 *
 * Inputs: CLAUDE_LOAD_PACK_DIR (a Changesets pack directory, whose publish-plan.json names the cotal-ai
 * tarball) and CLAUDE_LOAD_BIN (the
 * absolute path of the pinned `claude`). Either missing is NOT REACHED and a failure; `claude` is never
 * looked up on PATH. The pin is bin/smoke/claude-load-pin.json, and any other version is refused.
 *
 * Its own limits add up to 470 s at worst (version 30, each load 60 plus 10 to end it, each validate 90, the
 * control's fetch 120), under the job step's 10 minutes, so it always ends by its own limits and prints its summary.
 *
 * Prints fixed labels and counts only: nothing Claude Code or npm printed, no path, no URL.
 * A pack with no publish plan is NOT REACHED. A local run on a plain `pnpm pack` folder passes the suite's own
 * argument, `pnpm smoke:claude-load -- --plain-pack`; it then takes the one cotal-ai tarball unchecked and prints
 * that it is not the release check. The release workflow never passes it.
 *
 * Run: pnpm smoke:claude-load
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve as resolvePath } from "node:path";

const RED_CONTROL = "0.205.1";
const PLAIN_PACK = process.argv.slice(2).includes("--plain-pack");
const EXPECTED = 4;
const results: string[] = [];
let passed = 0, failed = 0;
const grade = (label: string, verdict: boolean | undefined, detail?: Record<string, string | number | boolean>): void => {
  const word = verdict === undefined ? "NOT REACHED" : verdict ? "PASS" : "FAIL";
  if (verdict === true) passed++;
  if (verdict === false) failed++;
  results.push(`${word} claude load: ${label}${verdict === true || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
  console.log(results.at(-1));
};
class NotReached extends Error {}
const notReached = (label: string, detail?: Record<string, string | number | boolean>): never => {
  grade(label, undefined, detail);
  throw new NotReached(label);
};

type PinFile = { claudeCode?: unknown; integrity?: Record<string, unknown>; redControl?: Record<string, unknown> };
const PINNED_PACKAGE = "@anthropic-ai/claude-code-linux-x64";
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const sha512Of = (file: string): string => `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;
// Set inside the try below, so a scratch folder that cannot be made is graded, not thrown with its path.
let root = "";
// Children get a closed environment: these names and nothing else of the runner's. The suite imports nothing
// from the workspace, so the job installs the root tooling alone; the telemetry names are written out here.
// Claude Code gets a scratch profile, no credential and a closed model endpoint, and the variables its
// documentation names for turning off updates, other nonessential traffic and the official marketplace
// install, the network it would reach besides the model; npm gets a scratch home and cache.
const claudeEnv = (config: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "", HOME: join(root, "home"), TMPDIR: join(root, "tmp"), CLAUDE_CONFIG_DIR: config,
  ANTHROPIC_AUTH_TOKEN: "mock", ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
  DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off",
});
const npmEnv = (cache: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "", HOME: join(root, "home"), npm_config_cache: cache, DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off",
});

/** The plugin from a packed cotal-ai tarball, copied into `<into>/cotal`. Undefined when the tarball holds none. */
function pluginFrom(tarball: string, into: string): string | undefined {
  const unpacked = join(into, "unpacked");
  mkdirSync(unpacked, { recursive: true });
  if (spawnSync("tar", ["-xzf", tarball, "-C", unpacked]).status !== 0) return undefined;
  const source = join(unpacked, "package", "seeded-connectors", "claude");
  if (!existsSync(join(source, ".claude-plugin", "plugin.json"))) return undefined;
  const plugin = join(into, "cotal");
  cpSync(source, plugin, { recursive: true, verbatimSymlinks: true });
  return plugin;
}

/** The packed cotal-ai tarball. A Changesets pack directory names it in publish-plan.json, relative to that
 *  directory, with the sha256 integrity Changesets recorded when it packed; the tarball must match it before it
 *  is extracted. Without a plan the pack is NOT REACHED, unless the run was started with `--plain-pack`: then a
 *  directory holding one top-level cotal-ai tarball is taken, which nothing records, and the run says so. */
function packedCotalAi(packDir: string): string {
  const planFile = join(packDir, "publish-plan.json");
  if (!existsSync(planFile)) {
    if (!PLAIN_PACK) notReached("setup (the pack holds its publish plan)");
    const tarballs = readdirSync(packDir).filter((name) => /^cotal-ai-\d+\.\d+\.\d+\.tgz$/.test(name));
    if (tarballs.length !== 1) notReached("setup (the pack holds one cotal-ai tarball)", { found: tarballs.length });
    console.log("claude load: the pack has no publish plan, so the candidate tarball was not integrity-checked; this run is not the release check");
    return join(packDir, tarballs[0]!);
  }
  const planDocument = ((): { plan?: unknown } | undefined => {
    try { return JSON.parse(readFileSync(planFile, "utf8")) as { plan?: unknown }; } catch { return undefined; }
  })();
  if (!planDocument) notReached("setup (the pack's publish plan is JSON)");
  const groups: unknown = planDocument?.plan;
  const entries = (Array.isArray(groups) ? groups.flat() : []) as ({ name?: unknown; tarball?: { path?: unknown; integrity?: unknown } } | null)[];
  const named = entries.filter((entry) => entry?.name === "cotal-ai");
  const only = named.length === 1 ? named[0]?.tarball : undefined;
  const namedPath = typeof only?.path === "string" ? resolvePath(packDir, only.path) : undefined;
  // Containment is judged on real paths, so a link inside the pack cannot name a file outside it.
  const path = namedPath !== undefined && existsSync(namedPath) ? realpathSync(namedPath) : undefined;
  const within = path === undefined ? "" : relative(realpathSync(packDir), path);
  const inside = path !== undefined && within !== "" && !within.startsWith("..") && !isAbsolute(within);
  if (!inside) notReached("setup (the publish plan names one cotal-ai tarball inside the pack)", { entries: named.length, present: path !== undefined });
  const recordedIntegrity = typeof only?.integrity === "string" && /^sha256-[A-Za-z0-9+/]{43}=$/.test(only.integrity) ? only.integrity : undefined;
  if (!recordedIntegrity) notReached("setup (the publish plan records the cotal-ai tarball's sha256 integrity)");
  if (`sha256-${createHash("sha256").update(readFileSync(path!)).digest("base64")}` !== recordedIntegrity)
    notReached("setup (the cotal-ai tarball matches the integrity its publish plan recorded)", { integrity: "mismatch" });
  console.log("claude load: the candidate tarball matched the integrity its publish plan recorded");
  return path!;
}

/** Claude Code's load verdict for the plugin's hooks module: read from its debug file, then the process is ended
 *  and its exit awaited, so its folder is not removed under it. Only the pid the suite holds is signalled. */
function loadVerdict(bin: string, plugin: string, scratch: string): Promise<"loaded" | "refused" | "no verdict"> {
  const config = join(scratch, "config"), debug = join(scratch, "debug.log");
  mkdirSync(config, { recursive: true });
  return new Promise((resolve) => {
    const child = spawn(bin, ["-p", "x", "--plugin-dir", plugin, "--debug-file", debug], { env: claudeEnv(config), cwd: scratch, stdio: "ignore" });
    let settled = false;
    const finish = (verdict: "loaded" | "refused" | "no verdict"): void => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(limit);
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return resolve(verdict);
      // A process that does not end on SIGKILL within 10 s is reported as no verdict rather than waited on.
      const stuck = setTimeout(() => resolve("no verdict"), 10_000);
      child.once("exit", () => { clearTimeout(stuck); resolve(verdict); });
      child.kill("SIGKILL");
    };
    const read = (): "loaded" | "refused" | undefined => {
      const lines = existsSync(debug) ? readFileSync(debug, "utf8").split("\n").filter((line) => /hooks module \S+ (?:loaded|failed to load)/.test(line)) : [];
      if (lines.some((line) => /failed to load/.test(line))) return "refused";
      return lines.length ? "loaded" : undefined;
    };
    const poll = setInterval(() => { const verdict = read(); if (verdict) finish(verdict); }, 200);
    const limit = setTimeout(() => finish(read() ?? "no verdict"), 60_000);
    child.once("error", () => finish("no verdict"));
    child.once("exit", () => finish(read() ?? "no verdict"));
  });
}

// Validate prints a "Validating <kind>: <file>" heading per file, then its "✘ Found <n> errors:" line at the
// same column, and closes with the directory checks, the "Provides:" and "Hosts" lists and a verdict line.
// A hooks section runs from its heading to the next of those, so the error line stays inside it.
const VALIDATE_BOUNDARY = /^(?=Validating |Provides:|Hosts|These plugin directory checks|\S+ Found \d+ (?:problems? the plugin directory|plugin directory)|\S+ Validation )/m;
const errorCount = (text: string): number => [...text.matchAll(/Found (\d+) errors?\b/g)].reduce((sum, match) => sum + Number(match[1]), 0);

/** `claude plugin validate`, graded by its hooks sections only: how many there are, the errors they report, and
 *  how many lines name a row "not under this plugin's name" (printed, not graded). A run that ended by a spawn
 *  error, a signal or its time limit gives no count, because its report may stop before a section's error line.
 *  Its exit status is not graded: validate exits 1 on the directory checks for both plugins. */
function validateHooks(bin: string, plugin: string, scratch: string): { ended: boolean; sections: number; hookErrors: number | undefined; allErrors: number; notUnderName: number } {
  const config = join(scratch, "config");
  mkdirSync(config, { recursive: true });
  const run = spawnSync(bin, ["plugin", "validate", plugin], { env: claudeEnv(config), cwd: scratch, encoding: "utf8", timeout: 90_000 });
  const ended = run.error === undefined && run.signal === null && run.status !== null;
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const sections = output.split(VALIDATE_BOUNDARY).filter((part) => /^Validating hooks/i.test(part));
  return {
    ended,
    sections: sections.length,
    hookErrors: ended && sections.length ? sections.reduce((sum, part) => sum + errorCount(part), 0) : undefined,
    allErrors: errorCount(output),
    notUnderName: output.split("\n").filter((line) => /not under this plugin'?s name/i.test(line)).length,
  };
}

/** The pin file, or undefined when it cannot be read as a JSON object. */
function readPin(): PinFile | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "claude-load-pin.json"), "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as PinFile : undefined;
  } catch { return undefined; }
}

try {
  if (process.platform !== "linux" && process.platform !== "darwin") notReached("setup (Linux or macOS)");
  // The job fetches the pinned program from the same file and checks its tarball against `integrity` before it
  // extracts anything; the suite does the same for the red control it fetches itself.
  const pinFile = readPin();
  if (!pinFile) notReached("setup (the pin file is a JSON object)");
  const pin = pinFile!.claudeCode;
  const controlIntegrity = String(pinFile!.redControl?.[`cotal-ai@${RED_CONTROL}`] ?? "");
  if (typeof pin !== "string" || !/^\d+\.\d+\.\d+$/.test(pin)) notReached("setup (the pin file names one Claude Code version)");
  if (!SHA512.test(String(pinFile!.integrity?.[PINNED_PACKAGE] ?? ""))) notReached("setup (the pin file records the sha512 integrity of the pinned Claude Code)");
  if (!SHA512.test(controlIntegrity)) notReached(`setup (the pin file records the sha512 integrity of cotal-ai ${RED_CONTROL})`);
  const bin = process.env.CLAUDE_LOAD_BIN, packDir = process.env.CLAUDE_LOAD_PACK_DIR;
  if (!bin || !isAbsolute(bin) || !existsSync(bin)) notReached("setup (CLAUDE_LOAD_BIN names the pinned claude)");
  if (!packDir || !isAbsolute(packDir) || !existsSync(packDir)) notReached("setup (CLAUDE_LOAD_PACK_DIR names the pack)");
  root = mkdtempSync(join(tmpdir(), "claude-load-"));
  for (const dir of ["home", "tmp", "version"]) mkdirSync(join(root, dir));
  const version = spawnSync(bin!, ["--version"], { env: claudeEnv(join(root, "version-config")), cwd: join(root, "version"), encoding: "utf8", timeout: 30_000 }).stdout?.trim().split(/\s/)[0];
  if (version !== pin) notReached("setup (the claude given is the pinned version)", { pinned: pin as string, matches: false });
  const candidate = pluginFrom(packedCotalAi(packDir!), join(root, "candidate"));
  if (!candidate) notReached("setup (the packed cotal-ai carries the Claude Code plugin)");

  const load = await loadVerdict(bin!, candidate!, join(root, "candidate"));
  grade("the packed plugin's hooks module loads", load === "loaded", { verdict: load });

  const validated = validateHooks(bin!, candidate!, join(root, "candidate-validate"));
  console.log(`claude load: validate hooks sections for the packed plugin: ${validated.sections}, errors in the whole report: ${validated.allErrors}`);
  console.log(`claude load: validate rows not under this plugin's name: ${validated.notUnderName}`);
  grade("validate reports no hooks error for the packed plugin", validated.hookErrors === undefined ? undefined : validated.hookErrors === 0,
    { hookErrors: validated.hookErrors ?? (validated.ended ? "not found" : "no verdict") });

  // The red control: a published release whose hooks module Claude Code refuses, fetched from the registry.
  const control = join(root, "control");
  mkdirSync(control, { recursive: true });
  // Its own npm cache, so the fetch writes nothing shared and reads nothing another run left.
  const fetched = spawnSync("npm", ["pack", `cotal-ai@${RED_CONTROL}`, "--pack-destination", control, "--ignore-scripts", "--silent"],
    { env: npmEnv(join(root, "control-npm-cache")), cwd: control, encoding: "utf8", timeout: 120_000 });
  const controlTarball = readdirSync(control).find((name) => name === `cotal-ai-${RED_CONTROL}.tgz`);
  const unchecked = fetched.status !== 0 || !controlTarball ? "unreachable or refused"
    : sha512Of(join(control, controlTarball)) !== controlIntegrity ? "mismatch" : undefined;
  if (unchecked) {
    grade(`red control: the ${RED_CONTROL} plugin's hooks module is refused`, undefined, unchecked === "mismatch" ? { integrity: unchecked } : { registry: unchecked });
    grade(`red control: validate reports a hooks error for ${RED_CONTROL}`, undefined);
  } else {
    const plugin = pluginFrom(join(control, controlTarball!), join(control, "plugin"));
    if (!plugin) notReached(`red control: setup (the ${RED_CONTROL} tarball carries the plugin)`);
    const refused = await loadVerdict(bin!, plugin!, join(control, "load"));
    grade(`red control: the ${RED_CONTROL} plugin's hooks module is refused`, refused === "refused", { verdict: refused });
    const controlValidate = validateHooks(bin!, plugin!, join(control, "validate"));
    console.log(`claude load: validate hooks sections for ${RED_CONTROL}: ${controlValidate.sections}, errors in the whole report: ${controlValidate.allErrors}`);
    grade(`red control: validate reports a hooks error for ${RED_CONTROL}`, controlValidate.hookErrors === undefined ? undefined : controlValidate.hookErrors > 0,
      { hookErrors: controlValidate.hookErrors ?? (controlValidate.ended ? "not found" : "no verdict") });
  }
} catch (error) {
  if (!(error instanceof NotReached)) grade("the cells ran to their end", false, { error: (error as Error).name });
} finally {
  try { if (root) rmSync(root, { recursive: true, force: true }); } catch { console.log("claude load: the scratch folder could not be removed"); }
}
const complete = passed === EXPECTED && failed === 0 && results.length === EXPECTED;
console.log(`claude load: ${passed}/${EXPECTED} graded lines passed${complete ? "" : `; ${passed} passed, ${failed} failed, ${results.length - passed - failed} not reached`}`);
process.exitCode = complete ? 0 : 1;
