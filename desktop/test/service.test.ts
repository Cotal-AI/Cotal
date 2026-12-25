import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, CLOUD, nothingSetUp, NOW, refused, seats, settle, silent, stage, started, stoppedByYou, VERSION, working, type Refused } from "./stage.ts";

test("what the window knows about the service follows from how it answers", async context => {
  const cases: [string, Refused, string, boolean][] = [
    ["nothing was ever set up", nothingSetUp(), "not-set-up", false],
    ["the person stopped it", stoppedByYou(), "stopped", false],
    ["it is set up and nobody stopped it", refused("NOT_RUNNING", { detail: { installed: true } }), "silent", true],
    ["it does not answer", silent(), "silent", true],
    ["it was lost mid-answer", refused("DAEMON_LOST"), "silent", true],
    ["the disk is full", refused("DISK_FULL", { message: "no space left" }), "problem", true],
    ["another program has its place", refused("CONFLICT", { native: { code: "SOCKET_IN_USE" } }), "problem", true],
    ["setup stopped partway", refused("SETUP_INTERRUPTED"), "setup-interrupted", true],
    ["setup runs now", refused("SETUP_RUNNING"), "setup-running", true],
  ];
  const it = stage(context), { service } = it.app;
  for (const [name, status, phase, kept] of cases) {
    it.status = working();
    assert.equal(await service.read(), true, name);
    it.status = status;
    assert.equal(await service.read(), false, name);
    assert.equal(service.get().phase, phase, name);
    assert.equal(service.get().status !== undefined, kept, `${name}: whether the last answer is still shown`);
  }
  assert.equal(cases.length, 9);
});

test("a stopped service still says whose computer this is", async context => {
  const it = stage(context, stoppedByYou());
  await it.app.service.read();
  assert.deepEqual(it.app.service.get().account, { idpUrl: CLOUD, label: "ada@example.com" });
});

test("a silence is waited out for two minutes, and one answer ends it", async context => {
  const it = stage(context, silent()), { service } = it.app;
  await service.read();
  await it.pass(119_999);
  assert.equal(service.get().overdue, false);
  await it.pass(1);
  assert.equal(service.get().overdue, true);
  it.status = working();
  await service.read();
  assert.deepEqual([service.get().phase, service.get().overdue], ["ready", false]);
});

test("the service says by itself how it is", async context => {
  const it = await started(context);
  const reads = it.sent("status").length;
  await it.say(working({ agents: [seats("acme", agent("writer"))] }));
  assert.deepEqual(it.app.service.agents(), ["writer (Claude Code)"]);
  await it.pass(30_000);
  assert.equal(it.sent("status").length, reads, "nothing is read while the watch is open");
});

test("a service too old to say it is read every five seconds", async context => {
  const it = stage(context);
  it.replies["status-watch"] = refused("UNKNOWN_OP");
  it.app.service.follow();
  await settle();
  assert.equal(it.sent("status").length, 1);
  await it.pass(4_999);
  assert.equal(it.sent("status").length, 1);
  await it.pass(1);
  assert.equal(it.sent("status").length, 2);
});

test("a watch that ends without a word is no watch, so the service is read instead", async context => {
  const it = stage(context);
  it.replies["status-watch"] = {};
  it.app.service.follow();
  await settle();
  assert.deepEqual([it.app.service.get().phase, it.sent("status").length], ["ready", 1]);
  await it.pass(5_000);
  assert.deepEqual([it.sent("status-watch").length, it.sent("status").length], [2, 2]);
});

test("a watch that ends is opened again, more slowly each time", async context => {
  const it = stage(context, silent());
  it.app.service.follow();
  await settle();
  const seen: number[] = [];
  for (const wait of [1_000, 2_000, 5_000, 10_000, 30_000, 30_000]) { await it.pass(wait); seen.push(it.sent("status-watch").length); }
  assert.deepEqual(seen, [2, 3, 4, 5, 6, 7]);
});

test("an answer that was asked for earlier never replaces a newer one", async context => {
  const it = stage(context), { service } = it.app;
  it.replies.status = undefined;
  const first = service.read(), older = it.last("status"), second = service.read(), newer = it.last("status");
  newer.answer(working({ agents: [seats("acme", agent("writer"))] }));
  await second;
  older.answer(working());
  await first;
  assert.deepEqual(service.agents(), ["writer (Claude Code)"]);
});

// What the person does ---------------------------------------------------------------------------------------------------------------

test("Stop goes out at once, whatever is known about the agents, and is never refused by the window", async context => {
  const cases: [string, Record<string, unknown> | Refused][] = [
    ["agents run", working({ agents: [seats("acme", agent("writer"))] })], ["the agents can't be read", working({ agents: [{ space: "acme", state: "unreadable" }] })],
    ["the status names no agents", { state: "ready", version: VERSION }], ["it does not answer", silent()], ["it has a problem", refused("DISK_FULL")],
  ];
  const it = stage(context), { service } = it.app;
  for (const [name, status] of cases) {
    it.status = status;
    await service.read();
    it.replies.stop = () => { it.status = stoppedByYou(); return { state: "stopped" }; };
    const before = it.asked.length;
    await service.stop();
    assert.deepEqual(it.asked[before]!.body, { op: "stop", confirm: true, agents: [] }, `${name}: the stop is the first thing asked`);
    assert.equal(service.get().phase, "stopped", name);
    assert.equal(it.state("service"), undefined, name);
  }
  assert.equal(cases.length, 5);
});

test("a stop that could not confirm everything says what is left", async context => {
  const it = stage(context), { service } = it.app;
  it.replies.stop = () => { it.status = stoppedByYou(); return { state: "stopped", autostart: "unknown", unconfirmed: ["acme"] }; };
  await service.stop();
  assert.match(service.get().notice!, /^The background service is stopped\. .*may start again by itself\..*still be running: acme\.$/);
  it.status = working();
  await service.read();
  assert.equal(service.get().notice, undefined, "it is over once the service runs again");
});

test("what Settings says about the service follows it when it starts and stops", async context => {
  const it = stage(context, nothingSetUp()), { service } = it.app, seen = () => service.get().portrait?.availability;
  const absent = { availability: "absent", identityKnown: true, agents: null, lines: null }, running = it.replies.service!;
  it.replies.service = absent;
  await service.read();
  assert.equal(it.sent("service").length, 0, "nobody looked");
  await service.look();
  assert.equal(seen(), "absent");
  it.replies.install = () => { it.status = working(); it.replies.service = running; return { state: "installed" }; };
  await service.start();
  await settle();
  assert.equal(seen(), "running", "after it was set up");
  it.replies.stop = () => { it.status = stoppedByYou(); it.replies.service = { ...running, availability: "stopped" }; return { state: "stopped" }; };
  await service.stop();
  await settle();
  assert.equal(seen(), "stopped", "after it was stopped");
  it.replies.service = undefined;
  void service.look();
  const late = it.last("service");
  it.replies.service = running;
  await service.look();
  late.answer(absent);
  await settle();
  assert.equal(seen(), "running", "an answer that was asked for earlier never replaces a newer one");
});

test("Start starts what was stopped, and sets up what never was, and waits until it answers", async context => {
  for (const [status, request] of [[stoppedByYou(), { op: "start" }], [refused("NOT_RUNNING", { detail: { installed: true } }), { op: "start" }], [nothingSetUp(), { op: "install", acceptsPending: true }]] as const) {
    context.mock.timers.reset();
    const it = stage(context, status), { service } = it.app;
    await service.read();
    it.replies[request.op] = () => { it.status = silent(); return {}; };
    const starting = service.start();
    await settle();
    assert.deepEqual(it.sent(request.op), [request]);
    assert.equal(it.state("service"), "running", "asked for, and not answering yet");
    it.status = working();
    await it.pass(500);
    await starting;
    assert.equal(service.get().phase, "ready");
    assert.equal(it.state("service"), undefined);
  }
});

test("a service that never answers is a failure after fifteen seconds, not an endless wait", async context => {
  const it = stage(context, stoppedByYou()), { service } = it.app;
  await service.read();
  it.replies.start = () => { it.status = silent(); return {}; };
  void service.start();
  await settle();
  for (let i = 0; i < 30; i++) await it.pass(500);
  assert.equal(it.state("service"), "failed");
  assert.equal((it.app.operations.of("service")!.error as { code: string }).code, "NOT_ANSWERING");
});

test("a start can be cancelled while it is asked for and while it is waited for", async context => {
  const it = stage(context, stoppedByYou()), { service, operations } = it.app;
  await service.read();
  it.replies.start = undefined;
  void service.start();
  await settle();
  operations.end("service");
  await settle();
  assert.equal(it.last("start").stopped, true);
  assert.deepEqual([it.state("service"), (operations.of("service")!.error as { code: string }).code], ["failed", "OPERATION_UNKNOWN"], "it may have started, so the row says that nobody saw the end");
  it.replies.start = () => { it.status = silent(); return {}; };
  void service.start();
  await settle();
  operations.end("service");
  await settle();
  assert.equal(it.state("service"), undefined, "the wait ends at once, without the clock");
});

test("Restart asks a service that answers, and ends and starts one that doesn't", async context => {
  const it = stage(context), { service } = it.app;
  it.replies.restart = {};
  it.replies.stop = {};
  it.replies.start = () => { it.status = working(); return {}; };
  await service.read();
  await service.restart();
  assert.deepEqual([it.sent("restart"), it.sent("stop"), it.sent("start")], [[{ op: "restart", confirm: true, agents: [] }], [], []]);
  it.status = silent();
  await service.read();
  await service.restart();
  assert.deepEqual([it.sent("restart").length, it.sent("stop").length, it.sent("start").length], [1, 1, 1]);
  assert.equal(service.get().phase, "ready");
});

test("an answer is never dropped because something else still runs for the service", async context => {
  for (const [what, op] of [["stop", "stop"], ["restart", "restart"], ["remove", "remove-service"]] as const) {
    context.mock.timers.reset();
    const it = stage(context), { app } = it;
    app.facts.set({ version: VERSION });
    it.status = working({ version: "0.229.0" });
    it.replies.install = undefined;
    await app.service.read();
    await settle();
    assert.equal(app.operations.of("service")?.label, "Updating the background service…");
    it.replies[op] = undefined;
    app.ask(what);
    app.answer();
    await settle();
    assert.deepEqual([it.last("install").stopped, it.last(op).stopped, it.state("service")], [true, false, "running"], what);
    assert.notEqual(app.operations.of("service")?.label, "Updating the background service…", what);
  }
});

test("the agents a question names are read again each time, and an old list is not shown meanwhile", async context => {
  const it = await started(context), { service } = it.app;
  it.app.open("settings");
  await settle();
  assert.deepEqual([service.get().looking, service.get().portrait?.lines], [false, []]);
  it.replies.service = undefined;
  it.app.ask("stop");
  assert.equal(service.get().looking, true);
  it.last("service").answer({ availability: "running", version: VERSION, kind: "app", own: true, identityKnown: true, agents: ["writer (Codex)"] });
  await settle();
  assert.deepEqual([service.get().looking, service.get().portrait?.lines?.map(line => line.label)], [false, ["writer (Codex)"]]);
  it.replies.service = refused("OPERATION_FAILED");
  await service.look();
  assert.deepEqual([service.get().looking, service.get().portrait], [false, undefined], "a list that can't be read is not kept from before");
});

test("Remove says so when another copy's service was left in place", async context => {
  const it = stage(context), { service } = it.app;
  await service.read();
  it.replies["remove-service"] = { state: "kept" };
  await service.remove();
  assert.equal(it.state("service"), "failed");
  it.replies["remove-service"] = () => { it.status = nothingSetUp(); return { state: "removed" }; };
  it.app.operations.again("service");
  await settle();
  assert.deepEqual([it.app.window.get().ask, it.sent("remove-service").length], ["remove", 1], "Try again asks again, since other agents may run by now");
  it.app.answer();
  await settle();
  assert.deepEqual(it.sent("remove-service")[1], { op: "remove-service", confirm: true, agents: [] });
  assert.equal(service.get().phase, "not-set-up");
});

// After an app update ----------------------------------------------------------------------------------------------------------------

test("a service of the version before is brought up to date by itself only while no agent would notice", async context => {
  const cases: [string, Record<string, unknown>, number][] = [
    ["no agent runs", working({ version: "0.229.0" }), 1], ["an agent runs", working({ version: "0.229.0", agents: [seats("acme", agent("writer"))] }), 0],
    ["the agents can't be read", working({ version: "0.229.0", agents: [{ space: "acme", state: "unreadable" }] }), 0], ["it changes over by itself", working({ version: "0.229.0", compatibleServiceVersion: true }), 0],
    ["it is this version", working(), 0],
  ];
  for (const [name, status, installs] of cases) {
    context.mock.timers.reset();
    const it = stage(context, status);
    it.app.facts.set({ version: VERSION });
    it.replies.install = () => { it.status = working(); return {}; };
    await it.app.service.read();
    await settle();
    assert.equal(it.sent("install").length, installs, name);
  }
  assert.equal(cases.length, 5);
});

test("bringing it up to date gives way to an agent that just started, and is not tried again at once", async context => {
  const it = stage(context, working({ version: "0.229.0" })), { service } = it.app;
  it.app.facts.set({ version: VERSION });
  it.replies.install = refused("SEATS_ACTIVE");
  await service.read();
  await settle();
  assert.equal(it.state("service"), undefined, "nothing failed for the person");
  await service.read();
  assert.equal(it.sent("install").length, 1);
  await it.pass(600_000);
  await service.read();
  assert.equal(it.sent("install").length, 2);
  assert.ok(Date.now() >= NOW + 600_000);
});
