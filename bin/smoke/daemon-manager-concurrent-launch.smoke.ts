/**
 * Two hosted Manager starts for two spaces at the same moment both launch their Manager.
 *
 * Uses the real `createHostedManagers` with no independent units, as `daemon-manager-progress`
 * does, and a stand-in Manager child that answers the generation channel and then waits. Neither
 * start may come back at once as a retry with the pre-launch reason because the other start held
 * the launch admission. Whether both Managers run in the end is not the question: a start pushed
 * to a retry launches one second later, so it says nothing about the admission. No systemd, no
 * broker.
 *
 * Run: pnpm smoke:daemon-manager-concurrent-launch
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { globalConfigDir } from "@cotal-ai/core";
import { saveIdpSession } from "@cotal-ai/auth";
import { recordMesh } from "@cotal-ai/workspace";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { createHostedManagers } from "../daemon/manager.js";
privateUserHome();

const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "manager-concurrent-"));
const idp = "http://127.0.0.1:1";
process.env.XDG_CONFIG_HOME = join(home, "config");
process.env.COTAL_HOME = home;
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });

const fixture = `if (process.argv.includes('__machine-manager')) {
  process.once('disconnect', () => process.exit(0));
  process.on('message', frame => {
    if (frame.kind === 'machine-generation') process.send({ ...frame, kind: 'machine-generation-result', ok: true, seats: 0 });
  });
  console.error('manager startup: binding the service endpoint');
  await new Promise(() => {});
}`;
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(fixture)}`);
const spaces = ["concurrent-a", "concurrent-b"];
const managers = createHostedManagers(home);
const preLaunch = "waiting for the hosted Manager to initialize and register";
try {
  for (const space of spaces) recordMesh({ space, server: "nats://127.0.0.1:1", root: home, mode: "user", origin: "manual", ts: new Date().toISOString(),
    userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: idp } } });
  saveIdpSession(home, idp, { token: "synthetic-session", sub: "fixture", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const early = new Map<string, unknown>();
  const starts = spaces.map(space => managers.start(space).then(view => { early.set(space, view); return view; }, error => { early.set(space, String(error)); }));
  // A start that launched waits here for its Manager to answer, which this stand-in never does; a start
  // the admission pushed to a retry returns at once. Fifteen seconds separates the two.
  await Promise.race([Promise.allSettled(starts), pause(15_000)]);
  const retried = [...early.entries()].filter(([, view]) => (view as { state?: string; reason?: string })?.state === "restarting"
    && (view as { reason?: string }).reason === preLaunch);
  check("neither start returns a retry with the pre-launch reason", retried.length === 0, { retried, answered: [...early.keys()] });
} finally {
  await managers.close();
  rmSync(home, { recursive: true, force: true });
}
finish();
