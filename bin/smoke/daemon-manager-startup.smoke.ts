/** A real hosted child that dies before readiness reports its exit in plain words and retains its final diagnostic. */
import assert from "node:assert/strict";
import dns from "node:dns";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { globalConfigDir } from "@cotal-ai/core";
import { recordMesh } from "@cotal-ai/workspace";
import { saveIdpSession } from "@cotal-ai/auth";
import { createHostedManagers } from "../daemon/manager.js";

const home = realpathSync(mkdtempSync(join(tmpdir(), "manager-startup-")));
const oldConfig = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = join(home, "config");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });
const oldHome = process.env.COTAL_HOME, oldArgv = process.argv[1], oldExec = [...process.execArgv];
process.env.COTAL_HOME = home;
process.argv[1] = resolve("bin/cotal.ts");
const control = join(home, "startup-mode");
writeFileSync(control, "crash");
const payload = `import { readFileSync } from 'node:fs';
if (process.argv.includes('__machine-manager')) {
  const mode = () => readFileSync(${JSON.stringify(control)}, 'utf8');
  if (mode() === 'outage') process.send({ kind: 'manager-start-failure', code: 'space-unavailable' }, () => process.exit(1));
  else {
    process.stderr.write('Error: Cannot find module node-pty (synthetic crash)\\n');
    const timer = setInterval(() => { if (mode() === 'crash') { clearInterval(timer); process.exit(3); } }, 50);
    setTimeout(() => process.exit(3), 5000).unref();
  }
  await new Promise(() => {});
}`;
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(payload)}`);
const managers = createHostedManagers(home);
const lookup = dns.lookup, promiseLookup = dns.promises.lookup;
const missing = "startup-proof.invalid";
const dnsFailure = () => Object.assign(new Error("fixture lookup failed"), { code: "ENOTFOUND" });
dns.lookup = ((host: string, ...args: unknown[]) => {
  if (host !== missing) return Reflect.apply(lookup, dns, [host, ...args]);
  const done = args.at(-1) as (error: Error) => void;
  queueMicrotask(() => done(dnsFailure()));
}) as typeof dns.lookup;
dns.promises.lookup = ((host: string, ...args: unknown[]) => host === missing
  ? Promise.reject(dnsFailure()) : Reflect.apply(promiseLookup, dns.promises, [host, ...args])) as typeof promiseLookup;
syncBuiltinESMExports();
try {
  const idp = "http://127.0.0.1:1";
  recordMesh({ space: "startup-proof", server: `nats://${missing}:4222`, root: home, mode: "user", origin: "manual", ts: new Date().toISOString(), userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: idp } } });
  saveIdpSession(home, idp, { token: "synthetic-session", sub: "fixture", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const view = await managers.start("startup-proof");
  // The reason a person reads names the exit; the Manager's own stderr line stays in lastExit.
  assert.equal(view.reason, "Manager exited (code 3)");
  assert.match(String(view.lastExit), /^Manager exited \(code 3\): .*Cannot find module node-pty \(synthetic crash\)/);
  assert.equal(view.pid, undefined);
  console.log("PASS genuine hosted startup exit: plain reason, code and final stderr in lastExit, no live PID");

  writeFileSync(control, "outage");
  assert.deepEqual((await managers.start("startup-proof")).connection,
    { state: "offline", reason: `this computer cannot look up ${missing} (ENOTFOUND)` });
  writeFileSync(control, "hold");
  const restart = managers.start("startup-proof");
  try {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !managers.hasLiveChild("startup-proof")) await pause(25);
    const starting = managers.status("startup-proof");
    assert.equal(starting.state, "starting");
    assert.ok(starting.pid);
    assert.equal(starting.connection, undefined, "new child does not inherit the previous launch's outage");
  } finally { writeFileSync(control, "crash"); }
  const crashed = await restart;
  assert.equal(crashed.state, "restarting");
  assert.match(crashed.lastExit ?? "", /^Manager exited \(code 3\)/);
  assert.equal(crashed.connection, undefined, "a non-network crash does not restore the previous outage");
  console.log("PASS hosted outage is cleared on relaunch and a later crash cannot restore it");
} finally {
  await managers.close();
  dns.lookup = lookup;
  dns.promises.lookup = promiseLookup;
  syncBuiltinESMExports();
  process.argv[1] = oldArgv;
  process.execArgv.splice(0, process.execArgv.length, ...oldExec);
  if (oldHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = oldHome;
  if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldConfig;
  rmSync(home, { recursive: true, force: true });
}
