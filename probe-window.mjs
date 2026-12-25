// Trial, not for merge: the installed Windows app's own `daemon_request` and `cancel_request`, called in its window over the debugging port.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const [label] = process.argv.slice(2);
const old = label === "before";
const home = process.env.USERPROFILE, bin = join(home, ".local", "bin");
const exe = [join(process.env.LOCALAPPDATA, "Programs", "Cotal", "cotal-desktop.exe"), join(process.env.LOCALAPPDATA, "Cotal", "cotal-desktop.exe")].find(existsSync);
if (!exe) throw new Error("the app is not installed");
const bad = [];
const say = (what, value) => console.log(`${label} ${what}: ${JSON.stringify(value)}`);
const expect = (what, ok, detail) => { console.log(`${ok ? "ok  " : old ? "SEEN" : "BAD "} ${what}`); if (!ok) { bad.push(what); say(what, detail); } };

// A stand-in Claude Code on the account's PATH: its version can be slow, and its update is held until a file appears.
mkdirSync(bin, { recursive: true });
const file = name => join(home, name);
writeFileSync(join(bin, "claude.cmd"), ["@echo off", 'if "%1"=="--version" goto version', 'if "%1"=="update" goto update', 'if "%1"=="auth" goto auth', "exit /b 0",
  ":version", 'if exist "%USERPROFILE%\\.slow" ping -n 30 127.0.0.1 >nul', 'type "%USERPROFILE%\\.claude-version"', "exit /b 0",
  ":update", 'echo started> "%USERPROFILE%\\.update-started"', ":wait", 'if exist "%USERPROFILE%\\.release-update" goto done', "ping -n 2 127.0.0.1 >nul", "goto wait",
  ":done", 'echo 2.0.0 (Claude Code)> "%USERPROFILE%\\.claude-version"', "exit /b 0",
  ":auth", 'echo {"loggedIn":false,"authMethod":"none"}', "exit /b 1", ""].join("\r\n"));
writeFileSync(file(".claude-version"), "1.0.0 (Claude Code)\r\n");

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key.toUpperCase() !== "PSMODULEPATH"));
spawn(exe, [], { env: { ...env, DO_NOT_TRACK: "1", WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9333" }, detached: true, stdio: "ignore" }).unref();
let page;
for (let i = 0; i < 60 && !page; i++) {
  await delay(1000);
  page = await fetch("http://127.0.0.1:9333/json").then(r => r.json()).then(list => list.find(item => item.type === "page"), () => undefined);
}
if (!page) throw new Error("the window's debugging port did not answer");
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
let next = 0;
const waiting = new Map();
socket.onmessage = event => { const message = JSON.parse(event.data); waiting.get(message.id)?.(message); waiting.delete(message.id); };
const js = expression => new Promise((resolve, reject) => {
  const id = ++next;
  waiting.set(id, message => message.result?.exceptionDetails || message.error ? reject(new Error(JSON.stringify(message.result?.exceptionDetails ?? message.error).slice(0, 600))) : resolve(message.result.result.value));
  socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
});
for (let i = 0; i < 30 && !await js("!!window.__TAURI_INTERNALS__?.invoke && document.readyState === 'complete'"); i++) await delay(500);
await js(`window.trial = { runs: {},
  begin(name, request, id) {
    const T = window.__TAURI_INTERNALS__, run = this.runs[name] = { began: performance.now(), events: 0, lines: [] };
    const channel = T.transformCallback(message => { run.events++; const line = message?.message?.line; if (line && run.lines.length < 20) run.lines.push(line); });
    T.invoke("daemon_request", { request, id, onEvent: "__CHANNEL__:" + channel }).then(v => { run.answer = { ok: v.ok, code: v.error?.code, native: v.error?.native?.code, message: v.error?.message, version: v.result?.app?.version, apps: v.result?.apps?.length }; }, e => { run.refused = String(e); })
      .finally(() => { run.ended = performance.now(); });
  },
  async stop(id) { const asked = performance.now(); return { heard: await window.__TAURI_INTERNALS__.invoke("cancel_request", { id }).catch(String), ms: Math.round(performance.now() - asked), asked }; },
}; 0`);
const run = name => js(`trial.runs[${JSON.stringify(name)}]`);
const settled = async (name, ms) => { for (const end = Date.now() + ms; Date.now() < end; await delay(100)) { const now = await run(name); if (now.ended) return now; } return await run(name); };
const begin = (name, request, id) => js(`trial.begin(${JSON.stringify(name)}, ${JSON.stringify(request)}, ${id}); 0`);
const short = one => ({ ...one.answer, refused: one.refused, seconds: one.ended ? Math.round((one.ended - one.began) / 100) / 10 : "still running", events: one.events });
const cancelled = one => one.answer?.code === "USAGE_INVALID" && one.answer.native === "CANCELLED";
await delay(5000); // the window's own first reads

{
  writeFileSync(file(".slow"), "");
  await begin("list", { op: "agent-apps" }, 901);
  await delay(2500);
  const stop = await js("trial.stop(901)"), end = await settled("list", 20_000), after = end.ended ? Math.round(end.ended - stop.asked) : undefined;
  say("a list, stopped after 2.5 s", { stop: { heard: stop.heard, ms: stop.ms }, endedAfterMs: after, ...short(end) });
  expect("a list that runs is stopped by its number", stop.heard === true && cancelled(end) && after < 1500, end);

  await begin("check", { op: "agent-apps", refresh: true }, 902);
  await delay(2500);
  const second = await js("trial.stop(902)"), checked = await settled("check", 30_000), later = checked.ended ? Math.round(checked.ended - second.asked) : undefined;
  say("Check again, stopped after 2.5 s", { stop: { heard: second.heard, ms: second.ms }, endedAfterMs: later, ...short(checked) });
  expect("Check again is stopped by its number", second.heard === true && cancelled(checked) && later < 5000, checked);
}
{
  await begin("watch", { op: "status-watch" }, 903);
  await delay(600);
  const stop = await js("trial.stop(903)"), end = await settled("watch", 3000);
  say("a status watch, stopped after 0.6 s", { stop: { heard: stop.heard, ms: stop.ms }, endedAfterMs: end.ended ? Math.round(end.ended - stop.asked) : undefined, ...short(end) });
  expect("a status watch is stopped by its number", stop.heard === true && cancelled(end), end);
}
{
  // The number of a stopped install, used again while the installer is still being ended.
  await begin("install", { op: "agent-app-install", name: "codex" }, 904);
  for (let i = 0; i < 100 && !(await run("install")).lines.length; i++) await delay(200);
  await delay(1500);
  const both = await js(`(async () => { const stop = trial.stop(904); await new Promise(r => setTimeout(r, 30)); trial.begin("again", { op: "agent-apps" }, 904); const first = await stop; await new Promise(r => setTimeout(r, 100)); return { first, again: trial.runs.again }; })()`);
  const install = await settled("install", 15_000), again = await run("again");
  say("an install, stopped after 1.5 s", { stop: { heard: both.first.heard, ms: both.first.ms }, endedAfterMs: install.ended ? Math.round(install.ended - both.first.asked) : undefined, ...short(install) });
  expect("the install is stopped", cancelled(install), install);
  if (!again.refused) {
    await delay(500);
    const stop = await js("trial.stop(904)"), end = await settled("again", 15_000);
    say("the second request with that number", { stop: { heard: stop.heard }, ...short(end) });
  } else say("the second request with that number", { refused: again.refused });
  expect("its number is refused until it has ended", /already in use/.test(again.refused ?? ""), again);
  await begin("next", { op: "agent-apps" }, 904);
  await delay(2000);
  const stop = await js("trial.stop(904)"), end = await settled("next", 15_000);
  expect("  and then stands for the next request", stop.heard === true && cancelled(end), { stop, end });
  rmSync(file(".slow"));
}
{
  await begin("service", { op: "install" }, 905);
  const service = await settled("service", 120_000);
  say("the background service is set up", short(service));
  await begin("rows", { op: "agent-apps" }, 906);
  say("the list through the service", short(await settled("rows", 60_000)));
  await begin("update", { op: "agent-app-update", name: "claude" }, 907);
  for (let i = 0; i < 300 && !existsSync(file(".update-started")) && !(await run("update")).ended; i++) await delay(200);
  await delay(1000);
  const stop = await js("trial.stop(907)"), end = await settled("update", 20_000);
  writeFileSync(file(".release-update"), "");
  await delay(5000);
  const version = readFileSync(file(".claude-version"), "utf8").trim();
  say("an update the service runs, stopped after 1 s", { stop: { heard: stop.heard, ms: stop.ms }, endedAfterMs: end.ended ? Math.round(end.ended - stop.asked) : undefined, ...short(end), lines: end.lines, versionAfterwards: version });
  expect("an update that is called stopped does not finish later", existsSync(file(".update-started")) && cancelled(end) && version.startsWith("1.0.0"), { end, version });
}
await js("window.__TAURI_INTERNALS__.invoke('quit_app').catch(String)").catch(() => {});
spawnSync("taskkill.exe", ["/F", "/IM", "cotal-desktop.exe"]);
console.log(bad.length ? `${old ? "SEEN" : "BAD"} ${bad.length}` : "every check passed");
process.exit(bad.length && !old ? 1 : 0);
