/**
 * LIVE: an explicit `cotal up --space` refresh selects that same space's registry entry when one
 * broker has records for more than one space. Registry filenames are sorted, so the other record can
 * otherwise be considered first and make a valid same-root refresh look foreign.
 *
 * The fixture drives the shipped binary against its own isolated broker with a supported
 * multi-space account root. It runs both filename orders, then verifies that an absent requested
 * space and a record rooted elsewhere still refuse. An `up --space` for a space that runs at the
 * named address from another folder refuses, naming that folder, and offers no other port. So does
 * one with `--json` or `--plain`, or with no `--server`, and none of them writes in that folder.
 *
 * Also carries the #1697 `--host` shape refusals (broker-free, first section): a URL typed into
 * `--host` used to be bracketed into `nats://[nats://…]:4222` and either misfired as an unrelated
 * registry refusal or died as a raw `Invalid URL` on the `--server` mismatch parse. A URL, and a
 * `host:port` spelling, are refused by name pointing at `--server`, and a correct bare host still
 * reaches the registry's own refusal.
 *
 * A repair's `reopening the recorded store`, `Started` and `✓ running in the background` lines are
 * each one stdout line off a terminal, and on an 80-column terminal wrap at spaces, each path whole.
 * So do a start's selection notes, its `wrote default persona` line and its folder-named space note.
 * Run: pnpm smoke:up-refresh-identity:live
 */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { assertEphemeralBroker, scrubAmbientBrokerEnv } from "../../../packages/core/smoke/_ephemeral-only.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { assertScratchHeld, makeScratch } from "../../../bin/smoke/_scratch.js";
import { clean, cotalPty } from "./_console-pty.js";
import { assertSmokeSandboxDown, recordSmokeSandbox, type SmokeSandboxAnchor } from "@cotal-ai/smoke-kit";
import { shellWord } from "../src/lib/endpoint-errors.js";

scrubAmbientBrokerEnv();
const scratch = makeScratch("cotal-up-refresh-identity-");
const TSX = join(import.meta.dirname, "..", "..", "..", "node_modules", ".bin", "tsx");
// The foreground `up` this suite holds and signals runs under Node itself with the tsx loader, so
// its ChildProcess is the real CLI. `.bin/tsx` would add a wrapper that relays only SIGINT and
// SIGTERM, and a SIGKILL would end only that wrapper.
const TSX_LOADER = import.meta.resolve("tsx");
const CLI = join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts");
const rootEnv = { ...process.env };
for (const key of Object.keys(rootEnv)) if (key.startsWith("COTAL_")) delete rootEnv[key];

let passed = 0;
const EXPECTED_CHECKS = 29 + 12 + 13 + 5 + 15 + 2 + 15 + 2 + (process.platform === "linux" ? 9 + 13 : 0); // Includes suspended legacy broker and wildcard bind checks on Linux.
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (!ok) throw new Error(`FAIL: ${name}${detail === undefined ? "" : `\n${JSON.stringify(detail, null, 2)}`}`);
  passed++;
  console.log(`  ✓ ${name}`);
};

type Fixture = {
  home: string;
  root: string;
  server: string;
  env: NodeJS.ProcessEnv;
  sandbox: SmokeSandboxAnchor;
};

async function makeFixture(label: string): Promise<Fixture> {
  const home = mkdtempSync(join(scratch, `${label}-home-`));
  const root = mkdtempSync(join(scratch, `${label}-root-`));
  const xdg = join(home, "xdg");
  const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: xdg });
  assertScratchHeld(root, `${label} refresh fixture`);
  const server = `nats://127.0.0.1:${await pickFreePort()}`;
  assertEphemeralBroker(server);
  process.env.HOME = home;
  process.env.COTAL_HOME = home;
  process.env.XDG_CONFIG_HOME = xdg;
  return {
    home,
    root,
    server,
    env: { ...rootEnv, HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" },
    sandbox,
  };
}

function cotal(fixture: Fixture, args: string[]) {
  const options = { cwd: fixture.root, env: fixture.env, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(fixture.sandbox, args, options);
  return spawnSync(TSX, [CLI, ...args], options);
}

async function stop(fixture: Fixture): Promise<boolean> {
  const down = cotal(fixture, ["down", "--yes"]);
  const stopped = down.status === 0 && !down.error && !down.signal;
  check("the isolated mesh stops cleanly", stopped, {
    status: down.status,
    signal: down.signal,
    error: down.error?.message,
    output: `${down.stdout}${down.stderr}`.slice(-1000),
  });
  return stopped;
}

async function orderedRefresh(rootSpace: string, tenantSpace: string, expectedOrder: string[]): Promise<void> {
  const fixture = await makeFixture(rootSpace);
  process.env.COTAL_HOME = fixture.home;
  process.env.XDG_CONFIG_HOME = fixture.env.XDG_CONFIG_HOME;
  const { createBrokerAuth, createSpaceAccountAuth } = await import("@cotal-ai/core");
  const { authDir, findMesh, loadMeshes, recordMesh, removeMesh, saveBrokerAuth, saveSpaceAccountAuth, spaceAccountPath } = await import("@cotal-ai/workspace");
  const broker = await createBrokerAuth(`refresh-${rootSpace}`);
  saveBrokerAuth(authDir(fixture.root), broker);
  const rootAccount = await createSpaceAccountAuth(broker, rootSpace);
  saveSpaceAccountAuth(authDir(fixture.root), rootAccount);
  saveSpaceAccountAuth(authDir(fixture.root), await createSpaceAccountAuth(broker, tenantSpace));
  const removeTenantAccount = () => rmSync(spaceAccountPath(authDir(fixture.root), tenantSpace), { force: true });
  let started = false;
  try {
    const first = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", rootSpace]);
    started = first.status === 0;
    check(`fixture mesh ${rootSpace} starts`, started, `${first.stdout}${first.stderr}`);
    if (!started) return;

    const rootEntry = findMesh(rootSpace);
    check("the started mesh is recorded under its requested root and server", rootEntry?.root === fixture.root && rootEntry.server === fixture.server, rootEntry);
    const tenantEntry = { space: tenantSpace, server: fixture.server, root: fixture.root, mode: "open" as const, ts: new Date(0).toISOString() };
    recordMesh(tenantEntry);
    const sameServer = loadMeshes().filter((entry) => entry.server === fixture.server);
    check(`fixture registry order is ${expectedOrder.join(", ")}`, sameServer.map((entry) => entry.space).join(",") === expectedOrder.join(","), sameServer);

    const refresh = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", rootSpace]);
    const refreshOutput = `${refresh.stdout}${refresh.stderr}`;
    check(`explicit refresh selects ${rootSpace} even with same-server records`, refresh.status === 0 && new RegExp(`mesh "${rootSpace}" already running`).test(refreshOutput), refreshOutput);
    check("the unrelated same-server record remains unchanged by the refresh", JSON.stringify(findMesh(tenantSpace)) === JSON.stringify(tenantEntry), findMesh(tenantSpace));

    const absent = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", "absent-space"]);
    check("an absent explicit space refuses rather than selecting a same-server record", absent.status !== 0 && !/already running/.test(`${absent.stdout}${absent.stderr}`), `${absent.stdout}${absent.stderr}`);
    check("the absent-space refusal leaves both existing records in place", [rootSpace, tenantSpace].every((space) => findMesh(space) !== undefined), loadMeshes());

    removeMesh(tenantSpace);
    removeTenantAccount();
    started = !(await stop(fixture));
  } finally {
    if (started) {
      try { removeMesh(tenantSpace); } catch { /* fixture cleanup keeps the primary failure */ }
      removeTenantAccount();
      await stop(fixture);
    }
    rmSync(fixture.home, { recursive: true, force: true });
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

async function foreignRootRefusal(): Promise<void> {
  const fixture = await makeFixture("foreign");
  process.env.COTAL_HOME = fixture.home;
  process.env.XDG_CONFIG_HOME = fixture.env.XDG_CONFIG_HOME;
  const foreignRoot = mkdtempSync(join(scratch, "foreign-record-root-"));
  const { findMesh, recordMesh, removeMesh } = await import("@cotal-ai/workspace");
  const localSpace = "local-space";
  const foreignSpace = "foreign-space";
  let started = false;
  try {
    const first = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", localSpace]);
    started = first.status === 0;
    check("foreign-root fixture mesh starts", started, `${first.stdout}${first.stderr}`);
    if (!started) return;

    const foreignEntry = { space: foreignSpace, server: fixture.server, root: foreignRoot, mode: "open" as const, ts: new Date(0).toISOString() };
    recordMesh(foreignEntry);
    const refresh = cotal(fixture, ["up", "--detach", "--server", fixture.server, "--space", foreignSpace]);
    check("an explicit record rooted elsewhere refuses", refresh.status !== 0 && !/already running/.test(`${refresh.stdout}${refresh.stderr}`), `${refresh.stdout}${refresh.stderr}`);
    check("the foreign-root refusal does not rewrite that record", JSON.stringify(findMesh(foreignSpace)) === JSON.stringify(foreignEntry), findMesh(foreignSpace));

    removeMesh(foreignSpace);
    started = !(await stop(fixture));
  } finally {
    if (started) {
      try { removeMesh(foreignSpace); } catch { /* fixture cleanup keeps the primary failure */ }
      await stop(fixture);
    }
    rmSync(fixture.home, { recursive: true, force: true });
    rmSync(fixture.root, { recursive: true, force: true });
    rmSync(foreignRoot, { recursive: true, force: true });
  }
}

/** `up --space` from an unrelated folder at the address its space already runs on: the broker there
 *  is that space's own, so the refusal names its folder instead of offering a second broker. */
async function namedSpaceElsewhere(): Promise<void> {
  const fixture = await makeFixture("elsewhere");
  process.env.COTAL_HOME = fixture.home;
  process.env.XDG_CONFIG_HOME = fixture.env.XDG_CONFIG_HOME;
  const other = mkdtempSync(join(scratch, "elsewhere-other-"));
  let started = false;
  try {
    const first = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", "home-space"]);
    started = first.status === 0;
    check("named-space fixture mesh starts", started, `${first.stdout}${first.stderr}`);
    if (!started) return;
    const again = spawnSync(TSX, [CLI, "up", "--server", fixture.server, "--space", "home-space"], { cwd: other, env: fixture.env, encoding: "utf8", timeout: 120_000 });
    check("up --space from another folder at its running address names the folder it runs from, not another port",
      again.status === 2 && again.stderr.includes(`space "home-space" runs at ${fixture.server}, started in ${fixture.root}`) &&
        again.stderr.includes("--space home-space") && !again.stderr.includes("with a free port"), `${again.stdout}${again.stderr}`);
    const refusal = `space "home-space" runs at ${fixture.server}, started in ${fixture.root}, so up did not start it again`;
    for (const extra of [["--server", fixture.server, "--plain"], [], ["--plain"]]) {
      const r = spawnSync(TSX, [CLI, "up", "--space", "home-space", ...extra], { cwd: other, env: fixture.env, encoding: "utf8", timeout: 120_000 });
      check(`up --space ${["home-space", ...extra].join(" ")} from another folder is the same CONFLICT, naming that folder`, r.status === 2 && r.stderr.includes(refusal) && r.stderr.includes("CONFLICT"), `${r.stdout}${r.stderr}`);
    }
    for (const extra of [["--server", fixture.server], []]) {
      const r = spawnSync(TSX, [CLI, "up", "--space", "home-space", ...extra, "--json"], { cwd: other, env: fixture.env, encoding: "utf8", timeout: 120_000 });
      let envelope: { outcome?: string; error?: { code?: string; message?: string }; target?: { root?: string } } = {};
      try { envelope = JSON.parse(r.stdout); } catch { /* shown below */ }
      check(`up --space ${["home-space", ...extra].join(" ")} --json from another folder is the CONFLICT envelope, aimed at that folder`,
        r.status === 2 && envelope.outcome === "refused" && envelope.error?.code === "CONFLICT" && envelope.error.message === refusal && envelope.target?.root === fixture.root, `${r.stdout}${r.stderr}`);
    }
    check("none of those refusals wrote anything in the folder it ran from", !existsSync(join(other, ".cotal")), join(other, ".cotal"));
    const created = cotal(fixture, ["persona", "create", "editcheck", "--prompt", "Original body.", "--subscribe", "", "--space", "home-space"]);
    check("a local persona is saved before stopping the named space", created.status === 0, `${created.stdout}${created.stderr}`);
    started = !(await stop(fixture));
    const personas = cotal(fixture, ["persona", "--space", "home-space", "--plain"]);
    const shown = cotal(fixture, ["persona", "show", "editcheck", "--space", "home-space", "--plain"]);
    check("the stopped named space lists and shows the local persona", !started && personas.status === 0 && /\beditcheck\b/.test(personas.stdout) && shown.status === 0 && shown.stdout.includes("Original body."), [personas, shown]);
    const unknown = cotal(fixture, ["persona", "--space", "unknown-space", "--plain"]);
    const outside = spawnSync(TSX, [CLI, "persona", "--space", "home-space", "--plain"], { cwd: other, env: fixture.env, encoding: "utf8", timeout: 120_000 });
    check("another name or a folder outside the stopped project cannot read its catalog", [unknown, outside].every(r => r.status === 2 && /TARGET_NOT_FOUND/.test(r.stderr)), [unknown, { stdout: outside.stdout, stderr: outside.stderr }]);
  } finally {
    if (started) await stop(fixture);
    rmSync(fixture.home, { recursive: true, force: true });
    rmSync(fixture.root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** #2218/#1014 gap 3 — a repair `up` on a same-root record whose broker died reopens the store
 *  the record names, refuses a disagreeing explicit `--store-dir`, and a pre-field record (no
 *  `storeDir`) warns instead of refusing. Each cell kills the live broker with SIGKILL (a crash,
 *  not a `down`) so the record is the M3 "stays recorded" kind, then drives a repair `up` through
 *  the shipped binary. */
async function storeRecordRepair(): Promise<void> {
  const fixture = await makeFixture("store-repair");
  process.env.COTAL_HOME = fixture.home;
  process.env.XDG_CONFIG_HOME = fixture.env.XDG_CONFIG_HOME;
  const { findMesh } = await import("@cotal-ai/workspace");
  const space = "store-repair";
  const storeA = join(fixture.root, "store-a");
  const other = join(fixture.root, "other");
  let started = false;
  try {
    const up1 = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", space, "--store-dir", storeA]);
    started = up1.status === 0;
    check("(1) a fresh --store-dir start succeeds", started, `${up1.stdout}${up1.stderr}`);
    if (!started) return;
    check("(1) the record carries the resolved --store-dir", findMesh(space)?.storeDir === resolve(storeA), findMesh(space));
    check("(1) off a terminal its automatically selected note is one stdout line, not on stderr",
      up1.stdout.replace(/\x1b\[[0-9;]*m/g, "").split("\n").includes(`automatically selected "${space}": commands target it except in another space's running project; \`cotal use ${space}\` selects it in every folder`) && !/selected "/.test(up1.stderr),
      { stdout: up1.stdout, stderr: up1.stderr });

    let railsUp = false;
    for (let i = 0; i < 6 && !railsUp; i++) {
      const set = cotal(fixture, ["channel", "set", "probe", "--desc", "p", "--server", fixture.server, "--space", space]);
      if (set.status === 0) railsUp = true;
      else await sleep(5_000);
    }
    check("(2) the manager answers channel set within the poll budget", railsUp);

    const pidPath = join(fixture.root, ".cotal", "nats.pid");
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    process.kill(pid, "SIGKILL");
    let unreachable = false;
    for (let i = 0; i < 20 && !unreachable; i++) {
      const st = cotal(fixture, ["status", "--server", fixture.server, "--space", space]);
      if (/unreachable/.test(`${st.stdout}${st.stderr}`)) unreachable = true;
      else await sleep(1_000);
    }
    check("(3) status observes the killed broker unreachable within the poll budget", unreachable);

    const repair = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", space]);
    check("(4) the bare repair exits 0", repair.status === 0, `${repair.stdout}${repair.stderr}`);
    check("(4) the repair output names reopening the recorded store", /reopening the recorded store/.test(`${repair.stdout}${repair.stderr}`), `${repair.stdout}${repair.stderr}`);
    const repairLines = repair.stdout.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
    check("(4) off a terminal its reopening, Started and summary lines are each one line on stdout",
      repairLines.includes(`reopening the recorded store ${resolve(storeA)}`) && repairLines.some((l) => /^Started (bundled )?nats-server \S+ (on PATH )?at .+\.$/.test(l)) &&
        repairLines.some((l) => /^✓ running in the background: nats-server \(pid \d+\)(, [a-z -]+)* - stop with: `(?:pnpm )?cotal down`$/.test(l)) && !/reopening|Started|running in the background/.test(repair.stderr),
      { stdout: repair.stdout, stderr: repair.stderr });
    const log = readFileSync(join(fixture.root, ".cotal", "nats.log"), "utf8");
    const lastStoreLine = log.split("\n").filter((l) => l.includes("Store Directory:")).pop() ?? "";
    check("(4) the log's last Store Directory: line names store-a/jetstream", lastStoreLine.includes(join("store-a", "jetstream")), lastStoreLine);
    const list = cotal(fixture, ["channel", "--server", fixture.server, "--space", space]);
    check("(4) the channel list still shows the pre-crash channel", /#probe/.test(`${list.stdout}${list.stderr}`), `${list.stdout}${list.stderr}`);

    const pid2 = Number(readFileSync(pidPath, "utf8").trim());
    process.kill(pid2, "SIGKILL");
    await sleep(1_000);
    const refused = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", space, "--store-dir", other]);
    check("(5) a disagreeing --store-dir repair refuses", refused.status !== 0, `${refused.stdout}${refused.stderr}`);
    check("(5) the refusal names store-a and --store-dir", `${refused.stdout}${refused.stderr}`.includes("store-a") && `${refused.stdout}${refused.stderr}`.includes("--store-dir"), `${refused.stdout}${refused.stderr}`);
    let pidStillDead = true;
    try {
      const nowPid = readFileSync(pidPath, "utf8").trim();
      if (nowPid !== "" && Number(nowPid) !== pid2) pidStillDead = false;
    } catch { /* absent is fine */ }
    check("(5) no new broker started (pidfile still names the dead pid or is absent)", pidStillDead);
    check("(5) the record's storeDir is unchanged", findMesh(space)?.storeDir === resolve(storeA), findMesh(space));

    const same = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", space, "--store-dir", storeA]);
    check("(6) repairing with the SAME --store-dir starts", same.status === 0, `${same.stdout}${same.stderr}`);

    started = !(await stop(fixture));
  } finally {
    if (started) await stop(fixture);
    rmSync(fixture.home, { recursive: true, force: true });
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

/** On an 80-column terminal a detached start and its repair wrap their `Started`, `✓ running in the
 *  background` and `reopening the recorded store` lines at spaces. The pty's PATH holds no
 *  nats-server, so the start names the bundled one, whose path is wider than the line and keeps a
 *  whole line of its own. The recorded store's path takes the next line. The summary's continuation
 *  lines start under its text, past the `✓`, with `cotal down` whole. The first start's `selected`
 *  note wraps too. A second mesh in the same home, started with no --space in a new folder, wraps
 *  the note that the first stays selected, with its `cotal use` whole, and the folder-named space
 *  note under its indent. Its `wrote default persona` path keeps a line of its own. Off a terminal
 *  each of them is one stdout line. */
async function detachedLinesWrap(): Promise<void> {
  const fixture = await makeFixture("pty-wrap");
  process.env.COTAL_HOME = fixture.home;
  process.env.XDG_CONFIG_HOME = fixture.env.XDG_CONFIG_HOME;
  const { displayWidth, findMesh } = await import("@cotal-ai/workspace");
  const space = "pty-wrap";
  const PATH = (fixture.env.PATH ?? "").split(delimiter).filter((dir) => dir && !existsSync(join(dir, "nats-server"))).join(delimiter);
  const onTerminal = async (): Promise<{ exit: number; lines: string[] }> => {
    let shown = "";
    const pty = cotalPty(["up", "--detach", "--open", "--server", fixture.server, "--space", space], { cwd: fixture.root, env: { ...fixture.env, PATH } as Record<string, string>, cols: 80, rows: 200 });
    pty.onData((data) => { shown += data; });
    const exit = await new Promise<number>((done) => pty.onExit((e) => done(e.exitCode)));
    return { exit, lines: clean(shown).split(/\r?\n/) };
  };
  const startedWraps = (lines: string[]): boolean => {
    const at = lines.findIndex((l) => /^Started bundled nats-server \S+ at$/.test(l));
    const path = lines[at + 1] ?? "";
    return at >= 0 && displayWidth(path) > 80 && path.endsWith("/nats-server.") && existsSync(path.slice(0, -1));
  };
  const summaryWraps = (lines: string[]): boolean => {
    const at = lines.findIndex((l) => l.startsWith("✓ running in the background:"));
    const end = lines.findIndex((l, i) => i > at && !/^ {2}\S/.test(l));
    const summary = lines.slice(at, end);
    return at >= 0 && summary.length > 1 && summary.every((l) => displayWidth(l) <= 80) && summary.some((l) => /`(?:pnpm )?cotal down`/.test(l)) &&
      /^✓ running in the background: nats-server \(pid \d+\)(, [a-z -]+)* - stop with: `(?:pnpm )?cotal down`$/.test(summary.map((l, i) => (i ? l.slice(2) : l)).join(" "));
  };
  /** The lines, from the one that starts `text`, that read as `text` again, each after `indent`. */
  const shownAs = (lines: string[], indent: string, text: string): string[] => {
    const at = lines.findIndex((l) => l.length > indent.length && l.startsWith(indent) && text.startsWith(l.slice(indent.length)));
    const block: string[] = [];
    const read = () => block.map((l) => l.slice(indent.length)).join(" ");
    for (let i = at; at >= 0 && i < lines.length && read().length < text.length; i++) block.push(lines[i]!);
    return block.every((l) => l.startsWith(indent) && l[indent.length] !== " ") && read() === text ? block : [];
  };
  const fits = (block: string[]): boolean => block.length > 1 && block.every((l) => displayWidth(l) <= 80);
  // The folder-named meshes sit under a folder whose name puts the persona's path past the line.
  const parent = join(mkdtempSync(join(scratch, "notice-wrap-")), "a-parent-folder-whose-name-puts-the-persona-path-past-80-columns");
  const folderNamed = async (name: string): Promise<Fixture> => {
    const root = join(parent, name);
    const sandbox = recordSmokeSandbox({ root, cotalHome: fixture.home, xdgConfigHome: fixture.env.XDG_CONFIG_HOME! });
    assertScratchHeld(root, `${name} folder-named fixture`);
    const server = `nats://127.0.0.1:${await pickFreePort()}`;
    assertEphemeralBroker(server);
    return { ...fixture, root, server, sandbox };
  };
  const keptNote = (named: string) => `"${named}" up; "${space}" stays automatically selected outside this folder - \`cotal use ${named}\` selects this space in every folder`;
  const folderNote = (named: string) => `This new project's space is named after its folder, "${named}"; pass --space <name> to start another`;
  const persona = (root: string) => join(realpathSync(root), ".cotal", "agents", "default.md");
  const running: Fixture[] = [];
  let started = false;
  try {
    const first = await onTerminal();
    started = first.exit === 0;
    check("on 80 columns a fresh detached start exits 0", started, first.lines);
    check("...its Started line breaks before the bundled nats-server's path, which keeps a whole line of its own", startedWraps(first.lines), first.lines);
    check("...and its summary wraps under its text past the ✓, with `cotal down` whole", summaryWraps(first.lines), first.lines);
    check("...and its automatically selected note wraps at spaces within 80 columns", fits(shownAs(first.lines, "", `automatically selected "${space}": commands target it except in another space's running project; \`cotal use ${space}\` selects it in every folder`)), first.lines);

    process.kill(Number(readFileSync(join(fixture.root, ".cotal", "nats.pid"), "utf8").trim()), "SIGKILL");
    await sleep(1_000);
    const repair = await onTerminal();
    const store = findMesh(space)?.storeDir;
    const at = repair.lines.indexOf("reopening the recorded store");
    check("the repair on 80 columns exits 0, its Started and summary lines wrapped the same way", repair.exit === 0 && startedWraps(repair.lines) && summaryWraps(repair.lines), repair.lines);
    check("...and its reopening line breaks before the recorded store, which takes the next line whole", store !== undefined && at >= 0 && repair.lines[at + 1] === store, { store, lines: repair.lines });

    const piped = await folderNamed("notice-pipe");
    const off = cotal(piped, ["up", "--detach", "--open", "--server", piped.server]);
    if (off.status === 0) running.push(piped);
    check("off a terminal a second start with no --space in a new folder exits 0", off.status === 0, `${off.stdout}${off.stderr}`);
    const offLines = off.stdout.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
    check("...and its stays-automatically-selected, persona and folder notes are each one stdout line, none on stderr",
      offLines.includes(keptNote("notice-pipe")) && offLines.includes(`  wrote default persona: ${persona(piped.root)}`) && offLines.includes(`  ${folderNote("notice-pipe")}`) &&
        !/stays automatically selected|wrote default persona|named after its folder/.test(off.stderr),
      { stdout: off.stdout, stderr: off.stderr });

    const named = await folderNamed("notice-wrap");
    let shown = "";
    const pty = cotalPty(["up", "--detach", "--open", "--server", named.server], { cwd: named.root, env: { ...named.env, PATH } as Record<string, string>, cols: 80, rows: 200 });
    pty.onData((data) => { shown += data; });
    const second = { exit: await new Promise<number>((done) => pty.onExit((e) => done(e.exitCode))), lines: clean(shown).split(/\r?\n/) };
    if (second.exit === 0) running.push(named);
    check("on 80 columns a second start with no --space in a new folder exits 0", second.exit === 0, second.lines);
    const kept = shownAs(second.lines, "", keptNote("notice-wrap"));
    check("...its note that the first stays automatically selected wraps within 80 columns, with cotal use notice-wrap whole", fits(kept) && kept.some((l) => l.includes("cotal use notice-wrap")), second.lines);
    check("...its wrote default persona line breaks before the path, which takes the next line whole",
      shownAs(second.lines, "  ", `wrote default persona: ${persona(named.root)}`).join("\n") === `  wrote default persona:\n  ${persona(named.root)}`, second.lines);
    check("...and its folder-named space note wraps under its indent within 80 columns", fits(shownAs(second.lines, "  ", folderNote("notice-wrap"))), second.lines);

    while (running.length) { await stop(running[0]!); running.shift(); }
    started = !(await stop(fixture));
  } finally {
    for (const mesh of running) await stop(mesh);
    if (started) await stop(fixture);
    rmSync(fixture.home, { recursive: true, force: true });
    rmSync(fixture.root, { recursive: true, force: true });
    rmSync(dirname(parent), { recursive: true, force: true });
  }
}

/** A pre-field record (`storeDir` absent, written before the field existed) warns rather than
 *  refuses on repair, and opens the root's default store. */
async function preFieldWarning(): Promise<void> {
  const fixture = await makeFixture("pre-field");
  process.env.COTAL_HOME = fixture.home;
  process.env.XDG_CONFIG_HOME = fixture.env.XDG_CONFIG_HOME;
  const { findMesh, recordMesh } = await import("@cotal-ai/workspace");
  const space = "pre-field";
  // A custom --store-dir keeps the root's DEFAULT store virgin, so the pre-field repair below is
  // exercising the real gap: the record loses its storeDir field (simulating a record written
  // before the field existed) while the broker actually used a non-default store the whole time.
  const preFieldStore = join(fixture.root, "pre-field-store");
  let started = false;
  try {
    const up1 = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", space, "--store-dir", preFieldStore]);
    started = up1.status === 0;
    check("pre-field fixture starts", started, `${up1.stdout}${up1.stderr}`);
    if (!started) return;

    const pidPath = join(fixture.root, ".cotal", "nats.pid");
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    process.kill(pid, "SIGKILL");
    await sleep(1_000);

    const held = findMesh(space);
    if (!held) throw new Error("FAIL: pre-field record missing before rewrite");
    const { storeDir: _drop, ...withoutStoreDir } = held;
    recordMesh(withoutStoreDir);

    const repair = cotal(fixture, ["up", "--detach", "--open", "--server", fixture.server, "--space", space]);
    check("a pre-field repair exits 0", repair.status === 0, `${repair.stdout}${repair.stderr}`);
    check("...and warns it was recorded before the store directory was kept", /recorded before the store directory was kept/.test(`${repair.stdout}${repair.stderr}`), `${repair.stdout}${repair.stderr}`);
    check("...naming .cotal/nats.log", `${repair.stdout}${repair.stderr}`.includes(join(".cotal", "nats.log")), `${repair.stdout}${repair.stderr}`);
    const log = readFileSync(join(fixture.root, ".cotal", "nats.log"), "utf8");
    const lastStoreLine = log.split("\n").filter((l) => l.includes("Store Directory:")).pop() ?? "";
    check("...and the log's last Store Directory: line names the default store", lastStoreLine.includes(join(".cotal", "nats", "jetstream")), lastStoreLine);

    started = !(await stop(fixture));
  } finally {
    if (started) await stop(fixture);
    rmSync(fixture.home, { recursive: true, force: true });
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

/** #2218 M3 — a foreground `up` whose broker exits unexpectedly (killed, not stopped) keeps the
 *  mesh record and exits non-zero; the control is the same foreground `up` ended with SIGINT
 *  (the intended stop), which exits 0 and drops the record. */
async function foregroundCrashKeepsRecord(): Promise<void> {
  const fixture = await makeFixture("fg crash");
  const caller = join(scratch, "other-project");
  for (const project of [caller, fixture.root]) mkdirSync(join(project, ".cotal"), { recursive: true, mode: 0o700 });
  process.env.COTAL_HOME = fixture.home;
  process.env.XDG_CONFIG_HOME = fixture.env.XDG_CONFIG_HOME;
  const { findMesh, readMaintenanceLockHolder } = await import("@cotal-ai/workspace");
  const space = "fg-crash";
  const child = spawn(process.execPath, ["--import", TSX_LOADER, CLI, "up", "--root", fixture.root, "--foreground", "--open", "--server", fixture.server, "--space", space], { cwd: caller, env: fixture.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (c) => { stdout += c; });
  child.stderr?.on("data", (c) => { stderr += c; });
  try {
    let railsUp = false;
    for (let i = 0; i < 60 && !railsUp; i++) {
      const set = cotal(fixture, ["channel", "set", "probe", "--desc", "p", "--server", fixture.server, "--space", space]);
      if (set.status === 0) railsUp = true;
      else await sleep(1_000);
    }
    check("the foreground fixture answers channel set within the poll budget", railsUp);
    let recorded = false;
    for (let i = 0; i < 30 && !recorded; i++) {
      if (findMesh(space) !== undefined) recorded = true;
      else await sleep(500);
    }
    check("the foreground up records the mesh before the crash is induced", recorded);

    const pidPath = join(fixture.root, ".cotal", "nats.pid");
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    process.kill(pid, "SIGKILL");
    const exitCode = await new Promise<number | null>((res) => {
      const timer = setTimeout(() => res(null), 20_000); // a mutation that drops the exit call must not hang the suite
      child.once("exit", (code) => { clearTimeout(timer); res(code); });
    });
    check("the record survives the crash", findMesh(space) !== undefined, findMesh(space));
    check("a killed broker makes the foreground `up` exit 5, a failed run's code, not Node's unsettled-await 13", exitCode === 5, { exitCode, stdout, stderr });
    check("...stderr names 'exited unexpectedly'", /exited unexpectedly/.test(stderr), stderr);
    check("...and 'stays recorded'", /stays recorded/.test(stderr), stderr);
    const prefix = /\(`([^`\n]+) meshes` lists it offline\)/.exec(stderr)?.[1];
    const repair = `${prefix} up --foreground --server ${fixture.server} --space ${space} --root ${shellWord(fixture.root)}`;
    check("...and the foreground repair command naming the same broker, space and project from the calling folder", stderr.includes(repair), stderr);
    check("...in the recorded mesh's whole line, with no claim that the exit came before the record", stderr.includes(`✗ nats-server exited unexpectedly (signal SIGKILL); the mesh "${space}" stays recorded (\`${prefix} meshes\` lists it offline); log: see the terminal output above; repair: \`${repair}\``) && !stderr.includes("before the mesh"), stderr);
    const meshes = cotal(fixture, ["meshes"]);
    check("`cotal meshes` tags the crashed mesh offline", new RegExp(`${space}[^\n]*offline`).test(`${meshes.stdout}`), meshes.stdout);

    // Not the shared `stop()` helper: a crashed broker leaves no pidfile of its own for `down` to
    // find, so `cotal down` here reports "Nothing running" and exits non-zero even though its
    // registry sweep (which runs unconditionally on a bare down, ahead of that exit) still clears
    // the crash-kept record — the real, documented effect this cell checks.
    cotal(fixture, ["down", "--yes"]);
    check("`stop` (down) also removes the kept record", findMesh(space) === undefined, findMesh(space));
  } finally {
    if (child.exitCode === null) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
  }

  // CONTROL: the same foreground `up`, ended with SIGINT (the intended stop) instead of SIGKILL,
  // exits 130 and drops the record, proving the crash branch above is the only one that keeps it.
  const control = spawn(process.execPath, ["--import", TSX_LOADER, CLI, "up", "--foreground", "--open", "--server", fixture.server, "--space", space], { cwd: fixture.root, env: fixture.env, stdio: ["ignore", "pipe", "pipe"] });
  let controlOutput = "";
  for (const stream of [control.stdout, control.stderr]) stream.on("data", (chunk) => { controlOutput = (controlOutput + String(chunk)).slice(-4000); });
  try {
    let railsUp = false;
    for (let i = 0; i < 60 && !railsUp; i++) {
      const set = cotal(fixture, ["channel", "set", "probe", "--desc", "p", "--server", fixture.server, "--space", space]);
      // A channel write can succeed before the legacy manager has published its stop capability.
      // Wait for the startup lock to clear before testing the steady-state shutdown path.
      if (set.status === 0 && !readMaintenanceLockHolder(fixture.root)) railsUp = true;
      else await sleep(1_000);
    }
    check("(control) the second foreground fixture answers channel set within the poll budget", railsUp);
    const controlExit = await new Promise<number | null>((res) => {
      if (control.exitCode !== null || control.signalCode !== null) { res(control.exitCode); return; }
      const timer = setTimeout(() => res(null), 120_000);
      control.once("exit", (code) => { clearTimeout(timer); res(code); });
      control.kill("SIGINT");
    });
    check("(control) SIGINT (intended stop) exits 130", controlExit === 130, { exitCode: controlExit, signal: control.signalCode, output: controlOutput });
    check("(control) SIGINT drops the record", findMesh(space) === undefined, findMesh(space));
    checkStoppedOpenWatch(fixture, space);
  } finally {
    if (control.exitCode === null) { try { control.kill("SIGKILL"); } catch { /* already gone */ } }
    rmSync(fixture.home, { recursive: true, force: true });
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

function checkStoppedOpenWatch(fixture: Awaited<ReturnType<typeof makeFixture>>, space: string): void {
  const read = (requested: string[]) => {
    const result = cotal(fixture, ["watch", "--json", ...requested]);
    const records = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as {
      type: string; target: { requestedSpace: string | null; space?: string }; data: { code?: string; message?: string; remedy?: string; reason?: string };
    });
    return { status: result.status, records };
  };
  const implicit = read([]), named = read(["--space", space]), other = read(["--space", `${space}-other`]);
  const error = named.records[0]?.data;
  check("watch names the stopped foreground space and gives its restart with or without --space",
    named.status === 2 && implicit.status === 2 && named.records.map((row) => row.type).join() === "error,end"
    && named.records.every((row) => row.target.requestedSpace === space && row.target.space === space)
    && error?.code === "TARGET_UNAVAILABLE" && error.message?.includes(fixture.server) === true
    && /^start it again with `(?:pnpm )?cotal up` in /.test(error.remedy ?? "") && error.remedy?.endsWith(fixture.root) === true
    && JSON.stringify(error) === JSON.stringify(implicit.records[0]?.data) && named.records[1]?.data.reason === "setup-failed", { named, implicit });
  check("watch does not use this project's stopped record for a different space name",
    other.status === 2 && other.records[0]?.data.code === "TARGET_NOT_FOUND" && other.records[0].target.space === undefined, other);
}

/** #1697 — `--host` takes a bind HOST, not a URL and not a host:port. Both refusals used to be
 *  reachable only past the IPv6 bracketing: a URL was wrapped into `nats://[nats://…]:4222`, which
 *  nothing validated — with no `--server` the garbage string reached the registry comparison and
 *  misfired as an unrelated refusal, and with one the mismatch parse threw a raw `Invalid URL`
 *  instead of printing its own diagnostic. These cells run against the shipped binary with NO
 *  broker: both refusals happen before one is launched, so the section is cheap and deterministic.
 *  A correct bare host is the control: it passes the shape guard and reaches the registry's own
 *  (correct, for this fixture) manual-record refusal — proving the guard refuses only the shapes it
 *  names and lets the ordinary path run. */
async function hostShapeRefusals(): Promise<void> {
  const fixture = await makeFixture("host-shape");
  // A manual record for the space, exactly like an operator's `cotal meshes add`: the state whose
  // MISFIRE the URL spelling used to produce (the garbage derived server disagreed with the record,
  // and the operator was told to de-register a live mesh for a reason unrelated to what they typed).
  // The record's root is a FOREIGN directory on purpose: rooted at the invocation's own cwd the
  // claim would look like a same-root refresh and `up` would boot a broker (this section otherwise
  // starts none); foreign + manual is the refusal state the fixture exists to hold.
  const recordRoot = mkdtempSync(join(scratch, "host-shape-record-root-"));
  const { recordMesh, removeMesh } = await import("@cotal-ai/workspace");
  // The record names a free port: a broker answering at the recorded address would make `up` report
  // the space as running elsewhere before the control reaches the manual-registration refusal.
  const recordPort = await pickFreePort();
  const entry = { space: "host-shape", server: `nats://127.0.0.1:${recordPort}`, root: recordRoot, mode: "open" as const, origin: "manual" as const, ts: new Date(0).toISOString() };
  recordMesh(entry);
  const out = (r: { stdout: string; stderr: string }) => `${r.stdout}${r.stderr}`;
  try {
    // The URL, no --server: refused BY NAME at the flag, never bracketed into a server string.
    const urlOnly = cotal(fixture, ["up", "--space", "host-shape", "--host", "nats://127.0.0.1:4222"]);
    check("a URL passed to --host is refused", urlOnly.status !== 0, out(urlOnly));
    check("...naming --host and pointing at --server", /--host nats:\/\/127\.0\.0\.1:4222 looks like a URL/.test(out(urlOnly)) && /--server/.test(out(urlOnly)), out(urlOnly));
    check("...not as a raw parse error", !/Invalid URL/.test(out(urlOnly)), out(urlOnly));
    check("...and not as the manual-record registry refusal it used to misfire as", !/registered by hand/.test(out(urlOnly)), out(urlOnly));

    // The same URL WITH a --server: the shape refusal still wins, and the mismatch path prints its
    // own diagnostic rather than throwing `TypeError: Invalid URL` out of the comparison.
    const urlWithServer = cotal(fixture, ["up", "--space", "host-shape", "--host", "nats://127.0.0.1:4222", "--server", "nats://127.0.0.1:4222"]);
    check("a URL passed to --host is refused even alongside --server", urlWithServer.status !== 0 && /looks like a URL/.test(out(urlWithServer)), out(urlWithServer));
    check("...never a raw Invalid URL from the mismatch parse", !/Invalid URL/.test(out(urlWithServer)), out(urlWithServer));

    // host:port: a port belongs to --server; refused as a malformed bind host, not bracketed into a
    // server that silently binds the wrong address.
    const hostPort = cotal(fixture, ["up", "--space", "host-shape", "--host", "127.0.0.1:4222"]);
    check("a host:port spelling is refused as a bind host", hostPort.status !== 0 && /is not a valid bind host/.test(out(hostPort)) && /the port comes from --server/.test(out(hostPort)), out(hostPort));

    // The real mismatch diagnostic still prints for valid hosts that disagree (and exits, not throws).
    const mismatch = cotal(fixture, ["up", "--space", "host-shape", "--host", "10.0.0.9", "--server", `nats://127.0.0.1:${recordPort}`]);
    check("a --host/--server address mismatch still prints its own diagnostic", mismatch.status !== 0 && /name different addresses/.test(out(mismatch)), out(mismatch));

    // CONTROL: a correct bare host passes the shape guard and reaches the registry's own refusal
    // (correct for this fixture: the space IS manually registered). The guard must not widen.
    const bare = cotal(fixture, ["up", "--space", "host-shape", "--host", "127.0.0.1"]);
    check("a correct bare host still reaches the registry refusal (control)", bare.status !== 0 && /registered by hand/.test(out(bare)), out(bare));
  } finally {
    try { removeMesh("host-shape"); } catch { /* fixture cleanup keeps the primary failure */ }
    rmSync(fixture.home, { recursive: true, force: true });
    rmSync(fixture.root, { recursive: true, force: true });
    rmSync(recordRoot, { recursive: true, force: true });
  }
}

async function suspendedLegacyBroker(): Promise<void> {
  const fixture = await makeFixture("suspended-legacy");
  const { processStopped } = await import("@cotal-ai/workspace");
  let pid: number | undefined;
  try {
    const started = cotal(fixture, ["up", "--server", fixture.server]);
    check("the default legacy stack starts before suspension", started.status === 0, `${started.stdout}${started.stderr}`);
    pid = Number(readFileSync(join(fixture.root, ".cotal/nats.pid"), "utf8"));
    const pin = readFileSync(join(fixture.root, ".cotal/nats.pid.identity"), "utf8");
    for (const flag of ["--file", "--run"]) {
      const refused = cotal(fixture, ["down", flag, "", "--yes"]);
      check(`${flag} with a blank value leaves the live stack and its pidfile intact`, refused.status === 1 && refused.stderr.includes(`${flag} is empty`) && readFileSync(join(fixture.root, ".cotal/nats.pid.identity"), "utf8") === pin, `${refused.stdout}${refused.stderr}`);
      process.kill(pid, 0);
    }
    process.kill(pid, "SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 100));
    check("the pinned default broker is suspended", processStopped(pid));
    for (const server of [fixture.server, `nats://127.0.0.1:${await pickFreePort()}`]) {
      const refused = cotal(fixture, ["up", "--server", server]);
      const output = `${refused.stdout}${refused.stderr}`;
      check("up at either port names the suspended broker and SIGCONT, never another port", refused.status === 2 && output.includes("TARGET_UNAVAILABLE") && output.includes(`kill -CONT ${pid}`) && !output.includes("another address") && !output.includes("reopening the recorded store"), output);
    }
    check("both refusals preserve the broker pidfile and identity pin", Number(readFileSync(join(fixture.root, ".cotal/nats.pid"), "utf8")) === pid && readFileSync(join(fixture.root, ".cotal/nats.pid.identity"), "utf8") === pin);
    process.kill(pid, "SIGCONT");
    const refreshed = cotal(fixture, ["up", "--server", fixture.server]);
    check("after SIGCONT the same broker refreshes normally", refreshed.status === 0 && Number(readFileSync(join(fixture.root, ".cotal/nats.pid"), "utf8")) === pid, `${refreshed.stdout}${refreshed.stderr}`);
  } finally {
    if (pid !== undefined) { try { process.kill(pid, "SIGCONT"); } catch {} }
    await stop(fixture);
  }
}

async function wildcardBindRefusals(): Promise<void> {
  const listener = createServer();
  listener.listen(0, "127.0.0.2");
  await once(listener, "listening");
  const held = (listener.address() as AddressInfo).port;
  try {
    for (const prepared of [false, true]) {
      const fixture = await makeFixture(prepared ? "wildcard-controller" : "wildcard-legacy");
      if (prepared) {
        const created = cotal(fixture, ["space", "create", "wildcard-controller"]);
        check("wildcard controller root prepares", created.status === 0, `${created.stdout}${created.stderr}`);
      }
      try {
        const options = prepared ? ["--foreground", "--open", "--no-manager", "--store-dir", "broker store"] : [];
        const bin = join(fixture.home, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "cotal"), `#!/bin/sh\nexec ${[process.execPath, "--import", TSX_LOADER, CLI].map(shellWord).join(" ")} "$@"\n`, { mode: 0o700 });
        fixture.env.PATH = `${bin}${delimiter}${fixture.env.PATH ?? ""}`;
        const refused = cotal(fixture, ["up", ...options, "--host", "0.0.0.0", ...(prepared ? [`--server=nats://127.0.0.1:${held}`] : ["--server", `nats://127.0.0.1:${held}`])]);
        const output = `${refused.stdout}${refused.stderr}`;
        const retry = /start this stack at another address with `(cotal up [^`]+)`/.exec(output)?.[1];
        const retryPort = Number(/--server nats:\/\/127\.0\.0\.1:(\d+)$/.exec(retry ?? "")?.[1]);
        const legacyRetry = /start it at another address with `cotal up --host 0\.0\.0\.0 --server nats:\/\/127\.0\.0\.1:(\d+)`/.exec(output)?.[1];
        check("a non-dial-IP listener refuses a wildcard bind with CONFLICT and keeps the original options in the retry",
          refused.status === 2 && output.includes("CONFLICT") && output.includes(`0.0.0.0:${held}`) && (prepared
            ? !!retry?.includes("--foreground --open --no-manager --store-dir 'broker store' --host 0.0.0.0") && retryPort > 0 && retryPort !== held
            : Number(legacyRetry) > 0 && Number(legacyRetry) !== held && output.includes(`run \`cotal up --host 0.0.0.0 --server nats://127.0.0.1:${held}\` again`)), output);
        check("wildcard preflight writes no broker config or pidfile", !existsSync(join(fixture.root, ".cotal/auth/server.conf")) && !existsSync(join(fixture.root, ".cotal/nats.pid")));
        if (prepared) {
          fixture.server = `nats://127.0.0.1:${retryPort}`;
          const child = spawn("sh", ["-c", `exec ${retry}`], { cwd: fixture.root, env: fixture.env, stdio: ["ignore", "pipe", "pipe"] });
          const closed = once(child, "close");
          let receipt = "";
          for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { receipt += String(chunk); });
          try {
            const listening = `0.0.0.0:${retryPort}`;
            for (let i = 0; i < 300 && child.exitCode === null && !receipt.includes(listening); i++) await sleep(100);
            check("the printed retry starts in the foreground while the old port is still held", child.exitCode === null && receipt.includes("Controller stack started") && receipt.includes(listening), receipt);
            const live = cotal(fixture, ["status", "--components", "--space", "wildcard-controller"]);
            check("the retried stack is open and owns only a broker", live.status === 0 && /Access:\s+open\b/.test(live.stdout) && /stack-broker[^\n]+running/.test(live.stdout) && !/stack-(?:manager|delivery)/.test(live.stdout), `${live.stdout}${live.stderr}`);
          } finally {
            child.kill("SIGTERM");
            await closed;
          }
        } else {
          const started = cotal(fixture, ["up", "--host", "0.0.0.0", "--server", fixture.server, "--no-manager"]);
          check("the unstarted stack immediately accepts a free port", started.status === 0, `${started.stdout}${started.stderr}`);
        }
        await stop(fixture);
        // A stopped controller keeps its wildcard bind. Its address-conflict remedy checks that
        // bind too, rather than recommending an up that cannot bind the recorded port.
        if (prepared) {
          const recorded = createServer();
          recorded.listen(Number(new URL(fixture.server).port), "127.0.0.2");
          await once(recorded, "listening");
          try {
            const changed = cotal(fixture, ["up", "--server", `nats://127.0.0.1:${await pickFreePort()}`]);
            check("recorded wildcard bind conflicts name the actual held address", changed.status === 2 && changed.stderr.includes(`0.0.0.0:${new URL(fixture.server).port}`) && changed.stderr.includes("stop the process listening"), changed.stderr);
          } finally { await new Promise<void>((resolve) => recorded.close(() => resolve())); }
        }
      } finally {
        await stop(fixture);
      }
    }
  } finally { await new Promise<void>((resolve) => listener.close(() => resolve())); }
}

try {
  if (process.platform === "linux") {
    await suspendedLegacyBroker();
    await wildcardBindRefusals();
  }
  await hostShapeRefusals();
  await foregroundCrashKeepsRecord();
  await orderedRefresh("alpha-root", "omega-tenant", ["alpha-root", "omega-tenant"]);
  await orderedRefresh("omega-root", "alpha-tenant", ["alpha-tenant", "omega-root"]);
  await foreignRootRefusal();
  await namedSpaceElsewhere();
  await storeRecordRepair();
  await detachedLinesWrap();
  await preFieldWarning();
  if (passed !== EXPECTED_CHECKS)
    throw new Error(`FAIL: expected ${EXPECTED_CHECKS} checks, ran ${passed}`);
  console.log(`\nUP REFRESH IDENTITY LIVE SMOKE OK ✅ (${passed} checks passed)`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
