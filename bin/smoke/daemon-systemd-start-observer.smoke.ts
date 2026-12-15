import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSystemdDaemonUnit } from "../daemon/startup-recovery.js";

const root = mkdtempSync(join(tmpdir(), "start-observer-"));
const unit = `cotal-start-observer-${process.pid}.service`;
const script = join(root, "owner.cjs");
const control = (...args: string[]) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 5000 }).trim();
writeFileSync(script, `
  const { execFileSync } = require('node:child_process');
  const notify = (...args) => execFileSync('/usr/bin/systemd-notify', args);
  const step = (text) => notify('--status=' + text, 'EXTEND_TIMEOUT_USEC=95000000');
  step('Daemon worker 0.0.0: systemd started the worker process');
  setTimeout(() => step('Daemon worker 0.0.0: worker authenticated'), 45_000);
  setTimeout(() => notify('--ready', '--status=Daemon worker is ready'), 72_000);
  setInterval(() => {}, 1_000);
`);

try {
  // Register this one transient unit without starting it; the production caller submits the job.
  writeFileSync(join(root, unit), `[Service]\nType=notify\nNotifyAccess=all\nTimeoutStartSec=60\nExecStart=${process.execPath} ${script}\n`);
  control("link", join(root, unit));
  const paths = { lock: join(root, "daemon.lock"), state: root, socket: join(root, "daemon.sock") };
  const started = performance.now();
  await startSystemdDaemonUnit(paths, root, unit).catch(error => {
    console.log(`start caller after ${Math.round(performance.now() - started)} ms: ${error.message}`);
    console.log(control("show", "-p", "ActiveState,Result,StatusText", unit));
    throw error;
  });
  assert.ok(performance.now() - started >= 70_000, "the caller waited beyond its old wall-clock budget");
  assert.equal(control("show", "-p", "ActiveState", "--value", unit), "active");
  console.log(`native startup confirmed after ${Math.round(performance.now() - started)} ms`);

  control("stop", unit);
  writeFileSync(script, "process.exit(17);\n");
  const refusal = performance.now();
  await assert.rejects(startSystemdDaemonUnit(paths, root, unit), /the native start request did not confirm completion.*(exited|failure)/i);
  assert.ok(performance.now() - refusal < 10_000, "a definitive systemd failure ended the start immediately");
  console.log(`native startup refusal returned after ${Math.round(performance.now() - refusal)} ms`);
} finally {
  try { control("stop", unit); } finally {
    control("disable", unit);
    try { control("reset-failed", unit); } catch { /* The unit may have been collected. */ }
    control("daemon-reload");
    rmSync(root, { force: true, recursive: true });
  }
}
