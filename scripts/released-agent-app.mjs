import { spawn, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, homedir, tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { modelServer } from "./released-agent-model.mjs";

const app = process.argv[2], windows = process.platform === "win32", system = windows ? "Windows" : "Ubuntu";
const space = "release-trial", name = "trial-agent";
const released = join(process.env.TRIAL_NPM_ROOT ?? "", "cotal-ai");
const entry = join(released, "dist", "cotal.js");
const execute = promisify(execFile);
const checks = ["Cotal installs the real agent app", "the agent runs in the space", "the first model request includes the agent file", "one DM reaches the model and one reply returns", "Stop leaves no agent app process"];

function cli(args, env, cwd, ms, input) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [entry, ...args], { env, cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "", timedOut = false;
    child.stdout.setEncoding("utf8").on("data", chunk => { if (output.length < 2_000_000) output += chunk; });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, ms);
    const giveUp = setTimeout(() => finish(null), ms + 3_000);
    function finish(code) {
      clearTimeout(timer);
      clearTimeout(giveUp);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, output, timedOut });
    }
    child.once("exit", code => { setTimeout(() => finish(code), 750).unref(); });
    child.once("close", finish);
    child.once("error", () => finish(null));
  });
}

function json(output) {
  try { return JSON.parse(output); } catch { return undefined; }
}

async function until(read, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const answer = await read(Math.max(1, end - Date.now()));
    if (answer) return answer;
    await pause(250);
  }
}

function privateFile(path, contents) {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, contents, { mode: 0o600 });
}

function environment(root, home, bin) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(path|systemroot|windir|comspec|pathext|systemdrive|programfiles(?:\(x86\))?|programdata|number_of_processors|processor_architecture|os|lang|lc_all|shell)$/i.test(key)) env[key.toUpperCase()] = value;
  }
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), COTAL_HOME: join(home, ".cotal"),
    TMPDIR: join(root, "t"), TEMP: join(root, "t"), TMP: join(root, "t"), DO_NOT_TRACK: "1", NO_PROXY: "127.0.0.1,localhost",
    PATH: [bin, env.PATH].join(delimiter),
  });
}

function configure(home, work, address) {
  if (app === "claude") {
    privateFile(join(home, ".claude", "settings.json"), JSON.stringify({ env: {
      ANTHROPIC_AUTH_TOKEN: "local-trial-only", ANTHROPIC_BASE_URL: address, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    } }));
    return;
  }
  // The host reads the seat's own config.toml. The operator's file is for discovery before launch.
  const key = createHash("sha256").update(`${space}\0${name}`).digest("hex").slice(0, 12);
  const config = `model = "trial"\nmodel_provider = "trial"\ncheck_for_update_on_startup = false\n[model_providers.trial]\nname = "Trial"\nbase_url = "${address}/v1"\nwire_api = "responses"\nsupports_websockets = false\n[analytics]\nenabled = false\n`;
  privateFile(join(home, ".codex", "config.toml"), config);
  privateFile(join(work, ".cotal", "codex", `${space}-${name}-${key}`, "config.toml"), config);
}

async function appProcesses(root) {
  const norm = value => String(value ?? "").toLowerCase().replaceAll("\\", "/");
  const match = (exe, args) => {
    const image = norm(exe), command = norm(args);
    return [image, command].some(text => text.includes(norm(root))) && new RegExp(`(?:^|[/ ])${app}(?:\.exe)?(?:[ "\\0]|$)`).test(`${image} ${command}`);
  };
  if (windows) {
    const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine)"], { timeout: 10_000, maxBuffer: 8_000_000, windowsHide: true });
    const rows = JSON.parse(stdout);
    return rows.filter(row => match(row.ExecutablePath, row.CommandLine)).map(row => row.ProcessId);
  }
  return readdirSync("/proc").filter(pid => /^\d+$/.test(pid)).filter(pid => {
    try { return match(realpathSync(`/proc/${pid}/exe`), readFileSync(`/proc/${pid}/cmdline`, "utf8")); }
    catch (error) { if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) return false; throw error; }
  }).map(Number);
}

async function trial(record) {
  if (!existsSync(entry) || json(readFileSync(join(released, "package.json"), "utf8"))?.version !== "0.240.0") throw new Error("release");
  const root = realpathSync.native(mkdtempSync(join(windows ? homedir() : tmpdir(), "ca-")));
  if (windows) {
    await execute("icacls.exe", [root, "/inheritance:r", "/grant:r", `${userInfo().username}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F"], { timeout: 10_000, windowsHide: true });
  }
  const home = join(root, "h"), work = join(root, "w");
  for (const dir of [home, work, join(root, "t"), join(home, "AppData", "Local"), join(home, "AppData", "Roaming")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bin = windows && app === "codex" ? join(home, "AppData", "Local", "Programs", "OpenAI", "Codex", "bin") : join(home, ".local", "bin");
  const env = environment(root, home, bin);
  const run = (args, ms = 20_000, input) => cli(args, env, work, ms, input);
  const decode = reply => reply.code === 0 ? json(reply.output)?.result : undefined;
  const desktop = async (request, ms) => {
    const reply = await run(["daemon", "desktop"], ms, JSON.stringify(request) + "\n");
    return reply.output.trim().split("\n").map(json).findLast(frame => frame?.event === "result");
  };
  const id = randomUUID(), markers = { persona: `The silver bell keeps a small promise ${id}.`, dm: `Direct note ${id}`, reply: `Receipt ${id}` };
  const model = await modelServer(app === "claude" ? "anthropic" : "responses", markers);
  model.sender(`${userInfo().username.trim()}@${hostname().trim()}`);
  const rows = async ms => decode(await run(["ps", "--space", space, "--json"], ms))?.items;
  const listApp = async () => (await desktop({ op: "agent-apps" }, 45_000))?.result?.apps?.find(row => row.name === app);
  let started = false;
  try {
    configure(home, work, model.address);
    const seed = await run(["ext", "seed"], 180_000);
    const before = seed.code === 0 ? await listApp() : undefined;
    const installed = before?.state === "missing" ? await desktop({ op: "agent-app-install", name: app }, 960_000) : undefined;
    const after = installed?.ok ? await listApp() : undefined;
    const refusal = installed?.error?.code;
    const code = typeof refusal === "string" && /^[A-Z_]{1,60}$/.test(refusal) ? ` (${refusal})` : "";
    record(Boolean(after && after.state !== "missing"), !before ? "Cotal could not list the app" : before.state !== "missing" ? "app was already present before install" : !installed?.ok ? `Cotal's installer did not succeed${code}` : "installed state not reported");
    if (!after || after.state === "missing") return;

    const setup = await run(["setup", "--destination", "local", "--harness", app, "--project", work, "--space", space, "--no-input"], 120_000);
    const file = join(work, "file.md");
    privateFile(file, `---\nname: ${name}\nagent: ${app}\n---\n${markers.persona}\n`);
    const up = setup.code === 0 ? await run(["up", "--root", work, "--space", space, "--detach"], 120_000) : undefined;
    started = up?.code === 0;
    if (!started) { record(false, setup.code !== 0 ? "Cotal setup refused" : "Manager did not start"); return; }

    const options = app === "claude" && !windows ? ["--opt", "seat-mode=structured"] : [];
    const launch = await run(["spawn", "--file", file, "--space", space, "-H", app, "-d", "--json", ...options, "--prompt", "Say hello."], 90_000);
    const row = launch.code === 0 && await until(async ms => (await rows(Math.min(ms, 10_000)))?.find(item => item.name === name && item.status === "running"), 60_000);
    record(Boolean(row), "a running Manager row was not confirmed");
    const first = row && await until(() => model.seen[0], 60_000);
    record(first?.persona === true, first ? "the first request lacked the agent-file marker" : "no agent model request answered");
    if (row) await roundTrip({ run, decode, model, markers, record });
    else record(false, "no running agent to address");

    const running = row ? await appProcesses(root) : [];
    const stop = await run(["stop", name, "--space", space, "--json"], 35_000);
    const stopped = running.length && stop.code === 0 && await until(async ms => {
      const read = await rows(Math.min(ms, 10_000));
      return read && !read.some(item => item.name === name && item.status === "running") && !(await appProcesses(root)).length;
    }, 30_000);
    record(Boolean(stopped), running.length ? "the stop or process exit could not be verified" : "no real agent app process was identified before Stop");
  } finally {
    if (started || existsSync(join(work, ".cotal"))) await run(["down", "--space", space, "--with-agents", "--yes"], 45_000);
    model.close();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 2 }); } catch { /* The hosted runner owns the remaining private files. */ }
  }
}

async function roundTrip({ run, decode, model, markers, record }) {
  const sent = decode(await run(["send", "--space", space, "--to", name, markers.dm, "--json"], 20_000));
  const count = async ms => {
    const history = decode(await run(["history", "--space", space, "--dms", "--from", name, "--grep", markers.reply, "--json"], Math.min(ms, 10_000)));
    return history?.items?.filter(item => item.to === sent?.sender?.principal && item.from?.name === name && item.text === markers.reply).length;
  };
  const first = sent?.stored && await until(count, 60_000);
  if (first) await pause(3_000);
  const replies = first ? await count(10_000) : 0;
  record(replies === 1 && model.seen.filter(item => item.dm).length === 1, "one model delivery and one addressed DM reply were not both confirmed");
}

let ok = 0, bad = 0;
function record(passed, reason) {
  const check = checks[ok + bad];
  if (passed) { ok++; console.log(`ok ${check}`); }
  else { bad++; console.log(`BAD ${check}: ${reason}`); }
}
if (["claude", "codex"].includes(app)) {
  try { await trial(record); }
  catch { if (ok + bad < checks.length) record(false, "trial could not complete this check"); }
  while (ok + bad < checks.length) record(false, "an earlier check prevented this check");
} else {
  while (bad < checks.length) record(false, "unknown app");
}
console.log(`RESULT ${app} ${system} ok=${ok} bad=${bad} notOffered=0`);
process.exitCode = bad ? 1 : 0;
