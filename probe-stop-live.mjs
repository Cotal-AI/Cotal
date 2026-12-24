// Trial, not for merge: a background service that has stopped answering, with the published CLI and then with this change.
import { execFile, spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const [version, overlay] = process.argv.slice(2);
const win = process.platform === "win32";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))); env.DO_NOT_TRACK = "1";
const say = (name, value) => console.log(`PROBE ${name}: ${JSON.stringify(value)}`);
const sh = (file, args) => spawnSync(file, args, { env, encoding: "utf8", shell: win, stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 });
const root = sh("npm", ["root", "-g"]).stdout.trim(), pkg = join(root, "cotal-ai"), entry = join(pkg, "dist", "cotal.js");
if (!existsSync(entry)) throw new Error(`cotal-ai is not installed in ${root}`);
const cotal = (args, input) => new Promise(resolve => {
  const began = Date.now();
  const child = execFile(process.execPath, [entry, ...args], { env, windowsHide: true, timeout: 240_000, maxBuffer: 1 << 24 }, (error, stdout, stderr) => {
    let reply = {}; try { reply = JSON.parse(stdout.trim().split("\n").at(-1)); } catch { try { reply = JSON.parse(stdout); } catch { /* plain */ } }
    resolve({ exit: error ? error.code ?? error.signal : 0, seconds: Math.round((Date.now() - began) / 100) / 10, result: reply.result, error: reply.error && { code: reply.error.code, message: reply.error.message, cause: reply.error.cause ?? reply.error.native }, stderr: stderr.trim().slice(0, 400) });
  });
  child.stdin.end(input ?? "");
});
const bridge = body => cotal(["daemon", "desktop"], `${JSON.stringify(body)}\n`);
const alive = pid => { try { process.kill(pid, 0); return !(process.platform === "linux" && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))); } catch { return false; } };
const freeze = pid => {
  if (!win) return process.kill(pid, "SIGSTOP");
  const script = `Add-Type -Name N -Namespace P -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);'; exit [P.N]::NtSuspendProcess((Get-Process -Id ${pid}).Handle)`;
  const done = spawnSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8" });
  if (done.status !== 0) throw new Error(`could not suspend: ${done.status} ${done.stderr}`);
};
const ready = async () => {
  let last;
  for (let attempt = 0; attempt < 60; attempt++) { last = await bridge({ op: "status" }); if (last.result?.state === "ready" && last.result.pid) return last.result.pid; await delay(2000); }
  throw new Error(`the service did not become ready: ${JSON.stringify(last)}`);
};
const bad = [];
const expect = (name, ok, detail) => { console.log(`${ok ? "ok  " : "BAD "} ${name}`); if (!ok) { bad.push(name); say(name, detail); } };

const installed = await cotal(["daemon", "install", "--json"]);
say("install", { exit: installed.exit, error: installed.error });
let pid = await ready();
say("service", { version, platform: process.platform, pid });

// The published version, as people have it today.
freeze(pid);
const before = await cotal(["daemon", "stop", "--yes", "--json"]);
say("published terminal stop of a frozen service", before);
const beforeAsk = await bridge({ op: "stop" });
say("published app stop of a frozen service", beforeAsk);
expect("reproduced: the published stop leaves the frozen service running", before.exit !== 0 && alive(pid), before);
if (alive(pid)) { if (win) spawnSync("taskkill.exe", ["/F", "/T", "/PID", String(pid)]); else process.kill(pid, "SIGKILL"); }
await delay(3000);

for (const part of ["bin", "cli"]) {
  const to = part === "bin" ? join(pkg, "dist") : [join(pkg, "node_modules", "@cotal-ai", "cli", "dist"), join(root, "@cotal-ai", "cli", "dist")].find(existsSync);
  if (!to) throw new Error("the CLI package was not found");
  cpSync(join(overlay, part), to, { recursive: true, force: true });
}
await cotal(["daemon", "start", "--json"]);
pid = await ready();

for (const [name, frozen, stop] of [
  ["terminal stop of a frozen service", true, () => cotal(["daemon", "stop", "--yes", "--json"])],
  ["app stop of a frozen service", true, async () => { const asked = await bridge({ op: "stop" }); say("the app's question", asked); expect("the app says that the agents could not be read", asked.result?.state === "needs-confirm" && asked.result.unread === true, asked); return bridge({ op: "stop", confirm: true, agents: [] }); }],
  ["terminal stop of a working service", false, () => cotal(["daemon", "stop", "--yes", "--json"])],
  ["app stop of a working service", false, () => bridge({ op: "stop", confirm: true, agents: [] })],
]) {
  if (frozen) freeze(pid);
  const stopped = await stop();
  say(name, stopped);
  expect(`${name}: stopped`, stopped.exit === 0 && stopped.result?.state === "stopped" && !alive(pid), stopped);
  expect(`${name}: automatic start is off`, stopped.result?.autostart === undefined || stopped.result.autostart === "off", stopped);
  // Windows starts the service every minute while automatic start is on; systemd and launchd restart it within seconds.
  await delay(win ? 75_000 : 20_000);
  const after = await cotal(["daemon", "status", "--json"]);
  expect(`${name}: it stays stopped, and status says who stopped it`, after.exit !== 0 && /You stopped the background service/.test(after.error?.message ?? ""), after);
  const started = await cotal(["daemon", "start", "--json"]);
  expect(`${name}: it starts again`, started.exit === 0, started);
  pid = await ready();
}
const removed = await cotal(["daemon", "uninstall", "--yes", "--json"]);
say("uninstall", { exit: removed.exit, error: removed.error });
console.log(bad.length ? `BAD ${bad.length}` : "every check passed");
process.exit(bad.length ? 1 : 0);
