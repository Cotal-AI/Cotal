// Subprocess fixture only: stands in for systemd-run and systemctl, and never touches systemd.
// Called as `node worker-swap-tool.mjs <config file> <systemd-run|systemctl> <arguments>`: the owner starts it
// with a filtered environment, so the configuration travels in the command line. The first unit it is asked
// to start is the serving worker ("from"), the second the replacement ("next").
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const [configFile, tool, ...rest] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configFile, "utf8"));
const args = rest.filter(arg => arg !== "--user" && arg !== "--no-ask-password");
const read = () => (existsSync(config.units) ? JSON.parse(readFileSync(config.units, "utf8")) : {});
const invocation = unit => createHash("sha256").update(unit).digest("hex").slice(0, 32);
const alive = pid => {
  try { return !/^\S+ \(.+\) [ZX] /s.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
};
// The start time of a process: null when it is gone, undefined when it cannot be read.
function startToken(pid) {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[19]; }
  catch (error) { return error.code === "ENOENT" ? null : undefined; }
}
const same = info => Boolean(info) && info.start !== undefined && startToken(info.pid) === info.start;
// A worker is signalled only while the pid still carries the start time recorded when it was spawned.
function release(info) {
  const now = startToken(info.pid);
  if (now === null) return;
  const reason = now === undefined || info.start === undefined ? "token-unreadable" : now !== info.start ? "token-changed" : undefined;
  if (reason) appendFileSync(config.leftovers, `LEFTOVER worker-swap unit=${info.role} reason=${reason}\n`);
  else process.kill(info.pid, "SIGKILL");
}
const group = pid => /^0::(\/[^\r\n]*)\n?$/.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1] ?? "";

// The owner hands a worker its ticket in a private EnvironmentFile that the service manager reads.
function environmentFrom(properties) {
  const property = properties.find(arg => arg.startsWith("--property=EnvironmentFile="));
  if (!property) return {};
  const file = property.slice("--property=EnvironmentFile=".length).replace(/\\([\\*?[\]])/g, "$1");
  const found = {};
  for (const [, name, value] of readFileSync(file, "utf8").matchAll(/^([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\[\s\S])*)"$/gm)) found[name] = value.replace(/\\([\s\S])/g, "$1");
  return found;
}

if (tool === "systemd-run") {
  const unit = args.find(arg => arg.startsWith("--unit="))?.slice("--unit=".length);
  if (!unit) process.exit(64);
  const known = read();
  const role = Object.keys(known).length === 0 ? "from" : "next";
  const split = args.indexOf("--");
  const child = spawn(process.execPath, [config.worker], {
    detached: true, stdio: "ignore",
    env: { ...process.env, ...environmentFrom(split < 0 ? args : args.slice(0, split)), INVOCATION_ID: invocation(unit), SWAP_ROLE: role, SWAP_CONFIG: configFile },
  });
  child.unref();
  known[unit] = { pid: child.pid, role, start: startToken(child.pid) ?? undefined };
  writeFileSync(config.units, JSON.stringify(known));
  process.exit(0);
}

const verb = args[0];
const unit = args.at(-1);
const info = read()[unit];
const running = same(info) && alive(info.pid);
if (verb === "show") {
  const wanted = (args.find(arg => arg.startsWith("--property=")) ?? "").slice("--property=".length).split(",").filter(Boolean);
  const values = {
    MainPID: running ? String(info.pid) : "0",
    ControlGroup: running ? group(info.pid) : "",
    Transient: "yes",
    InvocationID: invocation(unit),
    LoadState: running ? "loaded" : "not-found",
    ActiveState: running ? "active" : "inactive",
    Job: "",
  };
  for (const name of wanted) console.log(`${name}=${values[name] ?? ""}`);
  process.exit(0);
}
if (verb === "stop") {
  if (config.scenario === "refused-stop" && info?.role === "next") {
    console.error("scripted refusal to stop");
    process.exit(1);
  }
  if (info) release(info);
  process.exit(0);
}
process.exit(0);
