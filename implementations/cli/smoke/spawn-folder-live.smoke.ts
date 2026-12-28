/**
 * LIVE e2e for the folder question of a managed launch on a STATIC mesh: a real nats-server, a real
 * detached manager started by the real `cotal up`, and the real CLI through a real pty.
 *
 *  A. the operator instrument reads `resolve-cwd` on the manager it pins. An existing absolute
 *     folder comes back canonical with the manager's host name; a missing one, a file and a
 *     relative one are the manager's own `failed-precondition` reason. This is the grant the
 *     question's typed-folder arm rides, and the broker enforces it, so an unminted row shows here
 *     as a permission refusal rather than as a manager that did not answer.
 *  B. `managerSelection` off a user-auth mesh, whose presence carries no instance id, reads the
 *     host that manager reports: the name `cotal ps` prints as its reported host, which here is
 *     this machine's.
 *  C. a pty `spawn -d --on <live instance>` asks NO folder question, because that manager reports
 *     this host, and the launch reaches it.
 *  D. a pty `spawn -d --on <unknown instance>` is refused `TARGET_NOT_FOUND` with no question
 *     asked, and a pty spawn against a stopped mesh is refused `TARGET_UNAVAILABLE` the same way.
 *  E. the question's loop over the REAL check: a typed folder is the one the manager resolved, and
 *     one it cannot use is shown with its reason and asked again with the text left to edit.
 *  F. `spawn -d --runtime` to this root's own manager, pinned or the only one running, refuses an
 *     unknown or uninstalled runtime `DEPENDENCY_UNAVAILABLE` before the launch is sent, a runtime
 *     this host can run is still sent, and a launch that may reach another manager is left to it.
 *
 * COTAL_HOME and the project root are sandboxed, the broker runs on an isolated port, and teardown
 * is `cotal down` only, so a co-running stack is untouched. Needs `nats-server` on PATH, and a
 * built tree, because the pty cells run the binary as a subprocess.
 * Run: pnpm build, then pnpm smoke:spawn-folder:live
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { clean, cotalPty, repoRoot, wait } from "./_console-pty.js";
import type { FolderCheck } from "../src/lib/manager-choice.js";
import { checkSpawnPreflight } from "./_spawn-preflight-live.js";

process.env.DO_NOT_TRACK = "1";

const PORT = await freePort();
const SERVER = `nats://127.0.0.1:${PORT}`;
const CLI = join(repoRoot, "bin", "cotal.ts");
const TSX = join(repoRoot, "node_modules", ".bin", "tsx");

const home = mkdtempSync(join(tmpdir(), "cotal-folder-home-"));
const configDir = join(home, "xdg");
const root = mkdtempSync(join(tmpdir(), "cotal-folder-root-"));
const anchor = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
const SPACE = basename(root);
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
writeFileSync(join(root, ".cotal", "agents", "default.md"), "---\nname: default\nrole: default\n---\nYou help.\n");
const inner = join(root, "work");
mkdirSync(inner, { recursive: true });
const file = join(root, "work", "not-a-directory");
writeFileSync(file, "");

const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("COTAL_")) env[key] = value;
Object.assign(env, { COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", TERM: "xterm-256color" });

// Cells A, B and E call the CLI's own library in THIS process, which reads the machine home and the
// project folder per call, so both are moved into the sandbox before those modules are imported.
// The subprocess and pty cells carry the same pair in `env`.
const invokedFrom = process.cwd();
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = configDir;
process.chdir(root);
const { askManager } = await import("@cotal-ai/workspace/control");
const { resolveControlTarget, findMesh, findPreparedSpace } = await import("@cotal-ai/workspace");
const { cliControl } = await import("../src/lib/control.js");
const { askManagerFolder, managerSelection } = await import("../src/lib/manager-choice.js");
const { launchServedHere } = await import("../src/commands/spawn.js");
const { prepareManagedResume, resumePlacement } = await import("../src/commands/spawn-managed-launch.js");
const { serviceDefinitionStore } = await import("../src/lib/service-definitions.js");

const { check, finish } = createSuite();
const cli = (...args: string[]) => {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(anchor, args, options);
  return spawnSync(TSX, [CLI, ...args], options);
};
const flags = { space: SPACE, server: SERVER };

/** One `cotal <args>` under a real pty at 80 columns. `keys` is typed once the folder question
 *  shows, or after the command settles when it never asks. */
async function pty(args: string[], keys?: string): Promise<{ out: string; code: number | undefined }> {
  const session = cotalPty(args, { cwd: root, env, cols: 80, rows: 40 });
  let out = "";
  let exit: { exitCode: number } | undefined;
  session.onData((data) => { out += data; });
  session.onExit((e) => { exit = e; });
  const asked = () => /should the agent work in/.test(clean(out));
  for (let i = 0; i < 1200 && exit === undefined && !asked(); i++) await wait(50);
  if (keys !== undefined && exit === undefined) { await wait(400); session.write(keys); }
  for (let i = 0; i < 1200 && exit === undefined; i++) await wait(50);
  if (exit === undefined) session.kill();
  return { out: clean(out), code: exit?.exitCode };
}

async function checkResumePlacement(on: string) {
  const { registry } = await import("@cotal-ai/core");
  const { managerMachineId } = await import("@cotal-ai/workspace");
  const resumeProbe = {
    kind: "connector" as const, name: "resume-probe", requires: [],
    resumeTranscript: { find: () => ({ path: join(root, "must-not-be-read.jsonl") }) },
    buildLaunch: () => { throw new Error("the resume probe must not start an application"); },
  };
  registry.register(resumeProbe);
  try {
    const target = await resolveControlTarget(flags, "control-caller-privileged", undefined, { onRefusal: "throw" });
    const answer = await prepareManagedResume(flags, target, undefined, [on], "session", resumeProbe.name).catch(error => ({ error: String(error) }));
    const sent = "on" in answer && answer.on === on && answer.claim === undefined
      ? await askManager(cliControl, target.space, target.server, "managerStatus", undefined, answer.target.auth, "owner", 5_000, { instanceId: answer.on }) : undefined;
    check("a local managed resume pins the verified instance and carries no transcript",
      sent?.ok === true && sent.managerInstanceId === on && (sent.data as { machine?: string }).machine === managerMachineId(),
      { error: "error" in answer ? answer.error : sent?.error });
    const remote = "krudqi08ilzx2viqeh8sv34ygs1surr";
    const ambiguous = await prepareManagedResume(flags, target, undefined, [on, remote], "session", resumeProbe.name).catch(error => String(error));
    check("an ambiguous resume refuses and names both Managers", typeof ambiguous === "string" && ambiguous.includes(on) && ambiguous.includes(remote), ambiguous);
    for (const [label, bound, candidates, locality, expected] of [
      ["one other Manager gives the explicit pin", undefined, [remote], false, { candidate: remote }],
      ["unknown locality does not select an instance", undefined, [on], undefined, {}],
      ["two local Managers do not make an unbound launch safe", undefined, [on, remote], true, {}],
      ["a bound local launch stays with its own instance when two Managers run here", on, [on, remote], true, { local: on }],
    ] as const) {
      const selected = await resumePlacement(bound, candidates, async () => locality);
      check(label, JSON.stringify(selected) === JSON.stringify(expected), selected);
    }
  } finally { registry.unregister(resumeProbe.kind, resumeProbe.name); }
}

async function run() {
  const up = cli("up", "-d", "--server", SERVER);
  check("the static stack starts", up.status === 0, up.stdout + up.stderr);
  const ps = cli("ps");
  const instanceId = /instance:\s*(\S+)/.exec(ps.stdout + ps.stderr)?.[1];
  check("ps names the manager instance and the host it reports", instanceId !== undefined
    && new RegExp(`reported host:\\s*${hostname()}$`, "m").test(ps.stdout + ps.stderr), ps.stdout + ps.stderr);
  const on = instanceId!;
  if (process.argv.includes("--resume-placement")) {
    await checkResumePlacement(on);
    return;
  }
  const listed = cli("invoke", "manager", "list-dir", "--on", on, "--args", JSON.stringify({ path: inner }));
  check("generic CLI invokes directory listing on the pinned static Manager",
    listed.status === 0 && listed.stdout.includes(inner) && listed.stdout.includes('"directories"'), listed.stdout + listed.stderr);

  // ── A. the grant the typed-folder arm rides, over the real broker ──
  const resolveCwd = async (cwd: string) => {
    const t = await resolveControlTarget(flags, "control-caller-privileged", on, { onRefusal: "throw" });
    const reply = await askManager(cliControl, t.space, t.server, "resolveCwd", { cwd }, t.auth, "owner", 10_000, { instanceId: on });
    return reply;
  };
  const resolved = await resolveCwd(inner);
  check("the pinned operator instrument may call resolve-cwd: the folder comes back canonical with the manager's host",
    resolved.ok === true && (resolved.data as { cwd?: string; host?: string }).cwd === inner
    && (resolved.data as { host?: string }).host === hostname(), resolved);
  for (const [name, path] of [["a missing folder", join(root, "no-such-folder")], ["a file", file], ["a relative path", "relative/path"]] as const) {
    const refused = await resolveCwd(path);
    check(`${name} is the manager's own failed-precondition reason, not a broker refusal`,
      refused.ok === false && refused.code === "failed-precondition" && (refused.error ?? "").includes("cwd does not resolve on this host"), refused);
  }

  // ── B. the host a manager reports is the host the question compares against ──
  const selection = await managerSelection({ on, ...flags }, on,
    await resolveControlTarget(flags, "control-caller-privileged", on, { onRefusal: "throw" }));
  check("managerSelection reads the reported host off a user-auth mesh, so a manager on this host is known to be on it",
    selection.manager.host === hostname() && selection.selector === on, selection);

  // ── C. a manager that reports this host is not asked about ──
  const live = await pty(["spawn", "default", "-d", "--on", on]);
  check("a launch pinned to a manager on this host asks no folder question and reaches that manager",
    !/should the agent work in/.test(live.out) && !/Folder chosen/.test(live.out)
    && live.out.includes("Managed launch") && live.out.includes(on), live);

  // ── D. the mesh and the pin are read before anything is asked ──
  const unknown = await pty(["spawn", "default", "-d", "--on", "krudqi08ilzx2viqeh8sv34ygs1surr"]);
  check("an --on that names no running manager is refused TARGET_NOT_FOUND with no question asked",
    unknown.code === 2 && unknown.out.includes("TARGET_NOT_FOUND") && !/should the agent work in/.test(unknown.out) && unknown.out.includes("or without --on"), unknown);
  for (const cwd of [[], ["--cwd", inner]]) {
    const attached = await pty(["spawn", "--file", join(root, ".cotal", "agents", "default.md"), "--on", "krudqi08ilzx2viqeh8sv34ygs1surr", ...cwd]);
    check("an attached spawn with a missing pin suggests the running Manager without changing placement",
      attached.code === 2 && attached.out.includes("TARGET_NOT_FOUND") && attached.out.includes(`with --on ${on}`) && !attached.out.includes("without --on"), attached);
  }

  // ── F. a runtime this root's own manager cannot run is refused before the launch is sent ──
  // "Managed launch" is printed just before the request goes out, and a sent request has a requestId.
  // This sandbox installs no runtime extension and no connector, so a sent launch is refused for its
  // connector and starts nothing.
  const launch = (...args: string[]) => {
    const r = cli("spawn", "default", "-d", "--json", ...args);
    let envelope: { target?: Record<string, unknown> | null; error?: { code?: string; remedy?: string } } | undefined;
    try { envelope = JSON.parse(r.stdout) as typeof envelope; } catch { envelope = undefined; }
    return { status: r.status, stderr: r.stderr.slice(0, 600), envelope, sent: r.stderr.includes("Managed launch") };
  };
  const pinnedUnknown = launch("--on", on, "--runtime", "nosuch");
  check("a launch pinned to this root's manager with an unknown runtime is refused DEPENDENCY_UNAVAILABLE before it is sent",
    pinnedUnknown.status === 2 && pinnedUnknown.envelope?.error?.code === "DEPENDENCY_UNAVAILABLE"
    && pinnedUnknown.envelope.error.remedy?.startsWith('unknown runtime "nosuch" (known: pty, orca, tmux, cmux, herdr)') === true
    && !pinnedUnknown.sent && pinnedUnknown.envelope.target?.requestId === undefined, pinnedUnknown);
  const unpinnedMissing = launch("--runtime", "tmux");
  check("an unpinned launch whose only manager is this root's names the package of an uninstalled runtime, before it is sent",
    unpinnedMissing.status === 2 && unpinnedMissing.envelope?.error?.code === "DEPENDENCY_UNAVAILABLE"
    && unpinnedMissing.envelope.error.remedy === 'no installed extension provides runtime "tmux" - install it with `cotal ext add @cotal-ai/tmux`'
    && !unpinnedMissing.sent && unpinnedMissing.envelope.target?.managerInstanceId === on, unpinnedMissing);
  const builtIn = launch("--on", on, "--runtime", "pty");
  check("a runtime this host can run is still sent to the manager",
    builtIn.sent && typeof builtIn.envelope?.target?.requestId === "string", builtIn);
  const here = { space: SPACE, root };
  check("the local check applies to this root's own manager, pinned or the only one running",
    launchServedHere(here, on, undefined) && launchServedHere(here, undefined, [on]));
  check("a launch that may reach another manager, or that has no root, is left to the manager that serves it",
    !launchServedHere(here, "krudqi08ilzx2viqeh8sv34ygs1surr", undefined) && !launchServedHere(here, undefined, [on, "krudqi08ilzx2viqeh8sv34ygs1surr"])
    && !launchServedHere(here, undefined, undefined) && !launchServedHere({ space: SPACE }, on, undefined));

  await checkResumePlacement(on);

  // ── G. spawn/space/service argument and pre-send validation (#7617, #7613, #7607, #7566, #7562) ──
  {
    // #7617: cotal spawn -d --json emits JSON refusal envelopes on pre-send validation refusals
    const badDotRaw = cli("spawn", "default", "-d", "--json", "--name=bad.dot");
    const badDotEnv = JSON.parse(badDotRaw.stdout || "null") as { outcome?: string; error?: { code?: string; message?: string } } | null;
    check("#7617: spawn -d --json --name=bad.dot writes a USAGE_INVALID JSON envelope on stdout and nothing on stderr",
      badDotRaw.status === 1 && badDotRaw.stderr === "" && badDotEnv?.outcome === "refused"
      && badDotEnv.error?.code === "USAGE_INVALID" && (badDotEnv.error.message ?? "").includes('unsafe name "bad.dot"'),
      { status: badDotRaw.status, stdout: badDotRaw.stdout, stderr: badDotRaw.stderr });

    const badDotPreview = cli("spawn", "default", "-d", "--dry-run", "--json", "--name=bad.dot");
    check("a managed preview gives the same local name refusal as the launch",
      badDotPreview.status === 1 && badDotPreview.stderr === "" && badDotPreview.stdout === badDotRaw.stdout,
      { status: badDotPreview.status, stdout: badDotPreview.stdout, stderr: badDotPreview.stderr });

    const plainName = cli("spawn", "default", "-d", "--plain", "--name=bad.dot");
    check("#7617: plain pre-send refusals include the typed code without color or an ad hoc error mark",
      plainName.status === 1 && plainName.stdout === "" && plainName.stderr.includes("USAGE_INVALID")
      && !plainName.stderr.includes("\x1b") && !plainName.stderr.includes("✗"),
      { status: plainName.status, stdout: plainName.stdout, stderr: plainName.stderr });

    // #7613: overlength (>128) and leading-hyphen names are refused before manager launch.
    for (const len of [129, 260]) {
      const over = cli("spawn", "default", "-d", "--json", `--name=${"a".repeat(len)}`);
      const overEnv = JSON.parse(over.stdout || "null") as { outcome?: string; error?: { code?: string; message?: string } } | null;
      check(`#7613: ${len}-char agent name is refused locally with USAGE_INVALID before manager launch`,
        over.status === 1 && !over.stderr.includes("Managed launch") && overEnv?.outcome === "refused"
        && overEnv.error?.code === "USAGE_INVALID" && (overEnv.error.message ?? "").includes("exceeds the 128-character limit"),
        { status: over.status, stdout: over.stdout, stderr: over.stderr });
    }
    const dashName = cli("spawn", "default", "-d", "--json", "--name=-dash1");
    const dashEnv = JSON.parse(dashName.stdout || "null") as { outcome?: string; error?: { code?: string; message?: string } } | null;
    check("#7613: leading-hyphen agent name is refused locally with USAGE_INVALID before manager launch",
      dashName.status === 1 && !dashName.stderr.includes("Managed launch") && dashEnv?.outcome === "refused"
      && dashEnv.error?.code === "USAGE_INVALID" && (dashEnv.error.message ?? "").includes('cannot start with "-"'),
      { status: dashName.status, stdout: dashName.stdout, stderr: dashName.stderr });

    // #7607: foreground spawn --cwd checks missing/file paths before Direct application or provisioning
    const fgMissing = cli("spawn", "default", "--foreground", "--cwd", join(root, "missing-dir-7607"));
    check("#7607: foreground spawn --cwd on missing directory exits 2 with TARGET_UNAVAILABLE before Direct application or cred provisioning",
      fgMissing.status === 2 && !fgMissing.stderr.includes("Direct application") && !fgMissing.stderr.includes("wrote creds")
      && fgMissing.stderr.includes("TARGET_UNAVAILABLE") && fgMissing.stderr.includes("does not exist"),
      { status: fgMissing.status, stderr: fgMissing.stderr });

    const fgFile = cli("spawn", "default", "--foreground", "--cwd", file);
    check("#7607: foreground spawn --cwd on regular file exits 2 with TARGET_UNAVAILABLE before Direct application or cred provisioning",
      fgFile.status === 2 && !fgFile.stderr.includes("Direct application") && !fgFile.stderr.includes("wrote creds")
      && fgFile.stderr.includes("TARGET_UNAVAILABLE") && fgFile.stderr.includes("is not a directory"),
      { status: fgFile.status, stderr: fgFile.stderr });

    // #7566: invalid channel syntax on --subscribe, --allow-subscribe, --allow-publish refused in argument validation
    for (const [flag, badChan] of [["--subscribe", "bad chan"], ["--allow-subscribe", "#general"], ["--allow-publish", "foo/bar"]] as const) {
      const dry = cli("spawn", flag, badChan, "--dry-run");
      check(`#7566: spawn ${flag} ${JSON.stringify(badChan)} --dry-run refuses with exit 1 instead of printing preview`,
        dry.status === 1 && !dry.stdout.includes("launch preview") && dry.stderr.includes(`${flag}: invalid channel`),
        { status: dry.status, stdout: dry.stdout, stderr: dry.stderr.slice(0, 300) });
      const detached = cli("spawn", "default", "-d", "--json", flag, badChan);
      const envelope = JSON.parse(detached.stdout || "null");
      check(`#7566: detached spawn refuses ${flag} before dispatch`,
        detached.status === 1 && detached.stderr === "" && envelope?.outcome === "refused" && envelope.target === null
        && envelope.error?.code === "USAGE_INVALID", { status: detached.status, stdout: detached.stdout, stderr: detached.stderr });
    }
    const mismatchedAcl = cli("spawn", "--subscribe", "secret", "--allow-subscribe", "general", "--dry-run");
    check("#7566: spawn --subscribe outside --allow-subscribe refuses with exit 1 in argument validation",
      mismatchedAcl.status === 1 && mismatchedAcl.stderr.includes('subscribe "secret" is not within allowSubscribe'),
      { status: mismatchedAcl.status, stderr: mismatchedAcl.stderr.slice(0, 300) });

    for (const overrides of [
      ["--subscribe", "review.*,general", "--allow-subscribe", "review.>,general", "--allow-publish", "general"],
      ["--subscribe", "", "--allow-subscribe", "", "--allow-publish", ""],
    ]) {
      const valid = cli("spawn", "--dry-run", "--json", ...overrides);
      check("#7566: valid wildcard ACLs and explicit empty channel overrides remain previewable",
        valid.status === 0 && valid.stderr === "" && JSON.parse(valid.stdout).result.allocated === false,
        { status: valid.status, stdout: valid.stdout, stderr: valid.stderr });
    }

    // #7562: empty or whitespace --root / --cwd refused with USAGE_INVALID exit 1
    for (const blank of ["", "   "]) {
      const createRes = cli("space", "create", "empty7562", "--root", blank);
      check(`#7562: space create --root ${JSON.stringify(blank)} refuses with exit 1 without preparing space`,
        createRes.status === 1 && createRes.stderr.includes("--root cannot be empty") && findPreparedSpace("empty7562") === undefined,
        { status: createRes.status, stderr: createRes.stderr.slice(0, 200) });

      for (const command of ["space", "meshes"]) {
        const addRes = cli(command, "add", "emptyadd7562", "--server", SERVER, "--root", blank, "--force");
        check(`#7562: ${command} add --root ${JSON.stringify(blank)} refuses with exit 1 without registering a space`,
          addRes.status === 1 && addRes.stderr.includes("--root cannot be empty") && findMesh("emptyadd7562") === undefined,
          { status: addRes.status, stderr: addRes.stderr.slice(0, 200) });
      }

      const svcRes = cli("service", "add", "emptysvc7562", "--exec", "echo hi", "--cwd", blank, "--space", SPACE);
      check(`#7562: service add --cwd ${JSON.stringify(blank)} refuses with exit 1 without saving definition`,
        svcRes.status === 1 && svcRes.stderr.includes("--cwd cannot be empty") && serviceDefinitionStore(SPACE).read("emptysvc7562") === undefined,
        { status: svcRes.status, stderr: svcRes.stderr.slice(0, 200) });

      const spawnRes = cli("spawn", "--cwd", blank, "--space", SPACE, "--dry-run");
      check(`#7562: spawn --cwd ${JSON.stringify(blank)} --dry-run refuses with exit 1`,
        spawnRes.status === 1 && spawnRes.stderr.includes("--cwd cannot be empty") && !spawnRes.stdout.includes("launch preview"),
        { status: spawnRes.status, stdout: spawnRes.stdout, stderr: spawnRes.stderr.slice(0, 200) });
    }
  }

  // ── E. the question's loop over the real check ──
  const typed = async (steps: [RegExp, string][]) => {
    const input = new PassThrough();
    let text = "", mark = 0;
    const output = new Writable({ write(chunk, _encoding, done) { text += chunk.toString(); done(); } });
    const asked: string[] = [];
    const answer = askManagerFolder(selection, ["spawn", "default", "-d"], async (path): Promise<FolderCheck> => {
      asked.push(path);
      const reply = await resolveCwd(path);
      const cwd = reply.ok ? (reply.data as { cwd?: unknown }).cwd : undefined;
      if (typeof cwd === "string") return { cwd };
      return { refusal: (reply.error ?? "the manager did not say why").replace(/\s+/g, " ") };
    }, { input, output });
    for (const [pattern, keys] of steps) {
      for (let i = 0; i < 400 && !pattern.test(clean(text.slice(mark))); i++) await wait(10);
      mark = text.length;
      input.write(keys);
    }
    const value = await Promise.race([answer, wait(20_000).then(() => "unsettled" as const)]);
    input.end();
    return { value, asked, out: clean(text) };
  };
  const question = new RegExp(`Which folder on ${hostname()} should the agent work in\\?`);
  const good = await typed([[question, `${inner}\r`]]);
  check("a typed folder is the one the manager resolved, and the question names the host it reported",
    good.value === inner && good.asked.join() === inner, good);
  check("its receipt names the folder and that host, and gives the command again with -C and --on",
    new RegExp(`Folder:\\s+${inner}`).test(good.out) && new RegExp(`Host:\\s+${hostname()}`).test(good.out)
    && good.out.includes(`-C ${inner} --on ${on}`), good.out);
  const bad = await typed([
    [question, "/nonexistent-zz\r"],
    [/cannot use it[\s\S]*Which folder/, "\x7f".repeat("/nonexistent-zz".length) + `${inner}\r`],
  ]);
  check("a folder the manager cannot use is shown with its own reason and asked again",
    bad.out.includes(`the manager on ${hostname()} cannot use it: cwd does not resolve on this host: "/nonexistent-zz"`)
    && bad.value === inner && bad.asked.join() === `/nonexistent-zz,${inner}`, bad);

  const down = cli("down", "--yes");
  check("the stack stops", down.status === 0, down.stdout + down.stderr);
  for (const pin of [[], ["--on", on]]) {
    const stop = cli("stop", "absent", "--json", ...pin);
    const receipt = JSON.parse(stop.stdout || "null") as { command?: string; outcome?: string; error?: { code?: string; remedy?: string } } | null;
    check(`stop --json ${pin.length ? "with" : "without"} a manager pin returns one refusal after down`,
      stop.status === 2 && stop.stderr === "" && receipt?.command === "stop" && receipt.outcome === "refused"
      && receipt.error?.code === "TARGET_UNAVAILABLE" && receipt.error.remedy === "run `cotal up` there to restart",
      { status: stop.status, stdout: stop.stdout, stderr: stop.stderr });
    const plain = cli("stop", "absent", "--plain", ...pin);
    check(`plain stop ${pin.length ? "with" : "without"} a manager pin refuses TARGET_UNAVAILABLE with exit 2 after down`,
      plain.status === 2 && plain.stdout === "" && /Code:\s+TARGET_UNAVAILABLE/.test(plain.stderr)
      && plain.stderr.includes("run `cotal up` there to restart"),
      { status: plain.status, stdout: plain.stdout, stderr: plain.stderr });
  }
  const stopped = await pty(["spawn", "default", "-d", "--on", on]);
  check("a launch on a stopped mesh is refused TARGET_UNAVAILABLE with no question asked",
    stopped.code === 2 && stopped.out.includes("TARGET_UNAVAILABLE") && !/should the agent work in/.test(stopped.out), stopped);

  await checkSpawnPreflight(check);
  console.log("\nSPAWN FOLDER LIVE SMOKE done");
}

try {
  await run();
  finish();
} finally {
  cli("down", "--yes");
  process.chdir(invokedFrom);
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
