import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EP_LAUNCH_DEPENDENCY, EpEnvelopeError, type LaunchOpts } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { codexConnector } from "../src/extension.js";
import { linuxSandboxObstacle, wayOut } from "../src/linux-sandbox.js";
import { SANDBOX_PAGE, sandboxPermission } from "../src/sandbox-permission.js";

if (process.platform !== "linux") skipSuite("Codex Linux sandbox preflight runs only on Linux");

const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-sandbox-smoke-")));
const bin = join(root, "codex");
const called = join(root, "called"), homes = join(root, "homes");
const opts = { space: "s", name: "seat", workspaceRoot: root, cwd: root, resolvedBinaries: { codex: bin }, events: false };
const before = process.env.COTAL_CODEX_BIN;
delete process.env.COTAL_CODEX_BIN;

try {
  const check = async (extra: Partial<LaunchOpts> = {}) => codexConnector.preflightLaunch!({ ...opts, ...extra }, root);
  const command = (body: string) => writeFileSync(bin,
    `#!/bin/sh\n[ "$PWD" = '${root}' ] && [ -d "$CODEX_HOME" ] && [ "$1" = sandbox ] || exit 99\nwhile [ "$1" != -- ] && [ "$#" -gt 0 ]; do shift; done\n[ "$2" = /usr/bin/true ] || exit 99\nprintf ran > '${called}'\nprintf '%s' "$CODEX_HOME" > '${homes}'\n${body}\n`,
    { mode: 0o700 });
  command("exit 0");
  await check();
  assert.equal(readFileSync(called, "utf8"), "ran", "the launch must run the selected Codex sandbox");
  const nothingLeft = () => { assert.equal(existsSync(readFileSync(homes, "utf8")), false, "the home of the question is gone"); assert.equal(existsSync(join(root, ".cotal")), false, "nothing is written for the agent"); };
  nothingLeft();

  for (const body of ["echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1", "echo 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' >&2; exit 1",
    "for part in 'bwrap: setting up uid map' ': ' 'Permission denied'; do printf '%s' \"$part\" >&2; /bin/sleep 0.2; done; exit 1"]) {
    command(body);
    await assert.rejects(check, (error: unknown) => error instanceof EpEnvelopeError && error.code === "unavailable"
      && error.outcome === "not-executed" && error.details?.some(detail => detail.kind === EP_LAUNCH_DEPENDENCY) === true
      && error.message === `Codex can't run commands in its Linux sandbox because this computer doesn't allow the user namespaces it needs. ${wayOut()}` && !error.message.includes(root), body);
    nothingLeft();
  }
  // Someone's yes to Full access changes nothing about the sandbox Codex runs in.
  await assert.rejects(() => check({ fullAccess: true }), /user namespaces/);

  rmSync(called);
  command("echo 'unrelated error' >&2; exit 17");
  await check();
  assert.equal(readFileSync(called, "utf8"), "ran", "an answer that isn't about user namespaces lets the launch go on");
  command("echo 'bwrap: setting up uid map: Permission denied' >&2; exit 0");
  await check();

  rmSync(called);
  await check({ launchOptions: { sandbox_mode: "danger-full-access" } });
  await check({ askPermissions: true });
  assert.throws(() => readFileSync(called), { code: "ENOENT" });

  command("exec /bin/sleep 60");
  const from = performance.now();
  await check();
  assert.ok(performance.now() - from >= 9_500 && performance.now() - from < 15_000, "a silent sandbox times out and lets launch continue");

  // What the desktop app shows before a start. The question runs in the empty home made for it, and not in a folder of the person.
  const obstacle = (limited = true) => linuxSandboxObstacle({ resolvedBinaries: { codex: bin }, resolvedPath: process.env.PATH }, limited);
  const question = (body: string) => writeFileSync(bin, `#!/bin/sh\n[ "$PWD" = "$CODEX_HOME" ] && [ "$1" = sandbox ] || exit 99\nprintf ran > '${called}'\nprintf '%s' "$CODEX_HOME" > '${homes}'\n${body}\n`, { mode: 0o700 });
  const refuses = "echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1";
  question(refuses); rmSync(called);
  assert.equal(await obstacle(false), undefined);
  assert.equal(existsSync(called), false, "where the system limits nothing, nothing is asked");
  assert.deepEqual(await obstacle(), { reason: `Codex agents can't start on this computer yet. Codex runs their commands in a sandbox, and this system doesn't let it make one. Cotal can't tell which file runs as Codex here, so it shows no command for that. ${SANDBOX_PAGE} says what to do.` });
  nothingLeft();
  question("exit 0");
  assert.equal(await obstacle(), undefined, "a sandbox that works is no obstacle");
  question("exec /bin/sleep 60");
  const asked = performance.now();
  assert.equal(await obstacle(), undefined, "no answer is no obstacle");
  assert.ok(performance.now() - asked >= 2_500 && performance.now() - asked < 8_000, "and the list waits 3 seconds for it at most");
  rmSync(bin);
  await check();

  // The command for an administrator names this account's own Codex and nothing else.
  const put = (path: string) => { mkdirSync(dirname(path), { recursive: true }); copyFileSync("/usr/bin/true", path); chmodSync(path, 0o755); return path; };
  const profiles = join(root, "apparmor.d"), profile = join(profiles, "cotal-codex-1234"), shown = (program: string) => sandboxPermission(program, 1234, profiles);
  const unknown = `Cotal can't read AppArmor's settings in ${profiles}, or it doesn't know this version of AppArmor, so it shows no command for it.`;
  const standalone = put(join(root, "home/.codex/packages/standalone/releases/0.180.0-x86_64-unknown-linux-musl/bin/codex")), link = join(root, "home/.local/bin/codex");
  mkdirSync(dirname(link), { recursive: true }); symlinkSync(standalone, link);
  assert.equal(shown(link), unknown);
  mkdirSync(join(profiles, "abi"), { recursive: true }); writeFileSync(join(profiles, "abi/4.0"), "");
  const text = (path: string) => `abi <abi/4.0>,\nprofile cotal-codex-1234 "${path}" flags=(unconfined) {\n  userns,\n}\n`;
  const npm = join(root, "npm/node_modules/@openai/codex"), script = join(npm, "bin/codex.js"), arch = process.arch === "arm64" ? "arm64" : "x64";
  mkdirSync(dirname(script), { recursive: true }); writeFileSync(script, "");
  const inside = join(npm, `node_modules/@openai/codex-linux-${arch}`);
  const own = put(join(inside, `vendor/${arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-musl/bin/codex`)); writeFileSync(join(inside, "package.json"), "{}");
  // The very text a person copies, with stand-ins for the two programs that need an administrator.
  const stand = join(root, "stand-ins"), parsed = join(root, "parsed");
  mkdirSync(stand);
  writeFileSync(join(stand, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(join(stand, "apparmor_parser"), `#!/bin/sh\necho "$@" >> '${parsed}'\n`, { mode: 0o755 });
  const run = (command: string) => { try { execFileSync("/bin/sh", ["-c", command], { env: { PATH: `${stand}:/usr/bin:/bin` }, stdio: "pipe" }); return true; } catch { return false; } };
  for (const [program, named] of [[link, join(root, "home/.codex/packages/standalone/releases/*/bin/codex")], [script, own]] as const) {
    const command = shown(program);
    assert.ok(typeof command === "object", String(command));
    assert.ok(run(command.run) && readFileSync(profile, "utf8") === text(named), `the command writes the profile for ${named}`);
    assert.equal(shown(program), `${profile} is already there, and Cotal shows no command that would write over it.`);
    writeFileSync(profile, "somebody else's");
    assert.ok(!run(command.run) && readFileSync(profile, "utf8") === "somebody else's", "the command itself never writes over a file");
    assert.ok(run(command.undo) && !existsSync(profile), "the second command takes it back");
    assert.equal(readFileSync(parsed, "utf8"), `-r ${profile}\n-R ${profile}\n`);
    rmSync(parsed);
  }
  for (const name of ["with space", "quote'", 'double"', "star*", "@{HOME}", "$(id)", "brace{a,b}", "ünicode"]) {
    const path = put(join(root, name, "codex"));
    assert.equal(shown(path), `The path of Codex has a character that a terminal or AppArmor may read differently, so Cotal shows no command for it: ${path}.`);
  }
  if (process.getuid!() !== 0) {
    chmodSync(profiles, 0o600);
    assert.equal(shown(link), unknown, "a folder that can't be looked into gives no command either");
    chmodSync(profiles, 0o700);
  }
  assert.match(wayOut(false), /^Install your distribution's bubblewrap package, then start the agent again\./);
  // A refusal goes to whoever started the agent, so it names the place that has the command and not the command.
  assert.equal(wayOut(true), `Ubuntu blocks them for Codex. The person who runs this computer can allow them: the Cotal app shows how on the Codex row of Agent apps, and ${SANDBOX_PAGE} says it too.`);
  assert.doesNotMatch(wayOut(true), /sudo|apparmor/i, "a refusal holds no command");
  console.log("COTAL_SMOKE_SENTINEL cells=31 passed=31 failed=0");
} finally {
  if (before !== undefined) process.env.COTAL_CODEX_BIN = before;
  rmSync(root, { recursive: true, force: true });
}
