import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (process.platform !== "win32") { console.log("not Windows"); process.exit(0); }
const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? "C:\\Windows\\Temp", "plain-"));
const file = (name: string) => join(dir, name);
writeFileSync(file("run.cmd"), [
  "@echo off", `cd /d "${process.cwd()}"`, `set PATH=${process.env.PATH}`, `%SystemRoot%\\System32\\whoami.exe /groups > "${file("groups.txt")}" 2>&1`, `%SystemRoot%\\System32\\whoami.exe /priv > "${file("priv.txt")}" 2>&1`,
  `node --import tsx packages/workspace/smoke/win32-work-closure.smoke.ts > "${file("out.txt")}" 2>&1`, `echo exit=%errorlevel% > "${file("done.txt")}"`, "",
].join("\r\n"));
const started = spawnSync("runas", ["/trustlevel:0x20000", `cmd /c "${file("run.cmd")}"`], { encoding: "utf8", windowsVerbatimArguments: false });
console.log("runas", started.status, started.stdout, started.stderr);
const until = Date.now() + 8 * 60_000;
while (!existsSync(file("done.txt")) && Date.now() < until) await new Promise((done) => setTimeout(done, 1_000));
for (const name of ["groups.txt", "priv.txt"]) if (existsSync(file(name))) console.log(readFileSync(file(name), "utf8").split(/\r?\n/).filter((line) => /Administrators|Mandatory|Se\w+Privilege|ERROR/.test(line)).join("\n") || `${name}: no such line`);
if (existsSync(file("out.txt"))) console.log(readFileSync(file("out.txt"), "utf8").slice(-6000));
console.log(existsSync(file("done.txt")) ? readFileSync(file("done.txt"), "utf8") : "did not end");
process.exit(existsSync(file("done.txt")) && /exit=0/.test(readFileSync(file("done.txt"), "utf8")) ? 0 : 1);
