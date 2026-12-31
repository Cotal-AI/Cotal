import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const [mode, marker, profile] = process.argv.slice(2);
if (mode === "writer") {
  const parent = process.ppid;
  process.on("SIGTERM", () => void (async () => {
    while (process.ppid === parent) await delay(10);
    await delay(150);
    writeFileSync(`${profile}/final-write`, "complete");
    writeFileSync(marker, "finished after wrapper exit");
    process.exit(0);
  })());
  writeFileSync(`${marker}.ready`, "ready");
  setInterval(() => {}, 1000);
} else {
  process.on("SIGTERM", () => process.exit(0));
  const child = spawn(process.execPath, [import.meta.filename, "writer", marker, profile], { stdio: "ignore" });
  while (!existsSync(`${marker}.ready`)) await delay(10);
  const browser = spawn(mode, process.argv.slice(5), { stdio: "inherit" });
  browser.once("exit", code => { child.kill("SIGTERM"); process.exit(code ?? 1); });
}
