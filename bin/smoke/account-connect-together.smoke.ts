/** An account's spaces connect side by side and hold up nothing else, one that is still connecting can be taken off this computer at once, and
 *  one that waits for its next try can start at once. A stand-in account host answers the sign-in and offers no service endpoints. Its first part counts the starts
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
  // A space's own number in the list, which goes up only when the space itself is changed there.
  const changes = new Map<string, number>();
  const apply = (reconciler: ReturnType<typeof createAccountReconciler>, revision: number, ...slugs: string[]) => {
    const spaces = slugs.map(row);
    return reconciler.apply(account as never, { v: 1, account, spaces } as never, revision, Object.fromEntries(spaces.map(item => [item.id, changes.get(item.slug) ?? 1])));
  };

  const answered = new Set<string>(), started: string[] = [];
  let release = () => {};
  const slow = new Promise<void>(done => { release = done; });
  const view = (space: string) => ({ space, state: answered.has(space) ? "answering" : "stopped", restarts: 0, instanceId: "fixture" });
  const together = createAccountReconciler(home, services as never, {
    status: view, refresh: async (space: string) => view(space), startupFailure: () => undefined, hasLiveChild: () => false, disconnect: async () => ({}),
    start: async (space: string, begun?: () => void) => { started.push(space); begun?.(); if (space === "slow") await slow; answered.add(space); return view(space); },
  } as never);
  await apply(together, 1, "slow", "quick", "third");
  assert.ok(await until(() => answered.has("quick") && answered.has("third")), `only ${started.join(", ")} was started while the first space was still connecting`);
  ok("a space that takes long to connect holds up no other one");
  await apply(together, 2, "slow", "third", "late");
  assert.ok(await until(() => answered.has("late")), "the account's next list is looked at meanwhile");
  assert.deepEqual([[...started].sort(), answered.has("slow")], [["late", "quick", "slow", "third"], false], "and the first space isn't started again");
  let all = false;
  const settled = together.settled().then(() => { all = true; });
  await pause(200);
  assert.deepEqual([all, together.queue.busy()], [false, true]);
  release();
  await settled;
  assert.deepEqual([started.length, together.queue.busy()], [4, false], "each space was started once");
  ok("neither does it hold up the account's next list, and what has to wait for every start does");

  {
    // Each start of these ends when the cell says so, also after its space was taken off.
    const starts: { space: string; end: (state: string) => void }[] = [], lines: string[] = [], states = new Map<string, string>();
    let told = 0;
    const of = (space: string) => ({ space, state: states.get(space) ?? "stopped", restarts: 0 });
    const late = createAccountReconciler(home, services as never, {
      status: of, refresh: async (space: string) => of(space), startupFailure: () => undefined, hasLiveChild: () => false, disconnect: async () => ({}),
      start: (space: string, begun?: () => void) => new Promise(done => { starts.push({ space, end: state => { states.set(space, state); done(of(space)); } }); begun?.(); }),
    } as never, undefined, () => { told++; }, line => { lines.push(line); });
    const other = { ...account, sub: "other", ownerKey: createHash("sha256").update(`${origin}\0other`).digest("hex") };
    writeFileSync(join(home, "space-catalogs.json"), JSON.stringify({ ver: 1, accounts: { [account.ownerKey]: { ...account, advertised: false } } }), { mode: 0o600 });
    const says = (space: string) => late.view().find(item => item.space === space)?.lastRefusal;
    const begun = async (count: number) => { assert.ok(await until(() => starts.length === count), `${starts.length} starts instead of ${count}`); };
    await apply(late, 10, "off", "again", "moved", "fails");
    await begun(4);
    const [off, again, moved, fails] = ["off", "again", "moved", "fails"].map(space => starts.find(item => item.space === space)!);
    await apply(late, 11, "moved", "fails");
    await apply(late, 12, "again", "moved", "fails");
    await begun(5);
    const list = { v: 1, account: other, spaces: [row("moved")] };
    await late.apply(other as never, list as never, 12, { "id-moved": 12 });
    late.retainAccounts([account.ownerKey, other.ownerKey]);
    for (let i = 0; i < 3; i++) late.accountHealth(account.ownerKey, false);
    await late.transfer("moved", other as never, idpUrl, new AbortController().signal);
    await late.apply(other as never, list as never, 12, { "id-moved": 12 });
    await begun(6);
    await apply(late, 13, "again", "fails");
    for (const start of [off!, again!, moved!]) start.end("restarting");
    await pause(200);
    assert.deepEqual([["off", "again", "moved"].map(says), lines], [[undefined, undefined, undefined], []]);
    ok("a start says nothing any more about a space that was turned off, turned on again or moved since");
    for (const start of starts.slice(4)) start.end("answering");
    await pause(200);
    const before = told;
    fails!.end("restarting");
    await late.settled();
    assert.deepEqual([["again", "moved"].map(says), lines.length, starts.length], [[undefined, undefined], 1, 6], lines.join("\n"));
    assert.match(lines[0]!, /the Manager for fails did not start/);
    assert.ok(told > before);
    ok("the newest one of a space does, and whoever watches the status hears of it");
  }

  {
    // Each look at a host and each start goes on until the cell ends it.
    const looks: { space: string; end: (error?: Error) => void }[] = [], starts: { space: string; end: (state: string) => void }[] = [], lines: string[] = [];
    const states = new Map<string, string>(), held = new Set<string>();
    const of = (space: string) => ({ space, state: states.get(space) ?? "stopped", restarts: 0 });
    const spaces = createAccountReconciler(home, services as never, {
      status: of, startupFailure: () => undefined, hasLiveChild: () => false, disconnect: async () => ({}),
      refresh: (space: string) => held.has(space) ? new Promise((done, fail) => { looks.push({ space, end: error => { if (error) fail(error); else done(of(space)); } }); }) : Promise.resolve(of(space)),
      start: (space: string, begun?: () => void) => new Promise(done => { starts.push({ space, end: state => { states.set(space, state); done(of(space)); } }); begun?.(); }),
    } as never, undefined, () => {}, line => { lines.push(line); });
    const says = (space: string) => spaces.view().find(item => item.space === space)?.lastRefusal;
    const begun = async (count: number) => { assert.ok(await until(() => starts.length === count), `${starts.length} starts instead of ${count}`); };

    changes.set("removed", 1).set("goes-on", 1);
    await apply(spaces, 20, "removed", "goes-on");
    await begun(2);
    const first = (space: string) => starts.find(item => item.space === space)!;
    changes.set("removed", 21).set("goes-on", 21);
    await apply(spaces, 21, "removed", "goes-on");
    assert.deepEqual([spaces.held("removed")?.revision, spaces.held("goes-on")?.revision, starts.length], [21, 21, 2], "the changed row counts at once, and its start waits for the one under way");
    await spaces.serial(async () => { spaces.localRemoval("removed"); });
    first("goes-on").end("restarting");
    await begun(3);
    first("removed").end("restarting");
    await apply(spaces, 22, "removed", "goes-on");
    await pause(200);
    assert.deepEqual([starts.length, spaces.held("removed")?.removed, says("goes-on"), lines], [3, true, undefined, []], "a removal here outlasts the lists from before it");
    ok("a list that changes a space during its start counts at once, and the start of the old row says nothing");

    held.add("again");
    await apply(spaces, 23, "removed", "goes-on", "again");
    assert.ok(await until(() => looks.length === 1));
    await spaces.serial(async () => { spaces.localRemoval("again"); });
    await spaces.serial(async () => { spaces.localAddition("again", account.ownerKey); });
    held.delete("again");
    await apply(spaces, 23, "removed", "goes-on", "again");
    await begun(4);
    looks[0]!.end(new Error("the space from before"));
    await pause(200);
    assert.deepEqual([starts[3]!.space, starts.length, says("again"), lines], ["again", 4, undefined, []]);
    ok("a start from before a removal here says nothing about the space that was turned on again since");

    // "goes-on" and "again" are still starting.
    const quiet = spaces.queue.quiet(async () => spaces.queue.busy());
    await pause(50);
    await apply(spaces, 24, "removed", "goes-on", "again", "later");
    await begun(5);
    for (const start of starts.slice(2, 4)) start.end("answering");
    assert.equal(await Promise.race([quiet, pause(200, "waits")]), "waits");
    starts[4]!.end("answering");
    assert.equal(await quiet, false);
    ok("what needs every space to have started waits also for one that began meanwhile");

    const names = ["keeps-a", "keeps-b", "keeps-c", "keeps-d"], wanted = ["removed", "goes-on", "again", "later"];
    await apply(spaces, 25, ...wanted, ...names.slice(0, 1));
    await begun(6);
    const bounded = spaces.queue.quiet(async () => spaces.queue.busy());
    for (let i = 1; i < names.length; i++) {
      await pause(50);
      await apply(spaces, 25 + i, ...wanted, ...names.slice(0, i + 1));
      await begun(6 + i);
      starts[4 + i]!.end("answering");
    }
    assert.equal(await Promise.race([bounded, pause(5_000, "waits")]), true, "it goes on although a space is still starting");
    starts[8]!.end("answering");
    await spaces.settled();
    ok("spaces that keep starting don't hold that up for ever");

    held.add("signed-out");
    await apply(spaces, 29, ...wanted, "signed-out");
    assert.ok(await until(() => looks.length === 2));
    spaces.logoutOwner(account.ownerKey);
    assert.equal(await Promise.race([spaces.queue.begun("signed-out").then(() => "goes on"), pause(5_000, "waits")]), "goes on");
    looks[1]!.end();
    await spaces.settled();
    assert.equal(starts.length, 9);
    ok("a request for a space doesn't wait for a start whose account signed out");
  }

  {
    // A start that failed holds its space for 30 seconds, and all of this happens within them.
    const starts: { space: string; end: (state: string) => void }[] = [], lines: string[] = [], states = new Map<string, string>();
    const of = (space: string) => ({ space, state: states.get(space) ?? "stopped", restarts: 0 });
    const spaces = createAccountReconciler(home, services as never, {
      status: of, refresh: async (space: string) => of(space), startupFailure: () => undefined, hasLiveChild: () => false, disconnect: async () => ({}),
      start: (space: string, begun?: () => void) => new Promise(done => { starts.push({ space, end: state => { states.set(space, state); done(of(space)); } }); begun?.(); }),
    } as never, undefined, () => {}, line => { lines.push(line); });
    const says = (space: string) => spaces.view().find(item => item.space === space)?.lastRefusal;
    const begun = async (count: number) => { assert.ok(await until(() => starts.length === count), `${starts.length} starts instead of ${count}`); };

    changes.set("comes", 1);
    await apply(spaces, 40, "comes");
    await begun(1);
    starts[0]!.end("stopped");
    await spaces.settled();
    assert.deepEqual([says("comes"), lines.length], ["Manager is not answering", 1]);
    changes.set("comes", 41);
    await apply(spaces, 41, "comes");
    await begun(2);
    const { registration: _, ...gone } = row("comes");
    await spaces.apply(account as never, { v: 1, account, spaces: [{ ...gone, unavailable: "maintenance" }] } as never, 42, { [gone.id]: 42 });
    assert.deepEqual([says("comes"), lines.length], ["account space is currently unavailable", 2], "the newer list is looked at while the start for the older one is under way");
    starts[1]!.end("stopped");
    await spaces.settled();
    assert.deepEqual([says("comes"), lines.length, starts.length], ["account space is currently unavailable", 2, 2]);
    ok("a list that takes a space back during its second start counts at once, also soon after a first failure");

    await apply(spaces, 43, "left");
    await begun(3);
    spaces.retainAccounts([]);
    starts[2]!.end("stopped");
    await spaces.settled();
    assert.deepEqual([says("left"), lines.length], [undefined, 2]);
    ok("a start says nothing about a space whose account is gone since");

    spaces.retainAccounts([account.ownerKey]);
    await apply(spaces, 44, "handed");
    await begun(4);
    const other = { ...account, sub: "other", ownerKey: createHash("sha256").update(`${origin}\0other`).digest("hex") };
    await spaces.apply(other as never, { v: 1, account: other, spaces: [row("handed")] } as never, 44, { "id-handed": 44 });
    spaces.retainAccounts([other.ownerKey]);
    // The new holder counts here from then on, also when it can't be saved.
    const file = join(home, "daemon", "account-spaces.json");
    rmSync(file); mkdirSync(file);
    await assert.rejects(spaces.transfer("handed", other as never, idpUrl, new AbortController().signal));
    rmSync(file, { recursive: true });
    assert.equal(spaces.ownerForSpace("handed"), other.ownerKey);
    spaces.retainAccounts([account.ownerKey, other.ownerKey]);
    await apply(spaces, 45, "handed");
    const held = says("handed");
    starts[3]!.end("stopped");
    await spaces.settled();
    assert.deepEqual([says("handed"), lines.length, starts.length], [held, 2, 4]);
    ok("neither about one that was moved to another account, although saving that failed");

    await apply(spaces, 46, "returns");
    await begun(5);
    spaces.retainAccounts([other.ownerKey]);
    spaces.retainAccounts([account.ownerKey, other.ownerKey]);
    await apply(spaces, 46, "returns");
    await begun(6);
    starts[4]!.end("stopped");
    await pause(200);
    assert.deepEqual([says("returns"), lines.length], [undefined, 2]);
    starts[5]!.end("answering");
    await spaces.settled();
    ok("an account that was gone for a moment gets a new start, and the one from before says nothing");

    const unsaved = async (work: () => Promise<unknown>) => {
      rmSync(file, { force: true }); mkdirSync(file);
      await assert.rejects(work);
      rmSync(file, { recursive: true });
    };
    const catalogs = join(home, "space-catalogs.json"), known = JSON.parse(readFileSync(catalogs, "utf8"));
    writeFileSync(catalogs, JSON.stringify({ ...known, accounts: { ...known.accounts, [other.ownerKey]: { ...other, advertised: false } } }), { mode: 0o600 });
    const silent = (owner: string) => { for (let i = 0; i < 3; i++) spaces.accountHealth(owner, false); };
    await apply(spaces, 47, "returns", "there");
    await begun(7);
    await spaces.apply(other as never, { v: 1, account: other, spaces: [row("there")] } as never, 47, { "id-there": 47 });
    silent(account.ownerKey);
    await unsaved(() => spaces.transfer("there", other as never, idpUrl, new AbortController().signal));
    assert.equal(spaces.ownerForSpace("there"), other.ownerKey);
    await apply(spaces, 47, "returns", "there");
    silent(other.ownerKey);
    await unsaved(() => spaces.transfer("there", account as never, idpUrl, new AbortController().signal));
    assert.equal(spaces.ownerForSpace("there"), account.ownerKey);
    const holder = says("there");
    starts[6]!.end("stopped");
    await spaces.settled();
    assert.deepEqual([says("there"), lines.length, starts.length], [holder, 2, 7]);
    ok("neither does one whose space was moved to another account and back");

    await apply(spaces, 48, "returns", "first", "second");
    await begun(9);
    await unsaved(() => apply(spaces, 49, "returns"));
    await apply(spaces, 50, "returns", "first", "second");
    await begun(11);
    for (const start of starts.slice(7, 9)) start.end("stopped");
    await pause(200);
    assert.deepEqual([["first", "second"].map(says), lines.length], [[undefined, undefined], 2]);
    for (const start of starts.slice(9)) start.end("answering");
    await spaces.settled();
    ok("a list that failed halfway ended every start of the spaces it didn't have");

    const all = ["returns", "first", "second"];
    let revision = 50;
    for (const [space, turn, changed] of [["one-turn", true, false], ["no-turn", false, false], ["one-turn-changed", true, true], ["no-turn-changed", false, true]] as const) {
      const count = starts.length, offAndOn = () => { spaces.localRemoval(space); spaces.localAddition(space, account.ownerKey); };
      all.push(space);
      await apply(spaces, ++revision, ...all);
      await begun(count + 1);
      if (turn) await spaces.serial(async () => { offAndOn(); }); else offAndOn();
      if (changed) changes.set(space, ++revision);
      await apply(spaces, revision, ...all);
      await begun(count + 2);
      starts[count]!.end("stopped");
      await pause(200);
      assert.deepEqual([says(space), lines.length], [undefined, 2], space);
      starts[count + 1]!.end("answering");
      await spaces.settled();
    }
    ok("a space that is taken off and put back at one go gets a new start at once, and the one from before says nothing");
  }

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
