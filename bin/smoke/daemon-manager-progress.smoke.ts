import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { globalConfigDir } from "@cotal-ai/core";
import { saveIdpSession } from "@cotal-ai/auth";
import { recordMesh } from "@cotal-ai/workspace";
import { createHostedManagers, daemonManagerRoot } from "../daemon/manager.js";
import { ManagerStartProgress } from "../daemon/manager-start-progress.js";
import { privateUserHome } from "@cotal-ai/smoke-kit";
privateUserHome();

// A line that is no progress changes nothing of what the status says: not the part, and not how far it is.
{
  const progress = new ManagerStartProgress();
  const says = (line: string) => { const counted = progress.line(line), { step, done, total } = progress.status(); return [counted, step, done, total]; };
  const checking = "manager registration: verifying 9 contract artifacts and publishing any that are missing";
  const read = (done: number | string, total: number | string) => `manager registration: read ${done} of ${total} retained credential rows`;
  assert.deepEqual(says(checking), [true, "checking", undefined, undefined]);
  assert.deepEqual(says(read(5000, 22_000)), [true, "clearing", 5000, 22_000]);
  for (const line of [checking, read(100, 22_000), read(5000, 22_000), read(23_000, 22_000), read("9".repeat(400), "9".repeat(400))])
    assert.deepEqual(says(line), [false, "clearing", 5000, 22_000], line.slice(0, 80));
  assert.deepEqual(says(read(5100, 22_000)), [true, "clearing", 5100, 22_000]);
  progress.seal();
  assert.deepEqual(says(read(5200, 22_000)), [false, "clearing", 5100, 22_000], "nor does one that comes after the start has ended");
}

const home = mkdtempSync(join(tmpdir(), "manager-progress-"));
const space = "startup-progress";
const idp = "http://127.0.0.1:1";
process.env.XDG_CONFIG_HOME = join(home, "config");
process.env.COTAL_HOME = home;
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });

const quiet = join(home, "quiet");
const repeated = "startup-repeat";
const reading = "startup-reading";
const managerSource = (file: string) => pathToFileURL(resolve("implementations/manager/src", file)).href;
const registrationProgress = managerSource("registration-progress.ts");
// What the Manager's own stamping puts in front of each line.
const stamped = String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z `;
const fixture = `if (process.argv.includes('__machine-manager')) {
  const { existsSync } = await import('node:fs');
  // A real Manager stamps its console before it writes any line.
  (await import(${JSON.stringify(managerSource("stamp-console.ts"))})).stampConsole();
  process.once('disconnect', () => process.exit(0));
  process.on('message', frame => {
    if (frame.kind === 'machine-generation') process.send({ ...frame, kind: 'machine-generation-result', ok: true, seats: 0 });
  });
  const repeating = process.argv.includes(${JSON.stringify(repeated)});
  // The Manager's own progress lines for a slow read of its retained credential rows.
  const read = process.argv.includes(${JSON.stringify(reading)}) ? (await import(${JSON.stringify(registrationProgress)})).registrationProgress().onFamilyRead : undefined;
  let completed = 0;
  const tick = () => {
    if (repeating) console.error('manager startup: binding the service endpoint');
    else if (read) { if (!existsSync(${JSON.stringify(quiet)})) read({ received: 100 * ++completed, expected: 22162 }); }
    else if (!existsSync(${JSON.stringify(quiet)})) console.error('manager registration: revoked ' + ++completed + ' of 200 superseded credential rows');
  };
  tick();
  setInterval(tick, 3000);
  await new Promise(() => {});
}`;
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(fixture)}`);
const managers = createHostedManagers(home);
try {
  for (const name of [space, repeated, reading]) recordMesh({ space: name, server: "nats://127.0.0.1:1", root: home, mode: "user", origin: "manual", ts: new Date().toISOString(),
    userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: idp } } });
  saveIdpSession(home, idp, { token: "synthetic-session", sub: "fixture", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const launched = managers.start(space);
  const repeatedLaunch = managers.start(repeated);
  const readingLaunch = managers.start(reading);
  void launched.catch(() => {});
  void repeatedLaunch.catch(() => {});
  void readingLaunch.catch(() => {});
  const created = performance.now();
  while (!managers.hasLiveChild(space) && performance.now() - created < 15_000) await pause(50);
  const { pid } = managers.status(space);
  assert.ok(pid, "the real hosted Manager child started");
  while (!managers.status(repeated).startup?.lastLine && performance.now() - created < 60_000) await pause(50);
  const { state: repeatedState, startup: repeatedStartup } = managers.status(repeated);
  assert.deepEqual([repeatedState, repeatedStartup?.lastLine, repeatedStartup?.step], ["starting", "manager startup: binding the service endpoint", undefined], "a line that belongs to no part names none");
  const observed = await Promise.race([launched.then(view => ({ view, completed: true })),
    pause(96_000, undefined, { ref: false }).then(() => ({ view: managers.status(space), completed: false }))]);
  const log = readFileSync(join(daemonManagerRoot(space, home), "manager.log"), "utf8");
  const ticks = [...log.matchAll(new RegExp(`${stamped}manager registration: revoked (\\d+) of 200 superseded credential rows$`, "gm"))];
  console.log(JSON.stringify({ elapsedMs: Math.round(performance.now() - created), latestProgress: ticks.at(-1)?.[0], ...observed }));
  assert.ok(ticks.length >= 25, "the child kept reporting completed work close to the old deadline");
  assert.equal(observed.completed, false, "the daemon stopped a Manager that kept making startup progress");
  assert.equal(observed.view.state, "starting");
  assert.equal(observed.view.pid, pid);
  assert.ok((observed.view.startup?.elapsedSeconds ?? 0) >= 90);
  assert.match(observed.view.startup?.lastLine ?? "", /^manager registration: revoked \d+ of 200 superseded credential rows$/);
  // Its launch began after the first one, so give it the same time past the limit.
  const readingPid = managers.status(reading).pid;
  while (managers.status(reading).state === "starting" && (managers.status(reading).startup?.elapsedSeconds ?? 0) < 95) await pause(250);
  const readingView = managers.status(reading);
  assert.equal(readingView.state, "starting", "the daemon stopped a Manager that was still receiving its retained credential rows");
  assert.ok(readingView.pid && readingView.pid === readingPid);
  assert.match(readingView.startup?.lastLine ?? "", /^manager registration: read \d+ of 22162 retained credential rows$/);
  assert.ok((readingView.startup?.progress ?? 0) >= 10, "each reported count that rises is progress");
  const { step, done, total, startedAt, lastLine } = readingView.startup!;
  assert.deepEqual([step, total, lastLine?.includes(` read ${done} of `)], ["clearing", 22162, true], "the status says which part of the start this is, and how far it is");
  assert.ok(Math.abs(Date.now() - Date.parse(startedAt!) - readingView.startup!.elapsedSeconds * 1000) < 3_000, "and when this attempt began");
  assert.equal(readingView.nextTryAt, undefined, "nothing waits while it starts");
  const quietAt = performance.now();
  writeFileSync(quiet, "done");
  const repeatResult = await repeatedLaunch;
  const [stalled, stalledRead] = await Promise.race([Promise.all([launched, readingLaunch]), pause(105_000, undefined, { ref: false }).then(() => assert.fail("silent child did not stop"))]);
  assert.ok(performance.now() - quietAt >= 86_000, "the stall wait began at the last progress, not at launch");
  assert.ok(Date.parse(stalledRead.nextTryAt!) - Date.now() <= 30_000, "the next start is never further away than the longest wait");
  const repeatedLog = readFileSync(join(daemonManagerRoot(repeated, home), "manager.log"), "utf8");
  assert.ok([...repeatedLog.matchAll(new RegExp(`${stamped}manager startup: binding the service endpoint$`, "gm"))].length >= 25, "the repeated line was still being emitted");
  for (const [view, evidence] of [[repeatResult, /binding the service endpoint/], [stalled, /revoked \d+ of 200/],
    [stalledRead, /read \d+ of 22162 retained credential rows/]] as const) {
    assert.equal(view.state, "restarting");
    assert.match(view.reason ?? "", /no startup progress for 90 seconds/);
    assert.ok(Number.isFinite(Date.parse(view.nextTryAt ?? "")), "the status says when it starts again by itself");
    assert.match(view.lastExit ?? "", evidence);
    assert.ok(readFileSync(join(daemonManagerRoot(view.space, home), "manager.log"), "utf8").includes(view.lastExit!));
    console.log(`${view.space}: ${view.lastExit}`);
  }
} finally {
  await managers.close();
  rmSync(home, { recursive: true, force: true });
}
