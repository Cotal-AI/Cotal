/** Cancel takes a space back that its own request turned on, and only while no agent can run in it: its agent host wasn't launched yet. What
 *  was on before, was changed since or runs already stays as it is. The account's side, its queue and the agent hosts are the service's own.
 *  The account's host and the space are stand-ins, and so is the program that an agent host starts. The space holds up a start by not
 *  answering the question that comes before a launch. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { saveIdpSession } from "@cotal-ai/auth";
import { importAccountComputerSpace } from "@cotal-ai/cli/space-catalog";
import { globalConfigDir } from "@cotal-ai/core";
import { privateUserHome } from "@cotal-ai/smoke-kit";
import { removeMesh, seatRecordPath } from "@cotal-ai/workspace";

privateUserHome();
const root = mkdtempSync(join(realpathSync(tmpdir()), "cotal-cancel-on-")), home = join(root, "cotal"), record = join(root, "launched");
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(root, "config");
mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });
// The agent host's program writes down that it runs, and says nothing more.
process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(`if (process.argv.includes("__machine-manager")) {
  const { appendFileSync } = await import("node:fs");
  process.once("disconnect", () => process.exit(0));
  appendFileSync(${JSON.stringify(record)}, process.argv[process.argv.indexOf("--space") + 1] + "\\n");
  await new Promise(() => {});
}`)}`);

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** The account's record of this computer: the spaces that are on, each with the revision that turned it on, and what it was asked to change. */
let revision = 1;
const bindings = new Map<string, number>(), writes: string[] = [];
/** What the account's host answers a change with instead, once. */
let instead: number | undefined;
/** Runs before the account's host answers with its list. */
let onList = () => {};
/** The account's lists that its host has made but not sent yet, while it is slow. */
let looks: (() => void)[] | undefined;
/** Runs when the account was asked for a change. What it gives back runs first, before the answer goes out. */
let onWrite: () => Promise<void> | void = () => {};
/** The questions that a space hasn't answered yet, for each space that is in no hurry. */
const slow = new Map<string, (() => void)[]>();
/** The spaces that answer that question with an error. */
const down = new Set<string>();
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  const say = (body: unknown, status = 200) => { res.writeHead(status); res.end(JSON.stringify(body)); };
  if (req.url === "/api/auth/token") return say({ token: `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ sub: "person", exp: Math.floor(Date.now() / 1000) + 3600 })}.${encode("signature")}` });
  const space = /^\/exchange\/([a-z-]+)\/service-endpoint-authority$/.exec(req.url ?? "")?.[1];
  if (space) {
    const answer = () => down.has(space) ? say({}, 503) : say({ v: 1, kind: "service-endpoint-authority-info", space, accountPublicKey: `A${"B".repeat(55)}` }), waiting = slow.get(space);
    return waiting ? void waiting.push(answer) : answer();
  }
  const [, machineId, rest = ""] = /^\/api\/(?:cli\/)?machines\/([0-9a-f-]+)(\/spaces(?:\/[a-z-]+)?)?$/.exec(req.url ?? "") ?? [];
  if (!machineId) return say({}, 404);
  if (req.method === "GET") onList();
  if (req.method === "GET") {
    const list = { v: 1, machineId, revision, account, bindingRevisions: Object.fromEntries([...bindings].map(([slug, on]) => [`id-${slug}`, on])), spaces: [...bindings.keys()].map(row) };
    return looks ? void looks.push(() => say(list)) : say(list);
  }
  let body = "";
  req.on("data", chunk => { body += String(chunk); });
  req.on("end", async () => {
    if (!rest) return say({ v: 1, machine: { id: machineId, lastSeenAt: new Date().toISOString(), revision } });
    const { enabled, expectedRevision } = JSON.parse(body) as { enabled: boolean; expectedRevision: number }, slug = rest.slice("/spaces/id-".length);
    writes.push(`${slug} ${enabled ? "on" : "off"}`);
    const status = instead;
    instead = undefined;
    if (status) return say({}, status);
    if (expectedRevision !== revision) return say({ revision }, 409);
    // As the real one: turning on what is on already changes nothing.
    if (enabled !== bindings.has(slug)) { revision++; if (enabled) bindings.set(slug, revision); else bindings.delete(slug); }
    const answer = { v: 1, machineId, revision };
    await onWrite();
    say(answer);
  });
});
await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, idpUrl = `${origin}/api/auth`;
const account = { idpUrl, issuer: origin, sub: "person", ownerKey: createHash("sha256").update(`${origin}\0person`).digest("hex"), catalogUrl: `${origin}/api/spaces` };
const other = { ...account, sub: "other", ownerKey: createHash("sha256").update(`${origin}\0other`).digest("hex") };
const row = (slug: string) => ({ id: `id-${slug}`, slug, name: slug, kind: "team", role: "member", registration: {
  space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
  userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: origin, audience: "cotal-cli" }, endpoints: { url: `${origin}/exchange/${slug}` } },
} });

const { createAccountComputer } = await import("../daemon/account.js");
const { createAccountReconciler } = await import("../daemon/account-reconcile.js");
const { connectCheck } = await import("../daemon/connect.js");
const { createHostedManagers } = await import("../daemon/manager.js");
const { daemonManagerRoot } = await import("../daemon/manager-root.js");
const { parseRequest } = await import("../daemon/protocol.js");
const { createServiceConnections } = await import("../daemon/service.js");
const { startInTurn, takeBackSpace } = await import("../daemon/service-request.js");
const { askAccount, SpaceSwitches, SwitchKept, SwitchUnknown } = await import("../daemon/space-switch.js");
const { routeRequests } = await import("../daemon/worker-owner.js");

let checks = 0;
const ok = (name: string) => { checks++; console.log(`ok   ${name}`); };
const until = async (what: string, test: () => boolean, ms = 20_000) => { for (const end = Date.now() + ms; !test();) { if (Date.now() > end) assert.fail(`${what} took more than ${ms / 1000} s`); await pause(20); } };
const launched = (space: string): number => existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(line => line === space).length : 0;
const waiting = (space: string): number => slow.get(space)?.length ?? 0;
const answer = (space: string): void => { slow.get(space)!.shift()!(); };
const hosts = createHostedManagers(home), services = createServiceConnections(home), reconciler = createAccountReconciler(home, services, hosts);
const computer = createAccountComputer(home, "0.238.0", reconciler);

/** Turn a space on, as setup does. `request` names it for its Cancel. */
const turnOn = (space: string, request = randomUUID().replaceAll("-", "")) => ({ request, ended: computer.intent(space, true, request).then(() => "on", (error: Error) => error.message) });
/** `undone`: the request left nothing on. `kept`: the space stays as it is. `unknown`: nobody can say. */
const cancel = async (space: string, request: string, within = 6_000): Promise<string> => {
  const from = performance.now(), answer = await takeBackSpace(space, request, { home, managers: hosts, reconciler }).then(() => "undone", (error: unknown) => error instanceof SwitchKept ? "kept" : error instanceof SwitchUnknown ? "unknown" : (error as Error).message);
  assert.ok(performance.now() - from < within, `Cancel took ${Math.round(performance.now() - from)} ms`);
  return answer;
};
/** Cancel, while the account's host is slow to say how the space stands. `sent` lets it answer. */
const cancelSlowly = async (space: string, request: string) => {
  looks = [];
  const answered = cancel(space, request);
  await until("the look before anything is taken back", () => looks!.length > 0);
  await pause(500);
  return { answered, sent: () => { const lists = looks!; looks = undefined; for (const give of lists) give(); } };
};
/** The space answers whatever it was asked, and isn't slow from now on. */
const answerAll = (space: string): void => { const questions = slow.get(space) ?? []; slow.delete(space); for (const give of questions) give(); };
/** The space's start asks before it launches, and gets no answer yet. The account's own look at the space asks the same first. */
const held = async (space: string) => { slow.set(space, []); const on = turnOn(space); await until("the account's question", () => waiting(space) === 1); answer(space); await until("the start's question", () => waiting(space) === 1); return on; };
/** The account turns the space on, and the person turns it off on this computer only. The account still has it on. */
const offHere = async (space: string) => {
  slow.set(space, []);
  bindings.set(space, ++revision);
  await until("the account's question", () => waiting(space) === 1);
  answer(space);
  await until("the start's question", () => waiting(space) === 1);
  reconciler.localRemoval(space);
  await hosts.disconnect(space, { local: true });
  slow.get(space)!.splice(0).forEach(give => give());
};
/** The space's agent host is asked for, by something else or by the request that turned the space on. */
const startToo = (space: string, id: string = randomUUID()) => startInTurn({ space, id }, async start => await start(), { home, managers: hosts, reconciler });
/** Whether the status says that the account wants this computer in the space. */
const wanted = (space: string): boolean => computer.status().spaces.some(item => item.space === space && item.desired);
/** Another account of this computer has the space on. Its change that turned it on has this number. */
const onForOther = (space: string, at: number): Promise<void> => reconciler.apply(other as never, { v: 1, account: other, spaces: [row(space)] } as never, at, { [`id-${space}`]: at }).then(() => reconciler.settled());
/** That account had the space on this computer, and it was removed here. This account has listed it since. */
const removedForOther = async (space: string, at: number) => {
  removeMesh(space);
  down.add(space);
  await onForOther(space, at);
  reconciler.localRemoval(space);
  removeMesh(space);
  importAccountComputerSpace(account as never, row(space) as never);
  down.delete(space);
};
/** Off on both sides, whatever a case left. */
const clear = async (space: string) => { if (bindings.delete(space)) revision++; answerAll(space); await hosts.disconnect(space, { local: true }); };
const SPACES = ["queued", "overtaken", "refused", "starting", "early", "late", "flight", "unlisted", "changed", "conflict", "running", "again", "beside", "first", "ahead", "gone", "anew", "before", "here", "kept", "twice", "lost", "gate", "silent", "mute", "one", "other", "removed", "leaving", "next", "elsewhere", "retry", "earlier", "shared", "both", "moved", "pair", "off", "hangs", "swift"];
try {
  saveIdpSession(home, idpUrl, { token: "fixture-session", sub: "person", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  // This computer knew each of them before, so a start asks the space first.
  for (const space of SPACES) { importAccountComputerSpace(account as never, row(space) as never); assert.equal((await connectCheck(space, home)).outcome, "ready-to-register"); }
  writeFileSync(join(home, "space-catalogs.json"), JSON.stringify({ ver: 1, accounts: { [account.ownerKey]: { ...account, advertised: false } } }), { mode: 0o600 });
  await computer.start();
  assert.deepEqual([computer.status().mode, computer.status().hostSupport], ["account", "supported"]);

  {
    let go = () => {};
    void reconciler.serial(() => new Promise<void>(done => { go = done; }));
    const { request, ended } = turnOn("queued");
    await pause(200);
    assert.equal(await cancel("queued", request), "undone");
    go();
    assert.deepEqual([await ended, writes], ["This was cancelled before the space was turned on.", []]);
    ok("what the account wasn't asked for yet, it isn't asked for any more");
  }
  {
    let go = () => {};
    void reconciler.serial(() => new Promise<void>(done => { go = done; }));
    const first = turnOn("pair"), second = turnOn("pair");
    await pause(200);
    assert.deepEqual([await cancel("pair", first.request), await cancel("pair", second.request)], ["undone", "undone"]);
    go();
    assert.deepEqual([await first.ended, await second.ended], Array(2).fill("This was cancelled before the space was turned on."));
    await pause(500);
    assert.deepEqual([writes, bindings.has("pair"), launched("pair")], [[], false, 0]);
    ok("so are two requests that both wait for their turn");
  }
  {
    let go = () => {};
    void reconciler.serial(() => new Promise<void>(done => { go = done; }));
    const { request, ended } = turnOn("off"), off = computer.intent("off", false);
    await pause(200);
    assert.equal(await cancel("off", request), "undone");
    go();
    assert.deepEqual([await ended, await off], ["This was cancelled before the space was turned on.", true]);
    await pause(500);
    assert.deepEqual([writes.splice(0), bindings.has("off"), launched("off")], [["off off"], false, 0]);
    ok("and one that waits while the space is being turned off");
  }
  {
    const request = randomUUID().replaceAll("-", "");
    assert.equal(await cancel("overtaken", request), "unknown");
    assert.equal(await turnOn("overtaken", request).ended, "This was cancelled before the space was turned on.");
    await startToo("overtaken", request);
    assert.deepEqual([writes, bindings.has("overtaken"), launched("overtaken")], [[], false, 0]);
    const { ended } = turnOn("overtaken");
    await until("the launch for another request", () => launched("overtaken") === 1);
    assert.deepEqual(writes.splice(0), ["overtaken on"]);
    await clear("overtaken");
    await ended;
    ok("a request that comes after its own Cancel changes nothing and starts nothing");
  }
  {
    instead = 403;
    const { request, ended } = turnOn("refused");
    assert.match(await ended, /refused this space change/);
    assert.deepEqual([await cancel("refused", request), writes.splice(0)], ["unknown", ["refused on"]]);
    ok("where the account didn't confirm the change, nobody says that nothing is on, and it isn't asked again");
  }
  {
    const { request, ended } = await held("starting");
    assert.equal(bindings.has("starting"), true);
    assert.equal(await cancel("starting", request), "undone");
    await ended;
    assert.equal(await Promise.race([reconciler.settled().then(() => "settled"), pause(1_000, "waiting")]), "settled", "a successful Cancel still settles before the space answers");
    assert.deepEqual([writes.splice(0), bindings.has("starting"), hosts.status("starting").state, reconciler.held("starting")?.removed ?? true], [["starting on", "starting off"], false, "stopped", true]);
    answer("starting");
    await pause(500);
    assert.equal(launched("starting"), 0, "an answer that comes later starts nothing");
    assert.equal(await cancel("starting", request), "unknown", "and a second Cancel changes nothing");
    assert.deepEqual(writes, []);
    answerAll("starting");
    await startToo("starting", request);
    assert.equal(launched("starting"), 0, "a start that the cancelled request asked for comes too late");
    const started = startToo("starting");
    await until("the start that something else asks for", () => launched("starting") === 1);
    await clear("starting");
    await started;
    ok("a space whose agent host wasn't launched yet is taken back, and its request starts nothing there any more");
  }
  {
    slow.set("early", []);
    const { request, ended } = turnOn("early");
    await until("the account's question", () => waiting("early") === 1);
    assert.deepEqual([await cancel("early", request), waiting("early")], ["undone", 1], "nobody waits for the space's answer");
    await ended;
    answerAll("early");
    await pause(500);
    assert.deepEqual([writes.splice(0), launched("early"), hosts.status("early").state], [["early on", "early off"], 0, "stopped"]);
    await clear("early");
    ok("so is one whose start hadn't begun");
  }
  {
    // Something else has the queue for longer than a start usually takes to begin.
    let go = () => {};
    onWrite = () => { onWrite = () => {}; void reconciler.serial(() => new Promise<void>(done => { go = done; })); };
    const { request, ended } = turnOn("late");
    await until("the account's change", () => bindings.has("late"));
    const cancelled = cancel("late", request);
    await pause(3_500);
    assert.deepEqual(writes, ["late on"]);
    go();
    assert.equal(await cancelled, "undone");
    await ended;
    await pause(500);
    assert.deepEqual([writes.splice(0), launched("late"), hosts.status("late").state], [["late on", "late off"], 0, "stopped"]);
    ok("neither does it matter how long the queue takes before the start could begin");
  }
  {
    let send = () => {};
    onWrite = () => { onWrite = () => {}; return new Promise<void>(done => { send = done; }); };
    const { request, ended } = turnOn("flight");
    await until("the account's change", () => bindings.has("flight"));
    const cancelled = cancel("flight", request);
    await pause(200);
    send();
    assert.equal(await cancelled, "undone");
    await ended;
    await pause(500);
    assert.deepEqual([writes.splice(0), launched("flight"), hosts.status("flight").state], [["flight on", "flight off"], 0, "stopped"], "a space that answers at once isn't started in between");
    ok("a Cancel that comes while the account answers takes the space back once it has answered");
  }
  {
    // From the change on, the account is slow to give its list, so this computer has no record of the space yet.
    onWrite = () => { looks ??= []; };
    const { request, ended } = turnOn("unlisted");
    await until("the look after the change", () => (looks?.length ?? 0) > 0);
    assert.deepEqual([reconciler.held("unlisted"), wanted("unlisted")], [undefined, true]);
    const cancelled = cancel("unlisted", request);
    await until("the look before it is taken back", () => looks!.length > 1);
    looks!.splice(0).forEach(give => give());
    assert.deepEqual([await cancelled, wanted("unlisted")], ["undone", false], "the status doesn't wait for the account's next list");
    onWrite = () => {};
    const lists = looks!;
    looks = undefined;
    for (const give of lists) give();
    await ended;
    assert.deepEqual([writes.splice(0), launched("unlisted")], [["unlisted on", "unlisted off"], 0]);
    ok("a space that the account's list hasn't named yet isn't wanted any more either");
  }
  {
    const { request, ended } = await held("changed");
    // Somebody turned it off and on again in the dashboard.
    bindings.set("changed", revision += 2);
    assert.deepEqual([await cancel("changed", request), writes.splice(0), bindings.has("changed")], ["kept", ["changed on"], true]);
    answerAll("changed");
    await until("the start that goes on", () => launched("changed") === 1);
    await clear("changed");
    await ended;
    assert.equal(launched("changed"), 1);
    ok("a space that somebody changed since stays on, and its start goes on");
  }
  {
    const { request, ended } = await held("conflict");
    instead = 409;
    assert.deepEqual([await cancel("conflict", request), writes.splice(0), bindings.has("conflict")], ["kept", ["conflict on", "conflict off"], true], "it is asked once");
    await clear("conflict");
    await ended;
    ok("neither does it go off where the account says that something changed in between");
  }
  {
    const { request, ended } = turnOn("running");
    await until("the launch", () => launched("running") === 1);
    assert.deepEqual([await cancel("running", request), writes.splice(0), hosts.hasLiveChild("running")], ["kept", ["running on"], true]);
    await clear("running");
    await ended;
    ok("a space whose agent host was launched stays on, because agents can run there");
  }
  {
    const { request, ended } = await held("again"), { answered, sent } = await cancelSlowly("again", request);
    // The person turns it on again while the account is still being asked how it stands.
    const second = turnOn("again");
    await pause(200);
    sent();
    assert.equal(await answered, "kept");
    answerAll("again");
    await until("the start for the second request", () => launched("again") === 1);
    assert.deepEqual([writes.splice(0), bindings.has("again"), reconciler.held("again")?.removed], [["again on", "again on"], true, false]);
    await clear("again");
    await Promise.all([ended, second.ended]);
    ok("a space that is turned on again while its Cancel asks the account stays on");
  }
  {
    const { request, ended } = await held("beside"), { answered, sent } = await cancelSlowly("beside", request);
    // Something else asks for its agent host meanwhile.
    const started = startToo("beside");
    answerAll("beside");
    await pause(500);
    assert.equal(launched("beside"), 0, "a start waits for its turn");
    sent();
    assert.equal(await answered, "undone");
    assert.deepEqual([(await started).state, launched("beside"), writes.splice(0), bindings.has("beside"), reconciler.held("beside")?.removed ?? true], ["stopped", 0, ["beside on", "beside off"], false, true]);
    await ended;
    ok("a start that was asked for during a Cancel waits, and starts nothing in a space that is off by then");
  }
  {
    const { request, ended } = await held("first"), started = startToo("first");
    slow.delete("first");
    assert.equal(await cancel("first", request), "undone");
    await Promise.all([started, ended]);
    assert.deepEqual([launched("first"), hosts.status("first").state, writes.splice(0), bindings.has("first")], [0, "stopped", ["first on", "first off"], false]);
    ok("neither does one that waited for its turn before the Cancel");
  }
  {
    const { request, ended } = await held("ahead");
    // Another start has its turn before the space is taken back.
    void reconciler.serial(async () => { answerAll("ahead"); while (!launched("ahead")) { void hosts.start("ahead").catch(() => {}); await pause(50); } });
    assert.deepEqual([await cancel("ahead", request), writes.splice(0), hosts.hasLiveChild("ahead")], ["kept", ["ahead on"], true]);
    await clear("ahead");
    await ended;
    ok("a space whose agent host is launched before its turn comes stays on");
  }
  {
    const { request, ended } = await held("gone");
    // Somebody turned it off in the dashboard.
    bindings.delete("gone");
    revision++;
    assert.equal(await cancel("gone", request), "undone");
    answerAll("gone");
    await ended;
    await pause(500);
    assert.deepEqual([writes.splice(0), launched("gone"), hosts.status("gone").state, reconciler.held("gone")?.removed ?? true], [["gone on"], 0, "stopped", true]);
    ok("a space that somebody turned off meanwhile is off, and nothing starts there");
  }
  {
    await offHere("anew");
    // Somebody turns it off and on again in the dashboard right before this request does.
    let lists = 0;
    onList = () => { if (++lists === 2) bindings.set("anew", revision += 2); };
    const { request, ended } = await held("anew");
    onList = () => {};
    assert.deepEqual([await cancel("anew", request), writes.splice(0), bindings.has("anew"), reconciler.held("anew")?.removed], ["kept", ["anew on"], true, false]);
    await clear("anew");
    await ended;
    ok("a space that was off on this computer only and was turned on anew in between stays on");
  }
  {
    // Somebody turns it on in the dashboard right before this request does.
    let lists = 0;
    onList = () => { if (++lists === 2) bindings.set("before", ++revision); };
    const { request, ended } = await held("before");
    onList = () => {};
    assert.deepEqual([await cancel("before", request), writes.splice(0), bindings.has("before")], ["kept", ["before on"], true]);
    answerAll("before");
    await until("its start", () => launched("before") === 1);
    await clear("before");
    await ended;
    ok("a space that was on before the request stays on, and its start wasn't held back");
  }
  {
    await offHere("here");
    const { request, ended } = await held("here");
    assert.equal(reconciler.held("here")?.removed, false);
    assert.equal(await cancel("here", request), "undone");
    await ended;
    assert.deepEqual([writes.splice(0), bindings.has("here"), reconciler.held("here")?.removed], [["here on"], true, true]);
    slow.get("here")!.splice(0).forEach(give => give());
    await pause(7_000);
    assert.deepEqual([launched("here"), hosts.status("here").state, reconciler.held("here")?.removed], [0, "stopped", true], "the account's next lists leave it off");
    await clear("here");
    ok("a space that was off on this computer only is off here again, and the account isn't asked to change anything");
  }
  {
    const file = seatRecordPath(daemonManagerRoot("kept", home), "kept", "earlier-agent");
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(file, "{}", { mode: 0o600 });
    const { request, ended } = await held("kept");
    assert.deepEqual([await cancel("kept", request), writes.splice(0), bindings.has("kept")], ["kept", ["kept on"], true]);
    await clear("kept");
    await ended;
    ok("a space with the record of an agent stays on: that agent may still run");
  }
  {
    const first = await held("twice"), second = turnOn("twice");
    assert.equal(await cancel("twice", first.request), "kept", "the second one is about to turn it on");
    assert.deepEqual([await cancel("twice", second.request), bindings.has("twice")], ["undone", true], "the second one had changed nothing yet");
    answerAll("twice");
    await until("the start by the account's next list", () => launched("twice") === 1);
    await clear("twice");
    await Promise.all([first.ended, second.ended]);
    assert.deepEqual(writes.splice(0), ["twice on"]);
    ok("only the last request that turned a space on can take it back");
  }
  {
    const { request, ended } = await held("lost");
    instead = 503;
    assert.equal(await cancel("lost", request), "unknown");
    answerAll("lost");
    await until("the start by the account's next list", () => launched("lost") === 1);
    assert.deepEqual([writes.splice(0), bindings.has("lost")], [["lost on", "lost off"], true]);
    await clear("lost");
    await ended;
    ok("where nobody knows whether it went off, the account's next list decides");
  }
  {
    const space = "refused", request = randomUUID();
    // The setup request turned this space on. Only the start and its Cancel matter from here.
    await reconciler.switches.run(space, request, async made => {
      askAccount(made);
      made.takeBack = async () => { throw new SwitchKept("The space stays on."); };
      return true;
    });
    slow.set(space, []);
    const started = startToo(space, request);
    await until("the question before launch", () => waiting(space) === 1);
    try {
      assert.equal(await cancel(space, request), "kept");
      assert.equal((await started).state, "starting", "the request answers on Cancel");
      const settled = reconciler.settled();
      const wait = await Promise.race([settled.then(() => "settled"), pause(250, "waiting")]);
      assert.deepEqual([wait, reconciler.queue.busy(), hosts.status(space).state], ["waiting", true, "starting"]);
      await hosts.disconnect(space, { local: true });
      await settled;
      assert.equal(reconciler.queue.busy(), false);
    } finally { await clear(space); }
    ok("when Cancel leaves the space on, settling still waits for the start that goes on");
  }

  {
    // The start is ready to launch before the account has said how the space stands.
    const { request, ended } = await held("gate");
    // Somebody turned it off and on again in the dashboard, so it isn't taken back.
    bindings.set("gate", revision += 2);
    const { answered, sent } = await cancelSlowly("gate", request);
    answerAll("gate");
    await pause(700);
    assert.deepEqual([launched("gate"), hosts.status("gate").state], [0, "starting"], "it waits before its launch");
    sent();
    assert.equal(await answered, "kept");
    await until("the launch of that start", () => launched("gate") === 1, 3_000);
    await pause(1_500);
    assert.deepEqual([launched("gate"), writes.splice(0), bindings.has("gate")], [1, ["gate on"], true], "it launches once");
    await clear("gate");
    await ended;
    ok("a start that is ready meanwhile waits for the account, and launches once where the space stays on");
  }
  {
    const { request, ended } = await held("silent"), { answered, sent } = await cancelSlowly("silent", request);
    answerAll("silent");
    assert.deepEqual([await answered, launched("silent")], ["unknown", 0]);
    await until("the launch without the account's answer", () => launched("silent") === 1, 2_000);
    sent();
    await pause(1_000);
    assert.deepEqual([writes.splice(0), bindings.has("silent"), reconciler.held("silent")?.removed, hosts.hasLiveChild("silent")], [["silent on"], true, false, true], "an answer that comes later takes nothing back");
    await clear("silent");
    await ended;
    ok("an account that doesn't answer holds a start for a few seconds only, and the space stays on");
  }
  {
    const { request, ended } = await held("mute");
    // The account turns it off, and its answer never comes.
    let send = () => {};
    onWrite = () => { onWrite = () => {}; return new Promise<void>(done => { send = done; }); };
    assert.equal(await cancel("mute", request), "unknown");
    assert.deepEqual([writes.splice(0), bindings.has("mute"), reconciler.held("mute")?.removed ?? false], [["mute on", "mute off"], false, false], "nobody says that it is off");
    answerAll("mute");
    await until("the account's next list takes it off", () => hosts.status("mute").state === "stopped" && reconciler.held("mute") === undefined);
    send();
    await clear("mute");
    await ended;
    ok("where only the answer is lost, the account's next list takes the space off");
  }
  {
    // The Cancel has the number of the request that turned this space on, and names another one.
    const { request, ended } = await held("one");
    assert.equal(await cancel("other", request), "unknown");
    answerAll("one");
    await until("the launch", () => launched("one") === 1);
    assert.deepEqual([writes.splice(0), bindings.has("one"), bindings.has("other")], [["one on"], true, false]);
    await clear("one");
    await ended;
    ok("a Cancel that names another space stops nothing here");
  }
  {
    const { request, ended } = turnOn("removed");
    await until("the launch", () => launched("removed") === 1);
    // The person turns it off on this computer, as the row's button does.
    await reconciler.serial(async () => { reconciler.localRemoval("removed"); await hosts.disconnect("removed", { local: true }); });
    assert.deepEqual([await cancel("removed", request), writes.splice(0), bindings.has("removed")], ["unknown", ["removed on"], true]);
    await clear("removed");
    await ended;
    ok("a Cancel that comes after the space was removed here changes nothing in the account");
  }
  {
    const { request, ended } = await held("leaving"), left = computer.beginLogout(idpUrl);
    assert.deepEqual([await cancel("leaving", request), writes.splice(0), bindings.has("leaving")], ["kept", ["leaving on"], true]);
    answerAll("leaving");
    (await left)();
    await clear("leaving");
    await ended;
    ok("neither does one that comes after a sign-out has begun");
  }
  {
    const { request, ended } = await held("next");
    // The account has turned it off and is slow to say so. The person asks for the space again meanwhile.
    let send = () => {};
    onWrite = () => { onWrite = () => {}; return new Promise<void>(done => { send = done; }); };
    const cancelled = cancel("next", request);
    await until("the change back", () => !bindings.has("next"));
    const second = turnOn("next");
    send();
    assert.equal(await cancelled, "undone");
    await until("the second request's change", () => bindings.has("next"));
    assert.deepEqual([await cancel("next", second.request), bindings.has("next")], ["undone", false], "the second request can still be cancelled");
    answerAll("next");
    await Promise.all([ended, second.ended]);
    await pause(500);
    assert.deepEqual([writes.splice(0), launched("next"), hosts.status("next").state], [["next on", "next off", "next on", "next off"], 0, "stopped"]);
    await clear("next");
    ok("a Cancel leaves the next request that turns the space on its own Cancel");
  }
  {
    const { request, ended } = await held("elsewhere");
    // Somebody turned it off in the dashboard, and the person turns it on again while the account is still being asked how it stands.
    bindings.delete("elsewhere");
    revision++;
    const { answered, sent } = await cancelSlowly("elsewhere", request), second = turnOn("elsewhere");
    await pause(200);
    sent();
    assert.equal(await answered, "kept", "nobody says that nothing is on");
    await until("the second request's change", () => bindings.has("elsewhere"));
    answerAll("elsewhere");
    await until("the start for the second request", () => launched("elsewhere") === 1);
    assert.deepEqual([writes.splice(0), bindings.has("elsewhere"), reconciler.held("elsewhere")?.removed], [["elsewhere on", "elsewhere on"], true, false]);
    await clear("elsewhere");
    await Promise.all([ended, second.ended]);
    ok("a space that was off already and is being turned on again isn't called off");
  }
  {
    // The space's removal here was asked for before this request, and has its turn first.
    let go = () => {};
    void reconciler.serial(async () => { await new Promise<void>(done => { go = done; }); reconciler.localRemoval("earlier"); });
    slow.set("earlier", []);
    const { request, ended } = turnOn("earlier");
    await pause(200);
    go();
    await until("the account's change", () => bindings.has("earlier"));
    assert.equal(await cancel("earlier", request), "undone");
    await ended;
    assert.deepEqual([writes.splice(0), bindings.has("earlier"), launched("earlier")], [["earlier on", "earlier off"], false, 0]);
    await clear("earlier");
    ok("neither does a removal here that comes before the request take its Cancel away");
  }
  {
    const { request, ended } = await held("retry");
    // The space can't say twice whether it is still the same one, so the start waits two seconds for its next try.
    down.add("retry");
    for (const failed of ["first", "second"]) {
      await until(`the ${failed} question`, () => waiting("retry") === 1);
      answer("retry");
      await until(`the wait after the ${failed} try`, () => hosts.status("retry").nextTryAt !== undefined);
    }
    down.delete("retry");
    let go = () => {};
    void reconciler.serial(() => new Promise<void>(done => { go = done; }));
    // Something else has the queue, so the Cancel waits for its turn.
    const cancelled = cancel("retry", request), started = startToo("retry", request);
    assert.deepEqual([await Promise.race([started.then(({ nextTryAt }) => nextTryAt !== undefined), pause(1_000)]), waiting("retry")], [true, 0]);
    go();
    assert.equal(await cancelled, "undone");
    answerAll("retry");
    await ended;
    await pause(500);
    assert.deepEqual([writes.splice(0), launched("retry"), hosts.status("retry").state], [["retry on", "retry off"], 0, "stopped"]);
    await clear("retry");
    ok("a start that waits for its next try isn't begun for a request that was cancelled");
  }
  {
    await removedForOther("shared", revision);
    const theirs = reconciler.held("shared"), { request, ended } = turnOn("shared");
    assert.deepEqual([theirs?.owner, theirs?.removed, await ended], [other.ownerKey, true, "on"]);
    assert.deepEqual(reconciler.held("shared"), theirs, "it stays removed for the other account");
    assert.deepEqual([await cancel("shared", request), writes.splice(0), bindings.has("shared")], ["kept", ["shared on"], true]);
    assert.deepEqual(reconciler.held("shared"), theirs);
    await clear("shared");
    // Both accounts have it on by a change of the same number, and this one never turned it off.
    await removedForOther("both", revision + 1);
    bindings.set("both", ++revision);
    const same = reconciler.held("both"), again = turnOn("both");
    assert.deepEqual([same?.revision, await again.ended], [revision, "on"]);
    assert.deepEqual([await cancel("both", again.request), writes.splice(0), bindings.has("both"), reconciler.held("both")], ["kept", ["both on"], true, same]);
    await clear("both");
    ok("what this computer has written down for another account stays as it is");
  }
  {
    down.add("moved");
    const { request, ended } = turnOn("moved");
    assert.equal(await ended, "on");
    // The space doesn't answer, so nothing is launched there. The person gives it to another account of this computer.
    await onForOther("moved", revision);
    reconciler.retainAccounts([other.ownerKey]);
    await reconciler.transfer("moved", other as never, idpUrl, new AbortController().signal);
    const moved = reconciler.held("moved");
    assert.deepEqual([moved?.owner, moved?.removed], [other.ownerKey, false]);
    assert.deepEqual([await cancel("moved", request), writes.splice(0), bindings.has("moved"), reconciler.held("moved"), launched("moved")], ["unknown", ["moved on"], true, moved, 0]);
    await clear("moved");
    ok("a Cancel that comes after the space was moved to another account changes nothing");
  }
  {
    // The agent host of the first one runs and never answers, so its start goes on for more than a minute.
    const first = turnOn("hangs");
    await until("the launch", () => launched("hangs") === 1);
    const from = performance.now(), { request, ended } = await held("swift");
    assert.equal(await first.ended, "on", "the account has turned it on, and its start goes on beside that");
    assert.equal(await cancel("swift", request), "undone");
    await ended;
    answerAll("swift");
    const second = turnOn("swift");
    await until("the second space's launch", () => launched("swift") === 1);
    assert.equal(await second.ended, "on");
    assert.deepEqual([writes.splice(0), hosts.status("hangs").state, reconciler.queue.busy()], [["hangs on", "swift on", "swift off", "swift on"], "starting", true]);
    assert.ok(performance.now() - from < 30_000, `it took ${Math.round(performance.now() - from)} ms`);
    let left = false;
    const leaving = computer.beginLogout(idpUrl).then(resume => { left = true; return resume; });
    await pause(1_000);
    assert.equal(left, false, "a sign-out waits for the starts that are under way");
    await Promise.all(["hangs", "swift"].map(space => hosts.disconnect(space, { local: true })));
    (await leaving)();
    await Promise.all(["hangs", "swift"].map(clear));
    ok("a space that is still starting holds up neither the next one nor its Cancel");
  }

  {
    const serial = <T>(work: () => Promise<T>) => work(), nothing = async () => assert.fail("nothing to take back"), minutes = (count: number) => { const at = performance.now() + count * 60_000; Object.defineProperty(performance, "now", { value: () => at, configurable: true }); };
    let turned = 0, back = 0;
    const turn = async (made?: import("../daemon/space-switch.js").SwitchOn) => { askAccount(made); turned++; made!.takeBack = async still => { assert.ok(still()); back++; }; return true; };
    const undo = (takeBack: (still: () => boolean) => Promise<void>) => takeBack(() => true);
    try {
      const switches = new SpaceSwitches();
      await assert.rejects(switches.cancel("side", "early", serial, nothing), SwitchUnknown);
      for (let i = 1; i < 1_000; i++) await assert.rejects(switches.cancel("side", `other-${i}`, serial, nothing), SwitchUnknown);
      await switches.run("side", "late", turn);
      await assert.rejects(switches.cancel("side", "late", serial, undo), SwitchUnknown, "there is no room for another one");
      assert.deepEqual([switches.signal("side")?.aborted, turned, back], [false, 1, 0], "so that request goes on");
      minutes(9);
      await assert.rejects(switches.run("side", "early", turn), SwitchKept);
      Reflect.deleteProperty(performance, "now");
      minutes(11);
      await switches.cancel("side", "late", serial, undo);
      await switches.run("side", "early", turn);
      assert.deepEqual([turned, back], [2, 1]);
    } finally { Reflect.deleteProperty(performance, "now"); }
    ok("a Cancel holds for its request for ten minutes, and none is dropped for another");
    const two = new SpaceSwitches();
    await two.run("side", "a1", turn);
    await assert.rejects(two.cancel("another", "a1", serial, nothing), SwitchUnknown);
    assert.equal(two.signal("side")?.aborted, false);
    // Both spaces were turned on by requests of the same number.
    await two.run("side", "b1", turn);
    await two.run("another", "b1", turn);
    await two.cancel("side", "b1", serial, undo);
    assert.deepEqual([two.signal("another", "b1")?.aborted, back], [false, 2]);
    ok("a Cancel stops nothing in another space, whatever number it names");
    // The service started anew in between, or the space's host keeps no record of this computer.
    await assert.rejects(new SpaceSwitches().cancel("side", "late", serial, nothing), SwitchUnknown);
    const plain = new SpaceSwitches();
    assert.equal(await plain.run("side", "late", async () => false), false);
    assert.equal(plain.signal("side"), undefined);
    await assert.rejects(plain.cancel("side", "late", async () => assert.fail("there is nothing to have a turn for"), nothing), SwitchUnknown);
    ok("a service that has no record of the change takes nothing back and says that it doesn't know");
  }

  {
    // Each request asks the account when its own turn comes, whichever of them came first.
    let back = 0;
    const switches = new SpaceSwitches();
    const begin = (request?: string) => {
      let turn = (_: "asks" | "fails") => {};
      const comes = new Promise<string>(done => { turn = done; });
      const ended = switches.run("side", request, async made => {
        if (await comes === "fails") throw new Error("refused before the account was asked");
        askAccount(made);
        made.takeBack = async still => { assert.ok(still()); back++; };
        return true;
      }).then(() => "on", (error: unknown) => error instanceof SwitchKept ? "cancelled" : "failed");
      return (how: "asks" | "fails") => { turn(how); return ended; };
    };
    const takeBack = (request: string) => switches.cancel("side", request, work => work(), undo => undo(() => true)).then(() => "undone", (error: unknown) => error instanceof SwitchKept ? "kept" : error instanceof SwitchUnknown ? "unknown" : "failed");
    for (const how of ["asks", "fails"] as const) {
      const first = begin(`first-${how}`), later = begin();
      assert.deepEqual([await later(how), await first("asks"), await takeBack(`first-${how}`)], [how === "asks" ? "on" : "failed", "on", "undone"]);
    }
    assert.equal(back, 2);
    ok("a request that turned the space on last can be taken back, also where a later one had its turn before it or failed");
    const early = begin(), before = begin("before");
    assert.deepEqual([await before("asks"), await early("asks"), await takeBack("before"), back], ["on", "on", "unknown", 2]);
    // One that still waits is about to switch the space. Where it fails, the space stays as it is, and its start isn't held back.
    const asked = begin("asked"), waits = begin("waits");
    assert.deepEqual([await asked("asks"), await takeBack("asked"), await waits("fails"), switches.signal("side")], ["on", "kept", "failed", undefined]);
    // One that was cancelled while it waited doesn't count.
    const third = begin("third"), fourth = begin("fourth");
    assert.deepEqual([await third("asks"), await takeBack("fourth"), await takeBack("third"), await fourth("asks"), back], ["on", "undone", "undone", "cancelled", 3]);
    ok("a request that has its turn afterwards or still waits for it ends that, and one that was cancelled doesn't");
    // The number was used before, once by a request that still waits and once by the one that turned the space on.
    const once = begin("twice"), refused = [await begin("twice")("asks")];
    assert.equal(await once("asks"), "on");
    refused.push(await begin("twice")("asks"));
    assert.deepEqual([refused, switches.signal("side")?.aborted, await takeBack("twice"), back, switches.signal("side")], [["cancelled", "cancelled"], false, "undone", 4, undefined]);
    ok("a second request with the same number changes nothing, and the Cancel is the first one's");
    // One that failed before it asked the account changed nothing, so its number is free at once.
    assert.deepEqual([await begin("again")("fails"), await begin("again")("asks"), await takeBack("again"), back], ["failed", "on", "undone", 5]);
    const later = (minutes: number) => { const at = performance.now() + minutes * 60_000; Object.defineProperty(performance, "now", { value: () => at, configurable: true }); };
    try {
      assert.deepEqual([await begin("1")("asks"), await begin("2")("asks")], ["on", "on"]);
      later(9);
      assert.equal(await begin("2")("asks"), "cancelled");
      later(2);
      assert.deepEqual([await begin("1")("asks"), await takeBack("1"), back], ["on", "undone", 6]);
      assert.equal(await begin("2")("asks"), "on");
      later(11);
      // The new one fails, and its Cancel doesn't take back what the old one of that number changed.
      assert.deepEqual([await begin("2")("fails"), await takeBack("2"), back], ["failed", "unknown", 6]);
      const full = new SpaceSwitches();
      let turned = 0;
      const turn = async (made: import("../daemon/space-switch.js").SwitchOn) => { askAccount(made); turned++; return true; };
      for (let i = 0; i < 1_000; i++) await full.run("side", `turn-${i}`, turn);
      await assert.rejects(full.run("side", "one-more", turn), SwitchKept);
      assert.equal(turned, 1_000);
      later(11);
      await full.run("side", "one-more", turn);
      assert.equal(turned, 1_001);
    } finally { Reflect.deleteProperty(performance, "now"); }
    ok("a number stands for a request that asked the account for ten minutes, and then for the next one that comes with it");
  }

  {
    // A worker that is older than the service in front of it would turn the space off, whatever happened to it.
    const answers: unknown[] = [];
    let passed = 0;
    for (const [version, undoes] of [[6, "a1"], [6, undefined], [7, "a1"]] as const) {
      const pending = new Map<number, { timer: ReturnType<typeof setTimeout> }>();
      const route = routeRequests({ active: () => ({ version, pending, channel: { send: () => { passed++; return true; } } }) as never, fenced: () => false, ready: () => true, retiring: new Set(), services: {} as never, status: () => { throw new Error("nobody asks for the status"); } });
      route({ v: 1, id: "ask", op: "space-intent", space: "queued", enabled: false, ...(undoes ? { undoes } : {}) }, { write: async (frame: { error?: { code: string } }) => { answers.push(frame.error?.code); }, replyTask: () => {} } as never);
      for (const { timer } of pending.values()) clearTimeout(timer);
    }
    assert.deepEqual([answers, passed], [["UNKNOWN_OP"], 2]);
    ok("an older worker is asked to turn a space off, and never to take one back");
  }

  {
    let go = () => {}, given: number | undefined;
    const ahead = reconciler.serial(() => new Promise<void>(resolve => { go = resolve; })), before = performance.now();
    const waiting = startInTurn({ space: "asked-early", id: randomUUID() }, async start => await start(),
      { home, managers: { ...hosts, start: async (space, begun, asked) => { begun?.(); given = asked; return hosts.status(space); } }, reconciler });
    const after = performance.now();
    await pause(100);
    go();
    await Promise.all([ahead, waiting]);
    assert.ok(given !== undefined && given >= before && given <= after, `asked at ${given}, between ${before} and ${after}`);
    ok("a start that waited its turn says when it was asked for");
  }

  const parsed = (more: object) => parseRequest(JSON.stringify({ v: 1, id: "ask", op: "space-intent", space: "queued", ...more })).ok;
  assert.deepEqual([{ enabled: false, undoes: "a1" }, { enabled: true, undoes: "a1" }, { enabled: false, undoes: 1 }, { enabled: false, undoes: "" }, { enabled: false }].map(parsed), [true, false, false, false, true]);
  ok("only a request that turns a space off can name the one that it takes back");
} finally {
  await computer.close();
  await hosts.close();
  await services.close();
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
}
console.log(`${checks} checks passed`);
assert.equal(checks, 48);
