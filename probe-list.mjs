// Trial, not for merge: where the time of one list of agent apps goes, in the installed Windows app's own bridge.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
const root = [join(process.env.LOCALAPPDATA, "Programs", "Cotal"), join(process.env.LOCALAPPDATA, "Cotal")].find(dir => existsSync(join(dir, "cotal-desktop.exe")));
const files = readdirSync(root, { recursive: true }).map(String);
const node = files.find(file => /(^|\\)node\.exe$/.test(file)), entry = files.find(file => /dist\\cotal\.js$/.test(file) && !/node_modules\\cotal-ai\\node_modules/.test(file));
console.log("runtime:", node, entry);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key.toUpperCase() !== "PSMODULEPATH"));
const log = resolve("probe.log");
let extra = {};
const ask = (body, title) => {
  rmSync(log, { force: true });
  const from = Date.now(), r = spawnSync(join(root, node), [`--require=${resolve("probe-pre.cjs")}`, join(root, entry), "daemon", "desktop"], { env: { ...env, DO_NOT_TRACK: "1", PROBE_LOG: log, ...extra }, input: `${JSON.stringify(body)}\n`, encoding: "utf8", windowsHide: true });
  console.log(`== ${title}: ${Date.now() - from} ms, exit ${r.status} ${r.stdout.slice(-160).trim()} ${r.stderr.slice(0, 300)}`);
  if (existsSync(log)) console.log(readFileSync(log, "utf8").split("\n").map(line => `     ${line}`).join("\n"));
};
for (let i = 1; i <= 3; i++) ask({ op: "agent-apps" }, `the list with no service, ${i}`);
ask({ op: "status" }, "status with no service");
ask({ op: "install" }, "the service is set up");
for (let i = 1; i <= 3; i++) ask({ op: "agent-apps" }, `the list through the service, ${i}`);
ask({ op: "agent-apps", refresh: true }, "Check again through the service");
extra = { NODE_COMPILE_CACHE: resolve("compile-cache") };
for (let i = 1; i <= 4; i++) ask({ op: "agent-apps" }, `the list through the service, with Node's compile cache, ${i}`);
extra = {};
ask({ op: "status" }, "status"); ask({ op: "service" }, "service");
ask({ op: "restart", confirm: true, agents: [] }, "restart"); ask({ op: "stop", confirm: true, agents: [] }, "stop"); ask({ op: "start" }, "start"); ask({ op: "remove-service", confirm: true, agents: [] }, "remove");
