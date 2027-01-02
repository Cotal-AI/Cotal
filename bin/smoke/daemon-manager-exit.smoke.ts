import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { daemonPaths } from "../daemon/endpoint.js";
import { holdLifetime } from "../daemon/lifetime.js";
import { hostedManagerChildren } from "../daemon/manager-children.js";
import { linuxManagerHost } from "../daemon/manager-host-linux.js";
import { findManagerUnit, launchManagerUnit } from "../daemon/manager-unit.js";
import type { Live } from "../daemon/manager.js";

const root = mkdtempSync(join(tmpdir(), "mgr-exit-"));
const paths = daemonPaths({ XDG_RUNTIME_DIR: root }, root);
const version = "0.0.0";
const entry = new URL("../dist/daemon/manager-unit.js", import.meta.url).href;
const stamping = new URL("../../implementations/manager/dist/stamp-console.js", import.meta.url).href;
const script = `
  import { serveManagerUnit } from ${JSON.stringify(entry)};
  import { stampConsole } from ${JSON.stringify(stamping)};
  process.on('SIGUSR2', () => {
    console.error('first diagnostic');
    console.error('failed with eyJtest.secret.signature');
    process.stderr.write('last diagnostic');
    process.exit(23);
  });
  process.on('SIGTERM', () => {
    if (process.argv[2] === 'stubborn') return;
    if (process.argv[2] === 'deadline') console.error('shutting down');
    process.exit(0);
  });
  setInterval(() => {}, 1000);
  const control = await serveManagerUnit(${JSON.stringify(root)}, process.argv[2], ${JSON.stringify(paths)}, ${JSON.stringify(version)}, process.argv.at(-1));
  control.receive(frame => {
    if (frame.kind === 'machine-generation') control.send({ ...frame, kind: 'machine-generation-result', ok: true, seats: 0 });
  });
  if (process.argv[2] === 'refused' || process.argv[2] === 'recovered') {
    control.send({ kind: 'manager-instance', instanceId: 'refused-instance' });
    control.send({ kind: 'manager-refusal', reason: 'refused eyJtest.secret.signature ' + '\u00e9'.repeat(5000), terminal: true, status: 403, code: 'permission-denied', instanceId: 'refused-instance' });
    if (process.argv[2] === 'recovered') control.send({ kind: 'manager-ready', instanceId: 'refused-instance' });
    process.exit(1);
  }
  if (process.argv[2] === 'deadline') {
    stampConsole();
    console.error('manager startup: binding the service endpoint');
    console.error('manager startup: reconciling predecessor goals');
  }
`;

mkdirSync(paths.state, { recursive: true, mode: 0o700 });
mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });
const lifetime = holdLifetime(paths.lock);
try {
  const fixture = join(root, "unit.mjs");
  writeFileSync(fixture, script, { mode: 0o600 });
  const failures: string[] = [];
  for (const [space, signal, expected] of [
    ["clean", "SIGTERM", [0, null]],
    ["failure", "SIGUSR2", [23, null, "first diagnostic\nfailed with <redacted>\nlast diagnostic"]],
    ["disappearance", "SIGKILL", [null, null]],
    ["deadline", undefined, [0, null]],
    ["refused", undefined, [1, null, ""]],
    ["recovered", undefined, [1, null, ""]],
  ] as const) {
    const where = linuxManagerHost.location(root, space, paths);
    mkdirSync(dirname(where.file), { recursive: true, mode: 0o700 });
    const manager = await launchManagerUnit(root, space, paths, version, process.execPath,
      [fixture, space], root, process.env);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 10_000);
    try {
      const heard: Record<string, unknown>[] = [];
      manager.on("message", (frame: Record<string, unknown>) => heard.push(frame));
      const exited = once(manager, "exit", { signal: timeout.signal });
      if (signal) process.kill(manager.pid, signal);
      else if (space === "recovered") {
        await exited;
        assert.deepEqual(heard, [], "a refusal that the Manager got over is no reason for its end");
      }
      else if (space === "refused") {
        // It ended right after the refusal, before anyone asked it.
        await exited;
        const { reason, ...rest } = heard[0] as { reason: string };
        assert.deepEqual([heard.length, rest], [1, { kind: "manager-refusal", terminal: true, status: 403, code: "permission-denied", instanceId: "refused-instance" }]);
        assert.deepEqual([reason.length, reason.slice(0, 20)], [1500, "refused <redacted> \u00e9"]);
      }
      else {
        const live: Live = { child: manager, stopping: false, failures: 0, exited: exited.then(() => {}),
          view: { space, state: "starting", restarts: 0 } };
        const reason = "The background service stopped the Manager after no startup progress for 90 seconds";
        const lastLine = "manager startup: reconciling predecessor goals";
        const frame = (await manager.observations()).find(frame => frame.kind === "manager-startup-line");
        assert.equal(frame?.line, lastLine);
        const retirement = hostedManagerChildren({ home: root, notify: () => {} });
        const log = join(root, "manager.log");
        assert.equal(await retirement.stopChild(live, { reason, lastLine,
          log: line => appendFileSync(log, line) }), reason);
        assert.match(readFileSync(log, "utf8"), /^\d{4}-\d{2}-\d{2}T[\d:.]+Z manager startup: reconciling predecessor goals$/m);
        const detail = `${reason}. Last startup line: ${lastLine}`;
        assert.equal(live.view.lastExit, detail);
        assert.ok(readFileSync(log, "utf8").endsWith(`${detail}\n`));
        console.log(`deadline status and log: ${detail}`);
        assert.equal(live.view.lastStop, "graceful");
      }
      const observed = await exited;
      console.log(`${space}: ${JSON.stringify(observed)}`);
      try { assert.deepEqual(observed.slice(0, expected.length), [...expected]); }
      catch (error) { failures.push(`${space}: ${error}`); }
    } finally {
      clearTimeout(timer);
      if (manager.connected) await manager.stopUnit();
      await findManagerUnit(root, space, paths);
    }
  }
  const stubborn = linuxManagerHost.location(root, "stubborn", paths);
  mkdirSync(dirname(stubborn.file), { recursive: true, mode: 0o700 });
  const ignoring = await launchManagerUnit(root, "stubborn", paths, version, process.execPath, [fixture, "stubborn"], root, process.env);
  try {
    const began = performance.now();
    await ignoring.stopOrEnd(2000);
    const seconds = Math.round((performance.now() - began) / 100) / 10;
    assert.equal(linuxManagerHost.alive({ ...ignoring.occurrence, launch: "" }), false);
    // Left alone, the service manager waits 90 seconds before it ends a unit that ignores it.
    assert.ok(seconds >= 2 && seconds < 30, `${seconds} seconds`);
    console.log(`stubborn: ended after ${seconds} seconds`);
  } finally {
    ignoring.release();
    await findManagerUnit(root, "stubborn", paths);
  }
  assert.deepEqual(failures, []);
} finally {
  lifetime.release();
  rmSync(root, { force: true, recursive: true });
}
