/**
 * Listing the models pi offers leaves pi's saved settings, and its providers, alone.
 *
 * The connector's model read starts a real pi in RPC mode and asks what it can run. For each model it then
 * selects that model in pi to ask for its thinking levels, and pi saves the model it was last given as the
 * default in its settings file. So a read that only meant to look can change the model a person's own pi
 * starts on.
 *
 * Every pi program gets ten cells, in a scratch pi folder whose settings file names a valid default that
 * the read's selections differ from, and whose one provider is a loopback server this suite starts and
 * counts, with a fixed fake key in models.json that pi's own auth check accepts without any network:
 *  - the fixture reaches selection: a direct `set_model` is answered with success. A control, because a
 *    settings file that did not change since pi never reached its write proves nothing;
 *  - the connector's own read (`listPiModels`) leaves the settings file byte for byte as it was. Red today;
 *  - the read the Manager makes (`readModelCatalog` over the pi connector) does the same. Red today;
 *  - a launch choice the catalog refuses (a variant the model does not list), checked the way the Manager
 *    checks it before a launch (`catalogChoiceRefusal`), leaves the file as it was. Red today, because the
 *    check reads the catalog and the read selects models;
 *  - the provider received no request;
 *  - the levels the connector's read lists equal what the install's own pi-ai library gives;
 *  - three cells with the same pi behind the layout pi's own installer makes by default (a launcher script, a marker, a version file
 *    and a release folder), written here around the real pi package and library, with a stand-in launcher of a few lines that is not
 *    the installer's script: the connector's read and the Manager's read each list that release's own levels with the settings file
 *    unchanged, and a launch choice naming a level the release lists is accepted while one it does not list is refused;
 *  - one cell with the program a link on the PATH to that launcher and the marker recording the link as a `symlink` entrypoint, which is how
 *    pi's installer records a PATH entry that is not the launcher. The cell is NOT REACHED unless the marker this suite wrote records exactly
 *    that, so a layout the suite did not build is never graded.
 * The settings file is read only after the pi that wrote it has exited, because pi queues its save. An arm
 * whose read failed, or whose pi did not exit, is NOT REACHED, not a pass.
 *
 * The programs: the `pi` the extension's own pi dependency installs (its bin at `dist/cli.js`, run with this
 * node), and the one COTAL_PI_BIN names (an absolute path), which is how a second pi version is supplied.
 * A cell whose program is not there prints NOT REACHED with a fixed reason, counts as neither passed nor
 * failed, and makes the suite exit 1. Every printed line is a fixed label or a number this file counted:
 * nothing a child process printed, no path and no setting. No sign-in, and no provider key from the
 * environment, reaches pi.
 *
 * Run: pnpm smoke:pi-model-read-no-write
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { catalogChoiceRefusal, readModelCatalog, type ModelCatalog } from "@cotal-ai/core";
import { listPiModels, piConnector, PI_PROVIDER_KEYS } from "../src/connector.js";
import { askPi } from "../src/rpc-once.js";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";

const CELLS_PER_PROGRAM = 10;
const PROGRAMS = 2;
let passed = 0, failed = 0, unreached = 0;
const cell = (name: string, ok: boolean): void => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`); }
};
const notReached = (name: string, why: string): void => { unreached++; console.log(`  NOT REACHED ${name}: ${why}`); };
const yes = (value: boolean): string => (value ? "yes" : "no");
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const cellNames = (label: string) => [
  `${label}: the fixture reaches model selection`,
  `${label}: the connector's read leaves the settings file unchanged`,
  `${label}: the Manager's read leaves the settings file unchanged`,
  `${label}: a refused model choice leaves the settings file unchanged`,
  `${label}: the provider received no request`,
  `${label}: the thinking levels listed are the ones the pi install's own library gives`,
  `${label}: behind pi's default install, the connector's read lists the levels that release's library gives and leaves the settings file unchanged`,
  `${label}: behind pi's default install, the Manager's read lists the levels that release's library gives and leaves the settings file unchanged`,
  `${label}: behind pi's default install, a level the release lists is accepted and one it does not list is refused, with the settings file unchanged`,
  `${label}: behind pi's default install reached through a PATH link whose marker records a symlink entrypoint, the connector's read lists the levels that release's library gives and leaves the settings file unchanged`,
];

// A literal key in models.json: pi's own auth check counts it as configured, with no network and no variable to forward.
const FAKE_KEY = "FAKE-KEY-FOR-THE-FIXTURE";
const MODEL_IDS = ["fixture-model-a", "fixture-model-b", "fixture-model-c"];
/** A model whose description lists `xhigh` and `max`, so the levels pi lists for it depend on the version of the pi install's library. */
const MAX_MODEL = "fixture-model-max";
const BASE_LEVELS = ["off", "minimal", "low", "medium", "high"];
// The saved default is the middle model, so the first selection and the last both differ from it.
const SETTINGS = JSON.stringify({ defaultProvider: "fixture", defaultModel: "fixture-model-b", defaultThinkingLevel: "low", compaction: { enabled: false } }, null, 2);

type Program = { argv: string[] } | { why: string };

function dependencyPi(): Program {
  let cli: string;
  try {
    // The package exports only an `import` entry, so the resolution has to use that condition.
    cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");
  } catch { return { why: "the pi dependency is not installed" }; }
  return existsSync(cli) ? { argv: [process.execPath, cli] } : { why: "the pi dependency has no cli.js" };
}

function namedPi(): Program {
  const named = process.env.COTAL_PI_BIN?.trim();
  if (!named) return { why: "COTAL_PI_BIN is not set" };
  return isAbsolute(named) && existsSync(named) ? { argv: [named] } : { why: "COTAL_PI_BIN is not an existing absolute path" };
}

interface Arm { bin: string; agentDir: string; settingsFile: string; pidFile: string }

interface Install { dir: string; version: string; pkg: string; pkgVersion: string }

/** The pi package and pi-ai package of the install that `argv` runs: found from the real path of its last word, the way Node would find them. */
function installLibrary(argv: string[]): Install | undefined {
  let at: string;
  try { at = dirname(realpathSync(argv[argv.length - 1]!)); } catch { return undefined; }
  const named = (dir: string, name: string): Record<string, unknown> | undefined => {
    try { const found = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>; return found.name === name ? found : undefined; }
    catch { return undefined; }
  };
  let pkgJson: Record<string, unknown> | undefined;
  while (!(pkgJson = named(at, "@earendil-works/pi-coding-agent"))) { const up = dirname(at); if (up === at) return undefined; at = up; }
  const pkg = at;
  const pkgVersion = typeof pkgJson.version === "string" ? pkgJson.version : "";
  for (; ; at = dirname(at)) {
    for (const dir of [join(at, "node_modules", "@earendil-works", "pi-ai"), ...(basename(at) === "node_modules" ? [join(at, "@earendil-works", "pi-ai")] : [])]) {
      const found = named(dir, "@earendil-works/pi-ai");
      if (found && typeof found.version === "string") return { dir, version: found.version, pkg, pkgVersion };
    }
    if (dirname(at) === at) return undefined;
  }
}

/** The layout pi's own installer makes by default around the pi package of `install`, written by this suite: <agent>/bin/pi is a launcher
 *  script, and <agent>/install holds a marker, a `current-version` file and `releases/<version>/node_modules` with the package, its `.bin/pi`
 *  link and its pi-ai library. The package and library are links to the real install, so the real pi runs. The launcher is a stand-in of a
 *  few lines (it records its pid, reads the version file and runs that release's bin with the node that runs the real pi); it is not the
 *  installer's script, which this suite neither copies nor runs. The agent folder is the one pi reads its settings from, as it is by default. */
function setUpManagedArm(root: string, name: string, install: Install, providerUrl: string, viaLink = false): Arm {
  const arm = setUpArm(root, name, [], providerUrl);
  const agent = arm.agentDir;
  const release = join(agent, "install", "releases", install.pkgVersion, "node_modules");
  const scope = join(release, "@earendil-works");
  mkdirSync(scope, { recursive: true });
  symlinkSync(install.pkg, join(scope, "pi-coding-agent"), "dir");
  symlinkSync(install.dir, join(scope, "pi-ai"), "dir");
  mkdirSync(join(release, ".bin"));
  symlinkSync("../@earendil-works/pi-coding-agent/dist/cli.js", join(release, ".bin", "pi"));
  const launcher = join(agent, "bin", "pi");
  mkdirSync(join(agent, "bin"));
  // The installer records the PATH entry: a `script` when it is the launcher itself, a `symlink` when it is a link to the launcher in another
  // folder. This suite writes either layout itself and never runs the installer.
  const link = join(dirname(agent), "pathbin", "pi");
  if (viaLink) { mkdirSync(dirname(link)); symlinkSync(launcher, link); }
  const entrypoint = viaLink ? { type: "symlink", path: link } : { type: "script", path: launcher };
  writeFileSync(join(agent, "install", "managed-install.json"), `${JSON.stringify({ kind: "pi-managed-install", schemaVersion: 1, layout: "releases-v1", entrypoint }, null, 2)}\n`);
  writeFileSync(join(agent, "install", "current-version"), `${install.pkgVersion}\n`);
  writeFileSync(launcher, `#!/bin/sh\necho $$ > "${join(dirname(agent), "pid")}"\nread version < "${join(agent, "install", "current-version")}" || exit 1\nexec "${process.execPath}" "${agent}/install/releases/$version/node_modules/.bin/pi" "$@"\n`);
  chmodSync(launcher, 0o755);
  return { ...arm, bin: viaLink ? link : launcher };
}

/** Whether the marker an arm was given records the layout the arm is meant to test: a symlink entrypoint whose path is the program the read is handed. */
function recordsSymlinkEntrypoint(arm: Arm): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(arm.agentDir, "install", "managed-install.json"), "utf8")) as { entrypoint?: { type?: unknown; path?: unknown } };
    return marker.entrypoint?.type === "symlink" && marker.entrypoint.path === arm.bin;
  } catch { return false; }
}

/** A pi folder with the fixture, and a program that records its own pid and then becomes pi, so the suite can see pi exit. When the
 *  install's own pi-ai package is known, the program sits inside a scratch pi package with that library beside it, so the model read
 *  reaches the library the way it does for an installed pi. */
function setUpArm(root: string, name: string, argv: string[], providerUrl: string, library?: string): Arm {
  const dir = join(root, name);
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const settingsFile = join(agentDir, "settings.json");
  writeFileSync(settingsFile, SETTINGS);
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: { fixture: { baseUrl: providerUrl, api: "openai-completions", apiKey: FAKE_KEY, compat: { supportsDeveloperRole: false },
      models: [...MODEL_IDS.map((id) => ({ id, reasoning: true, input: ["text"] })), { id: MAX_MODEL, reasoning: true, input: ["text"], thinkingLevelMap: { xhigh: "xhigh", max: "max" } }] } },
  }));
  const pidFile = join(dir, "pid");
  let bin = join(dir, "pi");
  if (library) {
    const scope = join(dir, "node_modules", "@earendil-works");
    mkdirSync(join(scope, "pi-coding-agent", "dist"), { recursive: true });
    writeFileSync(join(scope, "pi-coding-agent", "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0", type: "module" }));
    symlinkSync(library, join(scope, "pi-ai"), "dir");
    bin = join(scope, "pi-coding-agent", "dist", "cli.js");
  }
  writeFileSync(bin, `#!/bin/sh\necho $$ > "${pidFile}"\nexec ${argv.map((a) => `"${a}"`).join(" ")} "$@"\n`);
  chmodSync(bin, 0o700);
  return { bin, agentDir, settingsFile, pidFile };
}

async function piExited(pidFile: string): Promise<boolean> {
  let pid: number;
  try { pid = Number(readFileSync(pidFile, "utf8").trim()); } catch { return false; }
  if (!Number.isInteger(pid) || pid <= 1) return false;
  for (let i = 0; i < 150; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await wait(100);
  }
  return false;
}

/** Runs `read` against the arm's pi folder, then compares its settings file once the pi that ran has exited. */
async function readArm<T>(arm: Arm, read: () => Promise<T>): Promise<{ threw: boolean; exited: boolean; unchanged: boolean; value?: T }> {
  process.env.PI_CODING_AGENT_DIR = arm.agentDir;
  let threw = false;
  let value: T | undefined;
  try { value = await read(); } catch { threw = true; }
  const exited = await piExited(arm.pidFile);
  return { threw, exited, unchanged: readFileSync(arm.settingsFile, "utf8") === SETTINGS, ...(value !== undefined ? { value } : {}) };
}

const ENV_ALLOW = ["PI_CODING_AGENT_DIR"];

async function selectionReached(arm: Arm): Promise<{ reached: boolean; written: boolean }> {
  const env: Record<string, string> = { PI_CODING_AGENT_DIR: arm.agentDir, PI_OFFLINE: "1" };
  for (const name of ["PATH", "HOME", "USERPROFILE"]) if (process.env[name]) env[name] = process.env[name]!;
  const answer = await askPi({ bin: arm.bin, args: ["--no-session", "--offline"], env, boundMs: 20_000 }, async (ask) => {
    const selected = await ask({ type: "set_model", provider: "fixture", modelId: MODEL_IDS[0]! });
    return selected.success === true;
  });
  await piExited(arm.pidFile);
  return { reached: "reply" in answer && answer.reply === true, written: readFileSync(arm.settingsFile, "utf8") !== SETTINGS };
}

async function runProgram(label: string, program: Program, root: string, providerUrl: string, requests: () => number): Promise<void> {
  const names = cellNames(label);
  const skip = (why: string, from = 0): void => { for (const name of names.slice(from)) notReached(name, why); };
  if ("why" in program) return skip(program.why);
  const version = spawnSync(program.argv[0]!, [...program.argv.slice(1), "--version"], { encoding: "utf8", timeout: 30_000 });
  const shown = /^(\d+\.\d+\.\d+)\s*$/.exec(String(version.stdout).trim())?.[1];
  console.log(`  ${label}: pi-version=${version.status === 0 ? (shown ?? "unreadable") : "did-not-run"}`);
  if (version.status !== 0) return skip("the pi program did not report a version");

  const requestsBefore = requests();
  const probe = await selectionReached(setUpArm(root, `${label}-probe`, program.argv, providerUrl));
  console.log(`  ${label}: selection-answered-success=${yes(probe.reached)} direct-selection-wrote-default=${yes(probe.written)}`);
  if (!probe.reached) return skip("the fixture did not reach selection, so a settings file that did not change proves nothing");
  if (!probe.written) return skip("a selection that pi answered did not change the saved default before pi exited, so an unchanged file would prove nothing");
  cell(names[0]!, true);

  // Each arm runs pi from inside a scratch pi package with the install's own pi-ai beside it, so the model read's child process runs
  // that library while the settings cells are graded.
  const library = installLibrary(program.argv);
  console.log(`  ${label}: library-beside-pi=${yes(library !== undefined)} library-version=${library?.version.match(/^\d+\.\d+\.\d+$/)?.[0] ?? "none"}`);
  // A launch that names a variant the model does not list is refused by the catalog check the Manager runs before it launches.
  const refusedChoice = { model: "fixture/fixture-model-a", variant: "no-such-thinking-level" };
  const arms = [["connector", names[1]!], ["manager", names[2]!], ["refused-choice", names[3]!]] as const;
  let allExited = true;
  for (const [name, cellName] of arms) {
    const arm = setUpArm(root, `${label}-${name}`, program.argv, providerUrl, library?.dir);
    const opts = { resolvedBinaries: { pi: arm.bin }, envAllow: ENV_ALLOW };
    const result = await readArm<unknown>(arm, () => (name === "connector" ? listPiModels(opts)
      : name === "manager" ? readModelCatalog(piConnector, opts)
      : catalogChoiceRefusal(piConnector, refusedChoice, () => readModelCatalog(piConnector, opts))));
    const refused = name === "refused-choice" ? ` refusal-returned=${yes(typeof result.value === "string")}` : "";
    console.log(`  ${label}: ${name}-read-threw=${yes(result.threw)}${refused} ${name}-pi-exited=${yes(result.exited)} ${name}-settings-unchanged=${yes(result.unchanged)}`);
    allExited &&= result.exited;
    if (!result.exited) notReached(cellName, "pi had not exited, so its queued save may still be pending");
    else if (name === "refused-choice" && typeof result.value !== "string") notReached(cellName, "the choice was not refused, so there was no refusal to grade");
    else if (result.threw && result.unchanged) notReached(cellName, "the read failed before it changed anything, so it was not graded");
    else cell(cellName, result.unchanged);
  }
  const seen = requests() - requestsBefore;
  console.log(`  ${label}: provider-requests=${seen}`);
  if (!allExited) notReached(names[4]!, "a pi had not exited, so a late request could still arrive");
  else cell(names[4]!, seen === 0);
  await gradeLevels(label, names[5]!, program, root, providerUrl, library);
  await gradeManaged(label, names, program, root, providerUrl, library);
}

/** The same questions behind pi's default install, where the program is a launcher script that runs the release its version file names.
 *  Three cells: through the connector's read and through the Manager's, the levels listed are what that release's own library gives, with
 *  the saved default unchanged once pi has exited; and a launch that names a level the release lists is accepted, one it does not list is
 *  refused, through the real catalog check, again with the default unchanged. */
async function gradeManaged(label: string, names: string[], program: { argv: string[] }, root: string, providerUrl: string, install: Install | undefined): Promise<void> {
  const [viaConnector, viaManager, viaChoices, viaLink] = [names[6]!, names[7]!, names[8]!, names[9]!];
  if (!install) { for (const name of [viaConnector, viaManager, viaChoices, viaLink]) notReached(name, "no pi-ai package was found beside this pi, so there is no install to lay out"); return; }
  const library = await loadLibrary(install);
  if (!library) { for (const name of [viaConnector, viaManager, viaChoices, viaLink]) notReached(name, "the pi-ai library of this install could not be loaded by the suite"); return; }
  const described = (id: string) => (id === MAX_MODEL ? { reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } } : { reasoning: true });
  const expected = (id: string) => (library(described(id)) as string[]).join(",");
  const levelsOf = (catalog: ModelCatalog | undefined, id: string) => catalog?.models.find((m) => m.id === `fixture/${id}`)?.variants?.map((v) => v.name).join(",");
  const agrees = (catalog: ModelCatalog | undefined) => [...MODEL_IDS, MAX_MODEL].every((id) => { const got = levelsOf(catalog, id); return got !== undefined && got === expected(id); });
  for (const [via, cellName] of [["connector", viaConnector], ["manager", viaManager]] as const) {
    const arm = setUpManagedArm(root, `${label}-managed-${via}`, install, providerUrl);
    const opts = { resolvedBinaries: { pi: arm.bin }, envAllow: ENV_ALLOW };
    const result = await readArm<ModelCatalog>(arm, () => (via === "connector" ? listPiModels(opts) : readModelCatalog(piConnector, opts)));
    const levelsOk = agrees(result.value);
    console.log(`  ${label}: managed-${via}-read-threw=${yes(result.threw)} managed-${via}-pi-exited=${yes(result.exited)} managed-${via}-settings-unchanged=${yes(result.unchanged)} managed-${via}-levels-agree-with-library=${yes(levelsOk)} managed-${via}-max-model-lists-max=${yes(levelsOf(result.value, MAX_MODEL)?.split(",").includes("max") === true)}`);
    if (!result.exited) notReached(cellName, "pi had not exited, so its queued save may still be pending");
    else if (result.threw) notReached(cellName, "the read failed, so no levels were listed to compare");
    else cell(cellName, result.unchanged && levelsOk && (result.value?.models.length ?? 0) === MODEL_IDS.length + 1);
  }
  const arm = setUpManagedArm(root, `${label}-managed-choices`, install, providerUrl);
  const opts = { resolvedBinaries: { pi: arm.bin }, envAllow: ENV_ALLOW };
  const listedLevel = expected(MAX_MODEL).split(",").pop() ?? "";
  const answers = await readArm<{ supported: string | undefined; refused: string | undefined }>(arm, async () => ({
    supported: await catalogChoiceRefusal(piConnector, { model: `fixture/${MAX_MODEL}`, variant: listedLevel }, () => readModelCatalog(piConnector, opts)),
    refused: await catalogChoiceRefusal(piConnector, { model: `fixture/${MAX_MODEL}`, variant: "no-such-thinking-level" }, () => readModelCatalog(piConnector, opts)),
  }));
  const choiceOk = answers.value !== undefined && answers.value.supported === undefined && /not "no-such-thinking-level"/.test(answers.value.refused ?? "");
  console.log(`  ${label}: managed-choices-read-threw=${yes(answers.threw)} managed-choices-pi-exited=${yes(answers.exited)} managed-choices-settings-unchanged=${yes(answers.unchanged)} managed-choices-supported-accepted=${yes(answers.value?.supported === undefined && answers.value !== undefined)} managed-choices-unlisted-refused=${yes(/not "no-such-thinking-level"/.test(answers.value?.refused ?? ""))}`);
  if (!answers.exited) notReached(viaChoices, "pi had not exited, so its queued save may still be pending");
  else if (answers.threw) notReached(viaChoices, "the choice check failed to run");
  else cell(viaChoices, answers.unchanged && choiceOk);
  await gradeSymlinkEntrypoint(label, viaLink, agrees, root, install, providerUrl);
}

/** The same read as the connector's, with the program a link on the PATH to the launcher and the marker recording the link as a `symlink`
 *  entrypoint, which is how pi's installer records a PATH entry that is not the launcher itself. The arm is NOT REACHED when the marker it
 *  wrote is not that layout, so a layout this suite did not build is never graded as if it were. */
async function gradeSymlinkEntrypoint(label: string, cellName: string, agrees: (catalog: ModelCatalog | undefined) => boolean, root: string, install: Install, providerUrl: string): Promise<void> {
  const arm = setUpManagedArm(root, `${label}-managed-link`, install, providerUrl, true);
  const recorded = recordsSymlinkEntrypoint(arm);
  console.log(`  ${label}: managed-link-marker-records-symlink=${yes(recorded)}`);
  if (!recorded) return notReached(cellName, "the marker this suite wrote does not record a symlink entrypoint, so the layout under test was not built");
  const result = await readArm<ModelCatalog>(arm, () => listPiModels({ resolvedBinaries: { pi: arm.bin }, envAllow: ENV_ALLOW }));
  const levelsOk = agrees(result.value);
  console.log(`  ${label}: managed-link-read-threw=${yes(result.threw)} managed-link-pi-exited=${yes(result.exited)} managed-link-settings-unchanged=${yes(result.unchanged)} managed-link-levels-agree-with-library=${yes(levelsOk)}`);
  if (!result.exited) notReached(cellName, "pi had not exited, so its queued save may still be pending");
  else if (result.threw) notReached(cellName, "the read failed, so no levels were listed to compare");
  else cell(cellName, result.unchanged && levelsOk && (result.value?.models.length ?? 0) === MODEL_IDS.length + 1);
}

/** The thinking level function of the install's pi-ai library, loaded here only to know the answer the read has to equal. */
async function loadLibrary(install: Install): Promise<((model: unknown) => unknown) | undefined> {
  try {
    const manifest = JSON.parse(readFileSync(join(install.dir, "package.json"), "utf8")) as { exports?: Record<string, unknown>; main?: string };
    const root0 = manifest.exports?.["."];
    const entry = typeof root0 === "string" ? root0 : (root0 as { import?: string } | undefined)?.import ?? manifest.main;
    return ((await import(pathToFileURL(join(install.dir, entry ?? "")).href)) as { getSupportedThinkingLevels?: (model: unknown) => unknown }).getSupportedThinkingLevels;
  } catch { return undefined; }
}

/** The levels the read lists for each fixture model equal what the install's own pi-ai library gives for that model's description, so
 *  the library the child loaded is the one of the pi that answered, not another version's. The suite calls the library here, in the
 *  test's own process, only to know the answer. */
async function gradeLevels(label: string, cellName: string, program: { argv: string[] }, root: string, providerUrl: string, library: { dir: string; version: string } | undefined): Promise<void> {
  if (!library) return notReached(cellName, "no pi-ai package was found beside this pi, so there is no library to compare with");
  let levelsOf: ((model: unknown) => unknown) | undefined;
  try {
    const manifest = JSON.parse(readFileSync(join(library.dir, "package.json"), "utf8")) as { exports?: Record<string, unknown>; main?: string };
    const root0 = manifest.exports?.["."];
    const entry = typeof root0 === "string" ? root0 : (root0 as { import?: string } | undefined)?.import ?? manifest.main;
    levelsOf = ((await import(pathToFileURL(join(library.dir, entry ?? "")).href)) as { getSupportedThinkingLevels?: (model: unknown) => unknown }).getSupportedThinkingLevels;
  } catch { /* the cell below says so */ }
  if (!levelsOf) return notReached(cellName, "the pi-ai library beside this pi could not be loaded by the suite");
  const arm = setUpArm(root, `${label}-levels`, program.argv, providerUrl, library.dir);
  const result = await readArm<ModelCatalog>(arm, () => listPiModels({ resolvedBinaries: { pi: arm.bin }, envAllow: ENV_ALLOW }));
  const listed = result.value?.models ?? [];
  const described = (id: string) => (id === MAX_MODEL ? { reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } } : { reasoning: true });
  const agrees = [...MODEL_IDS, MAX_MODEL].every((id) => {
    const got = listed.find((m) => m.id === `fixture/${id}`)?.variants?.map((v) => v.name).join(",");
    return got !== undefined && got === (levelsOf!(described(id)) as string[]).join(",");
  });
  const maxListed = listed.find((m) => m.id === `fixture/${MAX_MODEL}`)?.variants?.some((v) => v.name === "max") === true;
  console.log(`  ${label}: levels-agree-with-library=${yes(agrees)} max-model-lists-max=${yes(maxListed)} base-models-list-${BASE_LEVELS.length}-levels=${yes(MODEL_IDS.every((id) => listed.find((m) => m.id === `fixture/${id}`)?.variants?.length === BASE_LEVELS.length))} models-listed=${listed.length}`);
  if (result.threw) notReached(cellName, "the read failed, so no levels were listed to compare");
  else cell(cellName, agrees && listed.length === MODEL_IDS.length + 1);
}

// No provider key of the machine's own reaches pi: the fixture's fake key is the only credential.
for (const key of PI_PROVIDER_KEYS) delete process.env[key];
const root = mkdtempSync(join(tmpdir(), "cotal-pi-read-"));
// pi finds no home of the machine's own, so nothing outside the scratch folder is read or written.
mkdirSync(join(root, "home"));
process.env.HOME = join(root, "home");
process.env.USERPROFILE = join(root, "home");
const provider = await startMockProvider(MODEL_IDS);
try {
  if (process.platform === "win32") {
    for (const label of ["dependency", "named"]) for (const name of cellNames(label)) notReached(name, "pi programs run through a shell script here, which needs Linux or macOS");
  } else {
    await runProgram("dependency", dependencyPi(), root, provider.url, () => provider.requests().length);
    await runProgram("named", namedPi(), root, provider.url, () => provider.requests().length);
  }
} finally {
  await provider.close();
  rmSync(root, { recursive: true, force: true });
}

const expected = CELLS_PER_PROGRAM * PROGRAMS;
if (passed + failed + unreached !== expected) { failed++; console.log(`  ✗ FAIL: the suite ran ${passed + failed + unreached} of its ${expected} cells`); }
if (unreached > 0) console.log(`NOT REACHED: ${unreached} cell(s) were not put to the code, so this run proves nothing for them`);
console.log(`list-models-no-write.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
