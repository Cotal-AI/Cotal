// Trial, not for merge: the real installers of two agent apps, at once and stopped, with the published CLI and then with this change.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const [version, overlay] = process.argv.slice(2);
const win = process.platform === "win32";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))); env.DO_NOT_TRACK = "1";
const plain = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PSMODULEPATH"));
let childEnv = plain;
const say = (name, value) => console.log(`PROBE ${name}: ${JSON.stringify(value)}`);
const sh = (file, args) => spawnSync(file, args, { env, encoding: "utf8", shell: win, stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 });
const root = sh("npm", ["root", "-g"]).stdout.trim(), pkg = join(root, "cotal-ai"), entry = join(pkg, "dist", "cotal.js");
if (!existsSync(entry)) throw new Error(`cotal-ai is not installed in ${root}`);
const STOP = '{"cancel":true}\n';
function start(body) {
  const began = Date.now(), frames = [];
  const child = spawn(process.execPath, [entry, "daemon", "desktop"], { env: childEnv, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdin.on("error", () => {});
  child.stderr.on("data", chunk => { err += chunk; });
  child.stdout.on("data", chunk => {
    out += chunk;
    for (let eol; (eol = out.indexOf("\n")) >= 0; out = out.slice(eol + 1)) frames.push({ at: Date.now(), ...JSON.parse(out.slice(0, eol)) });
  });
  const done = new Promise(resolve => child.once("close", () => {
    const last = frames.at(-1);
    resolve({ seconds: Math.round((Date.now() - began) / 100) / 10, ok: last?.ok, began, ended: Date.now(), first: frames.find(frame => frame.line)?.at,
      result: last?.result, error: last?.error && { code: last.error.code, message: last.error.message, native: last.error.native?.code }, ...(last?.event === "result" ? {} : { stderr: err.slice(-400) }) });
  }));
  child.stdin.write(`${JSON.stringify(body)}\n`);
  return { done, stop: () => child.stdin.write(STOP), progress: async () => { while (!frames.some(frame => frame.line) && child.exitCode === null) await delay(50); }, lines: () => frames.filter(frame => frame.line).length };
}
const short = end => ({ seconds: end.seconds, ok: end.ok, error: end.error, version: end.result?.app?.version, state: end.result?.app?.state, serviceRefresh: end.result?.serviceRefresh });
const install = name => start({ op: "agent-app-install", name });
/** Names only: how many processes of the installers' kind run, without this count's own PowerShell. */
const installers = () => {
  if (!win) return Object.fromEntries(["curl", "claude", "codex", "tar"].map(name => [name, spawnSync("pgrep", ["-c", "-x", name], { encoding: "utf8" }).stdout.trim()]));
  const script = "$me=$PID; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $me -and $_.Name -match '^(powershell|claude|codex|tar|curl|cmd)[^\\\\]*\\.exe$' } | Group-Object Name | ForEach-Object { \"$($_.Name)=$($_.Count)\" }";
  const read = spawnSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8" });
  return read.stdout.trim().split(/\r?\n/).filter(Boolean).sort();
};
const bad = [];
const expect = (name, ok, detail) => { console.log(`${ok ? "ok  " : "BAD "} ${name}`); if (!ok) { bad.push(name); say(name, detail); } };

{
  const claude = install("claude"); await claude.progress();
  const codex = await install("codex").done;
  say("published: Codex while Claude Code installs", short(codex));
  expect("reproduced: the published app refuses the second install", codex.error?.code === "LIFECYCLE_BLOCKED", codex);
  claude.stop();
  const first = await claude.done;
  say("published: Claude Code, asked to stop", short(first));
  expect("reproduced: the published install cannot be stopped", first.ok === true, first);
}
if (win) {
  // This step runs in PowerShell 7, whose module path Windows PowerShell cannot use.
  childEnv = env;
  const fromSeven = await install("claude").done;
  say("published: Claude Code from PowerShell 7", short(fromSeven));
  expect("reproduced: the published install fails from PowerShell 7", /Get-FileHash/.test(fromSeven.error?.message ?? ""), fromSeven);
}
for (const part of ["bin", "cli"]) {
  const to = part === "bin" ? join(pkg, "dist") : [join(pkg, "node_modules", "@cotal-ai", "cli", "dist"), join(root, "@cotal-ai", "cli", "dist")].find(existsSync);
  if (!to) throw new Error("the CLI package was not found");
  cpSync(join(overlay, part), to, { recursive: true, force: true });
}
const quiet = JSON.stringify(installers());
say("processes before", quiet);
{
  const [claude, codex] = [install("claude"), install("codex")];
  await Promise.all([claude.progress(), codex.progress()]);
  const asked = Date.now(), listed = await start({ op: "agent-apps", refresh: true }).done;
  const [a, b] = await Promise.all([claude.done, codex.done]);
  say("both at once", { claude: short(a), codex: short(b), listSeconds: listed.seconds, listWhileInstalling: listed.ended < Math.max(a.ended, b.ended) && asked < Math.min(a.ended, b.ended) });
  expect("both install at once", a.ok && b.ok && a.first < b.ended && b.first < a.ended, { a, b });
  expect("Check again answers meanwhile", listed.ok === true && listed.result.apps.length === 6, listed);
}
for (const name of ["claude", "codex"]) for (const after of [0, 1500, 4000]) {
  const run = install(name); await run.progress(); await delay(after);
  const asked = Date.now(); run.stop();
  const end = await run.done, ms = Date.now() - asked;
  await delay(1500);
  const left = JSON.stringify(installers());
  say(`stop ${name} after ${after} ms`, { ...short(end), stopMs: ms, left });
  if (end.ok) { console.log(`     ${name} had already finished`); continue; }
  expect(`${name} stopped after ${after} ms: it says so`, end.error?.native === "CANCELLED" && ms < 10_000, { end, ms });
  expect(`${name} stopped after ${after} ms: nothing it started still runs`, left === quiet, { left, quiet });
}
for (const name of ["claude", "codex"]) {
  const end = await install(name).done;
  say(`${name} again`, short(end));
  expect(`${name} installs after the stops`, end.ok === true && !!end.result.app.version, end);
}
console.log(bad.length ? `BAD ${bad.length}` : "every check passed");
process.exit(bad.length ? 1 : 0);
