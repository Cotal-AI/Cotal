/**
 * A daemon entry loads its own command's modules, not the whole CLI.
 *
 * `bin/run.ts` declares each daemon entry to the registry as a provider: the surfaces its command
 * and its run need. The built binary runs every entry with a module hook that logs each module the
 * process loads, and an option the entry does not take, so the run ends at the command's own usage
 * refusal before any effect. That refusal names the entry, which proves the command was resolved.
 * The log must then hold the entry's own surface and no module of the CLI's command surface, the
 * other daemons' surfaces or the docs. `version` is the positive control: it loads the whole CLI,
 * so the hook sees the modules the entries do not load, and every entry loads fewer.
 *
 * The root reads the command word as the dispatcher does. A service the controller starts with
 * colour off has `--no-color` before its entry word and still loads only its own surfaces, and a
 * daemon word after any other flag is not the command word, so that run loads the whole CLI.
 *
 * The commands an agent or a script repeats (`who`, `ps`, `send` and others) load their own part of
 * the command package, the auth provider and the daemons' process rows. The command modules and the
 * daemon modules listed below stay out. The auth provider itself loads `callout.js`, so that one is
 * not on the list. The rows must be the same as the whole CLI's: a refusal names the daemons a space
 * has from them.
 *
 * An installed extension with a command no built-in extension ships makes these commands load the
 * whole CLI, because only that holds every built-in name. The receipt must name the collision, also
 * when an unfinished install brings the extension in during the same start.
 *
 * The CLI and delivery packages register what their own module names in one batch, so an import that
 * is refused for one name leaves none of those behind. What an imported module registers for itself
 * is there before the batch, and stays.
 *
 * Requires the binary built (`pnpm --filter cotal-ai... build`); `pnpm smoke:daemon-entry-modules`
 * builds first.
 *
 * Run: pnpm smoke:daemon-entry-modules
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { SEEDED_EXTENSIONS } from "@cotal-ai/workspace";

const BIN = join(import.meta.dirname, "..", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}
const { check, finish } = createSuite();
const dir = mkdtempSync(join(tmpdir(), "cotal-daemon-entry-modules-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, "hooks.mjs"), `import { appendFileSync } from "node:fs";\nexport async function load(url, context, next) { appendFileSync(process.env.ENTRY_MODULE_LOG, url + "\\n"); return next(url, context); }\n`);
writeFileSync(join(dir, "register.mjs"), `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(join(dir, "hooks.mjs")).href)});\n`);
// A seat's COTAL_* would point the run at a live mesh, so none reaches the child.
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));

let runs = 0;
/** The modules `cotal <words> --not-an-option` loads, and how it ended. */
function loads(...words: string[]): { status: number | null; stdout: string; stderr: string; loaded: string[] } {
  return loadsWith(() => {}, ...words);
}
/** {@link loads} after `prepare` has written to the config folder. */
function loadsWith(prepare: (config: string) => void, ...words: string[]): ReturnType<typeof loads> {
  const run = join(dir, String(runs++));
  for (const sub of ["root", "home", "config/cotal/extensions"]) mkdirSync(join(run, sub), { recursive: true });
  prepare(join(run, "config", "cotal"));
  const log = join(run, "loaded.txt");
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(join(dir, "register.mjs")).href, BIN, ...words, "--not-an-option"], {
    cwd: join(run, "root"), encoding: "utf8", timeout: 120_000,
    env: smokeTelemetryEnv({ ...env, COTAL_HOME: join(run, "home"), XDG_CONFIG_HOME: join(run, "config"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", ENTRY_MODULE_LOG: log }),
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", loaded: existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [] };
}
const has = (loaded: readonly string[], tail: string) => loaded.some((url) => url.endsWith(tail));

// Modules only the whole CLI loads: the base command surface and its commands, the other daemon
// surfaces, the workflow-run operator surface's commands and the docs command.
const CLI_SURFACE = ["/cli/dist/index.js", "/cli/dist/commands/up.js", "/cli/dist/commands/spawn.js", "/cli/dist/lib/service-presets.js", "/bin/dist/docs.js", "/bin/dist/daemon/command.js"];
const SURFACES = { manager: "/manager/dist/index.js", delivery: "/delivery/dist/index.js", auth: "/auth/dist/index.js", runtime: "/runtime/dist/index.js", unit: "/cli/dist/service-unit.js" };
type Surface = keyof typeof SURFACES;
// Each entry, and the surfaces it loads: its own, the auth provider's, and for the manager the
// workflow run host's.
const ENTRIES: [string, Surface[]][] = [
  ["supervise", ["manager", "auth", "runtime"]], ["__daemon-manager", ["manager", "auth", "runtime"]], ["__service-manager", ["manager", "auth", "runtime"]],
  ["__machine-manager", ["manager", "auth", "runtime"]],
  ["deliver", ["delivery", "auth"]], ["__daemon-deliver", ["delivery", "auth"]], ["__service-delivery", ["delivery", "auth"]],
  ["feedback-intake", ["delivery", "auth"]], ["__service-feedback-intake", ["delivery", "auth"]],
  ["auth-service", ["auth"]], ["__daemon-auth-service", ["auth"]], ["__service-auth", ["auth"]],
  ["__service-unit", ["unit"]],
];

const whole = loads("version");
check("control: the whole CLI's modules are in the log of a command it runs",
  whole.loaded.length > 0 && CLI_SURFACE.every((tail) => has(whole.loaded, tail)) && Object.values(SURFACES).filter((tail) => tail !== SURFACES.unit).every((tail) => has(whole.loaded, tail)),
  { loaded: whole.loaded.length, missing: CLI_SURFACE.filter((tail) => !has(whole.loaded, tail)) });

for (const [word, own] of ENTRIES) {
  const r = loads(word);
  check(`${word} resolves its own command: the refusal is its usage`, r.status !== 0 && r.stderr.includes("Unknown option '--not-an-option'") && r.stderr.includes(`cotal ${word}`), { status: r.status, stderr: r.stderr.slice(0, 300) });
  const absent = (Object.keys(SURFACES) as Surface[]).filter((name) => !own.includes(name)).map((name) => SURFACES[name]);
  check(`${word} loads ${own.join(", ")} and no other surface`,
    own.every((name) => has(r.loaded, SURFACES[name])) && ![...CLI_SURFACE, ...absent].some((tail) => has(r.loaded, tail)),
    { loaded: r.loaded.length, missing: own.filter((name) => !has(r.loaded, SURFACES[name])), extra: [...CLI_SURFACE, ...absent].filter((tail) => has(r.loaded, tail)) });
  check(`${word} loads fewer modules than the whole CLI (${r.loaded.length} of ${whole.loaded.length})`, r.loaded.length > 0 && r.loaded.length < whole.loaded.length, { loaded: r.loaded.length, whole: whole.loaded.length });
}

const noColor = loads("--no-color", "__service-manager");
check("--no-color before __service-manager: the refusal is its usage, and it loads manager, auth, runtime and no other surface",
  noColor.stderr.includes("Unknown option '--not-an-option'") && noColor.stderr.includes("cotal __service-manager") && ["manager", "auth", "runtime"].every((name) => has(noColor.loaded, SURFACES[name as Surface])) && ![...CLI_SURFACE, SURFACES.delivery, SURFACES.unit].some((tail) => has(noColor.loaded, tail)),
  { status: noColor.status, stderr: noColor.stderr.slice(0, 300), loaded: noColor.loaded.length });
const afterValueFlag = loads("--space", "__daemon-deliver");
check("a daemon word after --space is not the command word: that run loads the whole CLI",
  afterValueFlag.status !== 0 && CLI_SURFACE.every((tail) => has(afterValueFlag.loaded, tail)),
  { status: afterValueFlag.status, stderr: afterValueFlag.stderr.slice(0, 300), missing: CLI_SURFACE.filter((tail) => !has(afterValueFlag.loaded, tail)) });

const machine = loads("daemon");
check("machine daemon loads no Manager, delivery or runtime surface",
  has(machine.loaded, "/bin/dist/daemon/command.js") && ![SURFACES.manager, SURFACES.delivery, SURFACES.runtime].some((tail) => has(machine.loaded, tail)),
  { loaded: machine.loaded.length });

// A status read has to answer inside the caller's deadline. `run` loads the workflow surface and the
// auth provider module, not the auth package barrel or the rest of the CLI. `r` is the same command.
const runAbsent = [...CLI_SURFACE, SURFACES.manager, SURFACES.delivery, SURFACES.unit, SURFACES.auth];
for (const word of ["run", "r"]) {
  const run = loads(word);
  check(`${word} resolves run and loads runtime plus the auth provider, not the auth barrel or any other surface`,
    run.status !== 0 && run.stderr.includes("Unknown option '--not-an-option'") && run.stderr.includes("cotal run")
      && has(run.loaded, SURFACES.runtime) && has(run.loaded, "/auth/dist/provider.js")
      && !runAbsent.some((tail) => has(run.loaded, tail))
      && run.loaded.length > 0 && run.loaded.length < whole.loaded.length,
    { status: run.status, stderr: run.stderr.slice(0, 300), loaded: run.loaded.length, whole: whole.loaded.length, extra: runAbsent.filter((tail) => has(run.loaded, tail)) });
}

// The repeated commands hold every process row and preset the whole CLI holds, and load no daemon.
// They load the preset reader: `lib/broker-store-health.js` takes the broker's pidfile state from
// `commands/down.js`, which imports the service registry and its presets. So that module is left out of
// the absent list.
// Each package's own entry point is not enough: the rows come from another entry point, which could
// load the daemon on its own.
const DAEMON_MODULES = ["/manager/dist/manager.js", "/manager/dist/runtime/index.js", "/delivery/dist/delivery.js", "/delivery/dist/feedback-intake.js", "/auth/dist/service-host.js", "/auth/dist/service.js", "/auth/dist/callout-host.js"];
check("control: the build holds every daemon module a repeated command must not load", DAEMON_MODULES.every((tail) => existsSync(join(import.meta.dirname, "..", "..", "implementations", tail))),
  DAEMON_MODULES.filter((tail) => !existsSync(join(import.meta.dirname, "..", "..", "implementations", tail))));
// The binary itself has to load each package's rows. The comparison below only says that these hold them all.
const REPEATED_LOADS = ["/cli/dist/repeated.js", "/auth/dist/provider.js", ...["manager", "delivery", "auth"].map((name) => `/${name}/dist/service-adapter.js`)];
const repeatedAbsent = [...CLI_SURFACE.filter((tail) => !tail.endsWith("/service-presets.js")), ...Object.values(SURFACES).filter((tail) => tail !== SURFACES.unit), ...DAEMON_MODULES];
const aliases: Record<string, string> = { h: "history", s: "status" };
for (const word of ["who", "ps", "send", "history", "h", "whoami", "stop", "sleep", "wake", "input", "status", "s"]) {
  const r = loads(word);
  check(`${word} resolves its own command with the auth provider, without the command surface or a listed daemon module`,
    r.status !== 0 && r.stderr.includes("Unknown option '--not-an-option'") && r.stderr.includes(`cotal ${aliases[word] ?? word}`)
      && REPEATED_LOADS.every((tail) => has(r.loaded, tail)) && !repeatedAbsent.some((tail) => has(r.loaded, tail))
      && r.loaded.length < whole.loaded.length,
    { status: r.status, stderr: r.stderr.slice(0, 300), loaded: r.loaded.length, whole: whole.loaded.length, extra: repeatedAbsent.filter((tail) => has(r.loaded, tail)) });
}
const WEB = SEEDED_EXTENSIONS.web!;
/** Writes the inventory of an extensions folder with one package that has these commands. */
const inventory = (folder: string, pkg: string, ...commands: string[]): void =>
  writeFileSync(join(folder, "extensions.json"), JSON.stringify({ extensions: [{ pkg, spec: `${pkg}@1.0.0`, version: "1.0.0", ...(pkg === WEB.pkg ? { source: "seeded" } : {}), commands: commands.map((name) => ({ name, summary: "Test a command" })) }] }));
const identity = (path: string) => { const { dev, ino, birthtimeMs } = lstatSync(path); return { dev: String(dev), ino: String(ino), birth: birthtimeMs }; };
/** An install that stopped after its journal was written: the live inventory has no command, the finished one has `status`. */
const unfinished = (config: string): void => {
  const root = join(config, "extensions"), stage = join(config, ".extensions.stage-abc123.ready"), old = join(config, ".extensions.rollback-0011223344556677");
  mkdirSync(stage);
  inventory(root, "entry-probe");
  inventory(stage, "entry-probe", "status");
  writeFileSync(join(config, ".extensions-promotion.json"), JSON.stringify({ v: 1, root, stage, old, stageIdentity: identity(stage), oldIdentity: identity(root) }), { mode: 0o600 });
};
const collides = (pkg: string) => `command "status" is provided by both this CLI and extension ${pkg}@1.0.0 - the built-in wins`;
// Only the whole surface knows every built-in name, so it has to load where an extension's command may have one.
for (const [what, pkg, prepare] of [
  ["an installed extension that has a built-in's name", "entry-probe", (config: string) => inventory(join(config, "extensions"), "entry-probe", "status")],
  ["a built-in extension that has another built-in's name", WEB.pkg, (config: string) => inventory(join(config, "extensions"), WEB.pkg, ...WEB.commands, "status")],
  ["an unfinished install that brings such an extension", "entry-probe", unfinished],
] as const) {
  let journal = "";
  const r = loadsWith((config) => { prepare(config); journal = join(config, ".extensions-promotion.json"); }, "who", "--json");
  const warnings = (JSON.parse(r.stdout || "{}") as { warnings?: { code: string; message: string }[] }).warnings ?? [];
  check(`who with ${what} loads the whole CLI, and its receipt names the collision`,
    CLI_SURFACE.every((tail) => has(r.loaded, tail)) && warnings.some((w) => w.code === "EXTENSION_COMMAND_COLLISION" && w.message.includes(collides(pkg))) && !existsSync(journal),
    { status: r.status, stdout: r.stdout.slice(0, 600), stderr: r.stderr.slice(0, 300), missing: CLI_SURFACE.filter((tail) => !has(r.loaded, tail)) });
}
const dashboard = loadsWith((config) => inventory(join(config, "extensions"), WEB.pkg, ...WEB.commands), "who");
check("who with the built-in dashboard still loads its own command only", WEB.commands.length > 0 && dashboard.stderr.includes("Unknown option '--not-an-option'") && has(dashboard.loaded, "/cli/dist/repeated.js") && !repeatedAbsent.some((tail) => has(dashboard.loaded, tail)),
  { status: dashboard.status, stderr: dashboard.stderr.slice(0, 300), extra: repeatedAbsent.filter((tail) => has(dashboard.loaded, tail)) });
/** Every entry registered once these modules are imported from the binary's folder, as `kind name`. A `taken` command
 *  is registered first, and the refusal its import gets is the first line. */
const registered = (modules: string[], taken?: string): string[] => {
  const script = `const { registry } = await import("@cotal-ai/core"); const lines = [];
    ${taken === undefined ? "" : `registry.register({ kind: "command", name: ${JSON.stringify(taken)}, summary: "", run() {} });`}
    for (const m of ${JSON.stringify(modules)}) await import(m).catch((error) => { if (${taken === undefined}) throw error; lines.push(error.message); });
    console.log(JSON.stringify([...lines, ...registry.all().map((e) => e.kind + " " + e.name).sort()])); process.exit(0);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: join(BIN, "..", ".."), encoding: "utf8", timeout: 120_000, env: smokeTelemetryEnv({ ...env, COTAL_HOME: join(dir, "rows-home"), XDG_CONFIG_HOME: join(dir, "rows-config") }) });
  return r.status === 0 ? JSON.parse(r.stdout) as string[] : [`failed: ${r.stderr.slice(0, 300)}`];
};
const rows = (modules: string[]): string[] => registered(modules).filter((line) => /^(local-process|service-preset|failed:) /.test(line));
const allRows = rows(["@cotal-ai/cli", "@cotal-ai/manager", "@cotal-ai/delivery", "@cotal-ai/runtime", "@cotal-ai/auth"]);
const repeatedRows = rows(["@cotal-ai/cli/repeated", "@cotal-ai/manager/service-adapter", "@cotal-ai/delivery/service-adapter", "@cotal-ai/auth/service-adapter"]);
check("the adapters a repeated command loads register every process row and preset of the whole CLI",
  allRows.includes("local-process delivery") && JSON.stringify(repeatedRows) === JSON.stringify(allRows), { allRows, repeatedRows });

// The binary imports the small entry point first and the package's own later. A composition imports only the package's
// own, and code that already holds the package can import the small one after it.
for (const [pkg, small, own] of [
  ["@cotal-ai/cli", "@cotal-ai/cli/repeated", ["command who", "command up", "local-process nats", "local-process manager", "local-process auth"]],
  ["@cotal-ai/delivery", "@cotal-ai/delivery/service-adapter", ["command deliver", "command __service-delivery", "local-process delivery", "service-preset delivery", "service-preset feedback-intake"]],
] as const) {
  const alone = registered([pkg]);
  check(`${pkg} after ${small} registers the same entries as ${pkg} alone`, own.every((line) => alone.includes(line)) && JSON.stringify(registered([small, pkg])) === JSON.stringify(alone),
    { missing: own.filter((line) => !alone.includes(line)), alone: alone.length });
  const reversed = registered([pkg, small]);
  check(`${small} after ${pkg} is accepted and adds nothing`, JSON.stringify(reversed) === JSON.stringify(alone), { alone: alone.length, reversed: reversed.length, first: reversed[0] });
}
// What stays after a refusal: only what modules of the package register for themselves when they load.
const loading = ["command __service-exec-endpoint", "local-process exec-endpoint-service", "local-process nats-broker", "service-preset broker", "service-preset exec-endpoint", "space-catalog-consumer workspace"];
for (const [entry, taken, before] of [
  ["@cotal-ai/cli", "status", [...loading, "command __service-unit"]],
  ["@cotal-ai/cli/repeated", "who", loading],
  ["@cotal-ai/delivery", "pending", ["artifact-store jetstream"]],
  ["@cotal-ai/delivery/service-adapter", "__service-delivery", []],
] as const) {
  const [message, ...left] = registered([entry], taken);
  check(`${entry} is refused where ${taken} is taken, and leaves none of its batch behind`,
    message === `extension already registered: command:${taken}` && JSON.stringify(left) === JSON.stringify([...before, `command ${taken}`].sort()), { message, left: left.slice(0, 20) });
}

finish();
