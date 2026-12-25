// Trial, not for merge: the installed app writes down why a hung service did not start again.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const root = [join(process.env.LOCALAPPDATA, "Programs", "Cotal"), join(process.env.LOCALAPPDATA, "Cotal")].find(dir => existsSync(join(dir, "cotal-desktop.exe")));
let patched = 0;
for (const file of readdirSync(root, { recursive: true }).map(String).filter(file => /daemon\\service-manage\.js$/.test(file))) {
  const at = join(root, file), text = readFileSync(at, "utf8"), next = text.replace(/(catch \((\w+)\) \{\s*)(throw restartFailure\("The background service was stopped)/, `$1process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(resolve("cause.txt"))}, new Date().toISOString() + " CAUSE " + ($2.stack ?? $2) + " <- " + ($2.cause?.stack ?? $2.cause) + "\\n"); $3`);
  if (next !== text) { writeFileSync(at, next); patched++; }
}
for (const file of readdirSync(root, { recursive: true }).map(String).filter(file => /daemon\\install-native-run\.js$/.test(file))) {
  const at = join(root, file), text = readFileSync(at, "utf8"), next = text.replace(/(\n\s*)(if \(result\.error \|\| result\.signal\) \{)/, `$1process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(resolve("natives.txt"))}, new Date(started).toISOString() + " " + process.pid + " " + (Date.now() - started) + " ms " + basename(file) + " " + (basename(file) === "powershell.exe" ? (env?.COTAL_DAEMON_TASK_INSTANCES ?? "") : args.slice(0, 1).concat(args.slice(-1)).join(" ").slice(0, 60)) + (result.error ? " " + result.error.code : "") + (basename(file) === "powershell.exe" ? " " + String(result.stdout).replace(/"(arguments|execute|workingDirectory|userId)":"[^"]*",?/g, "").slice(0, 160).trim() : "") + "\\n");$1$2`);
  if (next !== text) { writeFileSync(at, next); patched++; }
}
console.log(`patched ${patched}`);
