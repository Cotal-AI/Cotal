/**
 * The command kernel's entry, driven through the built binary in a fresh sandbox per invocation.
 *
 * Bare `cotal`, help and version read local metadata only, and every usage error is refused before
 * any effect: no connector seed, no config write. An alias resolves to the same command as its name
 * (help, refusal and parse), and a word that only prefixes a command selects nothing. A short flag
 * parses as its long form, and a wrong-case short flag or a missing value is refused. So is a flag typed
 * with a typographic dash, naming the dash and the flag; after `--`, or naming no flag, such a word is
 * an argument. A refusal on a
 * `✗` line escapes the control bytes of each word it quotes. `version --json`
 * writes one envelope, and a usage error under `--json` is one refusal envelope. A `--server` with a
 * user and password is refused by every command that takes one, and a `COTAL_SERVER` with one by the
 * manager, without repeating it. `--no-color` and
 * `--no-input` are accepted by every command in any position before `--`, once each. A command an
 * official extension adds, run or asked for help before that extension is added, names the package
 * to add. FORCE_COLOR with NO_COLOR prints no Node warning about the pair. The entry turns Maglev off
 * before the CLI loads, so a refused command starts almost no Maglev compile. A failing command prints
 * its stack under COTAL_DEBUG, and an empty value, `0`, `false` or `off`, in any case, leaves it off.
 * A folder given to `topology view -f`, `up -f`, `down -f`, `team check`, `team boot --dry-run` or
 * `team deploy` is refused by its path as a directory. Deployment and its dry run both identify
 * missing files and directories in text and JSON.
 * A signal while the CLI loads prints that the command did not begin and exits with that signal's
 * code, and an internal entry keeps Node's default signal exit.
 *
 * The aliases and short flags come from the registry the binary composes (the same imports as
 * `bin/run.ts`), and help must list each alias, so a new alias is covered without editing this file.
 * Each invocation gets its own COTAL_HOME and XDG_CONFIG_HOME with checkout seeding allowed, so "wrote
 * nothing" means the gate refused the seed, not that the sandbox could not seed: the positive control
 * is a real command that does seed.
 *
 * Run: pnpm smoke:cli-entry
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseCommandArgs, registry, type Command } from "@cotal-ai/core";
import { spaceSegment } from "@cotal-ai/workspace";
import "@cotal-ai/cli";
import "@cotal-ai/manager";
import "@cotal-ai/delivery";
import "@cotal-ai/runtime";
import "@cotal-ai/auth";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { DEFAULT_AGENT } from "../../implementations/cli/src/lib/default-persona.js";
import { readDocument } from "@cotal-ai/docs-content";

const REPO = join(import.meta.dirname, "..", "..");
const BIN = join(REPO, "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

const { check, finish } = createSuite();
process.env.DO_NOT_TRACK = "1";

// A supervising seat's COTAL_* (COTAL_SKIP_CONNECTOR_SEED above all) would suppress the seed under
// test, so the host's are scrubbed and checkout seeding is opted in deliberately.
const HOST_ENV: Record<string, string | undefined> = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_")));
const cleanup: string[] = [];
process.on("exit", () => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number;
  stdout: string;
  stderr: string;
  /** Entries the run created under `<XDG_CONFIG_HOME>/cotal`. */
  wrote: string[];
}

/** One invocation in a fresh sandbox. `prepare` runs against its COTAL_HOME first. */
function cotal(args: string[], prepare?: (cotalHome: string) => void, extraEnv: Record<string, string> = {}): Run {
  const root = mkdtempSync(join(tmpdir(), "cotal-entry-root-"));
  const cfg = mkdtempSync(join(tmpdir(), "cotal-entry-cfg-"));
  const cotalHome = join(root, "home");
  cleanup.push(root, cfg);
  mkdirSync(cotalHome, { recursive: true });
  // Catalog commands resolve a prepared space's project without starting a broker.
  if (args[0] === "persona" || args[0] === "personas") {
    mkdirSync(join(cotalHome, "prepared"), { recursive: true });
    writeFileSync(join(cotalHome, "prepared", `${spaceSegment("entry")}.json`), JSON.stringify({ space: "entry", root, ts: "2026-10-23T00:00:00.000Z" }));
  }
  prepare?.(cotalHome);
  const sandbox = recordSmokeSandbox({ root, cotalHome, xdgConfigHome: cfg });
  const options = {
    cwd: root,
    env: { ...HOST_ENV, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1", NO_COLOR: "1", ...extraEnv },
    encoding: "utf8" as const,
    timeout: 300_000,
  };
  assertSmokeSandboxDown(sandbox, args, options);
  const r = spawnSync("node", [BIN, ...args], options);
  const written = join(cfg, "cotal");
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", wrote: existsSync(written) ? readdirSync(written).sort() : [] };
}

const shown = (r: Run) => ({ status: r.status, stdout: r.stdout.slice(0, 300), stderr: r.stderr.slice(0, 300), wrote: r.wrote });
const same = (a: Run, b: Run) => a.status === b.status && a.stdout === b.stdout && a.stderr === b.stderr;

/** A run that printed to stdout, exited 0 and wrote nothing. */
function local(name: string, r: Run): void {
  check(name, r.status === 0 && r.stdout.length > 0 && r.wrote.length === 0, shown(r));
}

/** A usage refusal: exit 1, the reason on stderr, nothing on stdout that a script could source, and
 *  nothing written. */
function refused(name: string, r: Run, reason: RegExp): void {
  check(name, r.status === 1 && reason.test(r.stderr) && r.wrote.length === 0, shown(r));
}

/** Skips the connector seed, for runs whose question is not whether they seed. */
const noSeed = { COTAL_SKIP_CONNECTOR_SEED: "1" };

function personaReadAcl(): void {
  for (const [label, field, expected] of [
    ["omitted", "", "general"],
    ["empty", "allowSubscribe: []\n", "general"],
    ["explicit", "allowSubscribe: [general, review]\n", "general, review"],
  ]) {
    const result = cotal(["persona", "show", "reader", "--plain"], home => {
      const agents = join(home, "..", ".cotal", "agents");
      mkdirSync(agents, { recursive: true });
      writeFileSync(join(agents, "reader.md"), `---\nname: reader\nsubscribe: [general]\n${field}---\n`);
    }, noSeed);
    check(`persona show reports effective read channels with ${label} allowSubscribe`,
      result.status === 0 && /^  Read: +(.+)$/m.exec(result.stdout)?.[1] === expected, shown(result));
  }
}

function personaRepair(): void {
  const original = "---\nname: broken\nrole: 42\n---\nBefore repair.\n";
  const repaired = original.replace("role: 42", "role: check");
  for (const [action, replacement, exit] of [["repair", repaired, 0], ["invalid", original.replace("role: 42", "role: 43"), 0], ["cancel", repaired, 1]] as const) {
    let file = "", marker = "";
    const result = cotal(["persona", "edit", "broken", "--json"], home => {
      const agents = join(home, "..", ".cotal", "agents");
      mkdirSync(agents, { recursive: true });
      file = join(agents, "broken.md");
      marker = join(home, "..", "opened-draft");
      writeFileSync(file, original);
      writeFileSync(join(home, "..", "editor.sh"), `#!/bin/sh\nset -eu\ncmp "$1" .cotal/agents/broken.md\nprintf '%s\\n' "$1" > opened-draft\nprintf '%s' '${replacement}' > "$1"\nexit ${exit}\n`, { mode: 0o755 });
    }, { ...noSeed, VISUAL: "./editor.sh", EDITOR: "./editor.sh" });
    const draft = existsSync(marker) ? readFileSync(marker, "utf8").trim() : undefined;
    const privateDraft = draft !== undefined && draft !== file && dirname(draft).startsWith(join(tmpdir(), "cotal-persona-"));
    if (privateDraft) cleanup.push(dirname(draft));
    const draftHandled = privateDraft && (action === "repair" ? !existsSync(draft) : existsSync(draft) && readFileSync(draft, "utf8") === replacement);
    const outcome = action === "repair" ? result.status === 0 && result.stdout.includes('"kind":"persona-written"') :
      action === "invalid" ? result.status === 1 && result.stdout.includes('"code":"SCHEMA_INVALID"') :
      result.status === 0 && result.stdout.includes('"code":"USER_CANCELLED"');
    check(`persona edit can ${action === "invalid" ? "reject an invalid draft of" : action} a malformed definition`,
      draftHandled && outcome && readFileSync(file, "utf8") === (action === "repair" ? repaired : original), shown(result));
  }
}

personaReadAcl();
personaRepair();

const commands = registry.all<Command>("command");
const aliases = commands.flatMap((cmd) => (cmd.aliases ?? []).map((alias) => ({ alias, cmd })));

// ── Bare entry ─────────────────────────────────────────────────────────────────────────────────────
{
  const fresh = cotal([]);
  local("bare cotal prints the entry screen and writes nothing", fresh);
  check("a fresh machine is pointed to sign-in and setup", /^No space is selected\.$/m.test(fresh.stdout) && /^Start here\n  (?:pnpm )?cotal login  [^\n]*\n  (?:pnpm )?cotal setup  /m.test(fresh.stdout), shown(fresh));
  check("the entry screen names common commands and where the rest are", /^Everyday\n  (?:pnpm )?cotal ps  /m.test(fresh.stdout) && /^More\n  (?:pnpm )?cotal help  /m.test(fresh.stdout), shown(fresh));
  const ghost = cotal([], (home) => writeFileSync(join(home, "current-mesh"), "ghost\n"));
  local("bare cotal with a selected space writes nothing", ghost);
  check("the entry screen names the selected space, and says when it is not recorded here", ghost.stdout.startsWith("ghost · not recorded · "), shown(ghost));
  // A prepared space starts with `up`; spawn refuses on it until then.
  const prepare = (cotalHome: string, space: string, root: string): void => {
    mkdirSync(join(cotalHome, "prepared"), { recursive: true });
    writeFileSync(join(cotalHome, "prepared", `${spaceSegment(space)}.json`), JSON.stringify({ space, root, ts: "2026-10-23T00:00:00.000Z" }));
  };
  const prepareSelection = (home: string): void => {
    const project = join(dirname(home), "project"), alternate = join(dirname(home), "alternate");
    mkdirSync(project, { mode: 0o700 });
    mkdirSync(alternate, { mode: 0o700 });
    prepare(home, "planned", project);
    prepare(home, "alternate", alternate);
    writeFileSync(join(home, "current-mesh"), "planned\n");
  };
  const elsewhere = cotal([], prepareSelection);
  local("bare cotal with a prepared space selected writes nothing", elsewhere);
  check("a selected prepared space is started from its folder",
    elsewhere.stdout.startsWith("planned · prepared · ") && /^Start here\n  (?:pnpm )?cotal up --root \S+\/project +Start this space$/m.test(elsewhere.stdout) && !elsewhere.stdout.includes("cotal spawn"), shown(elsewhere));
  const elsewhereHelp = cotal(["--help"], prepareSelection);
  const spaceActions = /^Start here\n(?: {2}[^\n]+\n)* {2}((?:pnpm )?cotal) space +List the spaces on this machine\n {2}\1 use <name> +Switch to another space\n\n/m;
  check("bare cotal and --help show how to list spaces and switch when a prepared space is selected",
    [elsewhere, elsewhereHelp].every((r) => r.status === 0 && spaceActions.test(r.stdout)), { entry: shown(elsewhere), help: shown(elsewhereHelp) });
  const here = cotal([], (home) => {
    mkdirSync(join(dirname(home), ".cotal"));
    prepare(home, "planned", dirname(home));
  });
  local("bare cotal in a prepared folder writes nothing", here);
  check("the space prepared in this folder is named and started here, with nothing selected",
    here.stdout.startsWith("planned · prepared here · ") && /^Start here\n  (?:pnpm )?cotal up +Start this space$/m.test(here.stdout) && !here.stdout.includes("No space is selected"), shown(here));
  // A space this machine started records its root, as `up` does, and stops being a prepared one.
  const register = (cotalHome: string, space: string, root: string): void => {
    mkdirSync(join(cotalHome, "meshes"), { recursive: true });
    writeFileSync(join(cotalHome, "meshes", `${spaceSegment(space)}.json`), JSON.stringify({ space, server: "nats://127.0.0.1:1", root, mode: "open", origin: "up", ts: "2026-10-23T00:00:00.000Z" }));
  };
  const running = cotal([], (home) => {
    mkdirSync(join(dirname(home), ".cotal"));
    register(home, "live", dirname(home));
  });
  local("bare cotal in a started space's folder writes nothing", running);
  check("the space started in this folder leads, with nothing selected, and setup is not the first step",
    running.stdout.startsWith("live · local · ") && /^Start here\n  (?:pnpm )?cotal spawn +Open your default agent$/m.test(running.stdout) && !running.stdout.includes("No space is selected"), shown(running));
  const away = cotal([], (home) => register(home, "live", join(dirname(home), "project")));
  local("bare cotal outside any space's folder writes nothing", away);
  check("with spaces on the machine but none selected or here, it names use and space instead of setup",
    /^No space is selected\.$/m.test(away.stdout) && /^Start here\n  (?:pnpm )?cotal use <name> +Choose the space commands use\n  (?:pnpm )?cotal space +List the spaces on this machine$/m.test(away.stdout) && !away.stdout.includes("cotal setup  Choose"), shown(away));
}

// ── Help ───────────────────────────────────────────────────────────────────────────────────────────
{
  const help = cotal(["help"]);
  local("help prints the command list and writes nothing", help);
  check("--help and -h print the same list", same(help, cotal(["--help"])) && same(help, cotal(["-h"])));
  // The entry screen leads and every command group follows it, with no flag to ask for them.
  const everyday = help.stdout.search(/^Everyday$/m), setup = help.stdout.search(/^Setup$/m);
  check("help lists every command group under the entry screen, and no hidden command",
    everyday !== -1 && setup > everyday && /^\s+send\s/m.test(help.stdout) && /^\s+endpoint, ep\s/m.test(help.stdout)
      && !/^\s+start\b/m.test(help.stdout) && !help.stdout.includes("--all"), shown(help));
  // A legacy command hidden from help says so on its own help page, naming what replaces it in the
  // words of its docs/cli-usage.mdx row.
  const legacyRows = [...(await readDocument(join(REPO, "docs", "cli-usage.mdx"))).markdown.matchAll(/^\| [^|]+ \| \[`([a-z-]+)`\]\([^)]*\) \| Legacy, hidden from `cotal help`: [^|]*; ([^;|]+ replaces? it) \|$/gm)];
  check("docs/cli-usage.mdx names what replaces each of the ten hidden legacy commands", legacyRows.length === 10, legacyRows.map((row) => row[1]));
  for (const [, name, replacement] of legacyRows) {
    const page = cotal([name!, "--help"]), words = page.stdout.split(/\s+/).join(" ");
    check(`${name} is not listed, and its --help says it is legacy and ${replacement}`, !new RegExp(`^\\s+${name}\\b`, "m").test(help.stdout)
      && page.status === 0 && words.includes("(legacy) ") && words.includes(replacement!), shown(page));
  }
  // A command its docs call plumbing, which spawned agents exec, is left out and still answers.
  const bearerHelp = cotal(["help", "agent-bearer"]);
  check("help leaves out agent-bearer, and its own help still prints", !/^\s+agent-bearer\b/m.test(help.stdout)
    && bearerHelp.status === 0 && bearerHelp.stdout.includes("cotal agent-bearer"), shown(bearerHelp));
  // `--all`, which scripts written before help listed every command still pass, changes nothing and
  // is offered nowhere.
  const all = cotal(["help", "--all"]);
  local("help --all writes nothing", all);
  check("help --all prints the same list, and neither help help nor completion offers it", same(help, all)
    && !cotal(["help", "help"]).stdout.includes("--all") && !cotal(["__complete", "help", "--"]).stdout.includes("--all"), shown(all));
  for (const { alias, cmd } of aliases)
    check(`help lists alias ${alias} beside ${cmd.name}`, new RegExp(`^\\s+${cmd.name}(, [^ ]+)*, ${alias}(,|\\s)`, "m").test(help.stdout), shown(help));
  const spawnHelp = cotal(["help", "spawn"]);
  local("help spawn writes nothing", spawnHelp);
  check("command help shows the usage and the aliases", /^Usage\n  cotal spawn /m.test(spawnHelp.stdout) && /^Shorthands\n  cotal sp$/m.test(spawnHelp.stdout), shown(spawnHelp));
  check("help sp, spawn --help and sp -h print the same help", same(spawnHelp, cotal(["help", "sp"])) && same(spawnHelp, cotal(["spawn", "--help"])) && same(spawnHelp, cotal(["sp", "-h"])));
  const subHelp = cotal(["help", "ext", "remove"]);
  local("help ext remove writes nothing", subHelp);
  check("subcommand help names its path and alias", /^cotal ext remove$/m.test(subHelp.stdout) && /^Shorthands\n  cotal ext rm$/m.test(subHelp.stdout), shown(subHelp));
  check(
    "a subcommand resolves by alias and by its command's alias, in help and in --help",
    same(subHelp, cotal(["help", "x", "rm"])) && same(subHelp, cotal(["ext", "rm", "--help"])) && same(subHelp, cotal(["x", "remove", "-h"])),
  );
  const showHelp = cotal(["run", "show", "--help"]);
  check("run show usage puts --limit in the text alternative to --json",
    showHelp.status === 0 && showHelp.stdout.includes("[--json | [--plain] [--limit <n>]]"), shown(showHelp));
  check("run show help says its --limit cannot be combined with --json",
    /^  --limit <n>[^\n]*show:[^\n]*cannot be combined with --json/m.test(showHelp.stdout), shown(showHelp));
  refused("help of an unknown command is a usage error", cotal(["help", "nope"]), /unknown command: nope/);
  refused("help of an unknown subcommand is a usage error", cotal(["help", "ext", "nope"]), /cotal ext has no subcommand "nope"/);
  refused("help of a hidden internal subcommand is a usage error", cotal(["help", "ext", "__update-add"]), /cotal ext has no subcommand "__update-add"/);
  check("command help does not list a hidden subcommand", !cotal(["help", "ext"]).stdout.includes("__update-add"));
  refused("help of a hidden internal command is a usage error", cotal(["help", "__complete"]), /unknown command: __complete/);
  const serviceHelp = cotal(["service", "--help"]);
  const serviceListHelp = cotal(["help", "service", "list"]);
  check("both help forms for service list show the parent help without listing the hidden mode",
    serviceHelp.status === 0 && serviceHelp.stderr === "" && /^cotal service$/m.test(serviceHelp.stdout)
    && /^Commands$/m.test(serviceHelp.stdout) && !/^  list\s/m.test(serviceHelp.stdout)
    && same(serviceHelp, serviceListHelp) && same(serviceHelp, cotal(["service", "list", "--help"])), shown(serviceListHelp));
  // An official extension's command, before the extension is added, names the package to add.
  const linearAdd = /^✗ no installed extension provides command "linear" - install it with `cotal ext add @cotal-ai\/linear`$/m;
  refused("help linear without its extension names cotal ext add @cotal-ai/linear", cotal(["help", "linear"]), linearAdd);
  refused("linear without its extension names the same package", cotal(["linear", "serve", "acct"]), linearAdd);
  // `docs` reads its page names from the bundled docs, so completion offers them offline.
  const pages = cotal(["__complete", "docs", ""], undefined, noSeed);
  check("docs completes its page names", pages.status === 0 && ["spec", "lang", "architecture"].every((page) => new RegExp(`^${page}(\\t|$)`, "m").test(pages.stdout)) && !/^--/m.test(pages.stdout), shown(pages));
  // A subcommand alias reaches the command as its canonical word. Skip the seed so the run
  // reaches `ext remove` and reports that the requested package is already absent.
  const removeByAlias = cotal(["x", "rm", "not-installed"], undefined, noSeed);
  check(
    "ext rm runs ext remove",
    removeByAlias.status === 0 && /already absent/.test(removeByAlias.stdout) && same(removeByAlias, cotal(["ext", "remove", "not-installed"], undefined, noSeed)),
    shown(removeByAlias),
  );
  const seedHelp = cotal(["x", "seed", "--help"]);
  local("ext seed --help through the alias prints help and writes nothing", seedHelp);
  // After `--` every word is text, so `-h` there is not a help request.
  refused("-h after -- is a word, not a help request", cotal(["ext", "--", "-h"]), /cotal ext has no subcommand "-h"/);
  refused("ext seed -- -h is a usage error, not help", cotal(["ext", "seed", "--", "-h"]), /cotal ext seed takes no operands/);
}

// ── Version ────────────────────────────────────────────────────────────────────────────────────────
{
  const version = cotal(["version"]);
  local("version writes nothing", version);
  check("version prints the binary version", /^cotal-ai \d+\.\d+\.\d+/.test(version.stdout), shown(version));
  check("--version and -V print the same", same(version, cotal(["--version"])) && same(version, cotal(["-V"])));
  refused("-v is not the version flag", cotal(["-v"]), /-v is not the version flag - run `cotal version` or `cotal -V`/);
  // Node warns once about FORCE_COLOR with NO_COLOR. The entry drops that warning and keeps the rest:
  // a probe that warns once the CLI is running still prints.
  const probeDir = mkdtempSync(join(tmpdir(), "cotal-entry-probe-"));
  cleanup.push(probeDir);
  const extDir = join(probeDir, "config", "cotal", "extensions");
  const extPackage = join(extDir, "node_modules", "version-fixture");
  mkdirSync(extPackage, { recursive: true });
  writeFileSync(join(extPackage, "package.json"), JSON.stringify({ name: "version-fixture", version: "1.2.3", main: "index.js" }));
  writeFileSync(join(extPackage, "index.js"), 'throw new Error("version must not import this extension");\n');
  writeFileSync(join(extDir, "extensions.json"), JSON.stringify({ extensions: [{ pkg: "version-fixture", spec: "version-fixture@1.2.3", version: "1.2.3", commands: [], provides: [{ kind: "connector", name: "version-fixture" }] }] }));
  const versionEnv = { XDG_CONFIG_HOME: join(probeDir, "config"), COTAL_TELEMETRY: "off" };
  const updateCache = (home: string) => writeFileSync(join(home, "update-check.json"), JSON.stringify({ v: 1, latest: "99.0.0", checkedAt: Date.now(), attemptedAt: Date.now(), firstSeenAt: Date.now() }));
  const inventory = cotal(["version"], updateCache, versionEnv);
  check("version lists the recorded extension version", /^  version-fixture  1\.2\.3$/m.test(inventory.stdout), shown(inventory));
  check("version lists a cached newer version", inventory.stdout.includes("99.0.0"), shown(inventory));
  writeFileSync(join(probeDir, "version-hooks.mjs"), [
    'export async function load(url, context, next) {',
    '  if (/\\/bin\\/dist\\/run\\.js$|\\/cli\\/dist\\/(command|index)\\.js$|\\/node_modules\\/version-fixture\\//.test(url)) {',
    '    throw new Error(`unexpected version import: ${url}`);',
    '  }',
    '  return next(url, context);',
    '}',
  ].join("\n"));
  writeFileSync(join(probeDir, "version-register.mjs"), 'import { register } from "node:module";\nregister("./version-hooks.mjs", import.meta.url);\n');
  for (const flag of ["--version", "-V"]) {
    const r = cotal([flag], updateCache, { ...versionEnv, NODE_OPTIONS: `--import=${join(probeDir, "version-register.mjs")}` });
    check(`${flag} prints the same inventory without loading a command runtime or extension`, same(inventory, r), shown(r));
  }
  const invalidHome = { ...noSeed, COTAL_HOME: "relative-home" };
  const refusedVersion = cotal(["version"], undefined, invalidHome);
  check("--version keeps the relative COTAL_HOME refusal", refusedVersion.status !== 0 && same(refusedVersion, cotal(["--version"], undefined, invalidHome)), shown(refusedVersion));
  writeFileSync(join(probeDir, "probe.mjs"), 'setTimeout(() => process.emitWarning("probe-warning"), 100);\n');
  const both = cotal(["help"], undefined, { ...noSeed, FORCE_COLOR: "1", NO_COLOR: "1", NODE_OPTIONS: `--import=${join(probeDir, "probe.mjs")}` });
  check("FORCE_COLOR with NO_COLOR prints no Node color warning, and another warning still prints",
    both.status === 0 && !both.stderr.includes("'NO_COLOR' env is ignored") && both.stderr.includes("Warning: probe-warning"), shown(both));
  // Node 22.10 and 22.11 emit ExperimentalWarning on `import ... with { type: "json" }`, so shipped
  // workspace and CLI dist files must read JSON assets via fs rather than JSON module attributes (#7637).
  writeFileSync(
    join(probeDir, "json-hook.mjs"),
    'import { register } from "node:module";\nregister("data:text/javascript," + encodeURIComponent(\'export async function load(url, ctx, next) { if (ctx.importAttributes?.type === "json") process.emitWarning("Importing JSON modules is an experimental feature and might change at any time", "ExperimentalWarning"); return next(url, ctx); }\'));\n',
  );
  const jsonCheck = cotal(["--version"], undefined, { ...noSeed, NODE_OPTIONS: `--import=${join(probeDir, "json-hook.mjs")}` });
  check("--version loads no experimental JSON module imports (clean stderr on Node 22.10)",
    jsonCheck.status === 0 && jsonCheck.stderr === "", shown(jsonCheck));
}

// ── Maglev off from the entry (#5498) ─────────────────────────────────────────────────────────────
{
  // A Maglev compile parked waiting for a garbage collection can hang process.exit() forever on
  // Node 24 (nodejs/node#64274), so the entry turns Maglev off before the CLI loads. `--trace-opt`
  // names each compile's tier. On Node 24.22 this refusal started 208 Maglev compiles without the
  // entry's flag and 2 with it, both in Node's own path helpers. Node 22 never tiers up to Maglev, so
  // there the rig finds none.
  const probeDir = mkdtempSync(join(tmpdir(), "cotal-entry-maglev-"));
  cleanup.push(probeDir);
  const hot = join(probeDir, "hot.mjs");
  writeFileSync(hot, "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i * 2; return s; }\nlet t = 0;\nfor (let k = 0; k < 20000; k++) t += f(1000);\nconsole.log(t > 0);\n");
  const traced = (args: string[]) => {
    const r = spawnSync("node", ["--trace-opt", ...args], {
      cwd: probeDir,
      env: { ...HOST_ENV, ...noSeed, COTAL_HOME: join(probeDir, "home"), XDG_CONFIG_HOME: join(probeDir, "cfg"), NO_COLOR: "1" },
      encoding: "utf8",
      timeout: 300_000,
    });
    return { status: r.status, maglev: (r.stdout.match(/^\[compiling method .*\(target MAGLEV\)/gm) ?? []).length };
  };
  const control = traced([hot]);
  const nodeMajor = Number.parseInt(process.versions.node, 10);
  if (control.maglev > 0) {
    const refusal = traced([BIN, "backup", "restore", join(probeDir, "no-such-artifact"), "--json"]);
    check(`a refused command starts at most 10 Maglev compiles (rig: a hot loop started ${control.maglev})`,
      control.status === 0 && refusal.status === 2 && refusal.maglev <= 10, { control, refusal });
  } else {
    check(`rig: only a Node before 24 runs a hot loop with no Maglev compile (Node ${process.versions.node})`, control.status === 0 && nodeMajor < 24, control);
  }
}

// ── COTAL_DEBUG: a failing command's stack, off for empty, 0, false and off in any case ────────────
{
  const stack = (r: Run) => /^\s+at /m.test(r.stderr);
  const failing = (value?: string) => cotal(["team", "check", "nosuch.yaml"], undefined, { ...noSeed, ...(value === undefined ? {} : { COTAL_DEBUG: value }) });
  const unset = failing();
  check("rig: a failing command prints no stack with COTAL_DEBUG unset", unset.status === 2 && unset.stderr.includes("TARGET_NOT_FOUND") && !stack(unset), shown(unset));
  for (const value of ["", "0", "false", "off", "FALSE", "Off"]) {
    const r = failing(value);
    check(`COTAL_DEBUG=${value} prints no stack`, r.status === 2 && r.stderr.includes("TARGET_NOT_FOUND") && !stack(r), shown(r));
  }
  for (const value of ["1", "yes"]) {
    const r = failing(value);
    check(`COTAL_DEBUG=${value} prints the stack under the error`, r.status === 2 && r.stderr.includes("TARGET_NOT_FOUND") && stack(r), shown(r));
  }
}

const envelopes = (r: Run) => {
  try {
    return r.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
  } catch {
    return [];
  }
};

// ── Structured output: one envelope on stdout, the usage refusal included ────────────────────────
{
  const text = cotal(["version"]);
  const json = cotal(["version", "--json"]);
  local("version --json writes nothing", json);
  const [env] = envelopes(json);
  check(
    "version --json is one ok envelope with no target",
    envelopes(json).length === 1 && env?.schemaVersion === 1 && env.command === "version" && env.target === null && env.outcome === "ok" && env.completeness === "complete" && Array.isArray(env.warnings) && !("error" in env),
    shown(json),
  );
  check("version --json reports the version the text prints", `cotal-ai ${env?.result?.version}` === text.stdout.split("\n")[0], { json: env?.result, text: text.stdout });
  const usage = (await readDocument(join(REPO, "docs", "cli-usage.mdx"))).markdown;
  const example = /^`cotal version --json` writes:\n\n```json\n([\s\S]+?)\n```$/m.exec(usage)?.[1];
  const documented = example === undefined ? undefined : JSON.parse(example);
  const actual = env?.result && { ...env, result: { ...env.result, version: "<version>" } };
  check("the documented version --json example matches a fresh home", actual !== undefined && isDeepStrictEqual(documented, actual), { documented, actual });
  check("version -j, --version --json and -V -j print the same envelope", same(json, cotal(["version", "-j"])) && same(json, cotal(["--version", "--json"])) && same(json, cotal(["-V", "-j"])));
  const colored = cotal(["version", "--json"], undefined, { FORCE_COLOR: "1" });
  check("forced color never reaches the envelope", colored.stdout === json.stdout, shown(colored));

  const cfg = mkdtempSync(join(tmpdir(), "cotal-entry-version-"));
  cleanup.push(cfg);
  const manifest = join(cfg, "cotal", "extensions", "extensions.json");
  mkdirSync(dirname(manifest), { recursive: true });
  const versionRun = (args: string[]) => cotal(args, undefined, { XDG_CONFIG_HOME: cfg });
  const partialVersion = (name: string, args: string[], reason: RegExp) => {
    const result = versionRun(args);
    const docs = envelopes(result);
    const [report] = docs;
    check(name, result.status === 4 && result.stderr === "" && docs.length === 1 && report?.command === "version"
      && report.outcome === "partial" && report.completeness === "partial" && report.error?.code === "OPERATION_PARTIAL"
      && report.result?.version === env?.result?.version && Array.isArray(report.result?.extensions) && report.result.extensions.length === 0
      && report.warnings?.length === 1 && report.warnings[0]?.code === "EXTENSIONS_UNREADABLE"
      && reason.test(report.warnings[0]?.message ?? ""), shown(result));
  };
  writeFileSync(manifest, "{}\n");
  partialVersion("version --json reports a corrupt manifest as partial", ["version", "--json"], /no "extensions" array/);
  partialVersion("leading JSON and the version alias also produce the partial envelope", ["-j", "-V"], /no "extensions" array/);
  const [damagedReport] = envelopes(versionRun(["version", "--json"]));
  const damagedText = versionRun(["version"]);
  check("version formats agree on repairing the corrupt manifest", damagedReport?.result?.reconciliation?.source === "manifest"
    && damagedReport.result.reconciliation.instruction === damagedReport.error?.remedy
    && damagedReport.error?.remedy === "run `cotal ext seed --repair` to preserve the damaged file and rebuild the built-in inventory"
    && damagedText.status === 4 && damagedText.stdout.split("\n")[0] === `cotal-ai ${env?.result?.version}`
    && damagedText.stdout.includes("run `cotal ext seed --repair` to preserve the damaged file and rebuild the built-in inventory")
    && damagedText.stderr.includes(`corrupt extensions manifest ${manifest}: no "extensions" array`)
    && !damagedText.stderr.includes("cotal update --self"), { json: damagedReport, text: shown(damagedText) });
  check("version --json leaves the corrupt manifest unchanged", readFileSync(manifest, "utf8") === "{}\n");
  const strict = versionRun(["ext", "list"]);
  check("ext list still refuses the corrupt manifest", strict.status === 1 && strict.stdout === "" && /no "extensions" array/.test(strict.stderr), shown(strict));

  const pin = { pkg: "sample-extension", version: "1.2.3", provides: [{ kind: "runtime", name: "sample" }] };
  writeFileSync(manifest, JSON.stringify({ extensions: [pin] }));
  partialVersion("version --json refuses to call a malformed extension row complete", ["version", "--json"], /invalid extension inventory entry/);
  writeFileSync(manifest, JSON.stringify({ extensions: [{ ...pin, commands: [] }] }));
  const installed = versionRun(["version", "--json"]);
  const [installedReport] = envelopes(installed);
  check("version --json still lists a valid installed pin", installed.status === 0 && installed.stderr === ""
    && installedReport?.completeness === "complete" && installedReport.result?.extensions[0]?.package === pin.pkg
    && installedReport.result.extensions[0].version === pin.version, shown(installed));
  rmSync(manifest);
  if (process.platform !== "win32") {
    symlinkSync("missing.json", manifest);
    partialVersion("version --json distinguishes a dangling manifest link from absence", ["version", "--json"], /ENOENT/);
    rmSync(manifest);
    const fifo = spawnSync("mkfifo", [manifest]);
    check("rig: create a writerless manifest FIFO", fifo.status === 0, fifo.error);
    partialVersion("version --json reports a writerless manifest FIFO without waiting", ["version", "--json"], /not a regular file/);
    rmSync(manifest, { force: true });
  }

  // Under --json the envelope alone reports a refusal: its message is the reason, and stderr stays empty.
  const refusedJson = (name: string, r: Run, reason: RegExp) =>
    check(name, r.status === 1 && r.stderr === "" && reason.test(envelopes(r)[0]?.error?.message ?? "") && r.wrote.length === 0, shown(r));
  const bogus = cotal(["version", "--json", "--bogus"]);
  refusedJson("a usage error under --json is refused", bogus, /Unknown option '--bogus'/);
  const [refusal] = envelopes(bogus);
  check(
    "a usage error under --json is one USAGE_INVALID envelope naming the help to read",
    envelopes(bogus).length === 1 && refusal?.outcome === "refused" && refusal.result === null && refusal.error?.code === "USAGE_INVALID" && refusal.error.remedy === "run `cotal help version`",
    shown(bogus),
  );
  const mint = (args: readonly string[]) => cotal(["auth", "mint", "reader", ...args, "--json"], undefined, noSeed);
  for (const [input, example, corrected] of [
    [["--allow-subscribe", "#-general"], "--allow-subscribe=-general", ["--allow-subscribe=-general"]],
    [["--allow-publish", "#-general"], "--allow-publish=-general", ["--allow-publish=-general"]],
    [["--allow-subscribe=-gen/eral"], "--allow-subscribe=-gen_eral", ["--allow-subscribe=-gen_eral"]],
    [["--allow-publish", "#-team.>"], "--allow-publish='-team.>'", ["--allow-publish=-team.>"]],
    [["--allow-subscribe", "#team.>"], "--allow-subscribe 'team.>'", ["--allow-subscribe", "team.>"]],
  ] as const) {
    const invalid = mint(input);
    const [report] = envelopes(invalid);
    check(`auth mint suggests ${example} for ${input.join(" ")}`, invalid.status === 1 && invalid.stderr === "" && invalid.wrote.length === 0 &&
      report?.error?.code === "USAGE_INVALID" && report.error.remedy?.endsWith(`\`${example}\``) === true, shown(invalid));
    const retry = mint(corrected);
    check(`auth mint with ${example} reaches target resolution`, retry.status === 2 && retry.stderr === "" && retry.wrote.length === 0 &&
      envelopes(retry)[0]?.error?.code === "TARGET_NOT_FOUND", shown(retry));
  }
  // A subcommand's JSON is what it declares, so each actor subcommand declares it too.
  for (const argv of [["actor", "revoke", "bot1", "--sub", "s", "--yes"], ["actor", "list", "--bogus"], ["actor", "grant", "bot1", "--sub", "s", "--full", "--bogus"], ["actor", "label", "bot1", "x", "--sub", "s", "--bogus"]]) {
    const r = cotal([...argv, "--json"], undefined, noSeed);
    refusedJson(`cotal ${argv.join(" ")} --json is refused`, r, /^Unknown option '--(yes|bogus)'$/);
    check(`  as one USAGE_INVALID envelope`, envelopes(r).length === 1 && envelopes(r)[0]?.error?.code === "USAGE_INVALID", shown(r));
  }
  // A refusal carries the command that was typed.
  for (const [command, ...argv] of [["doctor", "doctor", "--fix"], ["doctor", "doctor", "\u2013fix"], ["doctor", "doctor", "\u2013fix=false"], ["doctor auth", "doctor", "\u2013fix", "auth"], ["doctor", "doctor", "bogus"], ["doctor", "doctor", "bogus", "--bogus"], ["doctor", "--no-color", "doctor", "bogus"],
    ["doctor auth", "doctor", "auth", "extra"], ["doctor auth", "doctor", "auth", "--bogus"], ["doctor auth", "doctor", "auth", "\u2013fix"]]) {
    const r = cotal([...argv, "--json"], undefined, noSeed);
    check(`cotal ${argv.join(" ")} --json is one USAGE_INVALID envelope of ${command}`, r.status === 1 && envelopes(r).length === 1 && envelopes(r)[0]?.error?.code === "USAGE_INVALID" && envelopes(r)[0]?.command === command, shown(r));
  }
  // Both forms run the same check, so they give the same report, under one name.
  const checks = [["doctor"], ["doctor", "auth"]].map((argv) => cotal([...argv, "--json"], undefined, noSeed));
  check("`cotal doctor` and `cotal doctor auth` without a local space give the same report",
    checks.every((r) => {
      const [report] = envelopes(r);
      return r.status === 4 && r.stderr === "" && envelopes(r).length === 1 && report?.command === "doctor auth" && report.outcome === "partial" && report.completeness === "not-checked" && report.error?.code === "OPERATION_PARTIAL"
        && report.result?.credentialScope === "not-established" && report.result.space === null && report.result.repair?.requested === false && / in a space's root folder; /.test(report.error.remedy ?? "");
    }) && new Set(checks.map((r) => r.stdout.replaceAll(String(envelopes(r)[0]?.result?.root), "<root>"))).size === 1, checks.map(shown));
  const unknown = cotal(["doctor", "--space", "no-such-space", "--json"], undefined, noSeed);
  check("a check that refuses carries the command that was typed too", unknown.status === 2 && envelopes(unknown).length === 1 && envelopes(unknown)[0]?.error?.code === "AUTH_REQUIRED" && envelopes(unknown)[0]?.command === "doctor", shown(unknown));
  const extra = cotal(["version", "-j", "extra"]);
  refusedJson("an unexpected argument under -j is refused", extra, /Unexpected argument 'extra'/);
  check("an unexpected argument under -j is a USAGE_INVALID envelope", envelopes(extra)[0]?.error?.code === "USAGE_INVALID", shown(extra));
  // `--replay` takes no value, so `off` is parsed as an extra word.
  const replayOff = cotal(["channel", "set", "general", "--replay", "off", "--json"]);
  check("`channel set <name> --replay off` names the stray value and points to --no-replay",
    envelopes(replayOff)[0]?.error?.code === "USAGE_INVALID" && envelopes(replayOff)[0]?.error?.message?.startsWith('--replay takes no value, so "off" was read as a channel name') === true
      && envelopes(replayOff)[0]?.error?.remedy === "run `cotal channel set general --no-replay --json`", shown(replayOff));
  const human = cotal(["version", "--bogus"]);
  refused("a usage error without --json is refused", human, /Unknown option '--bogus'/);
  check("a usage error without --json writes no envelope and prints the help on stderr", envelopes(human).length === 0 && human.stdout === "" && /^Usage\n  cotal version /m.test(human.stderr), shown(human));
  const helpJson = cotal(["help", "--json"]);
  refused("a command with no JSON output refuses --json", helpJson, /Unknown option '--json'/);
  check("a command with no JSON output writes no envelope for it", !helpJson.stdout.startsWith("{"), shown(helpJson));
  // An empty --space used to fall back to the selected space, so `history clear --space "$S" --yes`
  // with S unset purged it.
  const selected = (home: string) => writeFileSync(join(home, "current-mesh"), "ghost\n");
  for (const [argv, flag] of [[["history", "clear", "--space", "", "--yes"], "--space/-s"], [["send", "--space=", "-c", "general", "x"], "--space/-s"], [["whoami", "-s", " "], "--space/-s"], [["doctor", "--space", ""], "--space"]] as const) {
    const r = cotal([...argv], selected, noSeed);
    refused(`cotal ${argv.join(" ")} refuses the empty ${flag} before resolving the selected space`, r, new RegExp(`^✗ ${flag} is empty; name one space$`, "m"));
    check(`cotal ${argv.join(" ")} never reaches the selected space`, !r.stderr.includes("ghost"), shown(r));
  }
  const emptyJson = cotal(["history", "clear", "--space", "", "--yes", "--json"], selected, noSeed);
  check("an empty --space under --json is one USAGE_INVALID envelope with the space-listing remedy",
    envelopes(emptyJson).length === 1 && envelopes(emptyJson)[0]?.error?.code === "USAGE_INVALID" && envelopes(emptyJson)[0]?.error?.remedy === "name the space; `cotal space` lists the spaces this machine knows", shown(emptyJson));
  // The NATS client keeps only a broker URL's host and port, so a user and password in --server were
  // dropped in silence. Every command that takes --server refuses them before it runs, and never
  // repeats the value. `up` keeps its own refusal, which names the address it listens on.
  const userinfo = "--server must not embed credentials; the command did not run";
  for (const argv of [["send", "-c", "general", "x", "--server", "nats://u:pw0rdX@127.0.0.1:1"], ["history", "general", "--server", "u:pw0rdX@127.0.0.1:1"], ["whoami", "--server", "nats://127.0.0.1:1,tls://u:pw0rdX@127.0.0.1:2"], ["space", "add", "x", "--server", "nats://u:pw0rdX@127.0.0.1:1", "--yes"]]) {
    const r = cotal(argv, undefined, noSeed);
    refused(`cotal ${argv.slice(0, 2).join(" ")} refuses a --server with a user and password, never repeating it`, r, new RegExp(`^✗ ${userinfo}$`, "m"));
    check(`${argv[0]} suggests removing URL credentials without exposing the address or prescribing a credential file`, r.stderr.includes("name the broker URL without user:password@ and retry") && !r.stderr.includes("--creds") && !`${r.stdout}${r.stderr}`.includes("pw0rdX") && !r.stderr.includes("127.0.0.1"), shown(r));
  }
  const userinfoJson = cotal(["send", "-c", "general", "x", "--server", "nats://u:pw0rdX@127.0.0.1:1", "--json"], undefined, noSeed);
  check("a --server with a user and password under --json is one USAGE_INVALID envelope without the value",
    envelopes(userinfoJson).length === 1 && envelopes(userinfoJson)[0]?.error?.code === "USAGE_INVALID" && envelopes(userinfoJson)[0]?.error?.message === userinfo && !userinfoJson.stdout.includes("pw0rdX"), shown(userinfoJson));
  const upUserinfo = cotal(["up", "--server", "nats://u:pw0rdX@127.0.0.1:1"], undefined, noSeed);
  refused("control: up keeps its own --server credential refusal", upUserinfo, /--server must not embed credentials; nothing was started or written/);
  check("control: up's refusal is its own, and does not repeat the value", !upUserinfo.stderr.includes(userinfo) && !`${upUserinfo.stdout}${upUserinfo.stderr}`.includes("pw0rdX"), shown(upUserinfo));
  // COTAL_SERVER stands in for the manager's --server, so it is refused the same way and never dialed.
  const envServer = { ...noSeed, COTAL_SERVER: "nats://u:pw0rdX@127.0.0.1:1" };
  for (const argv of [["__daemon-manager"], ["supervise"]]) {
    const r = cotal(argv, undefined, envServer);
    refused(`cotal ${argv[0]} refuses a COTAL_SERVER with a user and password`, r, /^✗ COTAL_SERVER must not embed credentials; the command did not run$/m);
    check(`cotal ${argv[0]} prints no part of that COTAL_SERVER`, !`${r.stdout}${r.stderr}`.includes("pw0rdX") && !r.stderr.includes("127.0.0.1"), shown(r));
  }
  const flagWins = cotal(["__daemon-manager", "--server", "nats://127.0.0.1:1"], undefined, envServer);
  check("control: an explicit --server is used in place of COTAL_SERVER, so that is not refused", !flagWins.stderr.includes("COTAL_SERVER must not embed") && !`${flagWins.stdout}${flagWins.stderr}`.includes("pw0rdX"), shown(flagWins));
}

// ── Global flags: accepted by every command, before or after its words, and text after -- ─────────
{
  const ansi = /\x1b\[/;
  const forced = { FORCE_COLOR: "1" };
  check("control: forced color colors help", ansi.test(cotal(["help"], undefined, forced).stdout));
  for (const argv of [["--no-color", "help"], ["help", "--no-color"], ["help", "spawn", "--no-color"], ["spawn", "--no-color", "--help"], ["--no-color"]])
  {
    const r = cotal(argv, undefined, forced);
    check(`cotal ${argv.join(" ")} prints with no ANSI color`, r.status === 0 && r.stdout.length > 0 && !ansi.test(r.stdout), shown(r));
  }
  // Under a locale whose character set is not UTF-8, marks and punctuation are written as plain writes
  // them, and a usage error, which has no mark there, is the classified report. An empty variable
  // counts as unset, and with none set the marks stay UTF-8.
  const nonAscii = /[^\x00-\x7f]/;
  const locales: [Record<string, string>, boolean][] = [
    [{}, false], [{ LC_ALL: "C.UTF-8" }, false], [{ LC_ALL: "en_US.utf8" }, false], [{ LC_CTYPE: "C.UTF-8", LANG: "C" }, false],
    [{ LC_ALL: "C" }, true], [{ LC_ALL: "POSIX" }, true], [{ LC_ALL: "en_US.ISO-8859-1" }, true], [{ LC_ALL: "C", LANG: "C.UTF-8" }, true], [{ LANG: "C" }, true],
  ];
  for (const [set, ascii] of locales) {
    const env = { LC_ALL: "", LC_CTYPE: "", LANG: "", ...set };
    const named = Object.entries(set).map(([key, value]) => `${key}=${value}`).join(" ") || "no locale variable";
    const help = cotal(["help"], undefined, env);
    const entry = cotal([], undefined, env);
    check(`under ${named} bare entry uses the locale's send placeholder`,
      entry.status === 0 && entry.stdout.includes(`cotal send -t <name> "${ascii ? "..." : "…"}"`) && nonAscii.test(entry.stdout) === !ascii, shown(entry));
    const error = cotal(["nope"], undefined, env);
    check(`under ${named} help and an error are ${ascii ? "ASCII" : "drawn with UTF-8 marks"}`,
      help.status === 0 && error.status === 1 && nonAscii.test(help.stdout + error.stderr) === !ascii && error.stderr.startsWith(ascii ? "Request refused\n  unknown command: nope" : "✗ unknown command: nope"), { help: help.stdout.slice(0, 200), error: shown(error) });
  }
  for (const value of ["0", "false", "FALSE", "False"]) {
    const r = cotal(["help"], undefined, { FORCE_COLOR: value });
    check(`FORCE_COLOR=${value} turns color off`, r.status === 0 && r.stdout.length > 0 && !ansi.test(r.stdout), shown(r));
  }
  const refusal = cotal(["--no-color", "nope"], undefined, forced);
  check("control: forced color colors a refusal", ansi.test(cotal(["nope"], undefined, forced).stderr));
  check("a refusal under --no-color has no ANSI color", refusal.status === 1 && !ansi.test(refusal.stderr), shown(refusal));
  check("--no-input before the command word is accepted", same(cotal(["--no-input", "version"]), cotal(["version"])));
  check("--no-input after the command's words is accepted", same(cotal(["version", "--no-input"]), cotal(["version"])));
  check("--no-input and --no-color together are accepted", same(cotal(["--no-input", "version", "--no-color"]), cotal(["version"])));
  refused("a global flag after -- is a word", cotal(["ext", "--", "--no-input"]), /cotal ext has no subcommand "--no-input"/);
  // A global flag is given once, as any flag is, wherever the two stand.
  for (const argv of [["version", "--no-color", "--no-color"], ["--no-color", "--no-color", "version"], ["--no-input", "version", "--no-input"]])
    refused(`${argv.join(" ")} is refused as a repeated flag`, cotal(argv, undefined, noSeed), new RegExp(`Option '${argv.find((word) => word.startsWith("--no-"))}' cannot be repeated`));
  const repeatedJson = cotal(["status", "--no-input", "--no-input", "--json"], undefined, noSeed);
  let repeatedEnvelope: { error?: { code?: string; message?: string } } = {};
  try { repeatedEnvelope = JSON.parse(repeatedJson.stdout); } catch { /* shown below */ }
  check("under --json the repeat is one USAGE_INVALID envelope", repeatedJson.status === 1 && repeatedEnvelope.error?.code === "USAGE_INVALID" && repeatedEnvelope.error.message === "Option '--no-input' cannot be repeated", shown(repeatedJson));
  // `personas edit` opens an editor, which --no-input forbids. The control runs a do-nothing editor.
  const persona = (home: string) => {
    mkdirSync(join(home, "..", ".cotal", "agents"), { recursive: true });
    writeFileSync(join(home, "..", ".cotal", "agents", "x.md"), "---\nname: x\n---\nhi\n");
  };
  for (const [sub, words, flags] of [
    ["list", ["x"], []],
    ["show", ["x", "y"], []],
    ["edit", ["x", "y"], []],
    ["new", ["x", "y"], ["--prompt", "Instructions", "--subscribe", "", "--force"]],
    ["rm", ["x", "y"], ["--force"]],
  ] as const) {
    let file = "";
    const r = cotal(["personas", sub, ...words, ...flags], (home) => {
      persona(home);
      file = join(home, "..", ".cotal", "agents", "x.md");
    }, noSeed);
    check(`personas ${sub} refuses surplus names before changing the catalog`,
      r.status === 1 && r.stderr.includes("usage: cotal personas") &&
        existsSync(file) && readFileSync(file, "utf8") === "---\nname: x\n---\nhi\n" &&
        readdirSync(join(file, "..")).join() === "x.md", shown(r));
  }
  let createdFile = "";
  const created = cotal(["personas", "new", "valid", "--prompt", "Instructions", "--subscribe", ""], (home) => {
    createdFile = join(home, "..", ".cotal", "agents", "valid.md");
  }, noSeed);
  check("control: personas new still creates one named persona", created.status === 0 && existsSync(createdFile), shown(created));
  let removedFile = "";
  const removed = cotal(["personas", "rm", "x", "--force"], (home) => {
    persona(home);
    removedFile = join(home, "..", ".cotal", "agents", "x.md");
  }, noSeed);
  check("control: personas rm still removes one named persona", removed.status === 0 && !existsSync(removedFile), shown(removed));
  const editor = { ...noSeed, VISUAL: 'node -e ""', EDITOR: 'node -e ""' };
  const edited = cotal(["personas", "edit", "x"], persona, editor);
  check("control: personas edit runs the editor, and a draft left as it was saves nothing", edited.status === 0 && edited.stdout.includes('"x" is unchanged, so nothing was saved'), shown(edited));
  const forbidden = cotal(["personas", "edit", "x", "--no-input"], persona, editor);
  check("personas edit --no-input refuses to open an editor", forbidden.status === 1 && /--no-input forbids one/.test(forbidden.stderr) && !forbidden.stdout.includes("saved"), shown(forbidden));
  // A refusal only a terminal could lift gives its fix, not the command's help.
  for (const argv of [["persona", "edit", "x", "--no-input"], ["persona", "remove", "x", "--no-input"]]) {
    const r = cotal(argv, persona, editor);
    check(`${argv.join(" ")} refuses with its fix and no help`, r.status === 1 && /^✗ .*\n {2}(edit interactively|confirm with `cotal persona remove x --yes`)/.test(r.stderr) && !r.stderr.includes("Usage"), shown(r));
  }
  // A refusal of a value that names its own fix gives that fix, not the command's help.
  for (const [argv, said] of [
    [["ps", "--on", "nosuchinstance"], /^✗ instanceId "nosuchinstance" is not a valid lifecycle token/],
    [["ps", "--on", ""], /^✗ --on requires a manager instance id/],
    [["ps", "--on", "local.UABCDEFG"], /^✗ "local\.UABCDEFG" is a principal id/],
    [["spawn", "dev", "--on", "a".repeat(30)], /^✗ attaching to a manager's launch needs usable input and output terminals.*\n {2}add -d to wait for readiness/],
    [["spawn", "dev", "--foreground", "--on", "a".repeat(30)], /^✗ a spawn in this terminal takes no structured receipt, manager credential or manager pin\n {2}omit --on to launch in this terminal, or replace --foreground with -d/],
    [["stop", "first", "second", "--space", "explicit"], /^✗ choose one agent to stop\n {2}in the original command, keep one positional name or one --name <name>, leaving the other options unchanged/],
    [["attach", "first", "--name", "second", "--no-reconnect"], /^✗ choose one agent to attach\n {2}in the original command, keep one positional name or one --name <name>, leaving the other options unchanged/],
    [["attach"], /^✗ name the agent to attach without an interactive terminal\n {2}run `cotal ps`, then `cotal attach <name>`/],
    [["run", "show"], /^✗ run show takes one identifier\n {2}`cotal run` lists the runs; run `cotal run show <run-id>`/],
    [["run", "revoke", "--local", "--by", "operator", "--reason", "audit"], /^✗ run revoke takes one identifier\n {2}add a run ID after `run revoke` in the original command\. A revoke requires `--local --by <actor> --reason <text>`/],
  ] as const) {
    const r = cotal([...argv], undefined, noSeed);
    check(`${argv.join(" ")} refuses with its fix and no help`, r.status === 1 && said.test(r.stderr) && !r.stderr.includes("Usage"), shown(r));
  }
  for (const flags of [[], ["--foreground"], ["--runtime", "pty"]]) {
    const raw = cotal(["spawn", ...flags, "--creds", "unused.creds", "--json"], undefined, noSeed);
    const remedy = JSON.parse(raw.stdout).error?.remedy;
    check("the managed alternative to a raw credential requires the registered caller as well as managed mode",
      raw.status === 1 && remedy?.includes(`or omit --creds, use a registered --space you can access, and ${flags.includes("--foreground") ? "replace --foreground with -d" : "add -d"}`) && !remedy.includes("unused.creds"), shown(raw));
  }
  const pipedRuntime = cotal(["spawn", "--runtime", "pty"], undefined, noSeed);
  check("a runtime request without a terminal offers detach, not a pin that would attach",
    pipedRuntime.status === 1 && pipedRuntime.stderr.includes("add -d (with --on <instance> to select a manager)") && !pipedRuntime.stderr.includes("-d or --on"), shown(pipedRuntime));
  const foregroundJson = cotal(["spawn", "--foreground", "--json"], undefined, noSeed);
  const foregroundReceipt = JSON.parse(foregroundJson.stdout);
  check("foreground spawn keeps its mode and offers two compatible ways past --json",
    foregroundJson.status === 1 && foregroundReceipt.error?.code === "USAGE_INVALID" &&
    foregroundReceipt.error.remedy.includes("omit --json to launch in this terminal, or replace --foreground with -d"), shown(foregroundJson));
  for (const [flags, omit] of [[["--live-only"], "--json"], [["--expires-in", "1h", "--runtime", "pty"], "--runtime, --json"]] as const) {
    const refusal = cotal(["spawn", "--foreground", "--json", ...flags], undefined, noSeed);
    const error = JSON.parse(refusal.stdout).error;
    check(`foreground spawn keeps ${flags[0]} in its remedy`, refusal.status === 1 && error?.code === "USAGE_INVALID" && error.remedy === `omit ${omit} to launch in this terminal`, shown(refusal));
  }
  const pinnedSpawn = ["spawn", "dev", "--on", "a".repeat(30)];
  const pinnedJson = cotal([...pinnedSpawn, "--json"], undefined, noSeed);
  const pinnedReceipt = JSON.parse(pinnedJson.stdout);
  const detachRemedy = "add -d to wait for readiness without attaching";
  check("pinned spawn with --json refuses attachment and suggests retaining the pin and receipt with -d",
    pinnedJson.status === 1 && pinnedReceipt.error?.code === "USAGE_INVALID" && pinnedReceipt.error?.remedy === detachRemedy, shown(pinnedJson));
  const pinnedPlain = cotal([...pinnedSpawn, "--plain"], undefined, noSeed);
  check("pinned spawn with --plain gives the same compatible remedy",
    pinnedPlain.status === 1 && /Code:\s+USAGE_INVALID/.test(pinnedPlain.stderr) && pinnedPlain.stderr.trimEnd().endsWith(`\n  ${detachRemedy}`), shown(pinnedPlain));
  const missingTurn = cotal(["run", "yield"], undefined, noSeed);
  for (const verb of [["turns"], ["yield", "turn-1", "--status", "done"]]) {
    const r = cotal(["run", ...verb, "--creds", "./unused.creds", "--json"], undefined, noSeed);
    check(`run ${verb[0]} rejects an operator credential override`, r.status === 1 &&
      JSON.parse(r.stdout).error?.code === "USAGE_INVALID" && r.stdout.includes("managed seat's own identity"), shown(r));
  }
  const yieldForm = /^✗ run yield takes one identifier\n {2}`cotal run turns` lists your turns\. Run `(cotal run yield <turn-id> --status <done\|blocked\|handoff>)`\. For a handoff, add `(--to <agent>)`\./.exec(missingTurn.stderr);
  check("run yield without an id names the required status and handoff destination without printing help",
    missingTurn.status === 1 && !!yieldForm && !missingTurn.stderr.includes("Usage"), shown(missingTurn));
  if (yieldForm) for (const status of ["done", "blocked", "handoff"]) {
    const command = yieldForm[1]!.replace("<turn-id>", "example-turn").replace("<done|blocked|handoff>", status);
    const destination = status === "handoff" ? ` ${yieldForm[2]!.replace("<agent>", "example-agent")}` : "";
    const copied = cotal((command + destination).split(" ").slice(1), undefined, noSeed);
    check(`the printed run yield form for ${status} passes usage validation`,
      copied.status === 2 && copied.stderr.includes("require a manager-launched seat's own shell"), shown(copied));
  }
  // An editor setting that is the path of an existing file runs as that program, spaces and all.
  const spacedDir = mkdtempSync(join(tmpdir(), "cotal entry editor "));
  cleanup.push(spacedDir);
  const spacedEditor = join(spacedDir, "ed.sh");
  writeFileSync(spacedEditor, '#!/bin/sh\nprintf "edit-B\\n" >> "$1"\n', { mode: 0o755 });
  let spacedFile = "";
  const spaced = cotal(["persona", "edit", "x"], (home) => { persona(home); spacedFile = join(home, "..", ".cotal", "agents", "x.md"); }, { ...noSeed, VISUAL: spacedEditor, EDITOR: spacedEditor });
  check("persona edit runs an editor whose path holds a space", spaced.status === 0 && spaced.stdout.includes("Persona saved") && readFileSync(spacedFile, "utf8").includes("edit-B") && !spaced.stderr.includes("not found"), shown(spaced));
  // An edit refused because the persona changed or was removed while the editor was open keeps the
  // draft and names it. The editors write to the draft, then change the catalog file behind it.
  const restoreStep = process.platform === "win32" ? /copy the draft to .* without replacing any file there/ : /restore it with `cp -n /;
  for (const [what, behind, next] of [["changed", "printf B >> .cotal/agents/x.md", /compare it with `cotal persona show x`/], ["was removed", "rm .cotal/agents/x.md", restoreStep]] as const) {
    const racing = `sh -c 'printf "edit-A\\n" >> "$1"; ${behind}' sh`;
    const r = cotal(["persona", "edit", "x"], persona, { ...noSeed, VISUAL: racing, EDITOR: racing });
    const draft = /your edit is kept in (\S+\.md);/.exec(r.stderr)?.[1];
    const kept = draft !== undefined && existsSync(draft) && readFileSync(draft, "utf8").includes("edit-A");
    if (draft) rmSync(dirname(draft), { recursive: true, force: true });
    check(`persona edit refused because the persona ${what} keeps the edited draft and says how to use it`,
      r.status === 2 && r.stderr.includes("CONFLICT") && r.stderr.includes(`persona ${what} while the operation was open`) && next.test(r.stderr) && kept, shown(r));
  }
  // The seeded default is `default` in the catalog and launches as `default_agent`.
  const seeded = (home: string) => {
    mkdirSync(join(home, "..", ".cotal", "agents"), { recursive: true });
    writeFileSync(join(home, "..", ".cotal", "agents", "default.md"), DEFAULT_AGENT);
  };
  const shownDefault = cotal(["persona", "show", "default", "--json"], seeded, noSeed);
  check("persona show reads the seeded default persona", shownDefault.status === 0 && JSON.parse(shownDefault.stdout).result?.definition?.name === "default_agent", shown(shownDefault));
  const appending = `sh -c 'printf "more\\n" >> "$1"' sh`;
  const editedDefault = cotal(["persona", "edit", "default"], seeded, { ...noSeed, VISUAL: appending, EDITOR: appending });
  check("persona edit saves the seeded default persona", editedDefault.status === 0 && editedDefault.stdout.includes("Persona saved"), shown(editedDefault));
  const unchanged = cotal(["persona", "edit", "default"], seeded, editor);
  check("persona edit of a draft left as it was says the persona is unchanged and saves nothing", unchanged.status === 0 && unchanged.stdout.includes("default is unchanged, so nothing was saved") && !unchanged.stdout.includes("Persona saved"), shown(unchanged));
  const unchangedJson = cotal(["persona", "edit", "default", "--json"], seeded, editor);
  const unchangedEnvelope = (() => { try { return JSON.parse(unchangedJson.stdout) as { outcome?: string; result?: { kind?: string; name?: string } }; } catch { return {}; } })();
  check("persona edit --json emits a structured persona-unchanged receipt on stdout", unchangedJson.status === 0 && unchangedEnvelope.outcome === "no-op" && unchangedEnvelope.result?.kind === "persona-unchanged" && unchangedEnvelope.result.name === "default" && unchangedJson.stderr === "", shown(unchangedJson));
  const noisyEditor = `sh -c 'printf "editor-banner\\n"; printf "more\\n" >> "$1"' sh`;
  const savedJson = cotal(["persona", "edit", "default", "--json"], seeded, { ...noSeed, VISUAL: noisyEditor, EDITOR: noisyEditor });
  const savedEnvelope = (() => { try { return JSON.parse(savedJson.stdout) as { outcome?: string; result?: { kind?: string; action?: string; name?: string } }; } catch { return {}; } })();
  check("persona edit --json routes editor stdout to stderr and emits the saved JSON receipt on stdout", savedJson.status === 0 && savedEnvelope.outcome === "ok" && savedEnvelope.result?.kind === "persona-written" && savedEnvelope.result.action === "saved" && savedJson.stderr.includes("editor-banner"), shown(savedJson));
  const noInputJson = cotal(["persona", "edit", "default", "--json", "--no-input"], seeded, editor);
  check("persona edit --json --no-input still refuses to open an editor", noInputJson.status === 1 && /--no-input forbids one/.test(noInputJson.stdout), shown(noInputJson));
  // A catalog file saved as UTF-16 is named by its encoding, with the step to save it as UTF-8.
  const utf16 = (home: string) => {
    seeded(home);
    writeFileSync(join(home, "..", ".cotal", "agents", "w16.md"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(DEFAULT_AGENT, "utf16le")]));
  };
  const saved = "it is saved as UTF-16, and Cotal reads only UTF-8";
  const listed16 = cotal(["persona", "--json"], utf16, noSeed);
  check("persona names a UTF-16 catalog file by its encoding", listed16.status === 4 && listed16.stdout.includes(`w16.md: ${saved}; save it as UTF-8`), shown(listed16));
  const shown16 = cotal(["persona", "show", "w16", "--json"], utf16, noSeed);
  check("persona show refuses a UTF-16 file by its encoding and says to save it as UTF-8",
    shown16.status === 1 && shown16.stdout.includes(`w16.md: ${saved}`) && /"remedy":"save \S+w16\.md as UTF-8"/.test(shown16.stdout), shown(shown16));
  const old16 = cotal(["personas", "list"], utf16, noSeed);
  check("personas list names it by its encoding too", old16.stdout.includes(`w16.md: ${saved}; save it as UTF-8`), shown(old16));
  const wrongModel = (home: string) => {
    seeded(home);
    writeFileSync(join(home, "..", ".cotal", "agents", "wrong-model.md"), "---\nname: wrong-model\nmodel: 42\n---\n");
    writeFileSync(join(home, "..", ".cotal", "agents", "wrong-yaml.md"), "---\nname: wrong-yaml\nmodel: [private-value\n---\n");
  };
  const modelReason = /wrong-model\.md: "model" must be a string; got number/;
  const yamlReason = /wrong-yaml\.md: the frontmatter is not valid YAML at line 3/;
  const invalidPlain = cotal(["persona", "--plain"], wrongModel, noSeed);
  const invalidJson = cotal(["persona", "--json"], wrongModel, noSeed);
  const report = JSON.parse(invalidJson.stdout) as { outcome: string; result: { items: { name: string; valid: boolean }[] }; warnings: { code: string; message: string }[] };
  check("persona --plain lists the parser rules without quoting the YAML excerpt",
    invalidPlain.status === 4 && /default +.*readable/m.test(invalidPlain.stdout) && modelReason.test(invalidPlain.stderr) && yamlReason.test(invalidPlain.stderr) && !invalidPlain.stderr.includes("private-value"), shown(invalidPlain));
  check("persona --json keeps readable definitions and returns only the safe parser reasons for invalid definitions",
    invalidJson.status === 4 && report.outcome === "partial" && report.result.items.some((item) => item.name === "default" && item.valid) &&
      report.warnings.some((w) => w.code === "SCHEMA_INVALID" && modelReason.test(w.message)) && report.warnings.some((w) => w.code === "SCHEMA_INVALID" && yamlReason.test(w.message)) && !invalidJson.stdout.includes("private-value"), shown(invalidJson));
  const partialLegacy = cotal(["personas", "list"], wrongModel, noSeed);
  check("personas list exits 4 but still prints readable entries and the parser reason",
    partialLegacy.status === 4 && /^default\s/m.test(partialLegacy.stdout) && modelReason.test(partialLegacy.stdout), shown(partialLegacy));
  // A catalog file that is a FIFO would block a read, so the list marks it unreadable and names it
  // rather than waiting on it.
  if (process.platform !== "win32") {
    const fifo = (home: string) => {
      seeded(home);
      spawnSync("mkfifo", [join(home, "..", ".cotal", "agents", "x.md")]);
    };
    const listed = cotal(["persona", "--json"], fifo, noSeed);
    const doc = (() => { try { return JSON.parse(listed.stdout) as { result?: { items?: { name: string; valid: boolean }[] }; warnings?: { code: string; message: string }[] }; } catch { return {}; } })();
    check("persona lists a FIFO in its catalog as unreadable, naming it, without waiting on it",
      listed.status === 4 && doc.result?.items?.some((item) => item.name === "x" && !item.valid) === true && doc.result.items.some((item) => item.name === "default" && item.valid) &&
        doc.warnings?.some((w) => w.code === "PERMISSION_DENIED" && /^persona is not a regular file: \S+\/x\.md; it was not read$/.test(w.message)) === true, shown(listed));
  }
  // A signal to the CLI while the editor is open reaches the editor. These editors signal the CLI,
  // their parent, themselves. SIGTERM, or a Ctrl-C that ends the editor, saves nothing and reports it;
  // an editor that takes Ctrl-C as a key keeps the edit going.
  if (process.platform !== "win32") {
    const interrupted = (name: string, script: string) => {
      const drafts = mkdtempSync(join(tmpdir(), "cotal-entry-drafts-"));
      cleanup.push(drafts);
      const path = join(drafts, "..", `${name}-${process.pid}.sh`);
      writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      cleanup.push(path);
      let file = "";
      const r = cotal(["persona", "edit", "x"], (home) => { persona(home); file = join(home, "..", ".cotal", "agents", "x.md"); }, { ...noSeed, VISUAL: path, EDITOR: path, TMPDIR: drafts });
      return { r, drafts: readdirSync(drafts), saved: readFileSync(file, "utf8") };
    };
    const term = interrupted("term", 'kill -TERM "$PPID"; exec sleep 30');
    check("persona edit on SIGTERM stops the editor, exits 143, saves nothing and removes the unchanged draft",
      term.r.status === 143 && term.r.stderr.includes("Interrupted while the editor was open, so nothing was saved and x is unchanged.") && term.drafts.length === 0 && term.saved === "---\nname: x\n---\nhi\n", { ...shown(term.r), drafts: term.drafts });
    const half = interrupted("half", 'printf "half\\n" >> "$1"; kill -TERM "$PPID"; exec sleep 30');
    const kept = /Your draft is kept in (\S+\.md);/.exec(half.r.stderr)?.[1];
    check("persona edit on SIGTERM keeps a changed draft and names it",
      half.r.status === 143 && kept !== undefined && readFileSync(kept, "utf8").endsWith("half\n") && half.drafts.length === 1 && !half.saved.includes("half"), { ...shown(half.r), drafts: half.drafts });
    const ctrlC = interrupted("int", 'kill -INT "$PPID"; exec sleep 30');
    check("persona edit on a Ctrl-C that ends the editor exits 130 and saves nothing",
      ctrlC.r.status === 130 && ctrlC.r.stderr.includes("Interrupted while the editor was open, so nothing was saved and x is unchanged.") && ctrlC.drafts.length === 0, { ...shown(ctrlC.r), drafts: ctrlC.drafts });
    const key = interrupted("key", 'got=; trap "got=1" INT; kill -INT "$PPID"; i=0\nwhile [ -z "$got" ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done\n[ -n "$got" ] && printf "more\\n" >> "$1"');
    check("persona edit keeps going when the editor takes Ctrl-C as a key, and saves its edit",
      key.r.status === 0 && key.r.stdout.includes("Persona saved") && key.saved.endsWith("more\n") && key.drafts.length === 0, { ...shown(key.r), drafts: key.drafts });
  }
  for (const sub of ["list", "show", "edit", "new", "rm"]) {
    const help = cotal(["help", "personas", sub]);
    check(`help personas ${sub} prints that subcommand's help`, help.status === 0 && help.stdout.includes(`cotal personas ${sub}`), shown(help));
  }
  // A catalog folder its owner made read-only stays read-only. Root writes through the mode, so the
  // cell runs only for an ordinary POSIX user.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    let agents = "";
    const locked = (home: string) => {
      seeded(home);
      agents = join(home, "..", ".cotal", "agents");
      chmodSync(agents, 0o500);
    };
    const refusedCreate = cotal(["persona", "create", "locked", "--prompt", "x", "--subscribe", ""], locked, noSeed);
    const after = { mode: (statSync(agents).mode & 0o777).toString(8), files: readdirSync(agents).sort() };
    chmodSync(agents, 0o700);
    check("persona create refuses a read-only catalog with PERMISSION_DENIED and leaves it as it was",
      refusedCreate.status === 2 && /PERMISSION_DENIED/.test(refusedCreate.stderr) && after.mode === "500" && after.files.join() === "default.md", { ...shown(refusedCreate), after });
    // The edit draft is made in TMPDIR. One that is missing, not a folder or not writable is refused
    // by name, exit 2, before anything is made, instead of as a raw errno with an unknown outcome.
    const scratch = mkdtempSync(join(tmpdir(), "cotal-entry-tmp-"));
    cleanup.push(scratch);
    const file = join(scratch, "file");
    writeFileSync(file, "");
    const unwritable = join(scratch, "locked");
    mkdirSync(unwritable, { mode: 0o500 });
    for (const [what, dir, code] of [["missing", join(scratch, "nope"), "TARGET_UNAVAILABLE"], ["a file", file, "TARGET_UNAVAILABLE"], ["not writable", unwritable, "PERMISSION_DENIED"]] as const) {
      const r = cotal(["persona", "edit", "x"], persona, { ...editor, TMPDIR: dir });
      check(`persona edit with a TMPDIR that is ${what} refuses ${code}, exit 2, naming it`,
        r.status === 2 && r.stderr.includes(code) && r.stderr.includes(`the temporary directory ${dir} `) && r.stderr.includes("Next") && readdirSync(unwritable).length === 0, shown(r));
    }
    chmodSync(unwritable, 0o700);
    // EROFS comes from the mount, independent of the fixture directory's permission bits.
    const hook = join(scratch, "readonly.cjs");
    writeFileSync(hook, `const fs = require('node:fs'), path = require('node:path');
const deny = () => { throw Object.assign(new Error('read-only file system'), { code: 'EROFS' }); };
const access = fs.accessSync, temp = fs.mkdtempSync;
fs.accessSync = (p, mode) => p === path.join(process.cwd(), process.env.READONLY_ENTRY) && (mode & fs.constants.W_OK) ? deny() : access(p, mode);
fs.mkdtempSync = (p, ...args) => p === path.join(process.env.TMPDIR, 'cotal-persona-') && process.env.READONLY_ENTRY === 'draft' ? deny() : temp(p, ...args);
require('node:module').syncBuiltinESMExports();`);
    for (const [entry, args, remedy] of [
      [".cotal", ["up", "--server", "nats://127.0.0.1:1"], "retry with the project on a writable file system"],
      [".cotal/agents", ["persona", "edit", "x"], "retry with the catalog on a writable file system"],
      ["draft", ["persona", "edit", "x"], "set TMPDIR to a writable folder you own, then retry"],
    ] as const) {
      const r = cotal([...args, "--json"], persona, { ...editor, TMPDIR: scratch, READONLY_ENTRY: entry, NODE_OPTIONS: `--require=${JSON.stringify(hook)}` });
      const error = envelopes(r)[0]?.error;
      check(`read-only ${entry} gives a filesystem remedy`, r.status === 2 && error?.code === "PERMISSION_DENIED" && error.message?.includes("EROFS") && error.remedy === remedy, shown(r));
    }
    // `up` writes under .cotal first, so one this account cannot write is refused before anything is
    // started or written, naming it and the chmod.
    let dotCotal = "";
    const readOnly = cotal(["up", "--server", "nats://127.0.0.1:1"], (home) => {
      mkdirSync(join(home, "..", ".cotal"), { mode: 0o700 });
      dotCotal = realpathSync(join(home, "..", ".cotal"));
      chmodSync(dotCotal, 0o500);
    }, noSeed);
    const left = readdirSync(dotCotal);
    chmodSync(dotCotal, 0o700);
    check("up refuses a .cotal it cannot write with PERMISSION_DENIED, exit 2, naming it and chmod u+wx, and writes nothing",
      readOnly.status === 2 && readOnly.stderr.includes("PERMISSION_DENIED") && readOnly.stderr.includes(`${dotCotal} does not grant this account both write and search access`) && readOnly.stderr.includes(`chmod u+wx ${dotCotal}`) && left.length === 0, { ...shown(readOnly), left });
  }
  // A catalog travels with a cloned repo, so the legacy list escapes the control characters it reads
  // from one, and the flags that write a persona refuse them.
  const E = "\x1b]0;PWN\x07\x1b[2J";
  const raw = /[\x07\x1b]/;
  const hostile = (home: string) => {
    mkdirSync(join(home, "..", ".cotal", "agents"), { recursive: true });
    writeFileSync(join(home, "..", ".cotal", "agents", "h.md"), card);
  };
  const card = `---\nname: h\nrole: reviewer\ndescription: "d\\e]0;PWN\\aR\\e[2JD"\n---\nbody ${E}B\n`;
  for (const argv of [["personas", "list"], ["personas", "list", "-v"]]) {
    const r = cotal(argv, hostile, noSeed);
    check(`cotal ${argv.join(" ")} escapes the catalog's control characters`,
      r.status === 0 && !raw.test(r.stdout + r.stderr) && r.stdout.includes("d\\u001b]0;PWN\\u0007R\\u001b[2JD") &&
        (argv.length === 2 || r.stdout.includes("    body \\u001b]0;PWN\\u0007\\u001b[2JB")), shown(r));
  }
  const unparseable = cotal(["personas", "list", "--space", "entry"], (home) => {
    seeded(home);
    writeFileSync(join(home, "..", ".cotal", "agents", "broken.md"), "---\nname: broken\nmodel: [unclosed\n---\nbody\n");
    writeFileSync(join(home, "..", ".cotal", "agents", "duplicate.md"), "---\nname: duplicate\nrole: private-first\nrole: private-second\n---\nExample persona.\n");
  }, noSeed);
  check("personas list names the file and the duplicate key's file position without printing YAML values",
    unparseable.status === 4 && /^default\s/m.test(unparseable.stdout) &&
      /^duplicate +⨯ unparseable agent file .*duplicate\.md: the frontmatter has a duplicate YAML key at line 4, column 1$/m.test(unparseable.stdout) &&
      !/private-first|private-second/.test(unparseable.stdout + unparseable.stderr), shown(unparseable));
  check("personas list names other YAML syntax errors without printing a source excerpt",
    /^broken +⨯ unparseable agent file .*broken\.md: the frontmatter is not valid YAML at line 3, column 17$/m.test(unparseable.stdout) &&
      !/unclosed|^ +\^$/m.test(unparseable.stdout + unparseable.stderr), shown(unparseable));
  // Only a catalog folder that does not exist lists as empty. One that cannot be read is refused, as
  // `persona` refuses it, under the space it read. A folder this account owns whose mode denies it is
  // given the chmod that lets it read, and the run leaves the mode as it was. Any other read error
  // gets no next step. Root reads through the mode, so those cells run only for an ordinary POSIX user.
  const absent = cotal(["personas", "list"], (home) => mkdirSync(join(home, "..", ".cotal")), noSeed);
  check("personas list reports no personas when the catalog folder does not exist", absent.status === 0 && absent.stdout.includes("no personas in "), shown(absent));
  const emptyCatalog = (home: string) => mkdirSync(join(home, "..", ".cotal", "agents"), { recursive: true });
  const offline = cotal(["personas", "list", "--space", "entry"], emptyCatalog, noSeed);
  check("plain personas list works offline and suggests creation with an explicit subscription and target",
    offline.status === 0 && offline.stdout.includes("no personas in ") && offline.stdout.includes('cotal personas new example --space entry --prompt "Help with this project" --subscribe ""'), shown(offline));
  const running = cotal(["personas", "list", "--space", "entry", "--running"], emptyCatalog, noSeed);
  check("personas list --running refuses a prepared but unstarted space even with an empty catalog",
    running.status === 1 && running.stdout === "" && running.stderr.includes('"entry" is prepared but not started') && running.stderr.includes("start it with `cotal up`"), shown(running));
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    let agents = "", mode = "";
    const locked = (home: string) => {
      persona(home);
      agents = realpathSync(join(home, "..", ".cotal", "agents"));
      chmodSync(agents, 0o000);
    };
    const unlock = () => { mode = (statSync(agents).mode & 0o777).toString(8); chmodSync(agents, 0o700); };
    const envelope = (r: Run) => { try { return JSON.parse(r.stdout) as { target?: { space?: string }; error?: { code?: string; message?: string; remedy?: string } }; } catch { return {}; } };
    const unreadable = cotal(["personas", "list"], locked, noSeed);
    unlock();
    const space = /^Mesh: (\S+)$/m.exec(unreadable.stderr)?.[1];
    check("personas list refuses an unreadable catalog folder with PERMISSION_DENIED, exit 2, naming it, its space and the chmod, and leaves its mode",
      unreadable.status === 2 && unreadable.stderr.includes("PERMISSION_DENIED") && unreadable.stderr.includes(`cannot read persona catalog: ${agents}`) && space !== undefined &&
        /^ {2}Space: +(\S+)$/m.exec(unreadable.stderr)?.[1] === space && unreadable.stderr.includes(`\nNext\n  make it readable by you with \`chmod u+rx ${agents}\``) && mode === "0" && !unreadable.stdout.includes("no personas"), { ...shown(unreadable), mode });
    const listed = cotal(["persona", "--json"], locked, noSeed);
    unlock();
    const refused = envelope(listed);
    check("persona --json gives an unreadable catalog folder it owns the chmod that lets it read, naming its space, and leaves its mode",
      listed.status === 2 && refused.error?.code === "PERMISSION_DENIED" && refused.error.message === `cannot read persona catalog: ${agents}` &&
        refused.error.remedy === `make it readable by you with \`chmod u+rx ${agents}\`` && typeof refused.target?.space === "string" && refused.target.space !== "" && mode === "0", { ...shown(listed), mode });
    // A link whose name is longer than a file name can be fails the read with ENAMETOOLONG, which no chmod fixes.
    let link = "";
    const tooLong = (home: string) => {
      mkdirSync(join(home, "..", ".cotal"));
      link = join(realpathSync(join(home, "..", ".cotal")), "agents");
      symlinkSync("n".repeat(300), link);
    };
    const other = cotal(["persona", "--json"], tooLong, noSeed), otherError = envelope(other).error;
    check("persona --json refuses a catalog folder it cannot read for another reason with PERMISSION_DENIED and no next step",
      other.status === 2 && otherError?.code === "PERMISSION_DENIED" && otherError.message === `cannot read persona catalog: ${link}` && otherError.remedy === undefined, shown(other));
    const otherList = cotal(["personas", "list"], tooLong, noSeed);
    check("personas list refuses a catalog folder it cannot read for another reason with no next step",
      otherList.status === 2 && otherList.stderr.includes(`cannot read persona catalog: ${link}`) && !otherList.stderr.includes("Next") && !otherList.stderr.includes("chmod"), shown(otherList));
  }
  // The preview was cut at 100 characters whatever the width, so a wide terminal lost its end.
  const longLine = `A reviewer persona whose one-line prompt runs past the old hundred-character cut ${"x".repeat(40)} END`;
  const wide = cotal(["personas", "list"], (home) => {
    mkdirSync(join(home, "..", ".cotal", "agents"), { recursive: true });
    writeFileSync(join(home, "..", ".cotal", "agents", "long.md"), `---\nname: long\n---\n${longLine}\n`);
  }, noSeed);
  check("personas list prints a long first prompt line whole when nothing limits the width",
    wide.status === 0 && wide.stdout.includes(`  ${longLine}\n`) && !wide.stdout.includes("…"), shown(wide));
  const piped = cotal(["personas", "show", "h"], hostile, noSeed);
  check("personas show piped writes the file byte for byte and nothing else", piped.status === 0 && piped.stdout === card, shown(piped));
  // Legacy `personas show` refuses as `persona show` does: a missing persona, an invalid definition and
  // a name no persona can have.
  const malformed = (home: string) => {
    persona(home);
    writeFileSync(join(home, "..", ".cotal", "agents", "bad.md"), "---\nname: bad\nsubscribe: [\n---\nbody\n");
  };
  for (const [what, name, status, reason] of [["missing", "nosuch", 2, "TARGET_NOT_FOUND"], ["malformed", "bad", 1, "SCHEMA_INVALID"], ["badly named", "a/b", 1, "persona show needs a catalog filename stem"]] as const) {
    const legacy = cotal(["personas", "show", name], malformed, noSeed);
    const current = cotal(["persona", "show", name], malformed, noSeed);
    check(`personas show refuses a ${what} persona as persona show does`,
      legacy.status === status && current.status === status && legacy.stderr.includes(reason) && current.stderr.includes(reason) && legacy.stdout === "", { legacy: shown(legacy), current: shown(current) });
  }
  for (const argv of [["persona", "create", "q", "--role"], ["persona", "create", "q", "--model"], ["personas", "new", "q", "--role"]]) {
    const r = cotal([...argv, `v${E}`, "--prompt", "body", "--subscribe", ""], persona, noSeed);
    check(`cotal ${argv.join(" ")} refuses control characters`,
      r.status === 1 && r.stderr.includes(`${argv[3]} takes a label without control characters`) && !raw.test(r.stdout + r.stderr), shown(r));
  }
  // `personas new` refuses a role `spawn --role` would refuse, as `persona create` does, and writes
  // nothing: no new persona, and a persona it would replace with --force stays as it was.
  for (const [name, role] of [["broken", "bad.role"], ["x", "bad role"], ["x", "bad#role"]] as const) {
    let agents = "";
    const r = cotal(["personas", "new", name, "--prompt", "body", "--subscribe", "", "--role", role, ...(name === "x" ? ["--force"] : [])], (home) => { persona(home); agents = join(home, "..", ".cotal", "agents"); }, noSeed);
    check(`personas new ${name} --role ${JSON.stringify(role)} is refused naming the NATS-safe token rule, and nothing is written`,
      r.status === 1 && r.stderr.includes(`--role: invalid role "${role}": must be a single NATS-safe token ([A-Za-z0-9_-])`) && !r.stdout.includes("spawn it") &&
        readdirSync(agents).join() === "x.md" && readFileSync(join(agents, "x.md"), "utf8") === "---\nname: x\n---\nhi\n", { ...shown(r), files: readdirSync(agents) });
  }
  {
    let file = "";
    const r = cotal(["personas", "new", "x", "--prompt", "body", "--subscribe", "", "--role", "re-view_er1", "--force"], (home) => { persona(home); file = join(home, "..", ".cotal", "agents", "x.md"); }, noSeed);
    check("control: personas new --force with a valid role saves it and suggests the launch with that role",
      r.status === 0 && r.stdout.includes("spawn it:  `cotal spawn x --role re-view_er1`") && readFileSync(file, "utf8").includes("role: re-view_er1"), shown(r));
  }
  // A channel refusal quotes the value with its control characters escaped.
  for (const flag of ["--subscribe", "--allow-subscribe", "--allow-publish"]) {
    const r = cotal(["persona", "create", "q", "--prompt", "body", ...(flag === "--subscribe" ? [] : ["--subscribe", ""]), flag, `v${E}`], persona, noSeed);
    check(`cotal persona create q ${flag} escapes control characters in its refusal`,
      r.status === 1 && r.stderr.includes(`${flag}: invalid channel "v\\u001b]0;PWN\\u0007`) && !raw.test(r.stdout + r.stderr), shown(r));
  }
  // A name that differs from an existing persona's only in case is refused, and nothing is written.
  for (const argv of [["persona", "create", "X", "--prompt", "body", "--subscribe", ""], ["personas", "new", "X", "--prompt", "body", "--subscribe", "", "--force"]]) {
    let agents = "";
    const r = cotal(argv, (home) => { persona(home); agents = join(home, "..", ".cotal", "agents"); }, noSeed);
    check(`${argv.slice(0, 3).join(" ")} refuses a name that differs from x only in case`,
      r.status === 2 && r.stderr.includes("persona 'X' differs from the existing 'x' only in case") && r.stderr.includes("CONFLICT") && readdirSync(agents).join() === "x.md", { ...shown(r), files: readdirSync(agents) });
  }
  // `personas list -v` prints each body once: a summary that is the body's first line is skipped.
  const verbose = cotal(["personas", "list", "-v"], (home) => {
    persona(home);
    writeFileSync(join(home, "..", ".cotal", "agents", "d.md"), "---\nname: d\ndescription: Reviews pull requests.\n---\nReviews pull requests.\nThen it reports.\n");
  }, noSeed);
  check("personas list -v prints a body's first line once, with or without a matching description",
    verbose.status === 0 && verbose.stdout.split("Reviews pull requests.").length === 2 && verbose.stdout.includes("    Then it reports.") && verbose.stdout.split(/^ +hi$/m).length === 2, shown(verbose));
  // A persona file that is a link lists with a warning naming the file it links to, and show, edit
  // and remove refuse it with that file as the next step, leaving the link in place.
  {
    const outside = mkdtempSync(join(tmpdir(), "cotal-entry-link-"));
    cleanup.push(outside);
    const target = join(outside, "linked.md");
    writeFileSync(target, "---\nname: linked\nsubscribe: []\n---\nI am linked.\n");
    const real = realpathSync(target);
    let link = "";
    const linked = (home: string) => { persona(home); link = join(home, "..", ".cotal", "agents", "linked.md"); symlinkSync(target, link); };
    const listed = cotal(["persona", "--json"], linked, noSeed);
    const envelope = (() => { try { return JSON.parse(listed.stdout) as { completeness?: string; warnings?: { code: string; target: { name?: string; link?: string }; message: string }[] }; } catch { return undefined; } })();
    const warned = envelope?.warnings?.find((w) => w.target.name === "linked");
    check("persona --json warns on a linked persona, naming the file it links to, and the listing stays complete",
      listed.status === 0 && envelope?.completeness === "complete" && warned?.code === "PERMISSION_DENIED" && warned.target.link === real && warned.message.includes(`is a link to ${real}; persona show, edit and remove refuse a link`), shown(listed));
    const plain = cotal(["persona", "--plain"], linked, noSeed);
    const legacy = cotal(["personas", "list"], linked, noSeed);
    check("persona and personas list name the link and its file in their text listings",
      plain.status === 0 && plain.stderr.includes(`is a link to ${real}`) && legacy.status === 0 && legacy.stdout.includes(`linked.md is a link to ${real}; persona show, edit and remove refuse a link`), { plain: shown(plain), legacy: shown(legacy) });
    for (const argv of [["persona", "show", "linked"], ["personas", "show", "linked"], ["persona", "edit", "linked"], ["persona", "remove", "linked", "--yes"]]) {
      const r = cotal(argv, linked, argv[1] === "edit" ? editor : noSeed);
      check(`${argv.join(" ")} refuses a linked persona with the file it links to as Next`,
        r.status === 2 && r.stderr.includes("PERMISSION_DENIED") && r.stderr.includes(`is a link to ${real}; replace the link with a copy of that file`) && lstatSync(link).isSymbolicLink(), shown(r));
    }
    const absentTarget = "../../../stubs/missing.md";
    for (const command of ["persona", "personas"]) {
      const r = cotal([command, "show", "dangling"], (home) => {
        persona(home);
        link = join(home, "..", ".cotal", "agents", "dangling.md");
        symlinkSync(absentTarget, link);
      }, noSeed);
      check(`${command} show names a missing link target and suggests restoring it or replacing the link`,
        r.status === 2 && r.stderr.includes("PERMISSION_DENIED") && r.stderr.includes(`is a link to ${absentTarget}, but its target is missing`)
        && r.stderr.includes("Move the link aside and put a regular persona file in its place. To use the original definition, restore the target first and copy that file into the catalog.")
        && !r.stderr.includes("with a copy") && !existsSync(link) && readlinkSync(link) === absentTarget, shown(r));
    }
    const folderLink = cotal(["persona", "show", "linked"], (home) => {
      persona(home);
      symlinkSync(outside, join(home, "..", ".cotal", "agents", "linked.md"), "dir");
    }, noSeed);
    check("persona show does not suggest copying a link's directory target",
      folderLink.status === 2 && folderLink.stderr.includes("PERMISSION_DENIED") && folderLink.stderr.includes("its target is not a readable regular file") && !folderLink.stderr.includes("with a copy"), shown(folderLink));
  }
  // A catalog folder that is a file or a link to itself holds no personas: every catalog command
  // refuses CONFLICT naming it and what it is, and the listing is not shown as empty.
  for (const [shape, what] of [["a file", "is a file, not a folder"], ["a link to itself", "is a link that loops back on itself"]] as const) {
    const broken = (home: string) => {
      const agents = join(home, "..", ".cotal", "agents");
      mkdirSync(join(home, "..", ".cotal"), { recursive: true });
      if (shape === "a file") writeFileSync(agents, "not a catalog\n");
      else symlinkSync("agents", agents);
    };
    for (const argv of [["persona", "--json"], ["personas", "list"], ["persona", "show", "x"], ["persona", "create", "y", "--prompt", "Y.", "--subscribe", ""]]) {
      const r = cotal(argv, broken, noSeed);
      const said = (r.stdout + r.stderr).replace(/\s+/g, " ");
      check(`${argv.slice(0, 2).join(" ")} refuses a .cotal/agents that is ${shape} and explains how to recover the catalog`,
        r.status === 2 && said.includes("CONFLICT") && said.includes(`.cotal/agents ${what}, so it holds no personas`)
        && said.includes("restore their catalog folder there") && said.includes("retry the original create command with its source and target options")
        && !said.includes("cotal persona create <name>") && !said.includes("no personas in"), shown(r));
    }
  }
  // A definition over 1 MiB is refused by create and edit with one refusal, and nothing is saved.
  {
    const big = mkdtempSync(join(tmpdir(), "cotal-entry-big-"));
    cleanup.push(big);
    const body = join(big, "body.txt");
    writeFileSync(body, "x".repeat(1024 * 1024));
    const grow = join(big, "grow.sh");
    writeFileSync(grow, `#!/bin/sh\ncat '${body}' >> "$1"\n`, { mode: 0o755 });
    const over = /the persona definition is \d+ bytes, over the 1 MiB limit, so it was not saved/;
    let agents = "";
    const created = cotal(["persona", "create", "big", "--from", body, "--subscribe", ""], (home) => { persona(home); agents = join(home, "..", ".cotal", "agents"); }, noSeed);
    check("persona create counts the frontmatter in the 1 MiB limit and writes nothing", created.status === 1 && over.test(created.stderr) && created.stderr.includes("SCHEMA_INVALID") && created.stderr.includes("including frontmatter, to 1048576 bytes or less") && readdirSync(agents).join() === "x.md", shown(created));
    let file = "";
    const edited = cotal(["persona", "edit", "x"], (home) => { persona(home); file = join(home, "..", ".cotal", "agents", "x.md"); }, { ...noSeed, VISUAL: grow, EDITOR: grow, TMPDIR: big });
    const kept = /your edit is kept in (\S+\.md);/.exec(edited.stderr)?.[1];
    check("persona edit refuses a definition over 1 MiB the same way and keeps the draft", edited.status === 1 && over.test(edited.stderr) && kept !== undefined && statSync(kept).size > 1024 * 1024 && readFileSync(file, "utf8") === "---\nname: x\n---\nhi\n", shown(edited));
  }
  // An empty --model is refused by name.
  for (const [argv, model] of [[["persona", "create", "q"], ""], [["persona", "create", "q"], " "], [["personas", "new", "q"], ""]] as const) {
    const r = cotal([...argv, "--model", model, "--prompt", "body", "--subscribe", ""], persona, noSeed);
    check(`cotal ${argv.join(" ")} --model ${JSON.stringify(model)} is refused naming --model`,
      r.status === 1 && r.stderr.includes("--model is empty") && !r.stderr.includes("invalid persona fields"), shown(r));
  }
  // A name refusal says which rule it broke.
  for (const [name, reason] of [["a".repeat(200), "persona names are at most 128 characters; this one has 200"], ["a.b", "persona names use letters, digits, '_' or '-', up to 128 characters"]]) {
    const r = cotal(["persona", "create", name, "--prompt", "x", "--subscribe", ""], persona, noSeed);
    check(`persona create refuses a ${name.length > 3 ? "200-character" : "dotted"} name with its reason`, r.status === 1 && [`✗ ${reason}`, `! ${reason}`].some((line) => r.stderr.startsWith(line)), shown(r));
  }
  // A --server that no registration names reads the project in this folder, as launch does.
  const inProject = cotal(["persona", "--json", "--server", "nats://127.0.0.1:1"], persona, noSeed);
  check("control: in a project, persona --server <unregistered> lists that project's catalog",
    inProject.status === 0 && /"kind":"personas","items":\[\{"name":"x"/.test(inProject.stdout), shown(inProject));
  // A channel flag entry the channel rules refuse names the flag and the entry, not the private draft.
  for (const [flag, value] of [["--subscribe", "#general"], ["--allow-subscribe", "a b"], ["--allow-publish", "kanäle"]] as const) {
    const r = cotal(["persona", "create", "q", "--prompt", "body", ...(flag === "--subscribe" ? [flag, value] : ["--subscribe", "", flag, value]), "--json"], persona, noSeed);
    check(`persona create ${flag} ${value} is USAGE_INVALID, naming the flag and the entry`,
      r.status === 1 && r.stdout.includes('"code":"USAGE_INVALID"') && r.stdout.includes(`${flag}: invalid channel \\"${value}\\"`) && !r.stdout.includes("cotal-persona-") &&
        (value !== "#general" || r.stdout.includes("name the channel without its #, as general")), shown(r));
  }
  for (const args of [["persona", "create", "q", "--prompt", "body"], ["spawn", "--dry-run"]]) {
    for (const value of ["##general", "#", "#two words"]) {
      const r = cotal([...args, "--subscribe", value, "--json"], persona, noSeed);
      const error = envelopes(r)[0]?.error;
      check(`${args[0]} offers a spelling only for a valid channel`, r.status === 1 && error?.code === "USAGE_INVALID" && error.remedy === (value === "##general" ? "name the channel without its #, as general" : "provide a valid channel name or pattern without a leading #"), shown(r));
    }
  }
  const outside = cotal(["persona", "create", "q", "--prompt", "body", "--subscribe", "general", "--allow-subscribe", "ops", "--json"], persona, noSeed);
  check("persona create with --subscribe outside --allow-subscribe is USAGE_INVALID, naming both flags",
    outside.status === 1 && outside.stdout.includes('"code":"USAGE_INVALID"') && outside.stdout.includes("every --subscribe channel must be within --allow-subscribe") && !outside.stdout.includes("cotal-persona-"), shown(outside));
}

{
  const server = "nats://127.0.0.1:1";
  const args = ["run", "resume", "run-example", "--file", "recovery.cotal.js", "--space", "custom-workflows", "--server", server, "--timeout", "30s", "--json"];
  const refused = cotal(args, undefined, noSeed);
  const receipt = JSON.parse(refused.stdout);
  check("hosted resume tells the caller to remove only the source file option",
    refused.status === 1 && refused.stderr === "" && receipt.error?.code === "USAGE_INVALID"
    && receipt.error.remedy.startsWith("remove only --file and its value from the original command, then rerun it"), shown(refused));
  const retried = cotal([...args.slice(0, 3), ...args.slice(5)], undefined, noSeed);
  const retryReceipt = JSON.parse(retried.stdout);
  check("following the resume advice keeps JSON and reaches the explicit broker without a space registration",
    retried.status === 2 && retried.stderr === "" && retryReceipt.target?.space === "custom-workflows"
    && retryReceipt.error?.code === "TARGET_UNAVAILABLE" && retryReceipt.error.message.includes(server), shown(retried));
}

// ── team check names each located manifest problem, without quoting a persona file ───────────────
{
  const head = "apiVersion: cotal/v1\nkind: Mesh\nspace: entry\nagent: claude\n";
  const files = (manifest: string) => (home: string) => {
    mkdirSync(join(home, "..", "agents"), { recursive: true });
    writeFileSync(join(home, "..", "agents", "sec.md"), "---\nname: sec\nmodel: [SECRETPERSONA42\n---\nSec.\n");
    writeFileSync(join(home, "..", "m.yaml"), manifest);
  };
  const help = cotal(["team", "check", "--help"], undefined, noSeed);
  check("team check help explains the manifest space assertion", help.status === 0 &&
    help.stdout.includes("[--space <name>]") && /--space must match\s+the manifest/.test(help.stdout), shown(help));
  const manifest = files(`${head}channels:\n  ops: {}\n`);
  const match = cotal(["team", "check", "m.yaml", "--space", "entry", "--json"], manifest, noSeed);
  check("team check accepts the manifest space without a broker", match.status === 0 &&
    JSON.parse(match.stdout).result?.space === "entry", shown(match));
  const mismatch = cotal(["team", "check", "m.yaml", "--space", "another", "--json"], manifest, noSeed);
  check("team check refuses a different space as a conflict", mismatch.status === 2 &&
    JSON.parse(mismatch.stdout).error?.code === "CONFLICT", shown(mismatch));
  const cases: [string, string, string[]][] = [
    ["a tab indent", `${head}channels:\n\tops: {}\n`, ["m.yaml:6:1: Tabs are not allowed as indentation at line 6, column 1"]],
    ["a misspelt key", `${head}chanels:\n  ops: {}\n`, ['m.yaml:5:1: unknown key "chanels": did you mean "channels", which is required?', "has a problem,"]],
    ["an alias bomb", `${head}channels: {}\na: &a [x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]\ne: [*d,*d,*d,*d,*d,*d,*d,*d,*d]\n`, ["m.yaml: Excessive alias count indicates a resource exhaustion attack"]],
    ["an undeclared subscriber", `${head}channels:\n  ops:\n    subscribe: [ghost]\n`, ["has a problem,", 'm.yaml:7:17: "ghost" is not declared in agents: (at channels.ops.subscribe.0)']],
    ["a persona with invalid frontmatter", `${head}agents:\n  sec: agents/sec.md\nchannels:\n  ops:\n    subscribe: [sec]\n`, ["m.yaml: agent file ", "sec.md: invalid YAML frontmatter; Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 24 (at agents.sec)"]],
    ["a missing channels map and the missing persona behind it", `${head}agents:\n  ghost: ./agents/ghost.md\n`, ["2 problems", "m.yaml:1:1: `channels:` is required (at channels)", "m.yaml:6:10: persona file not found: ", "ghost.md (at agents.ghost)"]],
    ["a missing persona alone", `${head}agents:\n  ghost: ./agents/ghost.md\nchannels:\n  ops:\n    subscribe: [ghost]\n`, ["m.yaml:6:10: persona file not found: ", "ghost.md (at agents.ghost)"]],
    ["a subscriber after repeated names", `${head}agents: { worker: { instructions: Review. } }\nchannels:\n  ops:\n    subscribe:\n      - worker\n      - worker\n      - ghost\n      - ghost\n`, ["has a problem,", 'm.yaml:11:9: "ghost" is not declared in agents: (at channels.ops.subscribe.2)']],
    ["two references to the same missing persona", `${head}agents:\n  first: ./shared.md\n  second:\n    role: helper\n    persona: ./shared.md\nchannels: {}\n`, ["2 problems", "m.yaml:6:10: persona file not found: ", "shared.md (at agents.first)", "m.yaml:9:14: persona file not found: ", "shared.md (at agents.second.persona)"]],
    ["an empty file", "", ["m.yaml:1:1: the manifest is empty; it needs apiVersion, kind, space and channels"]],
    ["a list where a mapping goes", `${head}channels: [ops]\n`, ["m.yaml:5:11: expected a mapping, not a list (at channels)"]],
    ["a kind other than Mesh", `${head.replace("kind: Mesh", "kind: Team")}channels: {}\n`, ['m.yaml:2:7: must be "Mesh" (at kind)']],
  ];
  for (const verb of ["boot", "deploy"]) {
    const r = cotal(["team", verb, "m.yaml"], files(cases[0]![1]), noSeed);
    check(`team ${verb} names a manifest problem by file, line and reason`,
      r.status === 1 && cases[0]![2].every((part) => r.stderr.includes(part)) && r.stderr.includes("fix each named problem and run team check again"), shown(r));
  }
  for (const [label, manifest, located] of cases) {
    const r = cotal(["team", "check", "m.yaml"], files(manifest), noSeed);
    check(`team check names ${label} by file, line and reason`,
      r.status === 1 && located.every((part) => r.stderr.includes(part)) && r.stderr.includes("fix each named problem and run team check again") && !r.stderr.includes("SECRETPERSONA42"), shown(r));
  }
  // `persona` takes a path: a bare name is refused with that rule, and with the path of the catalog
  // persona of that name when the project has one.
  const bare = (catalog: boolean) => (home: string) => {
    files(`${head}agents:\n  rev: p20\nchannels:\n  ops:\n    subscribe: [rev]\n`)(home);
    if (!catalog) return;
    mkdirSync(join(home, "..", ".cotal", "agents"), { recursive: true });
    writeFileSync(join(home, "..", ".cotal", "agents", "p20.md"), "---\nname: p20\n---\nReview.\n");
  };
  const cataloged = cotal(["team", "check", "m.yaml"], bare(true), noSeed);
  check("team check of a bare persona name says persona takes a path and names the catalog persona's",
    cataloged.status === 1 && cataloged.stderr.includes("m.yaml:6:8: persona file not found: ") && cataloged.stderr.includes("`persona` takes a path to a persona file, relative to the manifest, so the catalog persona p20 is ./.cotal/agents/p20.md (at agents.rev)"), shown(cataloged));
  const uncataloged = cotal(["team", "check", "m.yaml"], bare(false), noSeed);
  check("with no catalog persona of that name it says only that persona takes a path",
    uncataloged.status === 1 && uncataloged.stderr.includes("`persona` takes a path to a persona file, relative to the manifest (at agents.rev)") && !uncataloged.stderr.includes("catalog persona"), shown(uncataloged));
  const directory = cotal(["team", "check", "m.yaml"], home => {
    bare(false)(home);
    mkdirSync(join(home, "..", ".cotal", "agents", "p20.md"), { recursive: true });
  }, noSeed);
  check("a directory named like a persona is not suggested as its file", directory.status === 1 && directory.stderr.includes("`persona` takes a path") && !directory.stderr.includes("catalog persona"), shown(directory));
  const blocked = cotal(["team", "check", "m.yaml/child.yaml", "--json"], files(cases[0]![1]), noSeed);
  check("a manifest path through a file is not a schema error", blocked.status === 2 && envelopes(blocked)[0]?.error?.code === "TARGET_NOT_FOUND" && blocked.stdout.includes("not a directory"), shown(blocked));
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const unreadable = cotal(["team", "check", "m.yaml", "--json"], home => {
      files(`${head}channels: {}\n`)(home);
      chmodSync(join(home, "..", "m.yaml"), 0o000);
    }, noSeed);
    check("an unreadable manifest names the access failure before parsing", unreadable.status === 2 && envelopes(unreadable)[0]?.error?.code === "PERMISSION_DENIED" && unreadable.stdout.includes("read the file and enter its parent folders"), shown(unreadable));
  }
  const missing = cotal(["team", "check", "nosuch.yaml"], files(cases[0]![1]), noSeed);
  check("team check of a manifest that does not exist names it as not found",
    missing.status === 2 && missing.stderr.includes("TARGET_NOT_FOUND") && /the team manifest \S*nosuch\.yaml was not found/.test(missing.stderr), shown(missing));
  // `space:` takes only a name `space create` takes, so the check and both dry runs refuse any other
  // with the reason, before a later step fails on it. A dead broker address keeps any probe local.
  const named = (space: string) => `apiVersion: cotal/v1\nkind: Mesh\nspace: ${space}\nbroker:\n  servers: nats://127.0.0.1:9\nchannels: {}\n`;
  const notName = "is not a space name: a space name is 1 to 200 letters, digits, underscores or hyphens";
  for (const args of [["team", "check", "m.yaml"], ["team", "boot", "m.yaml", "--dry-run"], ["up", "-f", "m.yaml", "--dry-run"]]) {
    const r = cotal(args, files(named('"bad name"')), noSeed);
    check(`${args.join(" ")} refuses a space name that space create refuses, naming it`, r.status === 1 && r.stderr.includes(`m.yaml:3:8: space "bad name" ${notName}`), shown(r));
  }
  const escaped = cotal(["team", "check", "m.yaml"], files(named('"e\\u001b]0;X\\u0007c"')), noSeed);
  check("team check shows a space name with control characters escaped", escaped.status === 1 && escaped.stderr.includes(`space "e\\u001b]0;X\\u0007c" ${notName}`) && !/[\u0000-\u0009\u000b-\u001f]/u.test(escaped.stdout + escaped.stderr), shown(escaped));
  const lead = cotal(["team", "check", "m.yaml"], files(named('"-lead"')), noSeed);
  check("team check resolves a name space create takes, such as -lead", lead.status === 0 && lead.stdout.includes("Team manifest resolved"), shown(lead));
}

// ── Unknown words, prefixes, uninstalled seeded commands ──────────────────────────────────────────
{
  refused("an unknown command is a usage error", cotal(["nope"]), /unknown command: nope - run `cotal help`/);
  refused("a prefix of a command selects nothing", cotal(["spaw"]), /unknown command: spaw/);
  refused("a prefix of an aliased command selects nothing", cotal(["hist"]), /unknown command: hist/);
  refused("help for a seeded command that is not installed yet seeds nothing", cotal(["web", "--help"]), /unknown command: web - run `cotal help`/);
  // A word the refusal quotes cannot reach the terminal as a control sequence.
  for (const [what, args, shownAs] of [
    ["an unknown command", ["x\u001b[2J"], "unknown command: x\\u001b[2J"],
    ["help for an unknown command", ["help", "x\u001b]0;T\u0007"], "unknown command: x\\u001b]0;T\\u0007"],
    ["an unknown subcommand", ["ext", "x\u001b]0;T\u0007"], 'no subcommand "x\\u001b]0;T\\u0007"'],
    ["help for an unknown subcommand", ["help", "ext", "x\u001b[2J"], 'no subcommand "x\\u001b[2J"'],
    ["an unknown option", ["status", "--x\u001b[2J"], "'--x\\u001b[2J'"],
  ] as const) {
    const r = cotal([...args], undefined, noSeed);
    check(`${what} quotes the word with its control bytes escaped`, r.status === 1 && r.stderr.includes(shownAs) && !/[\u0007\u001b]/.test(r.stderr), shown(r));
  }
}

// ── A flag typed with a typographic dash, as autocorrect writes `--` ──────────────────────────────
{
  refused("an en-dash flag is refused naming the dash and the flag", cotal(["down", "\u2013yes"]), /\u2013yes starts with a typographic dash, so it is not an option\n\s+type the option with hyphens: --yes/);
  refused("an em-dash flag after an argument is refused the same way", cotal(["history", "general", "\u2014limit", "1"]), /\u2014limit starts with a typographic dash[^]*hyphens: --limit/);
  refused("a minus-sign short flag names the short flag", cotal(["history", "general", "\u2212j"]), /\u2212j starts with a typographic dash[^]*hyphens: -j$/m);
  // `doctor --fix` is refused, so the correction has to name the command that repairs.
  refused("`doctor` with a typographic --fix names the command that takes it", cotal(["doctor", "\u2013fix"]), /\u2013fix starts with a typographic dash[^]*run `cotal doctor auth --fix` with any other option you gave/);
  const valued = cotal(["doctor", "\u2013fix=false"]);
  refused("`doctor` with a typographic --fix=false says that it takes no value", valued, /--fix takes no value; leave it out to run the check/);
  check("its next step is not the repair", !/run `cotal doctor auth/.test(valued.stderr), shown(valued));
  refused("`doctor auth` with a typographic --fix is corrected in place", cotal(["doctor", "auth", "\u2013fix"]), /\u2013fix starts with a typographic dash[^]*hyphens: --fix/);
  refused("a command's own flags are what it names, wherever the word stands", cotal(["send", "-c", "general", "hallo", "\u2013json"]), /\u2013json starts with a typographic dash[^]*hyphens: --json/);
  const noFlag = cotal(["history", "\u2013nichts"], undefined, noSeed);
  check("a dash word that names no flag is still the argument it reads as", !/typographic dash/.test(noFlag.stderr) && /"\u2013nichts"/.test(noFlag.stderr), shown(noFlag));
  const terminated = cotal(["send", "-c", "general", "--", "\u2013json"], undefined, noSeed);
  check("after -- a dash word that names a flag is an argument as typed", terminated.status !== 1 && !/typographic dash/.test(terminated.stderr), shown(terminated));
}

// ── A `✗` line shows the control characters of an argument it repeats as escapes ─────────────────
{
  const utf8 = { ...noSeed, LC_ALL: "C.UTF-8" };
  for (const [what, args] of [["an unknown command", ["c\u001b[2J"]], ["an unknown docs page", ["docs", "d\u001b[2J"]], ["an unknown preference", ["config", "get", "k\u001b[2J"]], ["an invalid channel", ["send", "-c", "c\u001b[2J", "x"]],
    ["an unknown topology subcommand", ["topology", "z\u001b[2J"]], ["a missing topology manifest", ["topology", "view", "-f", "m\u001b[2J.yaml"]], ["an unknown meshes subcommand", ["meshes", "z\u001b[2J"]],
    ["an unregistered mesh to remove", ["meshes", "rm", "a\u001b[2J"]], ["a missing teardown manifest", ["down", "-f", "d\u001b[2J.yaml", "--yes"]]] as const) {
    const r = cotal([...args], undefined, utf8);
    check(`${what} is refused on a ✗ line that shows its escape sequence escaped`,
      r.status === 1 && r.stderr.startsWith("✗ ") && r.stderr.includes("\\u001b[2J") && !/[\u0000-\u0009\u000b-\u001f\u007f]/u.test(r.stdout + r.stderr), shown(r));
  }
}

// ── A folder given where a manifest file goes is refused by its path, team commands included ──────
{
  const dir = mkdtempSync(join(tmpdir(), "cotal-entry-manifest-dir-"));
  cleanup.push(dir);
  const env = { ...noSeed, LC_ALL: "C.UTF-8" };
  for (const [what, args] of [["topology view -f", ["topology", "view", "-f", dir]], ["up -f --dry-run", ["up", "-f", dir, "--dry-run"]], ["down -f --yes", ["down", "-f", dir, "--yes"]]] as const) {
    const r = cotal([...args], undefined, env);
    check(`${what} of a folder is refused with exit 1, naming the path and that it is a directory`,
      r.status === 1 && r.stdout === "" && r.stderr.includes(`✗ the manifest file ${JSON.stringify(dir)} is a directory; a manifest is one file`)
        && r.stderr.includes("↳ name the manifest file in it") && !r.stderr.includes("EISDIR"), shown(r));
  }
  // The team commands report it through their classified refusal, with the same reason and Next.
  for (const [what, args] of [["team check", ["team", "check", dir]], ["team boot --dry-run", ["team", "boot", dir, "--dry-run"]], ["team deploy --dry-run", ["team", "deploy", dir, "--dry-run"]], ["team deploy", ["team", "deploy", dir]]] as const) {
    const r = cotal([...args], undefined, env);
    check(`${what} of a folder is refused with exit 1, naming the path and that it is a directory`,
      r.status === 1 && r.stdout === "" && r.stderr.includes("USAGE_INVALID") && r.stderr.includes(`the manifest file ${JSON.stringify(dir)} is a directory; a manifest is one file`)
        && r.stderr.includes("name the manifest file in it, such as its cotal.yaml") && !r.stderr.includes("could not be read and resolved") && !r.stderr.includes("EISDIR"), shown(r));
  }
  for (const [mode, ...flags] of [["check"], ["deploy"], ["deploy", "--dry-run"]] as const) {
    const json = cotal(["team", mode, dir, ...flags, "--json"], undefined, env);
    const envelope = (() => { try { return JSON.parse(json.stdout) as { target?: { file?: string }; error?: { code?: string; remedy?: string } }; } catch { return undefined; } })();
    check(`team ${[mode, ...flags, "--json"].join(" ")} of a folder gives USAGE_INVALID, target.file and the remedy`,
      json.status === 1 && envelope?.error?.code === "USAGE_INVALID" && envelope.target?.file === dir && envelope.error.remedy === "name the manifest file in it, such as its cotal.yaml", shown(json));
  }
  // up -f's structured refusal keeps the same sentence and Next, rather than a generic read error.
  for (const format of ["--json", "--plain"]) {
    const up = cotal(["up", "-f", dir, "--dry-run", format], undefined, env);
    const said = format === "--json" ? (() => { try { return (JSON.parse(up.stdout) as { error?: { message?: string; remedy?: string } }).error; } catch { return undefined; } })() : { message: up.stdout + up.stderr, remedy: up.stdout + up.stderr };
    check(`up -f --dry-run ${format} of a folder names the directory and the Next, not a generic read error`,
      up.status === 1 && said?.message?.includes(`the manifest file ${JSON.stringify(dir)} is a directory; a manifest is one file`) === true
        && said.remedy?.includes("name the manifest file in it, such as its cotal.yaml") === true && !(up.stdout + up.stderr).includes("could not be read"), shown(up));
  }
}

{
  const dir = mkdtempSync(join(tmpdir(), "cotal-entry-missing-manifest-"));
  cleanup.push(dir);
  const path = join(dir, "missing.yaml"), remedy = "check the file path and run the command again";
  for (const flags of [[], ["--dry-run"]]) {
    const args = ["team", "deploy", path, ...flags], label = flags.length ? "team deploy --dry-run" : "team deploy";
    const text = cotal(args, undefined, noSeed);
    check(`${label} reports a missing manifest with its path and remedy`,
      text.status === 2 && text.stdout === "" && text.stderr.includes("TARGET_NOT_FOUND")
        && text.stderr.includes(`the team manifest ${path} was not found; no broker was contacted`) && text.stderr.includes(remedy), shown(text));
    const json = cotal([...args, "--json"], undefined, noSeed);
    const envelope = (() => { try { return JSON.parse(json.stdout) as { target?: { path?: string }; error?: { code?: string; remedy?: string } }; } catch { return undefined; } })();
    check(`${label} --json reports TARGET_NOT_FOUND with target.path and the remedy`,
      json.status === 2 && envelope?.error?.code === "TARGET_NOT_FOUND" && envelope.target?.path === path && envelope.error.remedy === remedy, shown(json));
  }
}

// A retained teardown ledger uses the manifest source hash, without reading launch-time personas.
{
  const manifest = "old team.yaml";
  const server = `nats://127.0.0.1:${await freePort()}`;
  let ledgerPath = "", ledgerBefore = "";
  const prepare = (home: string, ledger: boolean, runId = "oldrun"): void => {
    const root = dirname(home), file = join(root, manifest);
    mkdirSync(join(root, ".cotal", "manifests"), { recursive: true });
    mkdirSync(join(home, "meshes"), { recursive: true });
    writeFileSync(join(home, "meshes", `${spaceSegment("retiredledger")}.json`), JSON.stringify({
      space: "retiredledger", server, root, mode: "open", origin: "up", ts: "2026-11-09T00:00:00.000Z",
    }));
    const source = "apiVersion: cotal/v1\nkind: Mesh\nspace: retiredledger\nagent: claude\nagents:\n  worker: ./removed-persona.md\nchannels: {}\n";
    writeFileSync(file, source);
    if (ledger) {
      ledgerPath = join(root, ".cotal", "manifests", `${runId}.json`);
      ledgerBefore = JSON.stringify({ apiVersion: "cotal-ledger/v1", kind: "MeshLedger", runId,
        space: "retiredledger", server, manifestPath: file,
        manifestHash: createHash("sha256").update(source).digest("hex").slice(0, 16), teardownMode: "ledger-scoped",
        created: { channels: ["oldchannel"], agents: [] } });
      writeFileSync(ledgerPath, ledgerBefore);
    }
  };
  for (const [runId, args] of [["oldrun", ["--run", "oldrun"]], ["-legacy", ["--run=-legacy"]]] as const) {
    const partial = cotal(["down", ...args], (home) => prepare(home, true, runId), noSeed);
    const retry = /finish later \(broker up \/ members gone\): `(\b(?:pnpm )?cotal (down --run=[A-Za-z0-9_-]+))`/.exec(partial.stdout);
    check(`partial ledger teardown offers a file-free retry for ${runId} even when the manifest path has spaces`,
      partial.status === 1 && retry?.[2] === `down --run=${runId}`
        && partial.stdout.includes(`the ledger is RETAINED for a later \`${retry[1]}\``)
        && isDeepStrictEqual(JSON.parse(readFileSync(ledgerPath, "utf8")), JSON.parse(ledgerBefore)), partial);
    if (!retry) continue;
    const preview = cotal([...retry[2].split(" "), "--dry-run"], (home) => {
      prepare(home, true, runId);
      rmSync(join(dirname(home), manifest));
    }, noSeed);
    check(`the printed retry for ${runId} previews the run without its manifest`,
      preview.status === 0 && preview.stdout.includes("Would remove (dry run):") && preview.stdout.includes("#oldchannel")
        && readFileSync(ledgerPath, "utf8") === ledgerBefore, shown(preview));
  }
  for (const [lookup, args] of [
    ["by source hash", ["-f", manifest]],
    ["by explicit run with file", ["-f", manifest, "--run", "oldrun"]],
    ["by run ID alone", ["--run", "oldrun"]],
  ] as const) {
    const r = cotal(["down", "--dry-run", ...args], (home) => prepare(home, true), noSeed);
    check(`ledger dry-run ${lookup} needs no launch persona`,
      r.status === 0 && r.stdout.includes("Would remove (dry run)") && r.stdout.includes("#oldchannel")
        && readFileSync(ledgerPath, "utf8") === ledgerBefore, shown(r));
  }
  for (const format of ["--json", "--plain"]) {
    const r = cotal(["down", "-f", manifest, "--dry-run", format], (home) => prepare(home, true), noSeed);
    check(`ledger preview retains its ${format} refusal without loading personas`,
      r.status === 2 && (r.stdout + r.stderr).includes("UNSUPPORTED") && !(r.stdout + r.stderr).includes("SCHEMA_INVALID")
        && readFileSync(ledgerPath, "utf8") === ledgerBefore, shown(r));
  }
  for (const format of [[], ["--json"], ["--plain"]]) {
    const r = cotal(["down", "-f", manifest, ...format], (home) => prepare(home, false), noSeed);
    check(`file-form apply ${format[0] ?? "text"} names the recorded stack's stop without inventing a run ID`,
      r.status === 2 && (r.stdout + r.stderr).includes("UNSUPPORTED") && (r.stdout + r.stderr).includes("no run ID is needed")
        && !(r.stdout + r.stderr).includes("--run <id>"), shown(r));
  }
  const noLedger = cotal(["down", "-f", manifest, "--dry-run", "--json"], (home) => prepare(home, false), noSeed);
  check("no-ledger recorded-stack preview still validates the manifest's persona",
    noLedger.status === 1 && noLedger.stdout.includes("SCHEMA_INVALID") && noLedger.stdout.includes("removed-persona.md"), shown(noLedger));
  for (const [file, code, remedy] of [["absent.yaml", "TARGET_NOT_FOUND", "check the file path"], [`${manifest}/child`, "TARGET_NOT_FOUND", "check the file path"], [".", "USAGE_INVALID", "name the manifest file in it"]] as const) {
    const r = cotal(["down", "-f", file, "--dry-run", "--json"], (home) => prepare(home, false), noSeed);
    const error = envelopes(r)[0]?.error;
    check(`no-ledger preview classifies the manifest path ${file} before reading its contents`, error?.code === code && error.remedy?.includes(remedy) === true && r.status !== 0, shown(r));
  }
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const r = cotal(["down", "-f", manifest, "--dry-run", "--json"], (home) => { prepare(home, false); chmodSync(join(dirname(home), manifest), 0o000); }, noSeed);
    check("no-ledger preview reports an unreadable manifest before persona validation", r.status === 2 && envelopes(r)[0]?.error?.code === "PERMISSION_DENIED", shown(r));
  }
  // A new project records no stack and no ledger, so there is no run ID to offer.
  const fresh = cotal(["down", "-f", "old.yaml", "--dry-run"], (home) => writeFileSync(join(dirname(home), "old.yaml"), "apiVersion: cotal/v1\nkind: Mesh\nspace: fresh\nchannels: {}\n"), noSeed);
  check("down -f in a root with no ledger and no stack says it holds none and names team remove and the stack preview, with no run ID",
    fresh.status === 1 && fresh.stderr.includes("this root holds no ledger from the retired `spawn -f` deploy") && fresh.stderr.includes("`cotal team remove <id>`")
      && fresh.stderr.includes("`cotal down --dry-run`") && !fresh.stderr.includes("--run <id>"), shown(fresh));
}

// ── Every alias is its command: same help, same refusal ───────────────────────────────────────────
// The refusal pairs skip the seed by env. Whether an alias's usage error writes anything is the
// `sp --bogus` cell below; a seed in every pair would make a proof of the seed order outrun its budget.
check("the binary registers the aliases this cut ships", ["sp:spawn", "a:attach", "s:status", "r:run", "x:ext", "h:history"].every((pair) => aliases.some(({ alias, cmd }) => `${alias}:${cmd.name}` === pair)), aliases.map(({ alias, cmd }) => `${alias}:${cmd.name}`));
for (const { alias, cmd } of aliases) {
  check(`${alias} --help prints ${cmd.name}'s help`, same(cotal([alias, "--help"]), cotal([cmd.name, "--help"])));
  if (cmd.rawArgs) continue;
  const viaAlias = cotal([alias, "--not-a-flag"], undefined, noSeed);
  refused(`${alias} --not-a-flag is refused`, viaAlias, /Unknown option '--not-a-flag'/);
  check(`${alias} --not-a-flag is refused as ${cmd.name} refuses it`, same(viaAlias, cotal([cmd.name, "--not-a-flag"], undefined, noSeed)), shown(viaAlias));
}

// ── Usage errors are refused before the seed; a valid command seeds ──────────────────────────────
{
  refused("an unknown flag writes no seed store", cotal(["spawn", "--bogus"]), /Unknown option '--bogus'/);
  refused("an alias's unknown flag writes no seed store", cotal(["sp", "--bogus"]), /Unknown option '--bogus'/);
  refused("an undeclared subcommand writes no seed store", cotal(["ext", "bogus"]), /cotal ext has no subcommand "bogus"/);
  refused("a missing flag value writes no seed store", cotal(["spawn", "--space"]), /--space/);
  refused("space create without a name writes no seed store", cotal(["space", "create"]), /^✗ usage: cotal space create <name> \[--root <dir>\] \[--adopt\]$/m);
  const control = cotal(["ext", "remove", "@fixture/absent"]);
  check("control: a valid command that is not a read seeds the same sandbox shape", control.status === 0 && control.wrote.length > 0, shown(control));
  // `manager start` replaces `supervise`, which seeds on first run, so it seeds too; the group's
  // other verbs keep the native-maintenance rule and seed nothing.
  const managerStart = cotal(["manager", "start"]);
  check("manager start seeds on first run, as the supervise it replaces does", managerStart.wrote.length > 0, shown(managerStart));
  const managerStatus = cotal(["manager", "status"]);
  check("manager status seeds nothing", managerStatus.wrote.length === 0, shown(managerStatus));
}

// ── A signal while the CLI loads ──────────────────────────────────────────────────────────────────
// A resolve hook holds the entry's import of the CLI, so the signal lands before any command code
// runs. Node's default would end the process silently there; the entry holds a notice instead.
{
  const hooks = mkdtempSync(join(tmpdir(), "cotal-entry-hold-"));
  cleanup.push(hooks);
  writeFileSync(join(hooks, "register.mjs"), `import { register } from "node:module";\nregister("./hooks.mjs", import.meta.url);\n`);
  writeFileSync(join(hooks, "hooks.mjs"), [
    `import { writeFileSync } from "node:fs";`,
    `export async function resolve(specifier, context, next) {`,
    `  if (specifier === "./run.js") { writeFileSync(process.env.ENTRY_HOLD_MARKER, ""); await new Promise((done) => setTimeout(done, 2000)); }`,
    `  return next(specifier, context);`,
    `}`,
  ].join("\n"));
  const interrupted = async (args: string[], signal: NodeJS.Signals) => {
    const root = mkdtempSync(join(tmpdir(), "cotal-entry-root-"));
    const cfg = mkdtempSync(join(tmpdir(), "cotal-entry-cfg-"));
    const cotalHome = join(root, "home"), marker = join(root, "held");
    cleanup.push(root, cfg);
    mkdirSync(cotalHome, { recursive: true });
    const sandbox = recordSmokeSandbox({ root, cotalHome, xdgConfigHome: cfg });
    const options = { cwd: root, env: { ...HOST_ENV, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: cfg, NO_COLOR: "1", ENTRY_HOLD_MARKER: marker, ...noSeed } };
    assertSmokeSandboxDown(sandbox, args, options);
    const child = spawn("node", ["--import", join(hooks, "register.mjs"), BIN, ...args], { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const exit = new Promise<void>((done) => child.on("exit", () => done()));
    const deadline = Date.now() + 60_000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10));
    const held = existsSync(marker);
    child.kill(signal);
    await exit;
    const written = join(cfg, "cotal");
    return { held, status: child.exitCode, signal: child.signalCode, stdout, stderr, wrote: existsSync(written) ? readdirSync(written) : [] };
  };
  const notice = "Interrupted before the command began, so it did nothing. Run it again.";
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const r = await interrupted(["down", "--yes"], signal);
    check(`${signal} while the CLI loads: down --yes exits ${code}, says it did nothing, and writes nothing`, r.held && r.status === code && r.stderr.trim() === notice && r.stdout === "" && r.wrote.length === 0, r);
  }
  const internal = await interrupted(["--no-color", "__complete", "st"], "SIGINT");
  check("an internal entry interrupted while the CLI loads ends by the signal, with no notice", internal.held && internal.signal === "SIGINT" && internal.stderr === "", internal);
}

// ── Short flags parse as their long form; a wrong-case short is refused ───────────────────────────
// In process against the registry the binary composes: running each command would perform it.
for (const cmd of commands) {
  if (cmd.rawArgs) continue;
  for (const flag of cmd.flags ?? []) {
    if (!flag.short) continue;
    const value = flag.type === "string" ? ["v"] : [];
    const short = parseCommandArgs(cmd, [`-${flag.short}`, ...value]).values;
    const long = parseCommandArgs(cmd, [`--${flag.name}`, ...value]).values;
    check(`${cmd.name} -${flag.short} parses as --${flag.name}`, JSON.stringify(short) === JSON.stringify(long), { short, long });
    const swapped = flag.short === flag.short.toUpperCase() ? flag.short.toLowerCase() : flag.short.toUpperCase();
    if (swapped === flag.short || (cmd.flags ?? []).some((f) => f.short === swapped)) continue;
    let error = "";
    try {
      parseCommandArgs(cmd, [`-${swapped}`, ...value]);
    } catch (e) {
      error = String((e as { code?: string }).code);
    }
    check(`${cmd.name} -${swapped} (wrong case of -${flag.short}) is refused`, error.startsWith("ERR_PARSE_ARGS"), error);
    if (flag.type !== "string") continue;
    let missing = "";
    try {
      parseCommandArgs(cmd, [`-${flag.short}`]);
    } catch (e) {
      missing = String((e as { code?: string }).code);
    }
    check(`${cmd.name} -${flag.short} without its value is refused`, missing.startsWith("ERR_PARSE_ARGS"), missing);
  }
}

finish();
