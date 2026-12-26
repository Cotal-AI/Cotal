/** An account's spaces connect side by side, one that is still connecting can be taken off this computer at once, and one that waits for its
 *  next try can start at once. A stand-in account host answers the sign-in and offers no service endpoints. Its first part counts the starts
 *  a stub Manager is asked for. The others start a real hosted Manager whose child never gets ready, or ends by itself. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { saveIdpSession } from "@cotal-ai/auth";
import { globalConfigDir } from "@cotal-ai/core";
import { privateUserHome } from "@cotal-ai/smoke-kit";

privateUserHome();
const root = mkdtempSync(join(realpathSync(tmpdir()), "cotal-connect-together-"));
const home = join(root, "cotal");
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(root, "config");
mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });
// The hosted Manager's child: it says once that it asks the space, and then nothing more. The one for "ends" ends right away.
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(`if (process.argv.includes('__machine-manager')) {
  process.once('disconnect', () => process.exit(0));
  if (process.argv.includes('ends')) process.exit(3);
  console.error('manager startup: requesting remote authority for fixture');
  await new Promise(() => {});
}`)}`);

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/auth/token") { res.end(JSON.stringify({ token: `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ sub: "person", exp: Math.floor(Date.now() / 1000) + 3600 })}.${encode("signature")}` })); return; }
  res.writeHead(404); res.end("{}");
});
await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, idpUrl = `${origin}/api/auth`;
const account = { idpUrl, issuer: origin, sub: "person", ownerKey: createHash("sha256").update(`${origin}\0person`).digest("hex"), catalogUrl: `${origin}/api/spaces` };
const row = (slug: string) => ({ id: `id-${slug}`, slug, name: slug, kind: "team", role: "member", registration: {
  space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
  userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: origin, audience: "cotal-cli" }, endpoints: { url: `${origin}/exchange` } },
} });
const until = async (test: () => boolean, ms = 20_000) => { for (const end = Date.now() + ms; !test() && Date.now() < end;) await pause(25); return test(); };
const services = {
  register: async () => ({ outcome: "refused" }), connect: async () => ({ state: "not-requested" }), status: () => ({ state: "not-requested" }),
  disconnect: async (space: string) => ({ space, state: "disconnected", message: "" }), resume: async () => [], close: async () => {},
};
let checks = 0;
const ok = (name: string) => { checks++; console.log(`ok   ${name}`); };
const { createAccountReconciler } = await import("../daemon/account-reconcile.js");
const { createHostedManagers } = await import("../daemon/manager.js");
const { daemonManagerIntentFile } = await import("../daemon/manager-withdrawal.js");
const { serviceRequest } = await import("../daemon/service-request.js");
let real: ReturnType<typeof createHostedManagers> | undefined;
try {
  saveIdpSession(home, idpUrl, { token: "fixture-session", sub: "person", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const apply = (reconciler: ReturnType<typeof createAccountReconciler>, revision: number, ...slugs: string[]) => {
    const spaces = slugs.map(row);
    return reconciler.apply(account as never, { v: 1, account, spaces } as never, revision, Object.fromEntries(spaces.map(item => [item.id, revision])));
  };

  const answered = new Set<string>(), started: string[] = [];
  let release = () => {};
  const slow = new Promise<void>(done => { release = done; });
  const view = (space: string) => ({ space, state: answered.has(space) ? "answering" : "stopped", restarts: 0, instanceId: "fixture" });
  const together = createAccountReconciler(home, services as never, {
    status: view, refresh: async (space: string) => view(space), startupFailure: () => undefined, hasLiveChild: () => false, disconnect: async () => ({}),
    start: async (space: string) => { started.push(space); if (space === "slow") await slow; answered.add(space); return view(space); },
  } as never);
  let ended = false;
  const applied = apply(together, 1, "slow", "quick", "third").then(() => { ended = true; });
  assert.ok(await until(() => answered.has("quick") && answered.has("third")), `only ${started.join(", ")} was started while the first space was still connecting`);
  assert.deepEqual([ended, answered.has("slow")], [false, false], "the first space is still connecting");
  ok("a space that takes long to connect holds up no other one");
  release();
  await applied;
  assert.deepEqual(started.sort(), ["quick", "slow", "third"], "each space was started once");
  ok("the account goes on once every space has ended");

  real = createHostedManagers(home);
  const managers = real, reconciler = createAccountReconciler(home, services as never, managers);
  const connecting = apply(reconciler, 2, "stuck");
  assert.ok(await until(() => managers.status("stuck").startup?.step === "asking"), "the space's Manager started and said what it does");
  const { pid, startup } = managers.status("stuck");
  assert.ok(pid && managers.hasLiveChild("stuck") && Date.parse(startup!.startedAt!) <= Date.now());
  ok("a start says which part it is in, and since when");
  const before = performance.now();
  // A space that is still connecting can't say which agents run, and the person's yes was for that.
  const result = await serviceRequest({ v: 1, id: "remove", op: "service-disconnect", space: "stuck", reviewed: { agents: null } } as never,
    { home, services: services as never, managers, reconciler, account: {} as never, observeDiskFull: () => {} });
  const took = performance.now() - before;
  await connecting;
  assert.equal(result.state, "disconnected", JSON.stringify(result));
  assert.ok(took < 30_000, `it took ${Math.round(took)} ms, and the start itself would have gone on for 90 s`);
  assert.deepEqual([managers.hasLiveChild("stuck"), managers.status("stuck").state], [false, "stopped"]);
  assert.deepEqual([managers.startWaiting("stuck"), managers.hasLiveChild("stuck"), existsSync(daemonManagerIntentFile("stuck", home))], [undefined, false, false], "a press on Try now that comes after that starts nothing and doesn't turn it on again");
  ok("a space that is still connecting is taken off without waiting for its start");
  const removed = reconciler.view().find(item => item.space === "stuck");
  assert.deepEqual([removed?.observed, removed?.lastRefusal], ["removed on this computer", undefined], JSON.stringify(removed));
  ok("why it didn't connect is not said about it any more");

  await apply(reconciler, 3, "ends");
  const wait = () => Date.parse(managers.status("ends").nextTryAt ?? "") - Date.now();
  assert.ok(await until(() => wait() > 5_000, 60_000), `the wait before the next try grows: ${JSON.stringify(managers.status("ends"))}`);
  const waited = managers.status("ends"), left = wait(), pressed = performance.now(), now = managers.startWaiting("ends");
  assert.ok(now, "it waits, so it can start");
  const second = managers.startWaiting("ends");
  assert.ok(second, "a second press waits for the same start");
  const [next] = await Promise.all([now, second]);
  assert.ok(performance.now() - pressed < left, "it did not wait for its time");
  assert.equal(next.exitsInARow, waited.exitsInARow! + 1, "one start more has ended");
  ok("a space that waits for its next try starts at once when somebody asks");

  assert.ok(await until(() => wait() > 5_000, 60_000), JSON.stringify(managers.status("ends")));
  await managers.prepareGenerationRestart("fixture");
  assert.deepEqual([managers.status("ends").state, managers.status("ends").nextTryAt], ["restarting", undefined], "while an update holds every start, no time is said");
  assert.throws(() => managers.startWaiting("ends"), { code: "GENERATION_PENDING" });
  await managers.abortGenerationRestart("fixture");
  assert.ok(wait() > 0, `the wait goes on afterwards: ${JSON.stringify(managers.status("ends"))}`);
  ok("while an update holds every start, a waiting space says no time and a press is refused");
} finally {
  await real?.close();
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
}
console.log(`${checks} checks passed`);
