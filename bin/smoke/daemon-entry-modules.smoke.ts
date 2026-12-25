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
 * the command package, the auth provider and the daemons' process rows. The rest of the command
 * package and the modules that run the daemons and start terminals stay out. The rows must be the
 * same as the whole CLI's: a refusal names the daemons a space has from them.
 *
 * Requires the binary built (`pnpm --filter cotal-ai... build`); `pnpm smoke:daemon-entry-modules`
 * builds first.
 *
 * Run: pnpm smoke:daemon-entry-modules
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";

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
function loads(...words: string[]): { status: number | null; stderr: string; loaded: string[] } {
  return loadsWith({}, ...words);
}
/** {@link loads} with these files in the config folder. */
function loadsWith(files: Record<string, unknown>, ...words: string[]): ReturnType<typeof loads> {
  const run = join(dir, String(runs++));
  for (const sub of ["root", "home", "config/cotal/extensions"]) mkdirSync(join(run, sub), { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(run, "config", "cotal", name), JSON.stringify(body));
  const log = join(run, "loaded.txt");
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(join(dir, "register.mjs")).href, BIN, ...words, "--not-an-option"], {
    cwd: join(run, "root"), encoding: "utf8", timeout: 120_000,
    env: smokeTelemetryEnv({ ...env, COTAL_HOME: join(run, "home"), XDG_CONFIG_HOME: join(run, "config"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", ENTRY_MODULE_LOG: log }),
  });
  return { status: r.status, stderr: r.stderr ?? "", loaded: existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [] };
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
for (const word of ["who", "ps", "send", "history", "h", "whoami", "stop", "input"]) {
  const r = loads(word);
  check(`${word} resolves its own command with the auth provider, without the command surface or a module that runs a daemon`,
    r.status !== 0 && r.stderr.includes("Unknown option '--not-an-option'") && r.stderr.includes(`cotal ${word === "h" ? "history" : word}`)
      && REPEATED_LOADS.every((tail) => has(r.loaded, tail)) && !repeatedAbsent.some((tail) => has(r.loaded, tail))
      && r.loaded.length < whole.loaded.length,
    { status: r.status, stderr: r.stderr.slice(0, 300), loaded: r.loaded.length, whole: whole.loaded.length, extra: repeatedAbsent.filter((tail) => has(r.loaded, tail)) });
}
// The whole surface knows every built-in name, so it has to load where an extension's command may have one.
const installed = (entry: Record<string, unknown>, command: string) => ({ "extensions/extensions.json": { extensions: [{ pkg: "entry-probe", spec: "entry-probe@1.0.0", version: "1.0.0", commands: [{ name: command, summary: "Test a command" }], ...entry }] } });
for (const [what, files] of [
  ["an installed extension with a command", installed({}, "status")],
  ["a built-in extension with a command this release does not declare", installed({ source: "seeded" }, "status")],
  ["an unfinished extension install", { ".extensions-promotion.json": {} }],
] as const) {
  const r = loadsWith(files, "who");
  check(`who with ${what} loads the whole CLI`, CLI_SURFACE.every((tail) => has(r.loaded, tail)),
    { status: r.status, stderr: r.stderr.slice(0, 300), missing: CLI_SURFACE.filter((tail) => !has(r.loaded, tail)) });
}
const dashboard = loadsWith(installed({ source: "seeded" }, "__service-web"), "who");
check("who with the built-in dashboard still loads its own command only", has(dashboard.loaded, "/cli/dist/repeated.js") && !repeatedAbsent.some((tail) => has(dashboard.loaded, tail)),
  { status: dashboard.status, stderr: dashboard.stderr.slice(0, 300), extra: repeatedAbsent.filter((tail) => has(dashboard.loaded, tail)) });
/** The process rows and presets registered once these modules are imported from the binary's folder. */
const rows = (modules: string[]): string[] => {
  const script = `for (const m of ${JSON.stringify(modules)}) await import(m); const { registry } = await import("@cotal-ai/core"); console.log(JSON.stringify(registry.all().filter((e) => e.kind === "local-process" || e.kind === "service-preset").map((e) => e.kind + " " + e.name).sort())); process.exit(0);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: join(BIN, "..", ".."), encoding: "utf8", timeout: 120_000, env: smokeTelemetryEnv({ ...env, COTAL_HOME: join(dir, "rows-home"), XDG_CONFIG_HOME: join(dir, "rows-config") }) });
  return r.status === 0 ? JSON.parse(r.stdout) as string[] : [`failed: ${r.stderr.slice(0, 300)}`];
};
const allRows = rows(["@cotal-ai/cli", "@cotal-ai/manager", "@cotal-ai/delivery", "@cotal-ai/runtime", "@cotal-ai/auth"]);
const repeatedRows = rows(["@cotal-ai/cli/repeated", "@cotal-ai/manager/service-adapter", "@cotal-ai/delivery/service-adapter", "@cotal-ai/auth/service-adapter"]);
check("the adapters a repeated command loads register every process row and preset of the whole CLI",
  allRows.includes("local-process delivery") && JSON.stringify(repeatedRows) === JSON.stringify(allRows), { allRows, repeatedRows });

finish();
