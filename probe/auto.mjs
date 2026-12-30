// Trial, not for merge: the released app on a Mac updates itself while its window is closed. The person opens the window in the middle of it. What does it say, and which buttons does it show?
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
const { CASE, NEW } = process.env, app = "/Applications/Cotal.app", tool = `${app}/Contents/Resources/bin/cotal`, hostPort = 18080, host = `http://127.0.0.1:${hostPort}`, pics = join(process.env.RUNNER_TEMP, "pics");
const execute = promisify(execFile), home = homedir(), begun = Date.now(), at = (now = Date.now()) => `${((now - begun) / 1000).toFixed(1)}s`;
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:COTAL_|ANTHROPIC_|OPENAI_)/i.test(name)));
let bad = 0; const say = (...all) => console.log(at(), ...all), mark = (ok, text) => { if (!ok) bad++; say(ok ? "ok  " : "BAD ", text); };
const run = async (file, args, more = {}) => { try { return { code: 0, ...(await execute(file, args, { env, timeout: 300_000, maxBuffer: 16e6, cwd: home, ...more })) }; } catch (error) { return { code: error.code ?? "none", stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") }; } };
const cotal = (args, more) => run(tool, args, more), one = text => String(text).replace(/\s+/g, " ").trim(), json = text => { try { return JSON.parse(text); } catch { return undefined; } };
const ask = async name => (await fetch(`${host}/__trial/${name}`, { signal: AbortSignal.timeout(5_000) })).json();
async function until(observe, ms, message) { const end = Date.now() + ms; do { const got = await observe(); if (got) return got; await delay(200); } while (Date.now() < end); throw new Error(message); }
function bridge(request, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(tool, ["daemon", "desktop"], { env, stdio: ["pipe", "pipe", "ignore"] }), timer = setTimeout(() => { child.kill(); reject(new Error("the bridge didn't answer")); }, timeout); let rest = "";
    child.stdin.on("error", () => {}); child.once("error", reject); child.once("close", () => { clearTimeout(timer); reject(new Error("the bridge ended without a result")); });
    child.stdout.on("data", chunk => { rest += chunk; const lines = rest.split("\n"); rest = lines.pop(); for (const line of lines) { const frame = json(line); if (frame?.event === "result") { clearTimeout(timer); child.stdin.end(); resolve(frame); } } });
    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}
const version = async () => one((await run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", `${app}/Contents/Info.plist`])).stdout);
const status = async () => json((await cotal(["daemon", "status", "--json"], { timeout: 60_000 })).stdout)?.result;
const short = r => r ? `service ${r.version} pid ${r.pid} ${(r.managers ?? []).map(m => `${m.space}:${m.state}/${m.managerVersion ?? "?"}`).join(" ")}` : "no answer";
let shots = 0; const picture = async name => { await run("/usr/sbin/screencapture", ["-x", "-t", "jpg", join(pics, `${String(++shots).padStart(3, "0")}-${at()}-${name}.jpg`)]); };
mkdirSync(pics, { recursive: true });
const server = spawn(process.execPath, ["--import", "tsx", "bin/smoke/probe-host.ts", join(process.env.RUNNER_TEMP, "host"), String(hostPort)], { cwd: process.env.GITHUB_WORKSPACE, env, stdio: "ignore" });
let reader;
try {
  await until(async () => await ask("state").catch(() => undefined), 180_000, "the host didn't start"); say("the host answers; installed:", await version());
  let got = await cotal(["daemon", "install", "--json"]); say("the service is set up:", got.code, one(got.stdout + got.stderr).slice(0, 300));
  const first = await ask("state"), login = cotal(["daemon", "login", "--idp", `${host}/api/auth`, "--no-browser", "--json"], { timeout: 120_000 });
  await until(async () => (await ask("state")).codes === first.codes + 1, 60_000, "no code for the sign-in"); await ask("approve"); got = await login; say("signed in:", got.code, one(got.stdout + got.stderr).slice(0, 200));
  say("the space is turned on:", one(JSON.stringify(await bridge({ op: "setup", space: "rocket-trial", idp: `${host}/api/auth` }, 180_000))).slice(0, 200));
  await until(async () => (await status())?.managers?.some(m => m.state === "answering"), 180_000, "the space never answered"); say("before:", short(await status()));
  if (CASE === "background-off") { const uid = process.getuid(); got = await run("/bin/launchctl", ["disable", `gui/${uid}/ai.cotal.daemon`]); say("the service may not start in the background any more:", got.code, one(got.stderr)); }
  reader = spawn(join(process.env.RUNNER_TEMP, "ax"), ["900"], { stdio: ["ignore", "pipe", "inherit"] });
  const seen = []; let rest = ""; reader.stdout.on("data", chunk => { rest += chunk; const lines = rest.split("\n"); rest = lines.pop(); for (const line of lines) { const o = json(line); if (!o) continue; seen.push(o); say(o.trusted !== undefined ? `may read windows: ${o.trusted}` : `window: app ${o.app || "none"}, ${o.windows} open${o.windows ? ` | ${one(o.words)} | BUTTONS ${one(o.buttons)}` : ""}`.slice(0, 1500)); } });
  await run("/usr/bin/open", ["-a", app, "--args", "--background"]); say("the app runs without a window");
  const old = await until(() => seen.findLast(o => o.app)?.app, 30_000, "the app never ran");
  await until(async () => await version() === NEW, 420_000, "the app never updated itself"); const swapped = Date.now(); say(`the files of ${NEW} are there`);
  await until(() => { const now = seen.at(-1)?.app; return now && now !== old; }, 60_000, "the new app never started"); say(`the new app runs, ${Date.now() - swapped} ms after its files`);
  await run("/usr/bin/open", ["-a", app]); const opened = Date.now(); say("the person opens the window");
  const until2 = Date.now() + (CASE === "background-off" ? 240_000 : 200_000); let ready = 0;
  while (Date.now() < until2) { await picture("window"); const r = await status(); if (!ready && r?.version === NEW && r.managers?.some(m => m.state === "answering" && m.managerVersion === NEW)) { ready = Date.now(); say(`the space works again ${ready - swapped} ms after the files: ${short(r)}`); } await delay(300); }
  say("at the end:", short(await status()));
  const shown = seen.filter(o => o.windows); mark(shown.length > 0, "the window was read");
  const nav = /^(Home|Agent apps|Settings|\(AX\w*\)|)$/i, during = shown.filter(o => o.at >= opened && (!ready || o.at <= ready)).map(o => ({ at: o.at, words: one(o.words), buttons: String(o.buttons).split(" · ").map(one).filter(b => !nav.test(b)) }));
  for (const o of during) say(`   ${((o.at - swapped) / 1000).toFixed(1)} s after the files: buttons [${o.buttons.join(" | ")}]`);
  if (CASE !== "background-off") mark(ready > 0, "the space works again by itself");
} catch (error) { bad++; say("BAD ", error.stack); await picture("end"); } finally { reader?.kill(); server.kill(); }
const log = join(home, ".cotal", "daemon", "daemon.log"); if (existsSync(log)) readFileSync(log, "utf8").split("\n").slice(-60).forEach(line => console.log("log", line.slice(0, 300)));
say(`RESULT ${CASE} ${bad ? `${bad} BAD` : "OK"}`); process.exit(bad ? 1 : 0);
