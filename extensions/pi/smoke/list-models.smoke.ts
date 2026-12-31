import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";
import { catalogChoiceRefusal, type ModelCatalog } from "@cotal-ai/core";
import { listPiModels, piConnector } from "../src/connector.js";
import { readLevels } from "../src/model-levels.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_SPACE = "pilistmodels";
process.env.COTAL_NAME = "pi-1";
process.env.ANTHROPIC_API_KEY = "fake-key-for-the-catalog-probe";

const { check, finish } = createSuite();
const FAKE = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));
const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "cotal-pi-models-"));

interface JournalEntry {
  pid?: number;
  argv?: string[];
  seatIdentity?: boolean;
  providerKey?: boolean;
  env?: Record<string, string | null>;
  command?: { id?: string; type?: string; provider?: string; modelId?: string };
  sigterm?: boolean;
}

const journals: (() => JournalEntry[])[] = [];
let cases = 0;
/** The thinking level rule of a pi-ai package, as the fixture install carries it: the same function the models read must load from the pi
 *  install it asked, not write itself. */
const PI_AI_FIXTURE = `export function getSupportedThinkingLevels(model) {
  if (!model.reasoning) return ["off"];
  return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}
`;

/** A pi program in a scratch folder. By default it sits inside an installed pi package that has a pi-ai package beside it, the way an npm
 *  install lays them out. `bare` leaves it outside any package, as a program that is only a wrapper script is. */
function fakePi(mode: string, vars: Record<string, string> = {}, bare = false, library = PI_AI_FIXTURE): { bin: string; journal: () => JournalEntry[]; pid: () => number | undefined } {
  const home = join(dir, String(++cases));
  mkdirSync(home);
  const log = join(home, "journal.jsonl");
  const assign = Object.entries({ FAKE_PI_LOG: log, FAKE_PI_MODE: mode, ...vars }).map(([k, v]) => `${k}='${v}'`).join(" ");
  let bin = join(home, "pi");
  if (!bare) {
    const scope = join(home, "node_modules", "@earendil-works");
    const pkg = join(scope, "pi-coding-agent");
    const ai = join(scope, "pi-ai");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    mkdirSync(join(ai, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0", type: "module", bin: { pi: "dist/cli.js" } }));
    writeFileSync(join(ai, "package.json"), JSON.stringify({ name: "@earendil-works/pi-ai", version: "0.0.0", type: "module", exports: { ".": { import: "./dist/index.js" } } }));
    writeFileSync(join(ai, "dist", "index.js"), library);
    bin = join(pkg, "dist", "cli.js");
  }
  writeFileSync(bin, `#!/bin/sh\n${assign} exec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(bin, 0o700);
  const journal = (): JournalEntry[] =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as JournalEntry) : [];
  journals.push(journal);
  return { bin, journal, pid: () => journal().find((e) => e.pid !== undefined)?.pid };
}

/** One release of a managed pi install. `library` null leaves the release with no pi-ai package; `packageVersion` and `binTarget` let a
 *  test make the release disagree with the version file, or the release's bin point somewhere other than its own package. */
interface Release { version: string; library?: string | null; packageVersion?: string; binTarget?: string; pkgBin?: string; nestedLibrary?: boolean | "both"; releaseLibrary?: string }
/** What npm leaves in a Windows release's `.bin`: `cmd` is only the `.cmd` shim, `three` is the three regular wrapper files npm's cmd-shim writes
 *  (`pi`, `pi.cmd`, `pi.ps1`), `no-cmd` has the two that are not `.cmd`, and `cmd-dir` has a folder named `pi.cmd` and nothing else. */
type Shims = "cmd" | "three" | "no-cmd" | "cmd-dir";

/** The layout pi's own installer makes by default, written by this suite from that layout: <agent>/bin/pi is a launcher script,
 *  <agent>/install holds a marker, a `current-version` file and `releases/<version>/node_modules` with the package, its `.bin/pi` link and
 *  its pi-ai library. The launcher here is a stand-in of a few lines, not the installer's script: it reads the version file and runs that
 *  release's bin. `marker` null writes no marker. `link` is a PATH link to the launcher. */
function managedPi(releases: Release[], current: string, o: { marker?: Record<string, unknown> | null; vars?: Record<string, string>; switchTo?: string; symlinkMarker?: boolean; windows?: Shims; runs?: string } = {}): { launcher: string; link: string; currentFile: string; journal: () => JournalEntry[] } {
  const home = join(dir, String(++cases));
  mkdirSync(home);
  const log = join(home, "journal.jsonl");
  const agentDir = join(home, "agent");
  const install = join(agentDir, "install");
  // A test's own switch of the selected release, done by the fake pi when it is asked for its models.
  const switching = o.switchTo === undefined ? {} : { FAKE_PI_SWITCH_FILE: join(install, "current-version"), FAKE_PI_SWITCH_TO: o.switchTo };
  const assign = Object.entries({ FAKE_PI_LOG: log, FAKE_PI_MODE: "catalog", ...(o.vars ?? {}), ...switching }).map(([k, v]) => `${k}='${v}'`).join(" ");
  const windows = o.windows !== undefined;
  const launcher = join(agentDir, "bin", windows ? "pi.cmd" : "pi");
  const onPath = join(home, "path");
  mkdirSync(join(agentDir, "bin"), { recursive: true });
  for (const r of releases) {
    const modules = join(install, "releases", r.version, "node_modules");
    const pkg = join(modules, "@earendil-works", "pi-coding-agent");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: r.packageVersion ?? r.version, type: "module", bin: { pi: r.pkgBin ?? "dist/cli.js" } }));
    // A bin named outside the package has to exist there, so that only its place, not its absence, can refuse it.
    if (r.pkgBin?.startsWith("../")) writeFileSync(join(pkg, r.pkgBin), "");
    writeFileSync(join(pkg, "dist", "cli.js"), `#!/bin/sh\n${assign} exec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(join(pkg, "dist", "cli.js"), 0o700);
    mkdirSync(join(modules, ".bin"), { recursive: true });
    // Windows: npm leaves wrapper files in `.bin` and the launcher never runs them; it runs the package's own `bin` file. The wrappers are regular
    // files, never links, and the extensionless one is a shell wrapper whose real path is itself.
    if (o.windows !== undefined) {
      const wrapper = (name: string, body: string): void => writeFileSync(join(modules, ".bin", name), body);
      if (o.windows === "cmd-dir") mkdirSync(join(modules, ".bin", "pi.cmd"));
      if (o.windows === "cmd" || o.windows === "three") wrapper("pi.cmd", "@ECHO off\r\nnode \"%~dp0\\..\\@earendil-works\\pi-coding-agent\\dist\\cli.js\" %*\r\n");
      if (o.windows === "three" || o.windows === "no-cmd") {
        wrapper("pi", "#!/bin/sh\nexec node \"$basedir/../@earendil-works/pi-coding-agent/dist/cli.js\" \"$@\"\n");
        wrapper("pi.ps1", "#!/usr/bin/env pwsh\n& node \"$PSScriptRoot/../@earendil-works/pi-coding-agent/dist/cli.js\" $args\n");
      }
    }
    else symlinkSync(r.binTarget ?? "../@earendil-works/pi-coding-agent/dist/cli.js", join(modules, ".bin", "pi"));
    if (r.library !== null) {
      // The library is the package's own dependency, so it can sit under the package's `node_modules` as well as at the release's.
      const place = (at: string, source: string): void => {
        mkdirSync(join(at, "dist"), { recursive: true });
        writeFileSync(join(at, "package.json"), JSON.stringify({ name: "@earendil-works/pi-ai", version: r.version, type: "module", exports: { ".": { import: "./dist/index.js" } } }));
        writeFileSync(join(at, "dist", "index.js"), source);
      };
      const nestedAt = join(pkg, "node_modules", "@earendil-works", "pi-ai"), releaseAt = join(modules, "@earendil-works", "pi-ai");
      // `both` puts a library in each place with a different set of levels, the nested one being the release's own: the one the package resolves is the nearer.
      if (r.nestedLibrary === "both") { place(nestedAt, r.library ?? PI_AI_FIXTURE); place(releaseAt, r.releaseLibrary ?? PI_AI_FIXTURE); }
      else place(r.nestedLibrary ? nestedAt : releaseAt, r.library ?? PI_AI_FIXTURE);
    }
  }
  if (o.marker !== null) {
    // The installer records the PATH entry as the entrypoint: a `script` when that entry is the launcher, a `symlink` when it is a link to it.
    const entrypoint = o.symlinkMarker ? { type: "symlink", path: join(onPath, "pi") } : { type: "script", path: launcher };
    writeFileSync(join(install, "managed-install.json"), `${JSON.stringify(o.marker ?? { kind: "pi-managed-install", schemaVersion: 1, layout: "releases-v1", entrypoint }, null, 2)}\n`);
  }
  const currentFile = join(install, "current-version");
  // The Windows installer writes the version with a CR LF; its launcher trims it.
  writeFileSync(currentFile, `${current}${windows ? "\r\n" : "\n"}`);
  if (windows) {
    // Path logic only: a stand-in of `pi.cmd` for the host this suite runs on, plus the file the real one runs.
    writeFileSync(join(agentDir, "bin", "pi-launcher.js"), "// stand-in for the installer's launcher script\n");
    writeFileSync(launcher, `#!/bin/sh\nread version < "${currentFile}" || exit 1\nversion=$(printf %s "$version" | tr -d '\\r')\nexec "${install}/releases/$version/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" "$@"\n`);
  } else if (o.runs !== undefined) {
    // A launcher that starts one release's package whatever its version file says, for the cases where the version file or the release's bin
    // link cannot be followed: pi still runs and lists its models, and the read has to say it could not confirm which install supplied them.
    writeFileSync(launcher, `#!/bin/sh\nexec "${install}/releases/${o.runs}/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" "$@"\n`);
  } else {
    writeFileSync(launcher, `#!/bin/sh\nread version < "${currentFile}" || exit 1\nexec "${install}/releases/$version/node_modules/.bin/pi" "$@"\n`);
  }
  chmodSync(launcher, 0o755);
  mkdirSync(onPath);
  symlinkSync(launcher, join(onPath, "pi"));
  const journal = (): JournalEntry[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as JournalEntry) : []);
  journals.push(journal);
  return { launcher, link: join(onPath, "pi"), currentFile, journal };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function goneWithin(pid: number | undefined, ms: number): Promise<boolean> {
  if (pid === undefined) return false;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}
/** A read that should fail: the catalog it listed instead, or the error it threw. */
async function failure(bin: string): Promise<{ catalog?: ModelCatalog; error: string }> {
  try {
    return { catalog: await listPiModels({ resolvedBinaries: { pi: bin } }), error: "" };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
const replyFile = (body: unknown): string => {
  const file = join(dir, `reply-${++cases}.json`);
  writeFileSync(file, JSON.stringify(body));
  return file;
};

try {
  check("the pi connector serves its catalog from listPiModels", piConnector.listModels === listPiModels);

  {
    // pi-catalog.json holds pi 1.5.2's own answers, recorded with an Anthropic key and three local
    // models: a reasoning model, one whose id has a colon, and one without reasoning.
    const pi = fakePi("catalog", { FAKE_PI_REPLY: fixture("pi-catalog.json") });
    const catalog = await listPiModels({ resolvedBinaries: { pi: pi.bin } });
    const recorded = JSON.parse(readFileSync(fixture("pi-catalog.json"), "utf8")) as {
      models: { data: { models: { provider: string; id: string }[] } };
      levels: Record<string, string[]>;
    };
    const ids = recorded.models.data.models.map((m) => `${m.provider}/${m.id}`);
    check(
      "maps pi's recorded reply to one provider/id per model, the form pi's --model takes",
      catalog.models.length === 21 && catalog.models.map((m) => m.id).join(",") === ids.join(","),
      catalog.models.map((m) => m.id),
    );
    const sonnet = catalog.models.find((m) => m.id === "anthropic/claude-sonnet-5-5");
    check("keeps pi's provider and display name", sonnet?.provider === "anthropic" && sonnet.name === "Claude Sonnet 5.5", sonnet);
    const variants = (id: string): string | undefined => catalog.models.find((m) => m.id === id)?.variants?.map((v) => v.name).join(",");
    const differing = ids.filter((id) => variants(id) !== recorded.levels[id]!.join(","));
    check("each model's variants are the thinking levels pi listed for it", ids.length === 21 && differing.length === 0, differing);
    check(
      "Haiku 4.5 offers off to high and Opus 4.6 offers up to max, as pi lists them",
      variants("anthropic/claude-haiku-4-5") === "off,minimal,low,medium,high" && variants("anthropic/claude-opus-4-6") === "off,minimal,low,medium,high,max",
      { haiku: variants("anthropic/claude-haiku-4-5"), opus: variants("anthropic/claude-opus-4-6") },
    );
    check(
      "a model id with a colon keeps its id and its own levels",
      variants("local/qwen3:high") === "off,minimal,low,medium,high" && variants("local/plain") === "off",
      catalog.models.slice(-3),
    );
    check("a listed catalog is supported and names its source", catalog.unavailable === undefined && catalog.source === "pi --mode rpc get_available_models", catalog);
    const [start, ...rest] = pi.journal();
    const argv = start?.argv ?? [];
    check(
      "asks pi in RPC mode with no session and no startup network work",
      argv.join(" ").includes("--mode rpc") && argv.includes("--no-session") && argv.includes("--offline"),
      argv,
    );
    const commands = rest.filter((e) => e.command).map((e) => e.command!);
    const sent = commands.map((c) => (c.type === "set_model" ? `set_model ${c.provider}/${c.modelId}` : c.type));
    check(
      "one pi is asked for the models and for nothing else: no selection, no levels command, no prompt",
      sent.join("\n") === "get_available_models",
      sent,
    );
    check("gives pi the provider keys a launch gets", start?.providerKey === true, start);
    check("gives pi no seat identity", start?.seatIdentity === false, start);
    check("stops pi once it answered", await goneWithin(pi.pid(), 3_000));
  }

  {
    // spawn.env names reach the catalog's pi as they reach a launch, so it reads the agent dir and
    // provider key a seat reads. A name nobody declared stays out.
    const agentDir = join(dir, "private-agent");
    Object.assign(process.env, { PI_CODING_AGENT_DIR: agentDir, PI_CATALOG_DECLARED_KEY: "declared", PI_CATALOG_UNDECLARED: "undeclared" });
    const names = ["PI_CODING_AGENT_DIR", "PI_CATALOG_DECLARED_KEY", "PI_CATALOG_UNDECLARED"];
    const envAllow = ["PI_CODING_AGENT_DIR", "PI_CATALOG_DECLARED_KEY"];
    const declared = fakePi("catalog", { FAKE_PI_REPLY: fixture("pi-catalog.json"), FAKE_PI_REPORT_ENV: names.join(",") });
    await listPiModels({ resolvedBinaries: { pi: declared.bin }, envAllow });
    const seen = declared.journal()[0]?.env;
    check("a catalog read gives pi the spawn.env names it is handed, with their values",
      seen?.PI_CODING_AGENT_DIR === agentDir && seen?.PI_CATALOG_DECLARED_KEY === "declared", seen);
    check("a name spawn.env does not declare stays out of the catalog read", seen?.PI_CATALOG_UNDECLARED === null, seen);
    const launch = piConnector.buildLaunch({ space: "pilistmodels", name: "pi-1", events: false, envAllow }).env ?? {};
    check("the catalog read gets the declared names a launch gets",
      names.every((name) => (name in launch) === (seen?.[name] !== null)), { launch: names.filter((name) => name in launch), seen });
    const bare = fakePi("catalog", { FAKE_PI_REPLY: fixture("pi-catalog.json"), FAKE_PI_REPORT_ENV: names.join(",") });
    await listPiModels({ resolvedBinaries: { pi: bare.bin } });
    check("without spawn.env names the catalog read gets none of them",
      names.every((name) => bare.journal()[0]?.env?.[name] === null), bare.journal()[0]?.env);
    for (const name of names) delete process.env[name];
  }

  {
    // A pi that is not inside an installed pi package has no model library to load: the models are listed and their levels are not.
    const pi = fakePi("catalog", { FAKE_PI_REPLY: fixture("pi-catalog.json") }, true);
    const catalog = await listPiModels({ resolvedBinaries: { pi: pi.bin } });
    check(
      "a pi with no model library beside it lists every model with no levels, and says why in its source",
      catalog.models.length === 21 && catalog.unavailable === undefined && catalog.models.every((m) => m.variants === undefined) &&
        catalog.source === "pi --mode rpc get_available_models (thinking levels not listed: the pi program is not inside an installed pi package)",
      { count: catalog.models.length, source: catalog.source },
    );
  }

  {
    // The levels come from the install's own function applied to the descriptors: one that lists none is not guessed at.
    const recorded = JSON.parse(readFileSync(fixture("pi-catalog.json"), "utf8")) as { models: { data: { models: Record<string, unknown>[] } } };
    delete recorded.models.data.models[0]!.reasoning;
    const pi = fakePi("catalog", { FAKE_PI_REPLY: replyFile(recorded) });
    const catalog = await listPiModels({ resolvedBinaries: { pi: pi.bin } });
    const first = catalog.models[0], second = catalog.models[1];
    check(
      "a model description that does not say whether it reasons gets no levels, and the others keep theirs",
      catalog.models.length === 21 && catalog.unavailable === undefined && first?.variants === undefined && second?.variants !== undefined &&
        /thinking levels not listed: a model description did not say whether it reasons/.test(catalog.source ?? ""),
      { count: catalog.models.length, first, source: catalog.source },
    );
  }

  {
    // The model library belongs to the pi install, so it runs in a child process of its own and never in this one. Each library below
    // records the process that loaded it and which Cotal or provider variables it could see, then misbehaves in its own way.
    const marker = join(dir, "library-loads.jsonl");
    const record = `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, leaked: Object.keys(process.env).filter((name) => /^COTAL_|API_KEY|TOKEN/i.test(name)) }) + "\\n");
`;
    const misbehaving: [string, string][] = [
      ["throws as it loads", `${record}throw new Error("library failed to load");\n`],
      ["prints to its output and to the child's answer pipe as it loads", `${record}console.log("not the answer");\nimport { writeSync } from "node:fs";\nwriteSync(3, "not json");\n${PI_AI_FIXTURE}`],
      ["lists levels that are not strings", `${record}export function getSupportedThinkingLevels() { return [1, { level: "high" }]; }\n`],
      ["never lists levels", `${record}export const nothing = true;\n`],
      ["lists a level holding a terminal escape sequence", `${record}export function getSupportedThinkingLevels() { return ["off", "\\u001b]0;title\\u0007high"]; }\n`],
      ["lists a level with an upper case letter", `${record}export function getSupportedThinkingLevels() { return ["off", "High"]; }\n`],
      ["lists a level longer than the longest name", `${record}export function getSupportedThinkingLevels() { return ["off", "${"a".repeat(33)}"]; }\n`],
    ];
    for (const [what, library] of misbehaving) {
      const pi = fakePi("catalog", { FAKE_PI_REPLY: fixture("pi-catalog.json") }, false, library);
      const before = existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").length : 0;
      const catalog = await listPiModels({ resolvedBinaries: { pi: pi.bin } });
      const loads = (existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : []).slice(before).map((line) => JSON.parse(line) as { pid: number; leaked: string[] });
      check(
        `a model library that ${what} leaves the models listed with no levels, and a fixed reason`,
        catalog.models.length === 21 && catalog.unavailable === undefined && catalog.models.every((m) => m.variants === undefined) &&
          /^pi --mode rpc get_available_models \(thinking levels not listed: this pi install's model library (could not be run|gave no usable thinking levels)\)$/.test(catalog.source ?? ""),
        { count: catalog.models.length, source: catalog.source },
      );
      check(
        `a model library that ${what} ran in a child process that saw no Cotal or provider variable, and was never loaded here`,
        loads.length === 1 && loads[0]!.pid !== process.pid && loads[0]!.leaked.length === 0,
        { loads: loads.length, here: loads.some((load) => load.pid === process.pid), leaked: loads.flatMap((load) => load.leaked).length },
      );
    }
  }

  {
    // The child runs under the Node that `node` names on the parent's PATH, the lookup pi's own shebang makes, and says which major it ran under.
    const pi = fakePi("catalog", { FAKE_PI_REPLY: fixture("pi-catalog.json") });
    const named = /^v(\d+)\./.exec(spawnSync("node", ["--version"], { encoding: "utf8" }).stdout.trim())?.[1];
    const read = await readLevels(pi.bin, [{ reasoning: true }, { reasoning: false }]);
    const bucket = read.ms < 500 ? "under-500ms" : read.ms < 2_000 ? "under-2s" : "over-2s";
    console.log(`  levels-read-time=${bucket} child-node-major-reported=${read.node !== undefined ? "yes" : "no"}`);
    check(
      "the levels read reports the Node major its child ran under, and it is the Node on the parent's PATH",
      named !== undefined && read.node === Number(named) && read.levels.every((one) => Array.isArray(one)),
      { named, node: read.node },
    );
    check("the levels read finishes within a second for a library that answers at once", read.ms < 1_000, { ms: read.ms });
  }

  {
    // The default install of pi: the program Cotal is handed is a launcher script, and the pi package it runs sits in the release the
    // launcher's version file names. Two releases whose libraries disagree show which one the levels came from: Opus lists max in the
    // release with the newer library and not in the older one.
    const OLD_LIBRARY = PI_AI_FIXTURE.replace(', "max"', "");
    const releases: Release[] = [{ version: "0.79.10", library: OLD_LIBRARY }, { version: "0.81.0" }];
    const opus = "anthropic/claude-opus-4-6";
    const levelsOf = (catalog: ModelCatalog | undefined, id: string): string | undefined => catalog?.models.find((m) => m.id === id)?.variants?.map((v) => v.name).join(",");
    const all = (catalog: ModelCatalog | undefined): boolean => catalog?.models.length === 21 && catalog.models.every((m) => m.variants !== undefined);
    const vars = { FAKE_PI_REPLY: fixture("pi-catalog.json") };
    for (const [what, pick] of [["the launcher", (m: ReturnType<typeof managedPi>) => m.launcher], ["a link on the PATH to the launcher", (m: ReturnType<typeof managedPi>) => m.link]] as const) {
      const newer = managedPi(releases, "0.81.0", { vars });
      const read = await failure(pick(newer));
      check(
        `a managed pi install, reached through ${what}, lists the thinking levels of the release its version file names`,
        read.error === "" && all(read.catalog) && levelsOf(read.catalog, opus) === "off,minimal,low,medium,high,max",
        { error: read.error, source: read.catalog?.source },
      );
      const older = managedPi(releases, "0.79.10", { vars });
      const before = await failure(pick(older));
      check(
        `the same managed install, with the older release selected, lists that release's levels and no max, reached through ${what}`,
        before.error === "" && all(before.catalog) && levelsOf(before.catalog, opus) === "off,minimal,low,medium,high",
        { error: before.error, source: before.catalog?.source },
      );
    }
    const choice = (variant: string) => ({ model: opus, variant });
    const listed = await failure(managedPi(releases, "0.81.0", { vars }).launcher);
    check(
      "a launch that names a level the selected release lists is accepted, and one it does not list is refused, through the real catalog check",
      listed.catalog !== undefined &&
        (await catalogChoiceRefusal(piConnector, choice("max"), async () => listed.catalog!)) === undefined &&
        /not "no-such-level"/.test((await catalogChoiceRefusal(piConnector, choice("no-such-level"), async () => listed.catalog!)) ?? ""),
      { source: listed.catalog?.source },
    );
    const twin = JSON.parse(readFileSync(fixture("pi-catalog.json"), "utf8")) as { models: { data: { models: Record<string, unknown>[] } }; levels: Record<string, string[]> };
    const dup = { ...twin.models.data.models.find((m) => m.id === "claude-opus-4-6")!, provider: "other" };
    twin.models.data.models.push(dup);
    const sameName = await failure(managedPi(releases, "0.81.0", { vars: { FAKE_PI_REPLY: replyFile(twin) } }).launcher);
    check(
      "a model name offered by two providers stays two choices, each with its own levels, behind a managed launcher",
      sameName.catalog?.models.filter((m) => m.id.endsWith("/claude-opus-4-6")).length === 2 && sameName.catalog.models.filter((m) => m.id.endsWith("/claude-opus-4-6")).every((m) => m.variants !== undefined),
      { source: sameName.catalog?.source },
    );
  }

  {
    // The installer records the PATH entry as the marker's entrypoint, with type `symlink`, when that entry is not the launcher itself; the
    // Windows installer records `pi.cmd`, runs the package's own bin file and writes a version file that ends in CR LF.
    const OLD_LIBRARY = PI_AI_FIXTURE.replace(', "max"', "");
    const releases: Release[] = [{ version: "0.79.10", library: OLD_LIBRARY }, { version: "0.81.0" }];
    const opus = "anthropic/claude-opus-4-6";
    const levelsOf = (catalog: ModelCatalog | undefined, id: string): string | undefined => catalog?.models.find((m) => m.id === id)?.variants?.map((v) => v.name).join(",");
    const vars = { FAKE_PI_REPLY: fixture("pi-catalog.json") };
    for (const [what, pick] of [["the launcher", (m: ReturnType<typeof managedPi>) => m.launcher], ["a link on the PATH to the launcher", (m: ReturnType<typeof managedPi>) => m.link]] as const) {
      const read = await failure(pick(managedPi(releases, "0.79.10", { vars, symlinkMarker: true })));
      check(
        `a marker that records the PATH entry as a symlink entrypoint still gives the levels of the selected release, reached through ${what}`,
        read.error === "" && levelsOf(read.catalog, opus) === "off,minimal,low,medium,high",
        { error: read.error, source: read.catalog?.source },
      );
    }
    // A Windows layout, laid out on this host as npm lays it out; it is not a run of Windows, of npm or of the installer, only the files.
    const nested: Release[] = [{ version: "0.79.10", library: OLD_LIBRARY, nestedLibrary: true }, { version: "0.81.0", nestedLibrary: true }];
    // Both places hold a library and they disagree: the one nested under the package lists no max and the one at the release's root does, so only
    // the library the package resolves first gives the expected levels, and a read that took the other, or either, would show max.
    const both: Release[] = [{ version: "0.79.10", library: OLD_LIBRARY, releaseLibrary: PI_AI_FIXTURE, nestedLibrary: "both" }, { version: "0.81.0", nestedLibrary: true }];
    for (const [what, shims, built] of [["only a pi.cmd shim", "cmd", releases], ["the three wrapper files npm's cmd-shim writes (pi, pi.cmd, pi.ps1)", "three", releases], ["the three wrapper files and the pi-ai library nested under the package", "three", nested], ["the three wrapper files and a different pi-ai library in each place, the package's own nearer", "three", both]] as const) {
      const windows = await failure(managedPi([...built], "0.79.10", { vars, windows: shims }).launcher);
      check(
        `a Windows layout with ${what}, a bin file the launcher runs and a version file ending in CR LF gives the levels of the selected release`,
        windows.error === "" && levelsOf(windows.catalog, opus) === "off,minimal,low,medium,high",
        { error: windows.error, source: windows.catalog?.source },
      );
    }
    // The same layout, each with one thing wrong: the install cannot be confirmed, so the models stay listed with no levels and the reason that says so.
    const doubted = /^pi --mode rpc get_available_models \(thinking levels not listed: Cotal couldn't confirm which pi installation supplied the models\)$/;
    const wrong: [string, Release[], Shims][] = [
      ["a package whose version is not the version file's", [{ version: "0.81.0", packageVersion: "0.80.0" }], "three"],
      ["a package bin that leads outside the package", [{ version: "0.81.0", pkgBin: "../outside.js" }], "three"],
      ["a package bin that is a folder and not a file, with only a pi.cmd shim", [{ version: "0.81.0", pkgBin: "dist" }], "cmd"],
      ["no .cmd shim among its wrappers", [{ version: "0.81.0" }], "no-cmd"],
      ["a folder named pi.cmd and no extensionless wrapper", [{ version: "0.81.0" }], "cmd-dir"],
    ];
    for (const [what, built, shims] of wrong) {
      const read = await failure(managedPi(built, "0.81.0", { vars, windows: shims }).launcher);
      check(
        `a Windows layout with ${what} lists every model with no levels and the reason that names the doubt`,
        read.error === "" && read.catalog?.models.length === 21 && read.catalog.models.every((m) => m.variants === undefined) && doubted.test(read.catalog.source ?? ""),
        { error: read.error, count: read.catalog?.models.length, source: read.catalog?.source },
      );
    }
  }

  {
    // The selection can not be confirmed: the models pi returned stay listed, with no levels and one reason that names the doubt.
    const doubt = /^pi --mode rpc get_available_models \(thinking levels not listed: Cotal couldn't confirm which pi installation supplied the models\)$/;
    const vars = { FAKE_PI_REPLY: fixture("pi-catalog.json") };
    const releases: Release[] = [{ version: "0.81.0" }];
    const cases: [string, () => ReturnType<typeof managedPi>][] = [
      ["no marker", () => managedPi(releases, "0.81.0", { vars, marker: null })],
      ["a marker of another layout", () => managedPi(releases, "0.81.0", { vars, marker: { kind: "pi-managed-install", schemaVersion: 1, layout: "releases-v2" } })],
      ["a version file naming a release that is not there", () => managedPi(releases, "9.9.9", { vars, runs: "0.81.0" })],
      ["a version file with a path in it", () => managedPi(releases, "../0.81.0", { vars, runs: "0.81.0" })],
      ["a release package whose version is not the version file's", () => managedPi([{ version: "0.81.0", packageVersion: "0.80.0" }], "0.81.0", { vars })],
      ["a release whose bin leads outside its own package", () => managedPi([{ version: "0.81.0", binTarget: "../../../../../../elsewhere" }], "0.81.0", { vars, runs: "0.81.0" })],
      // The package names a folder as its bin and the release's `.bin/pi` link leads to that same folder, so the link agrees with the package and
      // only a check that the bin is a file can refuse it.
      ["a package bin that is a folder, with a .bin/pi link that leads to it", () => managedPi([{ version: "0.81.0", pkgBin: "dist", binTarget: "../@earendil-works/pi-coding-agent/dist" }], "0.81.0", { vars, runs: "0.81.0" })],
      ["a release with no pi-ai library of its own", () => managedPi([{ version: "0.81.0", library: null }], "0.81.0", { vars })],
    ];
    for (const [what, build] of cases) {
      const read = await failure(build().launcher);
      check(
        `a managed launcher with ${what} lists every model with no levels and the reason that names the doubt`,
        read.error === "" && read.catalog?.models.length === 21 && read.catalog.unavailable === undefined && read.catalog.models.every((m) => m.variants === undefined) && doubt.test(read.catalog.source ?? ""),
        { error: read.error, count: read.catalog?.models.length, source: read.catalog?.source },
      );
    }
    const failed = managedPi(releases, "0.81.0", { vars: { FAKE_PI_MODE: "exit" } });
    const refused = await failure(failed.launcher);
    check("a managed pi that fails to list its models is still a failed read", refused.catalog === undefined && /exited \(3\)/.test(refused.error), refused);
  }

  {
    // The release is switched while pi is answering the model query (the fake pi rewrites the version file when it is asked for models).
    // The read must not pair the models it got with the library of a release it did not ask: it lists no levels, and says why.
    const OLD_LIBRARY = PI_AI_FIXTURE.replace(', "max"', "");
    const releases: Release[] = [{ version: "0.79.10", library: OLD_LIBRARY }, { version: "0.81.0" }];
    // One install, selected as 0.81.0 when the read starts; the fake pi selects 0.79.10 when it is asked for its models. The models were
    // listed by the first release, so levels from the second release's older library (no max for Opus) must never be paired with them.
    const switching = managedPi(releases, "0.81.0", { vars: { FAKE_PI_REPLY: fixture("pi-catalog.json") }, switchTo: "0.79.10" });
    const read = await failure(switching.launcher);
    const opusLevels = read.catalog?.models.find((m) => m.id === "anthropic/claude-opus-4-6")?.variants?.map((v) => v.name).join(",");
    check(
      "a release switch during the model query never pairs the models of one release with the levels of the other",
      read.error === "" && opusLevels !== "off,minimal,low,medium,high" && read.catalog?.models.length === 21 &&
        /thinking levels not listed: Cotal couldn't confirm which pi installation supplied the models/.test(read.catalog.source ?? ""),
      { error: read.error, opusLevels, source: read.catalog?.source },
    );
  }

  {
    // The read never selects a model, so a pi that would refuse a selection cannot fail it.
    const pi = fakePi("catalog", { FAKE_PI_REPLY: fixture("pi-catalog.json"), FAKE_PI_REFUSE: "set_model" });
    const read = await failure(pi.bin);
    check("a pi that would refuse to select a model does not fail the read", read.error === "" && read.catalog?.models.length === 21, read);
  }

  {
    const pi = fakePi("reply", { FAKE_PI_REPLY: fixture("pi-models-none.jsonl") });
    const read = await failure(pi.bin);
    const asked = pi.journal().filter((e) => e.command?.type === "get_available_models").length;
    check(
      "a model list that is empty twice in a row is a typed empty catalog, not a failure, and says nothing about credentials",
      read.error === "" && read.catalog?.models.length === 0 && read.catalog.unavailable === undefined && asked === 2,
      { read, asked },
    );
  }

  {
    // An empty answer that a later ask contradicts was an incomplete answer, so it is never reported as the catalog.
    const recorded = JSON.parse(readFileSync(fixture("pi-catalog.json"), "utf8")) as { models: unknown };
    const empty = { type: "response", command: "get_available_models", success: true, data: { models: [] } };
    const pi = fakePi("catalog", { FAKE_PI_REPLY: fixture("pi-catalog.json"), FAKE_PI_MODELS_SEQUENCE: replyFile([empty, recorded.models]) });
    const started = Date.now();
    const read = await failure(pi.bin);
    const sent = pi.journal().filter((e) => e.command).map((e) => e.command!.type);
    check(
      "an empty answer followed by a list is the list, found within the read's bound, with no selection sent",
      read.error === "" && read.catalog?.models.length === 21 && sent.join(",") === "get_available_models,get_available_models" && Date.now() - started < 5_000,
      { read: read.error || read.catalog?.models.length, sent },
    );
  }

  {
    const recorded = JSON.parse(readFileSync(fixture("pi-catalog.json"), "utf8")) as { models: { data: { models: { provider: string; id: string }[] } } };
    const first = recorded.models.data.models[0]!;
    recorded.models.data.models.push({ ...first });
    const pi = fakePi("catalog", { FAKE_PI_REPLY: replyFile(recorded) });
    const read = await failure(pi.bin);
    const ids = read.catalog?.models.map((m) => m.id) ?? [];
    check(
      "a provider and model pair pi lists twice is one choice",
      read.error === "" && ids.length === 21 && new Set(ids).size === ids.length,
      { read: read.error, count: ids.length, distinct: new Set(ids).size },
    );
  }

  {
    const read = await failure(join(dir, "not-installed", "pi"));
    check("a missing pi fails the read, saying it could not start", read.catalog === undefined && /could not be started \(ENOENT\)/.test(read.error), read);
  }

  {
    const pi = fakePi("silent");
    const started = Date.now();
    const read = await Promise.race([
      failure(pi.bin),
      new Promise<{ error: string }>((r) => setTimeout(() => r({ error: "the suite stopped waiting after 15s" }), 15_000)),
    ]);
    const elapsed = Date.now() - started;
    check("a pi that never answers fails the read after 6 seconds", /did not answer get_available_models within 6s/.test(read.error) && elapsed >= 5_500 && elapsed < 8_000, { read, elapsed });
    check("a pi that never answered is stopped", await goneWithin(pi.pid(), 3_000));
  }

  {
    const pi = fakePi("garbage");
    const read = await failure(pi.bin);
    check("a pi that writes a line that is not JSON fails the read, saying so", read.catalog === undefined && /not JSON/.test(read.error), read);
  }

  {
    const pi = fakePi("reply", { FAKE_PI_REPLY: replyFile({ type: "response", command: "get_available_models", success: false, error: "Model registry failed to load" }) });
    const read = await failure(pi.bin);
    check("a pi that refuses fails the read with pi's own error", read.error === "pi refused get_available_models: Model registry failed to load", read);
  }

  {
    const pi = fakePi("reply", { FAKE_PI_REPLY: replyFile({ type: "response", command: "get_available_models", success: true, data: {} }) });
    const read = await failure(pi.bin);
    check("a reply with no models list fails the read", read.catalog === undefined && /without a models list/.test(read.error), read);
  }

  {
    const recorded = JSON.parse(readFileSync(fixture("pi-catalog.json"), "utf8")) as { models: { data: { models: unknown[] } } };
    recorded.models.data.models.push({ name: "No identity" });
    const pi = fakePi("catalog", { FAKE_PI_REPLY: replyFile(recorded) });
    const read = await failure(pi.bin);
    check("a model with no provider or id fails the whole read", read.catalog === undefined && /no provider or id/.test(read.error), read);
  }

  {
    const pi = fakePi("exit");
    const read = await failure(pi.bin);
    check("a pi that exits before answering fails the read, naming its exit code", read.catalog === undefined && /exited \(3\) before get_available_models answered/.test(read.error), read);
  }

  {
    const pi = fakePi("reply", { FAKE_PI_REPLY: fixture("pi-models-none.jsonl"), FAKE_PI_STUBBORN: "1" });
    await failure(pi.bin);
    check("a pi that ignores SIGTERM is killed within 5 seconds", await goneWithin(pi.pid(), 7_000));
    check("pi is asked to shut down before it is killed", pi.journal().some((e) => e.sigterm), pi.journal());
  }
} finally {
  for (const journal of journals) {
    const pid = journal().find((e) => e.pid !== undefined)?.pid;
    if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
  }
  rmSync(dir, { recursive: true, force: true });
}

finish();
