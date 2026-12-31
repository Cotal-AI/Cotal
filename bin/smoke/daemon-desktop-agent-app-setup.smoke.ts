/** The desktop bridge's Set up chats through the built CLI, with a fake installed connector whose setup provider records its calls.
 *  `agent-app-setup` runs that provider's `connector` action once, with the inputs `cotal setup` hands it and no machineHost.
 *  Listing the apps and reading their status read the provider's marked rows and never run it. An unknown supplied space is refused.
 *  The list also holds a Cotal connector as a version from before it recorded installers wrote it: the app still offers its installer.
 *  Run: tsx bin/smoke/daemon-desktop-agent-app-setup.smoke.ts */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { userServiceFixture } from "./_user-service-fixture.js";

if (process.platform === "win32") skipSuite("daemon-desktop-agent-app-setup: the fixture shell and PATH are POSIX");
const shell = basename(userInfo().shell ?? "");
if (!["zsh", "bash"].includes(shell)) skipSuite(`daemon-desktop-agent-app-setup: the login shell ${shell || "(none)"} is not zsh or bash`);

const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const root = mkdtempSync(join(realpathSync(tmpdir()), "desktop-agent-app-setup-"));
let checks = 0;
const check = (ok: unknown, what: string) => {
  // A run's receipt keeps lines that start with FAILED or end in passed, so the failing check names itself there.
  if (!ok) console.log(`FAILED: ${what.split("\n")[0]}`);
  assert.ok(ok, what); checks++;
  console.log(`daemon-desktop-agent-app-setup: ${what.split(":")[0]} passed`);
};

const home = join(root, "home"), native = join(root, "native"), calls = join(root, "setup.calls"), done = join(root, "chats.done");
const config = join(root, "config"), manifest = join(config, "cotal", "extensions"), pkg = join(manifest, "node_modules", "@fixture", "chat");
for (const dir of [home, native, join(root, "cotal"), join(root, "rt"), join(pkg, "node_modules", "@cotal-ai")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
// A macOS account already has Library. Keep LaunchAgents absent, as the agent-apps smoke does, and let the routing probe the real GUI domain.
if (process.platform === "darwin") mkdirSync(join(home, "Library"), { mode: 0o700 });
// The installer folder is visible to Agent apps but absent from the bridge's inherited PATH.
const appBin = join(home, ".local", "bin");
mkdirSync(appBin, { recursive: true, mode: 0o700 });
writeFileSync(join(appBin, "fakechat-bin"), "#!/bin/sh\necho 1.2.3\n", { mode: 0o755 }); chmodSync(join(appBin, "fakechat-bin"), 0o755);
const sys = join(root, "sys");
mkdirSync(sys, { mode: 0o700 });
for (const tool of ["sh", "bash", "zsh", "env", "uname", "dirname", "cat"]) {
  const found = ["/bin", "/usr/bin"].map(dir => join(dir, tool)).find(existsSync);
  if (found) symlinkSync(found, join(sys, tool));
}
const PATH = `${native}:${sys}`;
for (const profile of [".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(join(home, profile), `export PATH="${PATH}"\n`, { mode: 0o600 });

writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@fixture/chat", version: "0.0.0", type: "module" }));
writeFileSync(join(pkg, "index.js"), `import { appendFileSync, existsSync, unlinkSync } from "node:fs";
import { registry } from "@cotal-ai/core";
const ref = { kind: "connector-setup", name: "fakechat" };
const offRef = { kind: "connector-setup", name: "offchat" };
registry.register(
  { kind: "connector", name: "offchat", requires: ["fakechat-bin"], setup: offRef, launchObstacle() { throw Error("no answer"); }, buildLaunch: () => ({ command: "fakechat-bin", args: [] }) },
  { kind: "connector-setup", name: "offchat", requires: ["fakechat-bin"], available: () => false,
    connector: { name: "chats", title: "Set up chats", explain: "Not offered here.", run() { appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ offchat: true }) + "\\n"); return "ran"; } },
    status: () => [{ action: "connector", label: "Chats", state: "off", text: "not supported on this platform" }] });
registry.register(
  { kind: "connector", name: "fakechat", requires: ["fakechat-bin"], setup: ref, launchObstacle: async found => (process.env.CHAT_OBSTACLE_FOUND ? { reason: JSON.stringify(found) } : JSON.parse(process.env.CHAT_OBSTACLE ?? "null") ?? undefined), buildLaunch: () => ({ command: "fakechat-bin", args: [] }) },
  { kind: "connector-setup", name: "fakechat", requires: ["fakechat-bin"],
    // The window between the handler's one resolution and building the run's input: the daemon asks available() there, so removing the
    // space's record here is what a second lookup would see. Only the fixture's own variable and an existing file trigger it.
    available: path => { const file = process.env.CHAT_REMOVES_SPACE; if (file && existsSync(file)) unlinkSync(file); return path?.split(":").includes(${JSON.stringify(appBin)}) === true; },
    connector: { name: "chats", title: "Set up chats", explain: "Adds the fake chat tools.", run(input) {
      if (!input.resolvedPath?.split(":").includes(${JSON.stringify(appBin)}) || process.env.PATH.split(":").includes(${JSON.stringify(appBin)})) throw Error("setup needs the account path without changing the service path");
      appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ keys: Object.keys(input).sort(), cotal: Array.isArray(input.cotal) && input.cotal.length >= 2, wrote: typeof input.wrote, chatNode: typeof input.chatNode, machineHost: input.machineHost ?? null, signedIn: input.signedIn ?? null }) + "\\n");
      appendFileSync(${JSON.stringify(done)}, "done");
      return "set up";
    } },
    status: input => !input.resolvedPath?.split(":").includes(${JSON.stringify(appBin)}) ? [] : existsSync(${JSON.stringify(done)}) ? [{ action: "connector", label: "Chats", state: "ok", text: "set up" }, { label: "Skills", state: "off", text: "not installed" }] : [{ action: "connector", label: "Chats", state: "off", text: "not set up" }, { label: "Skills", state: "off", text: "not installed" }] });
`);
symlinkSync(dirname(fileURLToPath(import.meta.resolve("@cotal-ai/core"))), join(pkg, "node_modules", "@cotal-ai", "core"));
writeFileSync(join(manifest, "extensions.json"), JSON.stringify({ extensions: [{
  pkg: "@fixture/chat", version: "0.0.0", spec: "@fixture/chat@0.0.0",
  provides: [{ kind: "connector", name: "fakechat" }, { kind: "connector-setup", name: "fakechat" }, { kind: "connector", name: "offchat" }, { kind: "connector-setup", name: "offchat" }], commands: [],
  connectors: [
    { name: "fakechat", requires: ["fakechat-bin"], eventPlane: false, setup: { kind: "connector-setup", name: "fakechat" } },
    { name: "offchat", requires: ["fakechat-bin"], eventPlane: false, setup: { kind: "connector-setup", name: "offchat" } },
  ],
}, {
  pkg: "@cotal-ai/connector-codex", version: "0.182.0", source: "seeded", provides: [{ kind: "connector", name: "codex" }], commands: [],
  connectors: [{ name: "codex", requires: ["codex"], eventPlane: false }],
}] }));

const baseEnv: NodeJS.ProcessEnv = {
  HOME: home, COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: join(root, "rt"), PATH,
  TMPDIR: tmpdir(), LANG: "C.UTF-8", USER: userInfo().username, LOGNAME: userInfo().username, DO_NOT_TRACK: "1", COTAL_ALLOW_CHECKOUT_SEED: "1",
};
// The same disposable user-service stand-in the agent-apps smoke uses is added after the refusal cell. Without it the bridge refuses
// to manage an app, as it should.
let env: NodeJS.ProcessEnv = baseEnv;
let runtimeDir: string | undefined;
const baseEnvWithService = () => (runtimeDir === undefined ? baseEnv : { ...baseEnv, XDG_RUNTIME_DIR: runtimeDir });
interface Frame { event: string; ok?: boolean; result?: Record<string, unknown>; error?: { code: string } }
function request(body: Record<string, unknown>): Promise<Frame[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "daemon", "desktop"], { env: smokeTelemetryEnv(env), cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timed out: ${JSON.stringify(body)}\n${out}\n${err}`)); }, 120_000);
    child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
    child.stderr.on("data", (chunk: Buffer) => { err += chunk; });
    child.once("close", () => { clearTimeout(timer); try { resolve(out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Frame)); } catch (error) { reject(new Error(`${String(error)}\n${out}\n${err}`)); } });
    child.stdin.end(`${JSON.stringify(body)}\n`);
  });
}
const last = (frames: Frame[]) => frames.at(-1)!;
const ran = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : []);

try {
  // No user-service fixture: on Linux no service can be asked, so the app runs the provider itself. Other platforms have no user-service
  // stand-in, and the routing's answer there depends on the host's own service manager, so this one cell is skipped there.
  if (process.platform === "linux") {
    const alone = last(await request({ op: "agent-app-setup", name: "fakechat" }));
    check(alone.ok, `with no user services the app sets up the chats itself: ${JSON.stringify(alone)}`);
    check(ran().length === 1, `the provider ran once: ${ran().length}`);
    for (const file of [calls, done]) rmSync(file);
    runtimeDir = userServiceFixture(native, config);
    env = baseEnvWithService();
  } else console.log(`daemon-desktop-agent-app-setup: skipped the no-user-services cell on ${process.platform}: the routing has no user-service stand-in here`);
  const listed = last(await request({ op: "agent-apps" }));
  const app = (listed.result?.apps as Array<{ name: string; chats?: { rows?: unknown[] } }> | undefined)?.find(item => item.name === "fakechat");
  check(listed.ok && app, `the list carries the app: ${JSON.stringify(listed)}`);
  check(JSON.stringify(app?.chats?.rows) === JSON.stringify([{ action: "connector", label: "Chats", state: "off", text: "not set up" }, { label: "Skills", state: "off", text: "not installed" }]), `the list carries the provider's status rows, marked as the provider marks them: ${JSON.stringify(app)}`);
  check(ran().length === 0, "listing the apps never runs the provider");
  const rows = listed.result?.apps as Array<{ name: string; title: string; maker?: string; state: string; install?: { source: string } }>;
  const older = rows.find(item => item.name === "codex");
  check(older?.title === "Codex" && older.maker === "OpenAI" && older.state === "missing" && older.install?.source === "chatgpt.com", `a Cotal connector recorded without its installer still offers it: ${JSON.stringify(older)}`);
  check(rows.find(item => item.name === "fakechat")?.install === undefined, "another connector recorded without an installer offers none");
  await request({ op: "agent-apps", refresh: true });
  check(ran().length === 0, "a refreshed list never runs the provider");
  // What the connector says is in the way of its agents here. Only a setting that the app knows makes it certain.
  const said = "A setting is in the way.", standsIn = (apps: unknown) => Object.fromEntries((apps as Array<{ name: string; obstacle?: unknown }>).map(({ name, obstacle }) => [name, obstacle]));
  check(standsIn(rows).fakechat === undefined && standsIn(rows).offchat === undefined, `an app whose connector knows of nothing, or can't say, lists nothing: ${JSON.stringify(standsIn(rows))}`);
  for (const [given, shown] of [[{ reason: said, setting: "windows-developer-mode" }, { reason: said, setting: "windows-developer-mode" }], [{ reason: said }, { reason: said }], [{ reason: said, setting: "another", url: "https://x.example" }, { reason: said }], [{ reason: said, command: { run: "sudo true", effect: "It allows it.", undo: "sudo false" } }, { reason: said }], [{ setting: "windows-developer-mode" }, undefined], [{ reason: " ", setting: "windows-developer-mode" }, undefined]]) {
    env = { ...baseEnvWithService(), CHAT_OBSTACLE: JSON.stringify(given) };
    const obstacle = standsIn(last(await request({ op: "agent-apps" })).result?.apps).fakechat;
    check(JSON.stringify(obstacle) === JSON.stringify(shown), `the list carries what the connector says is in the way (${Object.keys(given!).join(", ")}): ${JSON.stringify(obstacle)}`);
  }
  env = { ...baseEnvWithService(), CHAT_OBSTACLE_FOUND: "1" };
  const found = JSON.parse((standsIn(last(await request({ op: "agent-apps" })).result?.apps).fakechat as { reason: string }).reason) as { resolvedBinaries: Record<string, string>; resolvedPath: string };
  check(JSON.stringify(found.resolvedBinaries) === JSON.stringify({ "fakechat-bin": join(appBin, "fakechat-bin") }) && found.resolvedPath.split(":").includes(appBin), `the connector hears which programs were found: ${JSON.stringify(found)}`);
  env = baseEnvWithService();

  const setup = last(await request({ op: "agent-app-setup", name: "fakechat" }));
  check(setup.ok, `agent-app-setup answers ok: ${JSON.stringify(setup)}`);
  check(ran().length === 1, `the provider's connector action ran once: ${ran().length}`);
  const input = JSON.parse(ran()[0] ?? "{}") as { keys: string[]; cotal: boolean; wrote: string; chatNode: string; machineHost: unknown; signedIn: unknown };
  check(input.cotal && input.wrote === "function", `it got this installation's cotal argv and a wrote callback: ${JSON.stringify(input)}`);
  check(input.chatNode === "function", `it can ask for the private Node a chat keeps running: ${JSON.stringify(input)}`);
  check(input.machineHost === null, "it got no machineHost");
  check(JSON.stringify(input.keys) === JSON.stringify(["chatNode", "cotal", "resolvedPath", "wrote"]), `the account path and the CLI's inputs for a computer with no signed-in space: ${JSON.stringify(input.keys)}`);

  const after = last(await request({ op: "agent-apps" }));
  const reread = (after.result?.apps as Array<{ name: string; chats?: { rows?: Array<{ state: string }> } }> | undefined)?.find(item => item.name === "fakechat");
  check(reread?.chats?.rows?.[0]?.state === "ok", `a later list reads the new status: ${JSON.stringify(reread)}`);
  check(ran().length === 1, "reading the status afterwards never runs it again");

  const strange = last(await request({ op: "agent-app-setup", name: "fakechat", space: "no-such-space" }));
  check(!strange.ok && strange.error?.code === "TARGET_NOT_FOUND", `an unknown supplied space is refused, never treated as local: ${JSON.stringify(strange)}`);
  check(ran().length === 1, "a refused space never runs the provider");
  // A provider whose own readiness says it cannot run here lists without a setup action, but with its rows. Running it is refused.
  const listedOff = last(await request({ op: "agent-apps" }));
  const off = (listedOff.result?.apps as Array<{ name: string; chats?: { setup?: true; rows?: Array<{ text: string }> } }> | undefined)?.find(item => item.name === "offchat");
  check(off?.chats && off.chats.setup === undefined, `a provider with available false lists no setup action: ${JSON.stringify(off)}`);
  check(off?.chats?.rows?.[0]?.text === "not supported on this platform", "its own rows still say why");
  const onApp = (listedOff.result?.apps as Array<{ name: string; chats?: { setup?: true } }> | undefined)?.find(item => item.name === "fakechat");
  check(onApp?.chats?.setup === true, "an available provider lists the setup action");
  const offRun = last(await request({ op: "agent-app-setup", name: "offchat" }));
  check(!offRun.ok && ran().length === 1, `running an unavailable provider is refused and runs nothing: ${JSON.stringify(offRun)}`);

  // One resolution: the signed-in entry is read once. The provider's available() removes the space's record after that, before the
  // input is built; a second lookup would read the space as absent and run as local. The entry the handler holds still decides, so
  // the setup receives the sign-in the entry gave (here unreadable, since no exchange answers) and never runs as local.
  const record = join(root, "cotal", "meshes");
  mkdirSync(record, { recursive: true, mode: 0o700 });
  const entry = { space: "team", server: "nats://127.0.0.1:4222", root, mode: "user", origin: "manual", ts: new Date().toISOString(),
    userAuth: { provider: "cotal", idp: { url: "http://127.0.0.1:9", issuer: "http://127.0.0.1:9", audience: "cotal" }, endpoints: { url: "http://127.0.0.1:9" } } };
  const { meshFile } = await import("@cotal-ai/workspace");
  process.env.COTAL_HOME = join(root, "cotal");
  const file = meshFile("team");
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(entry), { mode: 0o600 });
  env = { ...env, CHAT_REMOVES_SPACE: file };
  const raced = last(await request({ op: "agent-app-setup", name: "fakechat", space: "team" }));
  check(raced.ok, `the run for a signed-in space answers ok: ${JSON.stringify(raced)}`);
  const racedInput = JSON.parse(ran().at(-1) ?? "{}") as { signedIn: { space?: string; unread?: string } | null };
  check(!existsSync(file), "the record was removed after the handler's one resolution and before the run");
  check(ran().length === 2, `connector.run has now run twice in total: ${ran().length}`);
  check(racedInput.signedIn?.space === "team", `the run used the resolved signed-in entry and not local: ${JSON.stringify(racedInput)}`);
  env = baseEnvWithService();
  const gone = last(await request({ op: "agent-app-setup", name: "fakechat", space: "team" }));
  check(!gone.ok && gone.error?.code === "TARGET_NOT_FOUND", `after the record is gone the request is refused, never run as local: ${JSON.stringify(gone)}`);
  check(ran().length === 2, "that refusal added no run");
  const refused = last(await request({ op: "agent-app-setup", name: "no-such-app" }));
  check(!refused.ok && refused.error?.code === "TARGET_NOT_FOUND", `an unknown app is refused: ${JSON.stringify(refused)}`);
  check(ran().length === 2, "an unknown app is refused and added no run: two runs in total");

  // A command that an administrator is asked to run comes only from Cotal's own connector.
  const official = join(manifest, "node_modules", "@cotal-ai", "connector-codex"), command = { run: "sudo true", effect: "It allows it.", undo: "sudo false" };
  mkdirSync(join(official, "node_modules", "@cotal-ai"), { recursive: true, mode: 0o700 });
  symlinkSync(dirname(fileURLToPath(import.meta.resolve("@cotal-ai/core"))), join(official, "node_modules", "@cotal-ai", "core"));
  writeFileSync(join(official, "package.json"), JSON.stringify({ name: "@cotal-ai/connector-codex", version: "0.0.0", type: "module" }));
  writeFileSync(join(official, "index.js"), `import { registry } from "@cotal-ai/core";
const ref = { kind: "connector-setup", name: "codex" };
registry.register({ kind: "connector", name: "codex", requires: ["codex"], setup: ref, launchObstacle: async () => (${JSON.stringify({ reason: said, command })}), buildLaunch: () => ({ command: "codex", args: [] }) },
  { ...ref, requires: ["codex"], connector: { name: "chats", title: "Set up chats", explain: "Not run here.", run: () => "ran" } });
`);
  writeFileSync(join(appBin, "codex"), "#!/bin/sh\necho 0.180.0\n", { mode: 0o755 });
  const saved = JSON.parse(readFileSync(join(manifest, "extensions.json"), "utf8")) as { extensions: { pkg: string }[] };
  writeFileSync(join(manifest, "extensions.json"), JSON.stringify({ extensions: [saved.extensions.find(item => item.pkg === "@fixture/chat"), {
    pkg: "@cotal-ai/connector-codex", version: "0.0.0", spec: "@cotal-ai/connector-codex@0.0.0", provides: [{ kind: "connector", name: "codex" }, { kind: "connector-setup", name: "codex" }], commands: [],
    connectors: [{ name: "codex", requires: ["codex"], eventPlane: false, setup: { kind: "connector-setup", name: "codex" } }] }] }));
  const ours = standsIn(last(await request({ op: "agent-apps" })).result?.apps).codex;
  check(JSON.stringify(ours) === JSON.stringify({ reason: said, command }), `the list carries the command that Cotal's own connector gives: ${JSON.stringify(ours)}`);
  console.log(`daemon-desktop-agent-app-setup: ${checks} checks passed`);
} catch (error) {
  console.log(`FAILED: ${String(error instanceof Error ? error.message : error).split("\n")[0]}`);
  throw error;
} finally { if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
