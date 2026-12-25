// Trial, not for merge: Restart of the installed Windows app's service while it hangs, with the cause of a failed start.
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const root = [join(process.env.LOCALAPPDATA, "Programs", "Cotal"), join(process.env.LOCALAPPDATA, "Cotal")].find(dir => existsSync(join(dir, "cotal-desktop.exe")));
const files = readdirSync(root, { recursive: true }).map(String);
const node = join(root, files.find(file => /(^|\\)node\.exe$/.test(file))), entry = join(root, files.find(file => /dist\\cotal\.js$/.test(file) && !/node_modules\\cotal-ai\\node_modules/.test(file)));
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key.toUpperCase() !== "PSMODULEPATH")), DO_NOT_TRACK: "1" };
const zero = Date.now(), at = () => ((Date.now() - zero) / 1000).toFixed(1).padStart(6), log = resolve("probe.log"), daemonLog = join(process.env.LOCALAPPDATA, "Cotal", "daemon", "daemon.log");
let seen = 0;
const said = () => { const text = existsSync(daemonLog) ? readFileSync(daemonLog, "utf8") : ""; const fresh = text.slice(seen <= text.length ? seen : 0); seen = text.length; for (const line of fresh.split("\n").filter(Boolean)) console.log(`       | ${line.slice(0, 300)}`); };
const ask = (body, title) => new Promise(done => {
  rmSync(log, { force: true });
  const from = Date.now(), child = spawn(node, [`--require=${resolve("probe-pre.cjs")}`, entry, "daemon", "desktop"], { env: { ...env, PROBE_LOG: log }, windowsHide: true });
  let out = "", err = ""; child.stdout.on("data", d => { out += d; }); child.stderr.on("data", d => { err += d; });
  child.on("exit", code => { console.log(`${at()} == ${title}: ${Date.now() - from} ms, exit ${code} ${out.slice(-600).trim()}\n${err.slice(0, 3000)}`); if (existsSync(log)) console.log(readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => `     ${line}`).join("\n")); said(); done(out); });
  child.stdin.write(`${JSON.stringify(body)}\n`); child.stdin.end();
});
const freeze = () => console.log(`${at()} frozen: ${execFileSync("powershell.exe", ["-NoProfile", "-File", "probe-freeze.ps1"], { encoding: "utf8", env }).trim().replace(/\s+/g, " ")}`);
// The window asks all the time, also while the service hangs and while it is restarted.
let asking = true; const counts = {};
const poll = async (body, every) => { while (asking) { await new Promise(done => { const child = spawn(node, [entry, "daemon", "desktop"], { env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }); let out = ""; child.stdout.on("data", d => { out += d; }); child.on("exit", () => { const key = `${body.op} ${/"ok":true/.test(out) ? "ok" : /"code":"(\w+)"/.exec(out)?.[1] ?? "nothing"}`; counts[key] = (counts[key] ?? 0) + 1; done(); }); child.stdin.write(`${JSON.stringify(body)}\n`); child.stdin.end(); }); await delay(every); } };
const quiet = body => new Promise(done => { const child = spawn(node, [entry, "daemon", "desktop"], { env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }); let out = ""; child.stdout.on("data", d => { out += d; }); child.on("exit", () => done(out)); child.stdin.write(`${JSON.stringify(body)}\n`); child.stdin.end(); });
const restart = { op: "restart", confirm: true, agents: [] }, stop = { op: "stop", confirm: true, agents: [] };
await ask({ op: "install", acceptsPending: true }, "set up"); await delay(3000);
if (process.env.POLLS) for (const [body, every] of [[{ op: "status" }, 500], [{ op: "status" }, 900], [{ op: "service" }, 700], [{ op: "repair-plan" }, 1500]]) void poll(body, every);
if (process.env.LOOPS) {
  const burn = Array.from({ length: Number(process.env.BURN ?? 0) }, () => spawn(node, ["-e", "const {pbkdf2Sync}=require('node:crypto');for(;;)pbkdf2Sync('a','b',200000,64,'sha512')"], { windowsHide: true, stdio: "ignore" }));
  let failed = 0;
  for (let i = 1; i <= Number(process.env.LOOPS); i++) {
    freeze(); await delay(2000); const from = Date.now(), out = await quiet(restart);
    const ok = /"ok":true/.test(out), cause = existsSync("cause.txt") ? readFileSync("cause.txt", "utf8") : ""; rmSync("cause.txt", { force: true });
    console.log(`${at()} restart ${i}: ${ok ? "ok" : "FAILED"} after ${Date.now() - from} ms ${ok ? "" : out.slice(-400)}\n${cause}`);
    if (!ok) { failed++; await delay(5000); console.log(`   status: ${(await quiet({ op: "service" })).slice(-500)}`); console.log(`   start: ${(await quiet({ op: "start" })).slice(-400)}`); }
    await delay(3000);
  }
  for (const child of burn) child.kill();
  asking = false; console.log(`${failed} of ${process.env.LOOPS} failed; ${JSON.stringify(counts)}`);
  spawnSync("taskkill.exe", ["/F", "/IM", "cotal-desktop.exe"]); process.exit(0);
}
freeze(); await delay(process.env.WAIT ? Number(process.env.WAIT) : 5000);
await ask(restart, "restart of the hung service"); await ask({ op: "status" }, "status");
await ask({ op: "start" }, "start after it"); await delay(3000);
freeze(); await delay(5000);
await ask(stop, "stop of the hung service"); await ask({ op: "start" }, "start right after it"); await ask({ op: "status" }, "status");
await delay(3000); freeze(); await delay(5000);
await ask(restart, "restart of the hung service, once more"); await ask({ op: "status" }, "status");
await ask({ op: "remove-service", confirm: true, agents: [] }, "remove");
asking = false; console.log(JSON.stringify(counts)); if (existsSync("cause.txt")) console.log(readFileSync("cause.txt", "utf8"));
spawnSync("taskkill.exe", ["/F", "/IM", "cotal-desktop.exe"]);
process.exit(0);
