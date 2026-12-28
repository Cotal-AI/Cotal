import { spawn, spawnSync, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, homedir, tmpdir, userInfo } from "node:os";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { modelServer } from "./released-agent-model.mjs";

const app = process.argv[2], windows = process.platform === "win32", system = windows ? "Windows" : "Ubuntu";
const space = "release-trial", name = "trial-agent";
const released = join(process.env.TRIAL_NPM_ROOT ?? "", "cotal-ai");
const entry = join(released, "dist", "cotal.js");
const execute = promisify(execFile);
const apps = {
  claude: { protocol: "anthropic", model: "claude-sonnet-5-5" },
  codex: { protocol: "responses", model: "trial" },
  opencode: { protocol: "chat", model: "trial", selection: "trial/trial", bin: [".opencode", "bin"], windows: "extensions/connector-opencode/src/extension.ts:170-177 (no Windows installer)" },
  pi: { protocol: "chat", model: "trial", selection: "trial", bin: [".pi", "agent", "bin"] },
  jcode: { protocol: "chat", model: "gpt-6.2-sol", selection: "gpt-6.2-sol", windows: "extensions/connector-jcode/src/extension.ts:63-69 (no Windows installer or launch)" },
  hermes: { protocol: "chat", model: "trial", selection: "trial", windows: "extensions/connector-hermes/src/extension.ts:103 (terminal only)" },
};
const spec = Object.hasOwn(apps, app) ? apps[app] : undefined;
const codexHomeCase = app === "codex" && process.env.TRIAL_CODEX_HOME === "true" ? process.argv[3] : undefined;
const checks = ["Cotal installs the real agent app", "the agent runs in the space", "the first model request includes the agent file", "one DM reaches the model and one reply returns", "Stop leaves no agent app process"];

function releaseApp() {
  if (!existsSync(entry) || json(readFileSync(join(released, "package.json"), "utf8"))?.version !== process.env.TRIAL_VERSION) throw new Error("release");
  const declarations = json(readFileSync(join(released, "dist", "daemon", "seeded-installers.json"), "utf8"));
  const declared = declarations?.apps?.find(row => row.name === app);
  if (declarations?.v !== 1 || !declared) throw new Error("installer declaration");
  return declared;
}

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

/** Use only the first line of the public JSON diagnostic. Never copy raw output, commands, or keys. */
function diagnostic(value) {
  if (typeof value !== "string") return undefined;
  const firstLine = value.split(/[\r\n]/, 1)[0].replace(/[\x00-\x1f\x7f]/g, " ");
  return firstLine.replace(/`[^`]*(?:`|$)/g, "[redacted]")
    .replace(/(?:[A-Z]:[\\/]|\\\\)[^\s"'<>|]+|(?:^|\s)\/(?:tmp|home|var)\/[^\s"'<>|]+/gi, " [path]")
    .replace(/\b(?:run|execute|command(?: line)?)\s*[:=]?\s*(?:cotal|npm|node|jcode|claude|codex|opencode|pi|hermes)\s+.*$/i, "[command omitted]")
    .replace(/\blocal-trial-only\b|\b(?:sk-[\w-]+|eyJ[\w.-]+)\b|\b(?:Bearer\s+|(?:[\w-]*(?:KEY|TOKEN|PASSWORD|SECRET))\s*[:=]\s*)[^\s,;]+/gi, "[redacted]")
    .trim().slice(0, 300) || undefined;
}

function launchDiagnostic(launch, row, read) {
  if (launch.timedOut) return "spawn did not answer before the limit";
  if (launch.code !== 0) return refusalOf("spawn", launch);
  if (!row) return read ? "spawn was accepted; ps did not list the agent" : "spawn was accepted; ps did not answer";
  const reason = row.condition?.message ?? row.joinHealth?.reason ?? row.stopped?.reason ?? row.startupNotice ?? row.startupDiagnostics?.commandReaderReason;
  return `spawn was accepted; last ps status=${diagnostic(row.status) ?? "unread"}; reason=${diagnostic(reason) ?? "not reported"}`;
}

function jcodeSeat(work) {
  const key = createHash("sha256").update(`${space}\0${name}`).digest("hex").slice(0, 12);
  return join(work, ".cotal", "jcode", `${space}-${name}-${key}`);
}

function reportJcodeStart(work) {
  const dir = join(jcodeSeat(work), "logs");
  let fd;
  try {
    const log = readdirSync(dir, { withFileTypes: true }).filter(file => file.isFile() && /^connector-[\dTZ-]+\.log$/.test(file.name)).map(file => file.name).sort().at(-1);
    if (!log) throw new Error("missing");
    fd = openSync(join(dir, log), "r");
    const size = fstatSync(fd).size, tail = Buffer.alloc(Math.min(size, 16_384));
    const read = readSync(fd, tail, 0, tail.length, size - tail.length);
    const lines = tail.toString("utf8", 0, read).split(/\r?\n/).slice(size > tail.length ? 1 : 0);
    const reasons = lines.filter(line => /^(?:\[cotal-jcode\] (?:fatal:|Error:)|(?:[A-Za-z]*Error|[A-Za-z]*Refusal):|Caused by:)/.test(line))
      .filter(line => !/\b(?:argv|command line|authorization|cookie|headers|environment)\b|(?:^|\s)--[a-z][\w-]*/i.test(line))
      .map(diagnostic).filter(Boolean).slice(-6);
    for (const reason of new Set(reasons)) console.log(`info Jcode startup: ${reason}`);
    if (!reasons.length) console.log("info Jcode startup: no printable reason in the connector log");
  } catch { console.log("info Jcode startup: connector log unavailable"); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function refusalOf(command, answer) {
  if (answer.timedOut) return `${command} did not answer before the limit`;
  const error = json(answer.output)?.error;
  const code = /^[A-Z_]{1,60}$/.test(error?.code ?? "") ? error.code : "no error code";
  const message = diagnostic(error?.message);
  const first = command === "setup" ? message?.split(/(?<=[.!?])\s+/u, 1)[0] : message;
  return `${command} ${code}: ${first ?? "no JSON message"}`;
}

function installerLines(lines) {
  return lines.filter(line => typeof line === "string" && !/\b(?:argv|command line|authorization|cookie|headers|environment)\b|(?:^|\s)--[a-z][\w-]*/i.test(line))
    .map(diagnostic).filter(Boolean).slice(-6);
}

function reportInstaller(error, frames) {
  const native = /^[A-Z0-9_]{1,60}$/.test(error?.native?.code ?? "") ? error.native.code : "not reported";
  console.log(`info Pi installer: native=${native}; ${diagnostic(error?.message) ?? "no error message"}`);
  const detail = error?.native?.detail;
  const lines = typeof detail === "string" && detail ? detail.split(/\r?\n/) : frames;
  for (const line of installerLines(lines)) console.log(`info Pi installer output: ${line}`);
}

/** Probe the Windows npm shim using the same shell-free operation setup uses. */
function probeOpenCode(bin, env) {
  const shim = join(bin, "opencode.cmd");
  const npmPackage = join(bin, "node_modules", "opencode-ai", "package.json");
  const version = existsSync(npmPackage) && json(readFileSync(npmPackage, "utf8"))?.version;
  const safeVersion = typeof version === "string" && /^\d+\.\d+\.\d+(?:[-.][\w.-]+)?$/.test(version) ? version : "unread";
  for (const [label, command] of [["PATH name", "opencode"], ["npm shim", shim]]) {
    const result = spawnSync(command, ["--version"], { env, encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const code = /^[A-Z0-9_]{1,60}$/.test(result.error?.code ?? "") ? result.error.code : "none";
    console.log(`info OpenCode ${label}: npmVersion=${safeVersion} shim=${existsSync(shim) ? "present" : "missing"} status=${result.status ?? "none"} native=${code}`);
  }
}

async function probePi(bin, env) {
  const found = await execute("where.exe", ["pi"], { env, timeout: 10_000, windowsHide: true }).then(result => result.stdout.trim().split(/\r?\n/), () => []);
  const shim = join(bin, "pi.cmd"), launcher = join(bin, "pi-launcher.js");
  const version = existsSync(launcher) && await execute(process.execPath, [launcher, "--version"], { env, timeout: 15_000, windowsHide: true })
    .then(({ stdout }) => stdout.trim().match(/^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/)?.[0], () => undefined);
  console.log(`info Pi search: shim=${existsSync(shim) ? "present" : "missing"} selected=${found[0]?.toLowerCase() === shim.toLowerCase() ? "declared shim" : found.length ? "other" : "none"} version=${version || "unread"} fileOwnershipProbe=${process.getuid ? "available" : "unavailable"}`);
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

function configure(home, work, address, env) {
  if (app === "claude") {
    privateFile(join(home, ".claude", "settings.json"), JSON.stringify({ env: {
      ANTHROPIC_AUTH_TOKEN: "local-trial-only", ANTHROPIC_BASE_URL: address, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    } }));
    return;
  }
  const url = `${address}/v1`;
  if (app === "opencode") {
    const config = { enabled_providers: ["trial"], model: spec.selection, small_model: spec.selection, provider: {
      trial: { npm: "@ai-sdk/openai-compatible", name: "Trial", options: { baseURL: url, apiKey: "local-trial-only" },
        models: { trial: { name: "Trial", tool_call: true, limit: { context: 128_000, output: 4096 } } } },
    } };
    privateFile(join(home, ".config", "opencode", "opencode.json"), JSON.stringify(config));
    return;
  }
  if (app === "pi") {
    const agent = join(home, ".pi", "agent");
    privateFile(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "trial", defaultModel: spec.model, compaction: { enabled: false } }));
    privateFile(join(agent, "models.json"), JSON.stringify({ providers: { trial: {
      baseUrl: url, api: "openai-completions", apiKey: "local-trial-only", models: [{ id: spec.model, reasoning: false, input: ["text"] }],
    } } }));
    return;
  }
  if (app === "jcode") {
    privateFile(join(home, ".jcode", "config.toml"), [
      "[provider]", 'default_provider = "trial"', `default_model = "${spec.model}"`, "", "[providers.trial]",
      'type = "openai-compatible"', `base_url = "${url}"`, 'auth = "none"', `default_model = "${spec.model}"`, "requires_api_key = false", "",
      "[[providers.trial.models]]", `id = "${spec.model}"`, "",
    ].join("\n"));
    return;
  }
  if (app === "hermes") {
    // Managed Hermes generates its profile, so pass private fixture settings through the supported spawn.env allowlist.
    const settings = { HERMES_INFERENCE_PROVIDER: "custom", CUSTOM_BASE_URL: url, CUSTOM_API_KEY: "local-trial-only" };
    const file = join(home, ".hermes", "trial-provider.json");
    privateFile(file, JSON.stringify(settings));
    Object.assign(env, json(readFileSync(file, "utf8")));
    privateFile(join(home, ".config", "cotal", "config.json"), JSON.stringify({ spawn: { env: Object.keys(settings) } }));
    return;
  }
  // The host reads the seat's own config.toml. The operator's file is for discovery before launch.
  const config = `model = "trial"\nmodel_provider = "trial"\ncheck_for_update_on_startup = false\n[model_providers.trial]\nname = "Trial"\nbase_url = "${address}/v1"\nwire_api = "responses"\nsupports_websockets = false\n[analytics]\nenabled = false\n`;
  privateFile(join(home, ".codex", "config.toml"), config);
  privateFile(join(codexSeat(work), "config.toml"), config);
}

function codexSeat(work) {
  const key = createHash("sha256").update(`${space}\0${name}`).digest("hex").slice(0, 12);
  return join(work, ".cotal", "codex", `${space}-${name}-${key}`);
}

function seedCodexAuth(home, work, env) {
  const seat = codexSeat(work), file = join(seat, "auth.json"), ordinaryHome = join(home, ".codex");
  // Dummy sign-in is never used outside the loopback model server.
  const dummy = Buffer.from('{"auth_mode":"apikey","OPENAI_API_KEY":"local-trial-only"}\n');
  let source = file;
  if (codexHomeCase === "control") {
    env.CODEX_HOME = ordinaryHome;
    source = join(ordinaryHome, "auth.json");
  } else if (codexHomeCase === "link") {
    env.CODEX_HOME = join(home, "seat-alias");
    symlinkSync(seat, env.CODEX_HOME, windows ? "junction" : "dir");
  } else if (codexHomeCase === "drive-case" && windows && /^[a-z]:\\/i.test(seat)) {
    const drive = seat[0];
    env.CODEX_HOME = (drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()) + seat.slice(1);
  } else throw new Error("unsupported Codex home case");
  privateFile(source, dummy);
  if (codexHomeCase !== "control") {
    const target = lstatSync(realpathSync.native(env.CODEX_HOME)), own = lstatSync(seat);
    if (target.dev !== own.dev || target.ino !== own.ino) throw new Error("the alias does not lead to the seat");
  }
  return { file, source, dummy };
}

function reportCodexAuth({ file, source, dummy }, launch, running, delivered) {
  let state = "gone", linked = false;
  try {
    state = readFileSync(file).equals(dummy) ? "kept" : "changed";
    if (codexHomeCase === "control") linked = lstatSync(file).isSymbolicLink() && realpathSync.native(file) === realpathSync.native(source);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const passed = delivered && state === "kept" && (codexHomeCase !== "control" || linked && running);
  const refusal = !running && launch.reason ? ` | ${launch.reason}` : "";
  console.log(`${passed ? "ok" : "BAD"} Codex home ${codexHomeCase}: ${state}${refusal}`);
  process.exitCode = passed ? 0 : 1;
}

/** Use the released PTY and observe the environment on the actual connector child spawn. */
async function foregroundCodex(work, env, file, model, trialRoot) {
  const observer = join(trialRoot, "observe-spawn.cjs"), receipt = join(trialRoot, "codex-home-reached");
  privateFile(observer, `
    const cp = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const { syncBuiltinESMExports } = require('node:module');
    const expected = process.env.CODEX_HOME;
    const start = cp.spawn;
    cp.spawn = function (program, args, options) {
      const child = start.apply(this, arguments);
      if (options?.env?.COTAL_CODEX_HOME && Array.isArray(args) && args.some(arg => /[\\\\/]host\\.js$/i.test(arg))) {
        child.once('spawn', () => writeFileSync(${JSON.stringify(receipt)}, options.env.CODEX_HOME === expected ? 'yes' : 'no', { mode: 0o600 }));
      }
      return child;
    };
    syncBuiltinESMExports();
  `);
  const { spawn: ptySpawn } = createRequire(entry)("@lydell/node-pty");
  const pty = ptySpawn(process.execPath, ["--require", observer, entry, "spawn", "--foreground", "--file", file, "--space", space, "-H", "codex", "--prompt", "Say hello."],
    { name: "xterm-256color", cols: 120, rows: 35, cwd: work, env });
  let tail = "", ended = false;
  const dispose = pty.onData(text => { tail = (tail + text).slice(-16_384); });
  const exposed = pty.onExit(() => { ended = true; });
  try {
    await until(() => ended || model.seen.length > 0, 90_000);
    const delivered = existsSync(receipt) && readFileSync(receipt, "utf8") === "yes";
    console.log(`info Codex home ${codexHomeCase}: CODEX_HOME reached the connector=${delivered ? "yes" : "no"}`);
    const reason = tail.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/[\r\n]/).reverse().find(line => /\b(?:refus|fail|error|cannot|could not|couldn't|unavailable)/i.test(line));
    return { delivered, running: model.seen.length > 0, reason: diagnostic(reason) };
  } finally {
    if (!ended) {
      pty.write("\x03");
      await until(() => ended, 5000);
      if (!ended) pty.kill();
    }
    dispose.dispose();
    exposed.dispose();
  }
}

async function appProcesses(root, diagnose = false, jcodeIdentity) {
  const norm = value => String(value ?? "").toLowerCase().replaceAll("\\", "/");
  const match = (exe, args) => {
    const image = norm(exe), command = norm(args);
    const program = { pi: "pi(?:-coding-agent)?(?:/[^ ]*/cli\\.js)?", hermes: "hermes(?:-agent)?", opencode: "opencode(?:-cli)?" }[app] ?? app;
    const privateRoot = [image, command].some(text => text.includes(norm(root)));
    const versionedClaude = app === "claude" && /\/claude\/versions\/[^/]+$/.test(image);
    return privateRoot && (versionedClaude || new RegExp(`(?:^|[/ ])${program}(?:\\.exe)?(?:[ "\\0]|$)`).test(`${image} ${command}`));
  };
  if (windows) {
    const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine)"], { timeout: 10_000, maxBuffer: 8_000_000, windowsHide: true });
    const rows = JSON.parse(stdout);
    return rows.filter(row => match(row.ExecutablePath, row.CommandLine)).map(row => row.ProcessId);
  }
  const images = new Set();
  const running = readdirSync("/proc").filter(pid => /^\d+$/.test(pid)).filter(pid => {
    try {
      if (jcodeIdentity) {
        return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`JCODE_COTAL_LAUNCH_IDENTITY=${jcodeIdentity}`);
      }
      const exe = realpathSync(`/proc/${pid}/exe`), args = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (diagnose && (/\/claude\/versions\/[^/]+$/.test(norm(exe)) || norm(exe).startsWith(`${norm(root)}/`))) images.add(`${basename(dirname(exe))}/${basename(exe)}`);
      return match(exe, args);
    }
    catch (error) { if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) return false; throw error; }
  }).map(Number);
  if (diagnose) console.log(`info Claude Code process images: ${[...images].filter(value => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(value)).sort().join(" ") || "none"}`);
  return running;
}

/** Use the active release's seeded prefix before setup or the Manager imports it. */
async function overlayOpenCode(run, trialRoot) {
  const result = await run(["ext", "root"]), prefix = result.output.trim();
  if (result.code !== 0 || !isAbsolute(prefix)) throw new Error("the released extension prefix was not found");
  const inside = relative(trialRoot, realpathSync(prefix));
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error("the extension prefix is outside the trial home");
  const pkg = "@cotal-ai/connector-opencode", installed = join(prefix, "node_modules", ...pkg.split("/"));
  if (relative(realpathSync(prefix), realpathSync(installed)) !== join("node_modules", ...pkg.split("/"))) throw new Error("the seeded connector is linked elsewhere");
  const manifest = json(readFileSync(join(prefix, "extensions.json"), "utf8"));
  const record = manifest?.extensions?.find(item => item.pkg === pkg);
  const source = resolve(process.cwd(), "extensions", "connector-opencode");
  if (record?.source !== "seeded" || record.version !== process.env.TRIAL_VERSION || json(readFileSync(join(installed, "package.json"), "utf8"))?.version !== record.version
    || json(readFileSync(join(source, "package.json"), "utf8"))?.version !== record.version) throw new Error("the seeded connector does not match the trial release");
  const built = join(source, "dist"), target = join(installed, "dist");
  if (!existsSync(join(built, "serve.js")) || !existsSync(join(built, "index.js"))) throw new Error("the trial connector was not built");
  if (relative(realpathSync(installed), realpathSync(target)) !== "dist") throw new Error("the seeded connector dist is linked elsewhere");
  rmSync(target, { recursive: true });
  cpSync(built, target, { recursive: true });
  console.log("info using the built OpenCode connector in the released seeded prefix");
}

function claudeOnboarding(home) {
  try {
    const config = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    return config.hasCompletedOnboarding === true ? "completed" : "unset";
  } catch (error) { return error.code === "ENOENT" ? "absent" : "unreadable"; }
}

async function probeClaudePrint(root, bin, work, env, model) {
  const home = join(root, "print-home"), before = claudeOnboarding(home);
  mkdirSync(home, { mode: 0o700 });
  const requests = model.requests(), seen = model.seen.length;
  const reply = await execute(join(bin, "claude"), ["-p", "--setting-sources", "user", "Say hello."], {
    cwd: work, env: { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config") }, timeout: 60_000, maxBuffer: 1_000_000,
  }).then(value => value.stdout.includes("The local model answered."), () => false);
  console.log(`info Claude first print: onboardingBefore=${before} onboardingAfter=${claudeOnboarding(home)} modelRequest=${model.requests() > requests ? "yes" : "no"} reply=${reply ? "yes" : "no"}`);
  model.seen.length = seen;
}

async function trial(record, external) {
  const root = realpathSync.native(mkdtempSync(join(windows ? homedir() : tmpdir(), "ca-")));
  if (windows) {
    await execute("icacls.exe", [root, "/inheritance:r", "/grant:r", `${userInfo().username}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F"], { timeout: 10_000, windowsHide: true });
  }
  const privateHome = join(root, "h"), work = join(root, "w"), realPiProfile = windows && app === "pi";
  for (const dir of [privateHome, work, join(root, "t"), join(privateHome, "AppData", "Local"), join(privateHome, "AppData", "Roaming")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Pi's Windows installer asks the OS for the profile; Cotal must name that same profile on this disposable runner.
  const home = realPiProfile ? process.env.USERPROFILE : privateHome;
  if (!home || realPiProfile && (!process.env.LOCALAPPDATA || !process.env.APPDATA)) throw new Error("runner profile unavailable");
  const parts = external ? ["npm"] : windows && app === "codex" ? ["AppData", "Local", "Programs", "OpenAI", "Codex", "bin"] : spec.bin ?? [".local", "bin"];
  const bin = join(home, ...parts);
  const env = environment(root, privateHome, bin);
  if (realPiProfile) Object.assign(env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA });
  if (codexHomeCase && windows) {
    // The control needs the file symlink the connector normally creates for an agent's sign-in.
    await execute("reg.exe", ["add", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock", "/v", "AllowDevelopmentWithoutDevLicense", "/t", "REG_DWORD", "/d", "1", "/f"], { timeout: 10_000, windowsHide: true });
  }
  const run = (args, ms = 20_000, input) => cli(args, env, work, ms, input);
  const decode = reply => reply.code === 0 ? json(reply.output)?.result : undefined;
  let installerProgress = [];
  const desktop = async (request, ms) => {
    const reply = await run(["daemon", "desktop"], ms, JSON.stringify(request) + "\n");
    const frames = reply.output.trim().split("\n").map(json);
    if (request.op === "agent-app-install") installerProgress = frames.filter(frame => frame?.event === "agent-app-progress").map(frame => frame.line);
    return frames.findLast(frame => frame?.event === "result");
  };
  const id = randomUUID(), markers = { persona: `The silver bell keeps a small promise ${id}.`, dm: `Direct note ${id}`, reply: `Receipt ${id}` };
  const model = await modelServer(spec.protocol, markers, { app, model: spec.model });
  model.sender(`${userInfo().username.trim()}@${hostname().trim()}`);
  const rows = async ms => decode(await run(["ps", "--space", space, "--json"], ms))?.items;
  const listApp = async () => (await desktop({ op: "agent-apps" }, 45_000))?.result?.apps?.find(row => row.name === app);
  let started = false;
  const claudeProbe = !windows && app === "claude" && process.env.TRIAL_CLAUDE_FIRST_RUN === "true";
  try {
    configure(home, work, model.address, env);
    const auth = codexHomeCase ? seedCodexAuth(home, work, env) : undefined;
    if (claudeProbe) Object.assign(env, { ANTHROPIC_AUTH_TOKEN: "local-trial-only", ANTHROPIC_BASE_URL: model.address, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
    const authAt = when => {
      if (!auth || codexHomeCase === "control") return;
      let state = "gone";
      try { state = readFileSync(auth.file).equals(auth.dummy) ? "kept" : "changed"; } catch { /* gone */ }
      console.log(`info Codex home ${codexHomeCase} after ${when}: ${state}`);
    };
    const seed = await run(["ext", "seed"], 180_000);
    authAt("ext seed");
    if (external && seed.code === 0 && process.env.TRIAL_PATCHED_OPENCODE === "true") await overlayOpenCode(run, root);
    if (external) {
      try {
        // The global npm command uses a private prefix for this hosted job's manual installation.
        const { stdout } = await execute("where.exe", ["npm.cmd"], { env, timeout: 10_000, windowsHide: true });
        const npm = stdout.trim().split(/\r?\n/).map(path => join(dirname(path), "node_modules", "npm", "bin", "npm-cli.js")).find(existsSync);
        if (!npm) throw new Error("npm");
        await execute(process.execPath, [npm, "install", "-g", "--prefix", bin, "opencode-ai@1"], { env, cwd: work, timeout: 180_000, windowsHide: true });
      } catch { record(false, "manual OpenCode installation or extension seeding failed"); return; }
      if (seed.code !== 0) { record(false, "Cotal could not seed the connector"); return; }
      probeOpenCode(bin, env);
    } else {
      const before = seed.code === 0 ? await listApp() : undefined;
      const installed = before?.state === "missing" ? await desktop({ op: "agent-app-install", name: app }, 960_000) : undefined;
      const after = installed?.ok ? await listApp() : undefined;
      const refusal = installed?.error?.code;
      const code = typeof refusal === "string" && /^[A-Z_]{1,60}$/.test(refusal) ? ` (${refusal})` : "";
      record(Boolean(after && after.state !== "missing"), !before ? "Cotal could not list the app" : before.state !== "missing" ? "app was already present before install" : !installed?.ok ? `Cotal's installer did not succeed${code}` : "installed state not reported");
      if (windows && app === "pi" && !installed?.ok) reportInstaller(installed?.error, installerProgress);
      if (!after || after.state === "missing") return;
      if (realPiProfile) await probePi(bin, env);
    }

    authAt("the Codex install");
    if (claudeProbe) await probeClaudePrint(root, bin, work, env, model);
    const setup = await run(["setup", "--destination", "local", "--harness", app, "--project", work, "--space", space, "--no-input", "--json"], 120_000);
    const setupAnswer = json(setup.output);
    const pluginPartial = external && setupAnswer?.error?.code === "OPERATION_PARTIAL" && setupAnswer.result?.harness?.failed?.title === "Install the OpenCode plugin";
    const personalPiUnavailable = realPiProfile && setupAnswer?.error?.code === "OPERATION_PARTIAL"
      && !setupAnswer.result?.harness?.failed && /^(?:pi is unavailable, so its own setup did not run|Personal Pi chats aren't supported on Windows yet\.)/.test(setupAnswer.error.message);
    if (pluginPartial || personalPiUnavailable) console.log(`info ${refusalOf("setup", setup)} Continuing with the saved space preparation.`);
    authAt("setup");
    const file = join(work, "file.md");
    privateFile(file, `---\nname: ${name}\nagent: ${app}\n---\n${markers.persona}\n`);
    const up = setup.code === 0 || pluginPartial || personalPiUnavailable ? await run(["up", "--root", work, "--space", space, "--detach", "--json"], 120_000) : undefined;
    started = up?.code === 0;
    authAt("up");
    if (!started) { record(false, up ? refusalOf("up", up) : refusalOf("setup", setup)); return; }
    if (auth) {
      const direct = await foregroundCodex(work, env, file, model, root);
      reportCodexAuth(auth, direct, direct.running, direct.delivered);
      return;
    }

    const options = app === "claude" && !windows ? ["--opt", "seat-mode=structured"] : spec.selection ? ["--model", spec.selection] : [];
    const onboardingBefore = claudeProbe ? claudeOnboarding(home) : undefined;
    const spawnedAt = Date.now();
    const launch = await run(["spawn", "--file", file, "--space", space, "-H", app, "-d", "--json", ...options, "--prompt", "Say hello."], 480_000);
    console.log(`info spawn answered after ${Math.round((Date.now() - spawnedAt) / 1000)} s`);
    let lastRow, readPs = false;
    const row = launch.code === 0 && await until(async ms => {
      const read = await rows(Math.min(ms, 10_000));
      readPs ||= Array.isArray(read);
      const current = read?.find(item => item.name === name);
      if (current) lastRow = current;
      return current?.status === "running" ? current : undefined;
    }, 60_000);
    record(Boolean(row), row ? "" : launchDiagnostic(launch, lastRow, readPs));
    if (!row && app === "jcode") reportJcodeStart(work);
    const first = row && await until(() => model.seen[0], 120_000);
    if (claudeProbe) console.log(`info Claude first structured: onboardingBefore=${onboardingBefore} onboardingAfter=${claudeOnboarding(home)} modelRequest=${first ? "yes" : "no"} running=${row ? "yes" : "no"}`);
    record(first?.persona === true, first ? "the first request lacked the agent-file marker" : "no agent model request answered");
    if (row) await roundTrip({ run, decode, model, markers, record });
    else record(false, "no running agent to address");

    const processScope = realPiProfile ? join(home, ".pi", "agent") : root;
    let jcodeIdentity;
    if (row && app === "jcode") {
      // The SDK starts the native Jcode tree with a private identity, even when its argv names no trial path.
      const record = join(jcodeSeat(work), "cotal-launch.json");
      const identity = existsSync(record) ? json(readFileSync(record, "utf8"))?.identity : undefined;
      if (typeof identity === "string" && /^[A-Za-z0-9_-]{32}$/.test(identity)) jcodeIdentity = identity;
    }
    const running = row ? await appProcesses(processScope, app === "claude" && !windows, jcodeIdentity) : [];
    const stop = await run(["stop", name, "--space", space, "--json"], 35_000);
    const stopped = running.length && stop.code === 0 && await until(async ms => {
      const read = await rows(Math.min(ms, 10_000));
      return read && !read.some(item => item.name === name && item.status === "running") && !(await appProcesses(processScope, false, jcodeIdentity)).length;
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
  const states = [], from = Date.now();
  while (sent?.stored && Date.now() - from < 40_000) {
    const row = decode(await run(["ps", "--space", space, "--json"], 10_000))?.items?.find(item => item.name === name);
    if (!states.length) console.log(`info row fields: ${Object.keys(row ?? {}).join(",")}`);
    states.push(`${Math.round((Date.now() - from) / 1000)}s ${row ? [row.status, row.presence?.status ?? row.presence, row.activity, row.error].filter(value => typeof value === "string").join("/") : "no row"}`);
    await pause(1_500);
  }
  console.log(`info states after the message: ${states.join(" | ").replace(/\s+/g, " ").slice(0, 1500)}`);
  const first = sent?.stored && await until(count, 180_000);
  if (first) await pause(3_000);
  const replies = first ? await count(10_000) : 0;
  const deliveries = model.seen.filter(item => item.dm).length;
  const sawTool = model.seen.some(item => item.tool);
  record(replies === 1 && deliveries === 1, `model deliveries=${deliveries} addressed replies=${replies ?? "unread"} reply tool seen=${sawTool ? "yes" : "no"}`);
}

let ok = 0, bad = 0, notOffered = 0;
function record(passed, reason) {
  if (codexHomeCase) {
    if (!passed) { console.log(`BAD Codex home ${codexHomeCase}: not checked | ${reason}`); process.exitCode = 1; }
    return;
  }
  const check = checks[ok + bad + notOffered];
  if (passed) { ok++; console.log(`ok ${check}${check === checks[3] ? `: ${reason}` : ""}`); }
  else { bad++; console.log(`BAD ${check}: ${reason}`); }
}
if (spec) {
  try {
    const declaration = releaseApp(), unmanaged = windows && declaration.unmanagedOn?.win32;
    const external = windows && app === "opencode" && !declaration.install?.installers?.win32;
    const omitted = unmanaged ? checks.length : external ? 1 : 0;
    for (const check of checks.slice(0, omitted)) {
      console.log(`not offered ${check}: dist/daemon/seeded-installers.json (${app}); ${spec.windows}`);
      notOffered++;
    }
    if (!unmanaged) await trial(record, external);
  } catch { if (ok + bad + notOffered < checks.length) record(false, "trial could not complete this check"); }
  while (!codexHomeCase && ok + bad + notOffered < checks.length) record(false, "an earlier check prevented this check");
} else {
  while (bad < checks.length) record(false, "unknown app");
}
if (!codexHomeCase) {
  console.log(`RESULT ${app} ${system} ok=${ok} bad=${bad} notOffered=${notOffered}${app === "hermes" && !windows ? " model=spawn.env" : ""}`);
  process.exitCode = bad ? 1 : 0;
}
