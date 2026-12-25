// What the service's PATH read does on a Windows computer, before and after. Trial, not for merge.
import { spawn, execFileSync } from "node:child_process";
const mod: any = await import("./bin/daemon/desktop-path.js");
const label = process.argv[2]!;
const read = async (limit?: number) => { const at = performance.now(); try { const r = label === "before" ? { path: await mod.windowsApplicationPath(limit, true), omittedRelativeEntries: [] } : mod.windowsApplicationPath(true); return `${Math.round(performance.now() - at)} ms, ${r.path.split(";").length} entries, left out ${JSON.stringify(r.omittedRelativeEntries)}`; } catch (e) { return `${Math.round(performance.now() - at)} ms, REFUSED: ${(e as Error).message}`; } };
const cold = await read(1_500);
console.log(`${label}: the first read on this computer, with the Manager's 1.5 s: ${cold}`);
for (let i = 2; i <= 4; i++) console.log(`${label}: read ${i}: ${await read(1_500)}`);
const busy = Array.from({ length: 24 }, () => spawn(process.execPath, ["-e", "const e = Date.now() + 60000; while (Date.now() < e);"], { stdio: "ignore" }));
await new Promise(r => setTimeout(r, 1500));
for (let i = 1; i <= 4; i++) console.log(`${label}: while the computer is busy, read ${i}: ${await read(1_500)}`);
for (const child of busy) child.kill();
await new Promise(r => setTimeout(r, 1000));
const reg = (...args: string[]) => execFileSync("reg.exe", args, { encoding: "utf8" });
const old = /Path\s+(REG_\w+)\s+(.*)/i.exec(reg("query", "HKCU\\Environment", "/v", "Path").toString().replaceAll("\r", ""));
const now = old ? old[2]! : "";
reg("add", "HKCU\\Environment", "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", `${now};%USERPROFILE%\\.local\\bin;C:\\Users\\Jos\u00e9\\bin;${"C:\\long\\folder\\name;".repeat(400)}%COTAL_NOT_SET%\\bin`, "/f");
const one = await read(30_000);
console.log(`${label}: with one entry Windows can't fill in: ${one}`);
if (label === "after") { const { path } = mod.windowsApplicationPath(true); console.log(`${path.includes("C:\\Users\\Jos\u00e9\\bin") && path.includes(`${process.env.USERPROFILE}\\.local\\bin`) ? "ok  " : "BAD "} other letters, filled in names and a PATH of ${path.length} characters`); }
