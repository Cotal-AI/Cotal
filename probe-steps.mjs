// When each line of an update appears, and which programs run in the meantime (names only).
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
const [root, from] = process.argv.slice(2), cli = join(root, "dist", "cotal.js");
const env = { ...process.env, DO_NOT_TRACK: "1" };
async function run(label, ...args) {
  const at = Date.now(), t = () => ((Date.now() - at) / 1000).toFixed(1).padStart(6);
  console.log(`\n=== cotal ${args.join(" ")}`);
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let quiet = 0, last = Date.now();
  const line = text => { for (const l of text.split(/\r?\n/)) if (l.trim()) { const gap = Date.now() - last; last = Date.now(); console.log(`${t()} s ${gap > 5000 ? `(+${(gap / 1000).toFixed(0)} s)` : ""} ${l.slice(0, 170)}`); } };
  child.stdout.setEncoding("utf8").on("data", line); child.stderr.setEncoding("utf8").on("data", line);
  const seen = new Map();
  const look = setInterval(() => {
    const ps = process.platform === "win32" ? spawnSync("tasklist", ["/fo", "csv", "/nh"], { encoding: "utf8" }).stdout.split("\n").map(l => l.split('","').map(c => c.replaceAll('"', ""))).filter(c => /^(node|npm|cmd|powershell|MsMpEng|icacls|whoami|tar)/i.test(c[0] ?? "")).map(c => `${c[0]}:${c[1]}`) : [];
    for (const p of ps) { const s = seen.get(p) ?? { first: Date.now(), last: 0 }; s.last = Date.now(); seen.set(p, s); }
  }, 1000);
  const code = await new Promise(resolve => child.once("close", resolve)); clearInterval(look);
  console.log(`${t()} s exit ${code}`);
  for (const [p, s] of seen) if (s.last - s.first > 3000 && !/MsMpEng/.test(p)) console.log(`      ${p.padEnd(24)} from ${((s.first - at) / 1000).toFixed(0)} s to ${((s.last - at) / 1000).toFixed(0)} s`);
  console.log(`      programs started: ${seen.size}`);
}
await run("seed", "ext", "seed");
await run("add", "ext", "add", `@cotal-ai/tmux@${from}`);
await run("update", "update", "--self");
