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
import { seatRecordPath } from "@cotal-ai/workspace";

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
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  const say = (body: unknown, status = 200) => { res.writeHead(status); res.end(JSON.stringify(body)); };
  if (req.url === "/api/auth/token") return say({ token: `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ sub: "person", exp: Math.floor(Date.now() / 1000) + 3600 })}.${encode("signature")}` });
  const space = /^\/exchange\/([a-z-]+)\/service-endpoint-authority$/.exec(req.url ?? "")?.[1];
  if (space) {
    const answer = () => say({ v: 1, kind: "service-endpoint-authority-info", space, accountPublicKey: `A${"B".repeat(55)}` }), waiting = slow.get(space);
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
const { SwitchKept, SwitchUnseen } = await import("../daemon/space-switch.js");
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
/** `undone`: the request left nothing on. `kept`: the space stays as it is. `unseen`: the request never came here. Otherwise nobody knows. */
const cancel = async (space: string, request: string): Promise<string> => {
  const from = performance.now(), answer = await takeBackSpace(space, request, { home, managers: hosts, reconciler }).then(() => "undone", (error: unknown) => error instanceof SwitchKept ? "kept" : error instanceof SwitchUnseen ? "unseen" : (error as Error).message);
  assert.ok(performance.now() - from < 6_000, `Cancel took ${Math.round(performance.now() - from)} ms`);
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
/** Off on both sides, whatever a case left. */
const clear = async (space: string) => { if (bindings.delete(space)) revision++; answerAll(space); await hosts.disconnect(space, { local: true }); };
const SPACES = ["queued", "overtaken", "refused", "starting", "early", "late", "flight", "unlisted", "changed", "conflict", "running", "again", "beside", "first", "ahead", "gone", "anew", "before", "here", "kept", "twice", "lost"];
try {
  saveIdpSession(home, idpUrl, { token: "fixture-session", sub: "person", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  // This computer knew each of them before, so a start asks the space first.
  for (const space of SPACES) { importAccountComputerSpace(account as never, row(space) as never); assert.equal((await connectCheck(space, home)).outcome, "ready-to-register"); }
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
    const request = randomUUID().replaceAll("-", "");
    assert.equal(await cancel("overtaken", request), "unseen");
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
    assert.deepEqual([await cancel("refused", request), writes.splice(0)], ["undone", ["refused on"]]);
    ok("what the account refused is off, and nothing has to be taken back");
  }
  {
    const { request, ended } = await held("starting");
    assert.equal(bindings.has("starting"), true);
    assert.equal(await cancel("starting", request), "undone");
    await ended;
    assert.deepEqual([writes.splice(0), bindings.has("starting"), hosts.status("starting").state, reconciler.held("starting")?.removed ?? true], [["starting on", "starting off"], false, "stopped", true]);
    answer("starting");
    await pause(500);
    assert.equal(launched("starting"), 0, "an answer that comes later starts nothing");
    assert.equal(await cancel("starting", request), "kept", "and a second Cancel changes nothing");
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
    assert.equal(await cancel("twice", first.request), "kept");
    assert.deepEqual([await cancel("twice", second.request), bindings.has("twice")], ["undone", true], "the second one had changed nothing yet");
    await clear("twice");
    await Promise.all([first.ended, second.ended]);
    assert.deepEqual(writes.splice(0), ["twice on"]);
    ok("only the last request that turned a space on can take it back");
  }
  {
    const { request, ended } = await held("lost");
    instead = 503;
    const answered = await cancel("lost", request);
    assert.ok(!["undone", "kept"].includes(answered), answered);
    answerAll("lost");
    await until("the start by the account's next list", () => launched("lost") === 1);
    assert.deepEqual([writes.splice(0), bindings.has("lost")], [["lost on", "lost off"], true]);
    await clear("lost");
    await ended;
    ok("where nobody knows whether it went off, the account's next list decides");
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
assert.equal(checks, 24);
