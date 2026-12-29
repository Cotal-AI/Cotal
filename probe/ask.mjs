// Trial: how long Pi takes to answer the list of models on a machine that has never run it. Same start and question as Cotal's, without a limit of 6 s.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir, cpus } from "node:os";
import { join, delimiter } from "node:path";
const windows = process.platform === "win32", folder = join(homedir(), ".pi", "agent", "bin");
const named = windows ? ["pi.exe", "pi.cmd"] : ["pi"], found = [folder, ...(process.env.PATH ?? process.env.Path).split(delimiter)].flatMap(dir => named.map(name => join(dir, name))).find(path => existsSync(path));
console.log("pi at", found, "| cores", cpus().length, "| folder", existsSync(folder) ? readdirSync(folder).join(" ") : "none");
const once = (label) => new Promise(done => {
  const from = performance.now(), shell = windows && found.endsWith(".cmd");
  const child = spawn(shell ? `"${found}"` : found, ["--mode", "rpc", "--no-session", "--offline"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell });
  let text = "", first;
  const timer = setTimeout(() => { child.kill("SIGKILL"); done(`${label}: no answer in 120 s`); }, 120_000);
  child.stdout.on("data", chunk => {
    first ??= performance.now() - from; text += chunk;
    const line = text.split("\n").find(row => row.includes('"cotal-1"') && row.includes('"response"'));
    if (!line) return;
    clearTimeout(timer); const took = performance.now() - from; child.stdin.end(); child.kill("SIGTERM");
    let models; try { models = JSON.parse(line).data?.models?.length; } catch { models = "?"; }
    child.once("close", () => done(`${label}: answered after ${Math.round(took)} ms, ${models} models${took > 6000 ? "  OVER 6 s" : ""}`));
  });
  child.on("error", error => { clearTimeout(timer); done(`${label}: ${error.message}`); });
  child.stdin.write(JSON.stringify({ type: "get_available_models", id: "cotal-1" }) + "\n");
});
for (const label of ["first", "second", "third"]) console.log("RESULT", await once(label));
process.exit(0);
