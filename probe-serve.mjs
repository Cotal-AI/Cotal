// The scheduled task's own entry, started the way the task starts it: with the PATH as it is stored, then with no usable entry in it.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
const local = process.env.LOCALAPPDATA, env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
const reg = (...args) => execFileSync("reg.exe", args, { encoding: "utf8" });
async function start(label) {
  const child = spawn(process.execPath, ["bin/dist/daemon-native.js", "daemon", "serve"], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = ""; for (const pipe of [child.stdout, child.stderr]) pipe.on("data", data => { out += data; });
  const code = await Promise.race([new Promise(resolve => child.once("exit", resolve)), new Promise(resolve => setTimeout(() => resolve("still running after 45 s"), 45_000))]);
  console.log(`${process.argv[2]}, ${label}: the service process: ${typeof code === "string" ? code : `ended with ${code}`}`);
  console.log(out.slice(0, 1500));
  child.kill();
}
await start("the PATH as it is stored");
const places = ["HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "HKCU\\Environment"];
const kept = places.map(key => { try { return /Path\s+REG_\w+\s+(.*)/i.exec(reg("query", key, "/v", "Path").replaceAll("\r", ""))?.[1]; } catch { return undefined; } });
try {
  for (const key of places) reg("add", key, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", "%COTAL_NOT_SET%\\bin;\\apps", "/f");
  await start("no usable entry");
} finally { places.forEach((key, i) => { if (kept[i] !== undefined) reg("add", key, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", kept[i], "/f"); }); }
const dir = join(local, "Cotal", "daemon");
if (existsSync(dir)) for (const file of readdirSync(dir).filter(name => name.endsWith(".log"))) console.log(`--- ${file}\n${readFileSync(join(dir, file), "utf8").slice(0, 3000)}`);
process.exit(0);
