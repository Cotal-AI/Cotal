/** A space that an account turns on needs its agent host here and nothing else: no identity of this computer is made for a service
 *  registration, and nothing is asked of the space's owner. What an earlier version, or a person, registered there stays as it is: an
 *  open request, a saved connection that comes back after a restart, and one that was made by hand. The stand-in space offers service
 *  registrations and counts what it is asked for. The service connections are the real ones, except the one that is connected. Where a
 *  start is asked for by itself, the agent hosts are the service's own too, and only the program they start is a stand-in. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { saveIdpSession } from "@cotal-ai/auth";
import { globalConfigDir } from "@cotal-ai/core";
import { privateUserHome } from "@cotal-ai/smoke-kit";
import { workspaceSecretStore } from "@cotal-ai/workspace";

privateUserHome();
const root = mkdtempSync(join(realpathSync(tmpdir()), "cotal-host-only-"));
const home = join(root, "cotal");
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(root, "config");
mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json"), record = join(root, "launched");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(`if (process.argv.includes("__machine-manager")) {
  const { appendFileSync } = await import("node:fs");
  process.once("disconnect", () => process.exit(0));
  process.on("message", frame => { if (frame.kind === "machine-generation") process.send({ ...frame, kind: "machine-generation-result", ok: true, seats: 0 }); });
  appendFileSync(${JSON.stringify(record)}, process.argv[process.argv.indexOf("--space") + 1] + "\\n");
  await new Promise(() => {});
}`)}`);

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** The account each space answers with. Nothing signs with it. */
const FIRST = `A${"B".repeat(55)}`, OTHER = `A${"C".repeat(55)}`, answers: Record<string, string> = {};
/** The spaces that were asked for a registration, one entry for each request. */
const asked: string[] = [];
/** The spaces that were asked which account they are, and how the ones answer that don't say: an error, that they have no such question, or
 *  nothing at all. */
const looked: string[] = [], silent = new Map<string, "error" | "unknown" | "nothing">();
/** What a space says of itself, and the questions that still wait for that. */
const authority = (space: string): string => JSON.stringify({ v: 1, kind: "service-endpoint-authority-info", space, accountPublicKey: answers[space] ?? FIRST }), unanswered: (() => void)[] = [];
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/auth/token") { res.end(JSON.stringify({ token: `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ sub: "person", exp: Math.floor(Date.now() / 1000) + 3600 })}.${encode("signature")}` })); return; }
  const space = /^\/exchange\/([a-z-]+)\/service-endpoint-authority$/.exec(req.url ?? "")?.[1];
  if (space && req.method === "GET") { looked.push(space); const how = silent.get(space); if (how === "nothing") { unanswered.push(() => res.end(authority(space))); return; } if (how) { res.writeHead(how === "error" ? 503 : 404); res.end("{}"); return; } res.end(authority(space)); return; }
  // It takes the request and doesn't say how it stands, as while its owner has not decided.
  if (space && req.method === "POST") { asked.push(space); req.resume(); res.writeHead(503); res.end("{}"); return; }
  res.writeHead(404); res.end("{}");
});
await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, idpUrl = `${origin}/api/auth`;
const account = { idpUrl, issuer: origin, sub: "person", ownerKey: createHash("sha256").update(`${origin}\0person`).digest("hex"), catalogUrl: `${origin}/api/spaces` };
const row = (slug: string) => ({ id: `id-${slug}`, slug, name: slug, kind: "team", role: "member", registration: {
  space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
  userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: origin, audience: "cotal-cli" }, endpoints: { url: `${origin}/exchange/${slug}` } },
} });
const answering = new Set<string>(), started: string[] = [], stopped: string[] = [];
const host = (space: string) => ({ space, state: answering.has(space) ? "answering" : "stopped", restarts: 0, ...(answering.has(space) ? { instanceId: "fixture", hostingIntent: true } : {}) });
const hosts = {
  agents: async () => [], status: host, serviceStatus: async (space: string) => host(space), refresh: async (space: string) => host(space), startupFailure: () => undefined, hasLiveChild: (space: string) => answering.has(space), endStart: async () => {},
  start: async (space: string) => { started.push(space); answering.add(space); return host(space); },
  disconnect: async (space: string) => { stopped.push(space); answering.delete(space); return {}; },
};
const managers = hosts as never;

let checks = 0;
const ok = (name: string) => { checks++; console.log(`ok   ${name}`); };
const { createAccountReconciler } = await import("../daemon/account-reconcile.js");
const { createServiceConnections } = await import("../daemon/service.js");
const { connectCheck, hostingCheck } = await import("../daemon/connect.js");
const { daemonIdentityFile, daemonRegisterFile } = await import("../daemon/service-records.js");
const { serviceDisconnectReview, serviceRequest } = await import("../daemon/service-request.js");
const { createHostedManagers } = await import("../daemon/manager.js");
const { movePrerequisites } = await import("../daemon/manager-move.js");
const { readManagerCleanup, rebindRemovedManagerCleanup, STALE_MANAGER_CLEANUP, writeManagerCleanup } = await import("../daemon/manager-cleanup.js");
const { daemonManagerRoot } = await import("../daemon/manager-root.js");
const { loadOrCreateRemoteManagerIdentity } = await import("@cotal-ai/manager/remote-authority");
/** The records of a registration, by name and content. */
const records = (space: string): Record<string, string> => {
  const folder = join(daemonIdentityFile(space, home), "..");
  return existsSync(folder) ? Object.fromEntries(readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [entry.name, readFileSync(join(folder, entry.name), "utf8")])) : {};
};
type Services = ReturnType<typeof createServiceConnections>;
type Reconciler = ReturnType<typeof createAccountReconciler>;
/** The service as it is after a start: nothing of what the last one knew, only what it saved. */
const running: Services[] = [];
const start = (services: Services = createServiceConnections(home)): { services: Services; reconciler: Reconciler } => { running.push(services); return { services, reconciler: createAccountReconciler(home, services, managers) }; };
let revision = 0;
const apply = (reconciler: Reconciler, ...slugs: string[]) => {
  const spaces = slugs.map(row); revision++;
  return reconciler.apply(account as never, { v: 1, account, spaces } as never, revision, Object.fromEntries(spaces.map(item => [item.id, revision]))).then(() => reconciler.settled());
};
const seen = (reconciler: Reconciler, space: string) => { const found = reconciler.view().find(item => item.space === space); return [found?.observed, found?.machineService, found?.lastRefusal]; };
/** The agent hosts as the service runs them, each with a stand-in for the program it starts. What was started is written down by that program. */
const launched = (): string[] => existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : [];
const until = async (what: string, test: () => boolean) => { for (const end = Date.now() + 60_000; !test();) { if (Date.now() > end) assert.fail(`${what} took more than a minute`); await pause(50); } };
const real = createHostedManagers(home);
/** An agent host that waits for its next try, and says so. */
const waits = (space: string) => {
  const { state, connection, reason, nextTryAt } = real.status(space);
  assert.deepEqual([state, connection?.state, typeof nextTryAt], ["restarting", "unreachable", "string"], space);
  assert.match(reason ?? "", /^The space didn't answer, so Cotal can't tell yet/);
};
try {
  saveIdpSession(home, idpUrl, { token: "fixture-session", sub: "person", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const first = start();

  await apply(first.reconciler, "fresh");
  assert.deepEqual([started, asked, records("fresh"), seen(first.reconciler, "fresh")], [["fresh"], [], {}, ["connected", undefined, undefined]]);
  await apply(first.reconciler, "fresh");
  assert.deepEqual([started, asked, records("fresh")], [["fresh"], [], {}], "a later look asks for nothing either");
  ok("a space that is turned on starts its agent host, makes no identity and asks the space's owner for nothing");

  // As an earlier version left it: the request was sent, and nobody has decided.
  await apply(first.reconciler, "fresh", "waits");
  assert.equal((await first.services.register("waits")).outcome, "unconfirmed");
  const open = records("waits");
  assert.deepEqual([asked, Object.keys(open).sort()], [["waits"], ["register-request.json", "service-identity.json"]]);
  const second = start();
  await apply(second.reconciler, "fresh", "waits");
  assert.deepEqual([asked, records("waits"), seen(second.reconciler, "waits")], [["waits"], open, ["connected", "disconnected", undefined]]);
  ok("an open request is not sent again, stays as it is, and is shown beside the space");

  // As an earlier version left it: the space accepted the connection, and the service remembers that.
  const intent = join(daemonRegisterFile("waits", home), "..", "service-connect.json");
  writeFileSync(intent, JSON.stringify({ v: 1, space: "waits" }), { mode: 0o600 });
  const saved = records("waits"), third = start();
  await third.services.resume();
  assert.deepEqual(asked, ["waits", "waits"], "the service itself connects it again, as before");
  await apply(third.reconciler, "fresh", "waits");
  assert.deepEqual([asked, records("waits")], [["waits", "waits"], saved]);
  assert.deepEqual([seen(third.reconciler, "waits")[0], typeof seen(third.reconciler, "waits")[1]], ["connected", "string"], "and it is shown beside the space");
  await third.services.close(); // It would go on asking which account that space is, in the middle of the counts below.
  ok("a saved connection comes back after a restart, and the account neither asks for it nor removes it");

  assert.equal((await connectCheck("fresh", home)).outcome, "ready-to-register");
  assert.deepEqual(Object.keys(records("fresh")), ["service-identity.json"], "only the check for a registration makes the identity");
  answers.fresh = OTHER; answering.delete("fresh");
  const fourth = start(), before = started.length;
  await apply(fourth.reconciler, "fresh", "waits");
  assert.deepEqual([started.length, seen(fourth.reconciler, "fresh").slice(1)], [before, ["not-requested" === fourth.services.status("fresh").state ? undefined : "disconnected", "account-mismatch"]]);
  ok("a space that answers with another account than this computer knew gets no agent host");

  // The start that Try again, a repair, an update and a restart of the service ask for.
  const refused = await real.start("fresh");
  assert.deepEqual([launched(), refused.state, refused.startupFailure], [[], "refused", "space-unavailable"]);
  assert.match(refused.reason ?? "", /^This space isn't the one that this computer knew before\./);
  assert.equal(seen(createAccountReconciler(home, fourth.services, real), "fresh")[2], "account-mismatch", "its row offers to turn it off");
  await assert.rejects(movePrerequisites(home, { reconcile: async () => {} } as never, "fresh"), /isn't the one/, "and a host that runs is not stopped for a newer one");
  silent.set("fresh", "unknown");
  const unnamed = await real.start("fresh");
  assert.deepEqual([launched(), unnamed.state], [[], "refused"]);
  assert.match(unnamed.reason ?? "", /^This space doesn't say which account it has/);
  assert.equal(seen(createAccountReconciler(home, fourth.services, real), "fresh")[2], "unsupported-by-space", "its row offers the same");
  ok("a start in that other space, or in one that doesn't say which it is, starts nothing and says why");

  silent.set("fresh", "error");
  await real.start("fresh");
  waits("fresh");
  await real.startWaiting("fresh");
  waits("fresh");
  silent.delete("fresh");
  await until("the next try", () => real.status("fresh").state === "refused");
  assert.match(real.status("fresh").reason ?? "", /^This space isn't the one/);
  assert.deepEqual(launched(), [], "neither Try now nor the next try by itself starts agents in the other space");
  ok("where the space gave no answer nothing starts, and an answer as another space ends the wait");

  silent.set("fresh", "error");
  await real.start("fresh");
  waits("fresh");
  answers.fresh = FIRST; silent.delete("fresh");
  await until("the start", () => launched().length > 0);
  assert.deepEqual(launched(), ["fresh"], "the next try starts it by itself");
  await real.disconnect("fresh", { local: true });
  answers.fresh = OTHER;
  ok("an answer as the same space starts its agent host, without a person");

  silent.set("fresh", "nothing");
  const asking = looked.length, starting = real.start("fresh");
  await until("the question", () => looked.length > asking);
  const from = Date.now();
  await real.disconnect("fresh", { local: true });
  await starting;
  assert.ok(Date.now() - from < 5_000, `turning the space off waited ${Date.now() - from} ms for its answer`);
  assert.deepEqual([launched(), real.status("fresh").state], [["fresh"], "stopped"]);
  silent.delete("fresh");
  ok("turning the space off ends the question at once, and nothing starts afterwards");

  // An update begins while a start still asks, and is given up later.
  const during = async (answer: string) => {
    silent.set("fresh", "nothing");
    const before = looked.length, begun = real.start("fresh");
    await until("the question", () => looked.length > before);
    const update = real.prepareGenerationRestart("fixture");
    silent.delete("fresh"); answers.fresh = answer; unanswered.pop()!();
    await update;
    return (await begun).state;
  };
  assert.equal(await during(FIRST), "restarting", "the update holds the start back");
  answers.fresh = OTHER;
  const again = looked.length;
  await real.abortGenerationRestart("fixture");
  await until("the start that goes on", () => real.status("fresh").state === "refused");
  assert.deepEqual([looked.length, launched()], [again + 1, ["fresh"]], "it asks once more, and that answer counts");
  assert.equal(await during(OTHER), "restarting");
  await real.abortGenerationRestart("fixture");
  await until("the start that goes on", () => real.status("fresh").state === "refused");
  const settled = looked.length;
  await real.prepareGenerationRestart("fixture"); await real.abortGenerationRestart("fixture");
  await pause(2_500);
  assert.deepEqual([looked.length, real.status("fresh").state, launched()], [settled, "refused", ["fresh"]], "a space that was refused isn't tried again after an update");
  await real.disconnect("fresh", { local: true });
  ok("a start that an update held back asks again before it launches, and a refused one doesn't go on");

  const count = looked.length, plain = real.start("waits");
  await until("the start", () => launched().includes("waits"));
  assert.equal(looked.length, count + 1, "a space that this computer knew is asked once");
  await real.disconnect("waits", { local: true }); await plain;
  await apply(fourth.reconciler, "fresh", "waits", "plain");
  const unknown = looked.length, unasked = real.start("plain");
  await until("the start", () => launched().includes("plain"));
  assert.equal(looked.length, unknown, "where this computer knew nothing, nothing is asked");
  await real.disconnect("plain", { local: true }); await unasked;
  ok("only a space that this computer knew before is asked");

  // The account's own look at such a space, with the agent host as the service runs it.
  silent.set("fresh", "unknown");
  const untouched = records("fresh"), programs = launched().length, own = (space: string): any => space === "fresh" ? real : hosts;
  const looking = createAccountReconciler(home, fourth.services, { ...hosts, status: (space: string) => own(space).status(space), startupFailure: (space: string) => own(space).startupFailure(space),
    hasLiveChild: (space: string) => own(space).hasLiveChild(space), refresh: (space: string) => own(space).refresh(space), start: (space: string) => own(space).start(space) } as never);
  await apply(looking, "fresh", "waits", "plain");
  assert.deepEqual([records("fresh"), launched().length, real.status("fresh").state, seen(looking, "fresh")[2]], [untouched, programs, "stopped", "unsupported-by-space"]);
  answering.add("fresh");
  await apply(fourth.reconciler, "fresh", "waits", "plain");
  assert.deepEqual([seen(fourth.reconciler, "fresh")[0], seen(fourth.reconciler, "fresh")[2]], ["connected", undefined]);
  answering.delete("fresh"); silent.delete("fresh");
  ok("where such a space doesn't say which it is, nothing is saved for a start that can't be, and an agent host that runs goes on");

  // What the window and setup say to do when the owner set the space up again.
  const { agents } = await serviceDisconnectReview("fresh", managers, fourth.reconciler);
  const off = await serviceRequest({ v: 1, id: "ask", op: "service-disconnect", space: "fresh", reviewed: { agents: agents && agents.map(agent => agent.id) } } as never,
    { home, services: fourth.services, managers, reconciler: fourth.reconciler, account: { intent: async () => true } as never, observeDiskFull: () => {} });
  assert.deepEqual([off.state, records("fresh")], ["disconnected", {}]);
  fourth.reconciler.localAddition("fresh", account.ownerKey);
  const untilOff = started.length;
  await apply(fourth.reconciler, "fresh", "waits");
  assert.deepEqual([started.slice(untilOff), seen(fourth.reconciler, "fresh")[0]], [["fresh"], "connected"]);
  ok("turning that space off and on again connects it as the one it is now");

  // The same in the dashboard. This computer made its identity for the space there, and never asked for a registration.
  await apply(fourth.reconciler, "fresh", "waits", "again");
  assert.equal((await connectCheck("again", home)).outcome, "ready-to-register");
  answers.again = OTHER; answering.delete("again");
  await apply(fourth.reconciler, "fresh", "waits", "again");
  assert.deepEqual([seen(fourth.reconciler, "again")[2], fourth.services.status("again").state], ["account-mismatch", "not-requested"]);
  await apply(fourth.reconciler, "fresh", "waits");
  assert.deepEqual(records("again"), {}, "off leaves nothing of what this computer knew of it");
  await apply(fourth.reconciler, "fresh", "waits", "again");
  assert.deepEqual([answering.has("again"), seen(fourth.reconciler, "again")[2]], [true, undefined]);
  await apply(fourth.reconciler, "fresh", "waits");
  ok("turning it off and on again in the dashboard does the same");

  // The file is there and can't be read, so it may name any account.
  answers.fresh = FIRST;
  assert.equal((await connectCheck("fresh", home)).outcome, "ready-to-register");
  const identity = daemonIdentityFile("fresh", home), read = fs.readFileSync, unreadable = (code: string) => {
    replaced((path: unknown, ...rest: unknown[]) => { if (String(path) === identity) throw Object.assign(new Error(code), { code }); return Reflect.apply(read, fs, [path, ...rest]); });
  };
  const replaced = (value: unknown, name: "readFileSync" | "rmSync" = "readFileSync") => { Object.defineProperty(fs, name, { value, configurable: true, writable: true, enumerable: true }); syncBuiltinESMExports(); };
  answering.delete("fresh");
  const untold = started.length, ran = launched().length;
  try {
    for (const code of ["EIO", "EACCES"]) {
      unreadable(code);
      const found = await hostingCheck("fresh", home);
      assert.deepEqual([found.outcome, "reason" in found && found.reason], ["local-state-error", "saved-service-request"], code);
      const unread = start();
      await apply(unread.reconciler, "fresh", "waits");
      assert.deepEqual([started.length, seen(unread.reconciler, "fresh")[2]], [untold, "local-state-error"], code);
      const again = await real.start("fresh");
      assert.deepEqual([launched().length, again.state, again.startupFailure], [ran, "refused", "local-state-error"], code);
      assert.match(again.reason ?? "", /can't tell whether this is still the same space/, code);
    }
    unreadable("ENOENT");
    assert.equal((await hostingCheck("fresh", home)).outcome, "ready-to-host", "a file that went away in the meantime names no account");
  } finally { replaced(read); }
  ok("a registration that can't be read is no lost one: the space gets no agent host, and the reason is its own");

  assert.equal(real.startupFailure("fresh"), "local-state-error");
  silent.set("fresh", "error");
  await real.start("fresh");
  waits("fresh");
  assert.equal(real.startupFailure("fresh"), "space-unavailable");
  await real.disconnect("fresh", { local: true });
  silent.delete("fresh");
  ok("a start that waits tells the account what holds it up now, and not what did before");

  // Off in the dashboard, while a file of this computer can't be deleted. The service closed the connection, and that is not the whole removal.
  const partial = start(), remove = fs.rmSync;
  await apply(partial.reconciler, "fresh", "waits");
  assert.equal(seen(partial.reconciler, "fresh")[0], "connected");
  replaced((path: unknown, ...rest: unknown[]) => { if (String(path) === identity) throw Object.assign(new Error("EACCES"), { code: "EACCES" }); return Reflect.apply(remove, fs, [path, ...rest]); }, "rmSync");
  try {
    await apply(partial.reconciler, "waits");
    assert.deepEqual([partial.reconciler.spacesForOwner(account.ownerKey).includes("fresh"), Object.keys(records("fresh")), seen(partial.reconciler, "fresh")[0]], [true, ["service-identity.json"], "local-state-error"]);
  } finally { replaced(remove, "rmSync"); }
  const later = start();
  await apply(later.reconciler, "waits");
  assert.deepEqual([later.reconciler.spacesForOwner(account.ownerKey).includes("fresh"), records("fresh")], [false, {}], "the next try finishes it");
  ok("a removal that left a file here stays open and is tried again");

  // The same where an older registration of the agent host had to go first. The account finds that out itself, or a person asks for it again,
  // also after the registration went and the rest of the removal didn't.
  const older = daemonIdentityFile("older", home);
  for (const [who, ...outcomes] of [["the account", "removed"], ["a person", "still-answers", "removed"], ["a person, once only the rest is open", "removed-unfinished"]] as const) {
    await apply(start().reconciler, "waits", "older");
    assert.equal((await connectCheck("older", home)).outcome, "ready-to-register");
    writeManagerCleanup(home, { version: 1, space: "older", provider: "cotal", root: home, storeIdentity: workspaceSecretStore(home).identity as never, instanceId: "a".repeat(31), phase: "hosted" });
    const { instanceId } = loadOrCreateRemoteManagerIdentity(daemonManagerRoot("older", home), "older"), left = [...outcomes];
    answering.delete("older");
    const stands = (space: string) => space === "older" ? { space, state: "refused", restarts: 0, hostingIntent: false, lastRefusal: STALE_MANAGER_CLEANUP } : host(space);
    const cleaning = createAccountReconciler(home, start().services, { ...hosts, status: stands, refresh: async (space: string) => stands(space),
      disconnect: async (space: string) => { if (readManagerCleanup(home, space)?.instanceId !== instanceId) throw new Error(STALE_MANAGER_CLEANUP); return {}; },
      repairCleanup: async (space: string) => {
        const state = left.shift();
        if (state !== "still-answers") rebindRemovedManagerCleanup(home, readManagerCleanup(home, space)!, instanceId);
        return { ...stands(space), repair: { state, message: "" } };
      } } as never);
    replaced((path: unknown, ...rest: unknown[]) => { if (String(path) === older) throw Object.assign(new Error("EACCES"), { code: "EACCES" }); return Reflect.apply(remove, fs, [path, ...rest]); }, "rmSync");
    try {
      await apply(cleaning, "waits");
      const again = who === "the account" ? undefined : (await cleaning.repairRemoval("older", true)).repair;
      assert.deepEqual([again?.state, left.length], [who === "the account" ? undefined : "removed-unfinished", 0], who);
      assert.deepEqual([cleaning.spacesForOwner(account.ownerKey).includes("older"), existsSync(older), seen(cleaning, "older")[0]], [true, true, "local-state-error"], who);
    } finally { replaced(remove, "rmSync"); }
    const last = createAccountReconciler(home, start().services, { ...hosts, disconnect: async () => ({}) } as never);
    await apply(last, "waits");
    assert.deepEqual([last.spacesForOwner(account.ownerKey).includes("older"), existsSync(older)], [false, false], `${who}: the next try finishes it`);
    rmSync(join(older, ".."), { recursive: true, force: true });
  }
  ok("so does one that first had to clear an older registration of the agent host");

  writeFileSync(daemonIdentityFile("waits", home), "{", { mode: 0o600 }); answering.delete("waits");
  const fifth = start();
  await apply(fifth.reconciler, "fresh", "waits");
  assert.deepEqual([seen(fifth.reconciler, "fresh")[0], seen(fifth.reconciler, "waits")[0], records("waits")["service-identity.json"]], ["connected", "connected", "{"]);
  ok("a damaged identity holds up no agent and is not replaced");

  const request = (op: "service-connect" | "service-disconnect", more: object = {}) => serviceRequest({ v: 1, id: "ask", op, space: "waits", ...more } as never,
    { home, services: fifth.services, managers, reconciler: fifth.reconciler, account: { intent: async () => true } as never, observeDiskFull: () => {} });
  rmSync(daemonIdentityFile("waits", home)); rmSync(daemonRegisterFile("waits", home)); rmSync(intent);
  assert.equal((await fifth.services.register("waits")).outcome, "unconfirmed");
  const sent = asked.length;
  await request("service-connect");
  assert.deepEqual(asked.slice(sent), ["waits"], "the connection is asked for, with the same request");
  ok("a person can still connect a registration of their own, also in a space that an account turned on");

  const turnedOff = await request("service-disconnect", { reviewed: { agents: null } });
  assert.equal(turnedOff.state, "disconnected", JSON.stringify(turnedOff));
  assert.deepEqual([stopped, records("waits")["service-connect.json"], records("waits")["register-request.json"], seen(fifth.reconciler, "waits")[0]], [["fresh", "plain", "again", "again", "fresh", "fresh", "waits"], undefined, undefined, "removed on this computer"]);
  ok("turning the space off closes the registration that was left there too");

  // The one that a person connected by hand, in a space that no account has turned on here.
  const byHand = { ...createServiceConnections(home), status: (space: string) => ({ space, state: space === "by-hand" ? "connected" : "not-requested", message: "" }),
    register: async () => { throw new Error("asked for a registration"); }, disconnect: async () => { throw new Error("closed the connection"); } } as unknown as Services;
  const closed = stopped.length;
  for (const time of ["when the account lists the space", "after a restart"]) {
    const { reconciler } = start(byHand);
    await apply(reconciler, "fresh", "waits", "by-hand");
    assert.deepEqual([started.includes("by-hand"), stopped.length, seen(reconciler, "by-hand")[1]], [false, closed, "connected"], time);
  }
  ok("a connection made by hand is left alone, also after a restart");
  assert.deepEqual([...new Set(asked)], ["waits"], "no other space was asked for anything");
} finally {
  await real.close();
  for (const services of running) await services.close().catch(() => {});
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
}
console.log(`${checks} checks passed`);
