/** Run in a disposable Ubuntu user session, with both packages built by build-daemon-upgrade-fixture.mjs. */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { createSuite } from "./sentinel.mjs";

if (process.argv.includes("--skip-native")) skipSuite("daemon move keeps agents: native execution disabled for this run");

const uid = process.getuid?.();
if (process.platform !== "linux" || uid === undefined || !existsSync("/run/systemd/system") || !existsSync(`/run/user/${uid}/bus`))
  skipSuite("daemon move keeps agents: real Linux systemd user session required");
const runtime = `/run/user/${uid}`;
const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
const env = { ...ambient, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
if (spawnSync("/usr/bin/systemctl", ["--user", "show-environment"], { env, stdio: "ignore", timeout: 5000 }).status !== 0)
  skipSuite("daemon move keeps agents: the real systemd user manager did not answer");

const { check, finish } = createSuite();
const unused = spawnSync("/usr/bin/systemctl", ["--user", "show", "-p", "LoadState", "--value", "cotal-daemon.service"], { env, encoding: "utf8", timeout: 5000 });
if (existsSync(`${runtime}/cotal/daemon.sock`) || unused.stdout?.trim() !== "not-found")
  throw new Error("Use a disposable systemd user with no default Cotal service or endpoint.");
const fixture = process.env.COTAL_DAEMON_UPGRADE_FIXTURE;
const arms = ["control", "normal", "equal", "restore", "busy", "cut", "killed", "line-changed", "before-unit", "between-files", "manager-gone"];
const selected = process.argv.find(arg => arg.startsWith("--arm="))?.slice(6);
if (selected && !arms.includes(selected)) throw new Error(`Unknown move arm: ${selected}`);
for (const arm of selected ? [selected] : arms) {
  if (!fixture || !["0.151.2", "0.151.3"].every(version => existsSync(`${fixture}/cotal-ai-${version}.tgz`))) {
    check(`MOVE ${arm}: NOT REACHED`, false, "Set COTAL_DAEMON_UPGRADE_FIXTURE to the built two-version fixture.");
    continue;
  }
  const entry = fileURLToPath(new URL("./daemon-service-connect.smoke.ts", import.meta.url));
  const run = spawn(process.execPath, [...process.execArgv, entry, "--upgrade-repro", "--retain-hosted-repro", "--real-manager-units", `--repair-move-arm=${arm}`],
    { env: { ...env, COTAL_DAEMON_UPGRADE_FIXTURE: fixture }, stdio: ["ignore", "pipe", "inherit"], timeout: 720_000 });
  let output = "";
  run.stdout.on("data", chunk => { process.stdout.write(chunk); output = (output + String(chunk)).slice(-32_768); });
  const [exit] = await once(run, "close");
  check(`MOVE ${arm}: verified hosted result`, exit === 0 && output.includes(`✓ MOVE ${arm}: installation`), `fixture exit ${exit}`);
}
finish();
