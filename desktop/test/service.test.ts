import assert from "node:assert/strict";
import { test } from "node:test";
import { failureOf } from "../src/failures.ts";
import { remainingComputers, serviceQuestion, serviceRuns } from "../src/service-manage.ts";
import { FAILED, serviceTitle, unsureOf } from "../src/state/service.ts";
import { account, agent, CLOUD, connected, nothingSetUp, NOW, refused, RUN, seats, settle, silent, stage, started, stoppedByYou, VERSION, working, type Refused, type Stage } from "./stage.ts";

test("Windows Restart shows the refusal and Check again does not repeat it", async context => {
  for (const message of ["Cotal couldn't read the background service's status, so nothing was restarted.",
    "The background service could not be restarted. Automatic start is still on."]) await context.test(message, async each => {
    const it = await started(each, working(), it => {
      it.commands.app_platform = () => "windows";
      it.replies.about = { platform: "win32", version: VERSION };
    });
    it.status = refused("DEPENDENCY_UNAVAILABLE", { message: "Saved service status could not be read." });
    assert.equal(await it.app.service.read(), false);
    it.replies.restart = refused("OPERATION_UNKNOWN", { message, native: { code: "RESTART_FAILED" } });
    it.app.ask("restart");
    await settle();
    it.app.answer();
    await settle();
    const operation = it.app.operations.of("service")!;
    const { text, label } = failureOf(operation.error, operation.failure);
    assert.deepEqual([text, label], [message, "Check again"]);
    it.status = working();
    it.app.operations.again("service");
    await settle();
    assert.deepEqual([it.state("service"), it.app.window.get().ask, it.sent("restart").length, it.sent("stop"), it.sent("start")],
      [undefined, undefined, 1, [], []]);
  });
});

test("what the window knows about the service follows from how it answers", async context => {
  const cases: [string, Refused, string, boolean][] = [
    ["nothing was ever set up", nothingSetUp(), "not-set-up", false],
    ["nothing runs, and nobody could tell whether something is set up", refused("NOT_RUNNING"), "not-set-up", false],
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
    assert.equal(unsureOf(service.get()), status.error.code === "NOT_RUNNING" && status.error.detail === undefined, `${name}: whether that is known for sure`);
  }
  assert.equal(cases.length, 10);
});

test("the title of the service's row takes a silence, and that it is stopped, for part of a restart", async context => {
  const cases: [string, Stage["status"], string, string][] = [
    ["it answers", working(), `Running · version ${VERSION}`, `Running · version ${VERSION}`], ["the person stopped it", stoppedByYou(), "Stopped", "Background service"],
    ["nothing was ever set up", nothingSetUp(), "No background service is set up.", "No background service is set up."], ["nobody could tell", refused("NOT_RUNNING"), "It isn't running.", "It isn't running."],
    ["it does not answer", silent(), "It isn't answering.", "Background service"],
  ];
  const it = stage(context), { service } = it.app;
  assert.equal(serviceTitle(service.get(), false), "Reading the background service…");
  for (const [name, status, still, busy] of cases) {
    it.status = status;
    await service.read();
    assert.deepEqual([serviceTitle(service.get(), false), serviceTitle(service.get(), true)], [still, busy], name);
  }
});

test("what set the service up settles what the refusal left open", async context => {
  const it = stage(context, refused("NOT_RUNNING")), { service } = it.app;
  await service.read();
  assert.equal(unsureOf(service.get()), true);
  it.replies.service = { availability: "absent", identityKnown: true, agents: null, lines: null };
  await service.look();
  assert.equal(unsureOf(service.get()), false);
  it.replies.service = { availability: "unknown", identityKnown: false, agents: null, lines: null };
  await service.look();
  assert.equal(unsureOf(service.get()), true);
});

test("a stopped service still says whose computer this is", async context => {
  const it = stage(context, stoppedByYou());
  await it.app.service.read();
  assert.deepEqual(it.app.service.get().account, { idpUrl: CLOUD, label: "ada@example.com" });
});

test("a service that doesn't answer changes nothing about whose computer this is, and one that is known not to run does", async context => {
  const it = stage(context, stoppedByYou()), { service } = it.app, reads = async (status: typeof it.status) => { it.status = status; await service.read(); return [service.get().phase, service.get().account?.label]; };
  await service.read();
  assert.deepEqual(await reads(silent()), ["silent", "ada@example.com"]);
  assert.deepEqual(await reads(silent()), ["silent", "ada@example.com"], "however often");
  assert.deepEqual(await reads(refused("NOT_RUNNING", { message: "No service.", detail: { installed: true } })), ["silent", undefined], "it was looked up, and nobody is signed in now");
  assert.deepEqual(await reads(silent()), ["silent", undefined]);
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

test("a status that comes with a refusal is as old as the request it answers", async context => {
  const it = stage(context), { service } = it.app;
  it.replies["status-watch"] = () => undefined;
  service.follow();
  await settle();
  const watch = it.last("status-watch");
  it.status = working({ agents: [seats("acme", agent("writer"))] });
  await service.read();
  watch.answer(refused("VERSION_MISMATCH", { native: { code: "UNKNOWN_OP" } }, { status: working() }));
  await settle();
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

test("the end of an old watch says nothing about a service that was read since", async context => {
  const it = stage(context), { service } = it.app;
  service.follow();
  await settle();
  const old = it.last("status-watch");
  await service.read();
  old.answer(refused("DAEMON_LOST", { message: "The connection ended." }));
  await settle();
  assert.deepEqual([service.get().phase, it.sent("status").length], ["ready", 2], "the service is asked itself, and it answers");
  await it.pass(1_000);
  it.status = silent();
  it.last("status-watch").answer(refused("DAEMON_LOST", { message: "The connection ended." }));
  await settle();
  assert.deepEqual([service.get().phase, it.sent("status").length], ["silent", 3], "a watch that got no answer doesn't say why, so the service is asked once before it is called silent");
});

test("the wait for an answer ends in time also while a read is still open", async context => {
  const it = stage(context, stoppedByYou()), { service } = it.app;
  await service.read();
  it.replies.start = {};
  it.replies.status = undefined;
  void service.start();
  await settle();
  await it.pass(14_000);
  assert.equal(it.state("service"), "running");
  await it.pass(1_000);
  assert.deepEqual([it.state("service"), (it.app.operations.of("service")!.error as { code: string }).code], ["failed", "NOT_ANSWERING"]);
});

/** Another run of the service, by its process and the second it started. */
const runOf = (pid: number) => ({ ...RUN, pid, startedAt: `2026-12-25T08:00:0${pid}.000Z` });

test("Restart and Remove are for the service that was asked about, and Stop is for whatever runs", async context => {
  const run = (pid: number, more = {}) => working({ ...runOf(pid), ...more });
  for (const [what, op, expires] of [["restart", "restart", true], ["remove", "remove-service", true], ["stop", "stop", false]] as const) {
    context.mock.timers.reset();
    const it = await started(context, run(1)), { app } = it, asked = () => [app.window.get().ask, app.window.get().expired === true];
    it.replies[op] = undefined;
    app.ask(what);
    await settle();
    await it.say(run(1, { agents: [seats("acme", agent("writer"))] }));
    assert.deepEqual(asked(), [what, false], `${what}: other agents don't make it another service`);
    await it.say(run(2));
    assert.deepEqual(asked(), [what, expires], `${what}: another run of it took its place`);
    app.answer();
    await settle();
    assert.equal(it.sent(op).length, expires ? 0 : 1, `${what}: the answer`);
    if (!expires) { assert.deepEqual(it.sent(op), [{ op, confirm: true, agents: [] }], "a stop names no run"); continue; }
    app.askAgain();
    await settle();
    assert.deepEqual(asked(), [what, false]);
    app.answer();
    await settle();
    assert.deepEqual(it.sent(op), [{ op, confirm: true, agents: [], run: runOf(2) }], `${what}: the answer about the one that runs now`);
  }
});

test("another run that only the service knows of is asked about as well, and nothing is called failed", async context => {
  for (const [what, op] of [["restart", "restart"], ["remove", "remove-service"]] as const) {
    context.mock.timers.reset();
    const it = await started(context, working(runOf(1))), { app } = it, asked = () => [app.window.get().ask, app.window.get().expired === true];
    // The window has heard nothing of the second run, so the answer still names the first.
    it.replies[op] = () => { it.status = working(runOf(2)); return refused("CONFLICT", { message: "Another run of the background service took its place. Nothing was changed.", native: { code: "SERVICE_CHANGED" } }); };
    app.ask(what);
    await settle();
    app.answer();
    await settle();
    assert.deepEqual([it.sent(op), asked(), it.state("service")], [[{ op, confirm: true, agents: [], run: runOf(1) }], [what, true], undefined], what);
    app.answer();
    await settle();
    assert.equal(it.sent(op).length, 1, `${what}: a yes about the first run does nothing any more`);
    it.replies[op] = undefined;
    app.askAgain();
    await settle();
    assert.deepEqual(asked(), [what, false]);
    app.answer();
    await settle();
    assert.deepEqual(it.sent(op)[1], { op, confirm: true, agents: [], run: runOf(2) }, what);
  }
});

test("another run asks nothing of a person who stopped waiting", async context => {
  const it = await started(context, working(runOf(1))), { app } = it;
  it.replies.restart = undefined;
  app.ask("restart");
  await settle();
  app.answer();
  await settle();
  app.operations.end("service");
  app.open("home");
  it.last("restart").answer(refused("CONFLICT", { message: "Another run took its place.", native: { code: "SERVICE_CHANGED" } }));
  await settle();
  assert.deepEqual([app.window.get().ask, app.window.get().page, it.state("service")], [undefined, "home", undefined]);
});

test("a question that opened meanwhile stays, and the one before it says why nothing was done", async context => {
  const it = await started(context, working(runOf(1))), { app } = it;
  it.replies.restart = undefined;
  app.ask("restart");
  await settle();
  app.answer();
  await settle();
  app.ask("stop");
  await settle();
  it.status = working(runOf(2));
  it.last("restart").answer(refused("CONFLICT", { native: { code: "SERVICE_CHANGED" } }));
  await settle();
  assert.deepEqual([app.window.get().ask, app.window.get().expired, failureOf(app.operations.of("service")!.error, "").title], ["stop", undefined, "The background service changed in the meantime"]);
});

test("where nobody can tell whether the run that was heard last is still there, the next question is about whatever runs", async context => {
  for (const [what, op] of [["restart", "restart"], ["remove", "remove-service"]] as const) {
    context.mock.timers.reset();
    const it = await started(context, working(runOf(1))), { app } = it;
    it.status = silent();
    await app.service.read();
    it.replies[op] = refused("TARGET_UNAVAILABLE", { message: "We couldn't tell.", native: { code: "SERVICE_RUN_UNREAD" } });
    app.ask(what);
    await settle();
    app.answer();
    await settle();
    assert.deepEqual([app.window.get().ask, failureOf(app.operations.of("service")!.error, "").title], [undefined, "Cotal can't tell which run of the background service this is"], what);
    app.operations.again("service");
    await settle();
    await app.service.read();
    assert.deepEqual([app.window.get().ask, app.window.get().expired], [what, undefined], `${what}: the person is asked again, and a service that stays silent doesn't change the question`);
    it.replies[op] = undefined;
    app.answer();
    await settle();
    assert.deepEqual(it.sent(op).map(({ run }) => run), [runOf(1), "none"], what);
    it.status = working(runOf(1));
    await app.service.read();
    app.ask(what);
    await settle();
    app.answer();
    await settle();
    assert.deepEqual(it.sent(op)[2]?.run, runOf(1), `${what}: once it answers, its run is known again`);
  }
});

test("a service that hadn't answered when it was asked about is named as that", async context => {
  for (const [what, op] of [["restart", "restart"], ["remove", "remove-service"]] as const) {
    context.mock.timers.reset();
    const it = await started(context, silent()), { app } = it;
    it.replies[op] = undefined;
    app.ask(what);
    await settle();
    app.answer();
    await settle();
    assert.deepEqual(it.sent(op), [{ op, confirm: true, agents: [], run: "none" }], what);
  }
});

test("an answer sends the agents that were on the page, and Settings follows what runs", async context => {
  const it = await started(context), lines = (...ids: string[]) => ({ availability: "running", version: VERSION, kind: "app", own: true, identityKnown: true, agents: ids, lines: ids.map(id => ({ id, label: `${id} (Codex)`, kind: "agent" })) });
  it.replies.service = lines("uid-writer");
  it.app.open("settings");
  await settle();
  assert.deepEqual(serviceRuns(it.app.service.get().portrait!).flatMap(part => part.items ?? []), ["uid-writer (Codex)"], "also before anything is asked");
  it.replies.service = lines("uid-writer", "uid-reader");
  await it.say(working({ agents: [seats("acme", agent("writer"), agent("reader"))] }));
  assert.equal(it.app.service.get().portrait?.lines?.length, 2, "another agent runs, so the list is read again");
  it.replies.stop = undefined;
  it.app.ask("stop");
  await settle();
  it.app.answer();
  await settle();
  assert.deepEqual(it.sent("stop"), [{ op: "stop", confirm: true, agents: ["uid-writer", "uid-reader"] }]);
});

const code = (it: Stage): string | undefined => (it.app.operations.of("service")?.error as { code?: string } | undefined)?.code;

test("the button on a stop that didn't finish looks for a moment, and asks about the agents that run by then", async context => {
  const it = await started(context), { service, operations } = it.app, stop = async () => { it.replies.stop = refused("OPERATION_UNKNOWN", { message: "No answer." }); await service.stop(); assert.equal(it.state("service"), "failed"); };
  await stop();
  it.status = stoppedByYou();
  operations.again("service");
  await settle();
  assert.deepEqual([it.state("service"), it.app.window.get().ask, service.get().phase, it.sent("stop").length], [undefined, undefined, "stopped", 1], "it had stopped after all");
  it.status = working();
  await service.read();
  await stop();
  operations.again("service");
  await settle();
  assert.deepEqual([it.state("service"), it.app.window.get().ask, it.sent("stop").length], [undefined, "stop", 2], "it still runs, and nothing is sent before the answer");
  it.app.ask();
  await stop();
  it.replies.status = undefined;
  operations.again("service");
  await settle();
  assert.equal(it.state("service"), "running");
  await it.pass(5_000);
  assert.deepEqual([it.state("service"), code(it), it.app.window.get().ask, it.sent("stop").length], ["failed", "OPERATION_UNKNOWN", undefined, 3], "it waits five seconds at most, and what it said before the stop proves nothing");
  it.app.ask("stop");
  it.app.answer();
  await settle();
  assert.equal(it.sent("stop").length, 4, "the person can stop it again all the same");
});

test("an answer from before the look doesn't count as one that it stopped", async context => {
  const it = await started(context, stoppedByYou()), { service, operations } = it.app;
  it.replies.stop = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await service.stop();
  it.replies.status = undefined;
  operations.again("service");
  await settle();
  await it.pass(5_000);
  assert.deepEqual([it.state("service"), (operations.of("service")!.error as { code: string }).code, it.app.window.get().ask], ["failed", "OPERATION_UNKNOWN", undefined], "the last answer was that nothing runs, and nobody gave a new one");
});

test("a check that hears nothing leaves the row that says nobody saw the end", async context => {
  for (const [what, op] of [["restart", "restart"], ["remove", "remove-service"]] as const) {
    context.mock.timers.reset();
    const it = await started(context), { app } = it;
    it.replies[op] = refused("OPERATION_UNKNOWN", { message: "No answer." });
    app.ask(what);
    app.answer();
    await settle();
    assert.deepEqual([it.state("service"), code(it)], ["failed", "OPERATION_UNKNOWN"], what);
    it.status = silent();
    app.operations.again("service");
    await settle();
    assert.deepEqual([it.state("service"), code(it), it.sent(op).length], ["failed", "OPERATION_UNKNOWN", 1], `${what}: still nobody knows`);
    it.status = what === "restart" ? working() : nothingSetUp();
    app.operations.again("service");
    await settle();
    assert.deepEqual([it.state("service"), it.sent(op).length], [undefined, 1], `${what}: the page says how it stands`);
  }
});

test("only the answer that belongs to it ends a Stop, a Restart or a Remove", async context => {
  for (const [what, op, end] of [["stop", "stop", "stopped"], ["restart", "restart", "restarted"], ["remove", "remove-service", "removed"]] as const) {
    context.mock.timers.reset();
    const it = await started(context), { app } = it, press = async (state: unknown) => { it.replies[op] = { state }; app.ask(what); await settle(); app.answer(); await settle(); };
    for (const other of ["done", "needs-confirm", [end], undefined]) {
      await press(other);
      assert.deepEqual([it.state("service"), code(it), app.window.get().ask], ["failed", "OPERATION_UNKNOWN", undefined], `${what}: ${JSON.stringify(other)} says nothing about how it ended`);
    }
    await press(end);
    assert.deepEqual([it.state("service"), app.window.get().ask], [undefined, undefined], what);
  }
});

for (const mode of ["current", "self-hosted", "mixed", "cloud-with-empty-host", "duplicate-names", "foreign-cache", "none", "missing", "stale", "failed"] as const) test(`Remove describes the spaces that still list the computer: ${mode}`, async context => {
  const cloud = account([connected("acme"), connected("team"), connected("off", { desired: false })], { desiredRevision: 4 });
  const self = account([connected("lab")], { idpUrl: "https://self.example/api/auth", desiredRevision: 3 });
  const none = account([connected("off", { desired: false })], { desiredRevision: 5 });
  const known = working({ account: mode === "self-hosted" || mode === "foreign-cache" ? self : mode === "none" ? none
    : mode === "mixed" ? { ...cloud, accounts: [cloud, self] }
    : mode === "cloud-with-empty-host" ? { ...cloud, accounts: [cloud, { ...self, spaces: [] }] } : cloud });
  const it = stage(context, mode === "missing" ? working({ account: undefined }) : known), { app } = it;
  app.spaces.set({ names: mode === "duplicate-names" ? { acme: "Work", team: "Work" }
    : mode === "foreign-cache" ? { lab: "Another person's space" } : { acme: "Acme Research", team: "Team space" } });
  await app.service.read();
  if (mode === "stale") { it.status = silent(); await app.service.read(); }
  const expected = mode === "current" || mode === "failed" || mode === "cloud-with-empty-host" || mode === "duplicate-names" ? { names: ["acme", "team"], cloud: "only" as const }
    : mode === "self-hosted" || mode === "foreign-cache" ? { names: ["lab"], cloud: undefined }
    : mode === "none" ? { names: [], cloud: undefined }
    : mode === "mixed" ? { names: ["acme", "lab", "team"], cloud: "some" as const } : undefined;
  assert.deepEqual(app.spacesStillListingComputer(), expected);
  const phrase = remainingComputers(expected);
  if (mode === "self-hosted" || mode === "missing" || mode === "stale") assert(!phrase?.includes("Cotal Cloud"));
  if (mode === "self-hosted") assert.equal(phrase, "lab still lists this computer.");
  if (mode === "mixed") assert(phrase?.endsWith("For the spaces on Cotal Cloud, go to Computers there."));
  const question = serviceQuestion("remove", undefined, true, expected);
  assert.equal(phrase === undefined, mode === "none");
  assert.equal(question.length, mode === "none" ? 2 : 3);
  assert.equal(question.some(part => part.text === phrase), mode !== "none");
  app.ask("remove");
  await settle();
  it.replies["remove-service"] = undefined;
  app.answer();
  await settle();
  if (mode === "current") {
    it.status = working({ account: none });
    await app.service.read();
    assert.deepEqual(app.spacesStillListingComputer(), { names: [], cloud: undefined }, "the list changed after the click");
  }
  if (mode === "failed") it.last("remove-service").answer(refused("DEPENDENCY_UNAVAILABLE"));
  else {
    it.status = nothingSetUp();
    it.last("remove-service").answer({ state: "removed" });
  }
  await settle();
  const notices = app.window.get().notices.map(notice => notice.text);
  if (mode === "failed") assert(!notices.some(text => text.includes("Computers in Cotal Cloud")));
  else assert(notices.includes(mode === "none" ? "The background service was removed." : `The background service was removed. ${remainingComputers(expected, true)}`));
  if (mode === "current") assert(notices.some(text => text.includes("When you removed it, 2 spaces still listed this computer: acme and team.")));
});

test("Restart can't be taken back once it is asked for, so the way out only stops waiting", async context => {
  const it = await started(context), { app } = it;
  it.replies.restart = undefined;
  app.ask("restart");
  await settle();
  app.answer();
  await settle();
  assert.equal(app.operations.of("service")?.way, "leave");
  app.operations.end("service");
  await settle();
  assert.deepEqual([it.last("restart").stopped, it.state("service")], [false, undefined], "nothing tells the service to give up halfway");
});

test("a watch that can't be set up asks the service what is wrong before it calls it silent", async context => {
  const it = stage(context, refused("DEPENDENCY_UNAVAILABLE", { message: "The space records can't be read." })), { service } = it.app;
  it.replies["status-watch"] = refused("NOT_ANSWERING");
  service.follow();
  await settle();
  assert.deepEqual([service.get().phase, it.sent("status").length], ["problem", 1], "it answers, and says what is wrong");
  it.replies.status = undefined;
  await it.pass(1_000);
  assert.equal(service.get().phase, "problem", "nothing newer is known yet");
  await it.pass(5_000);
  assert.equal(service.get().phase, "silent", "it has five seconds for that");
  it.last("status").answer(refused("DEPENDENCY_UNAVAILABLE", { message: "The space records can't be read." }));
  await settle();
  assert.equal(service.get().phase, "problem", "what it says after that still counts");
});

test("the end of a watch doesn't replace what was heard while the service was asked why", async context => {
  const it = stage(context, working()), { service } = it.app;
  it.replies["status-watch"] = refused("NOT_ANSWERING");
  it.replies.status = undefined;
  service.follow();
  await settle();
  it.replies.status = working();
  await service.read();
  assert.equal(service.get().phase, "ready");
  await it.pass(5_000);
  assert.equal(service.get().phase, "ready", "the older question has no answer, and a newer one had");
});

test("what Settings says about the service is read again when another run took its place", async context => {
  const it = await started(context), { service } = it.app;
  it.app.open("settings");
  await settle();
  const looks = it.sent("service").length;
  await it.say(working());
  assert.equal(it.sent("service").length, looks, "the same run says nothing new");
  await it.say(working({ pid: 4243, startedAt: "2026-12-25T09:00:00.000Z" }));
  assert.deepEqual([it.sent("service").length, service.get().looking], [looks + 1, false]);
});

test("a look that was cancelled leaves the row that says nobody saw the end, and asks nothing", async context => {
  for (const op of ["restart", "stop"] as const) await context.test(op, async each => {
    const it = await started(each), { app } = it;
    it.replies[op] = refused("OPERATION_UNKNOWN", { message: "No answer." });
    app.ask(op);
    app.answer();
    await settle();
    it.replies.status = undefined;
    app.operations.again("service");
    await settle();
    assert.equal(it.state("service"), "running");
    it.last("status").answer(working());
    app.operations.end("service");
    await settle();
    assert.deepEqual([it.state("service"), code(it), app.window.get().ask, it.sent(op).length], ["failed", "OPERATION_UNKNOWN", undefined, 1]);
    delete it.replies.status;
    app.operations.again("service");
    await settle();
    assert.deepEqual([it.state("service"), app.window.get().ask, it.sent(op).length], [undefined, op === "stop" ? "stop" : undefined, 1], "its button still looks");
  });
});

test("a check is over once the service has answered, and Settings reads by itself who runs it", async context => {
  const it = await started(context), { app } = it, { service } = app;
  await service.look();
  it.replies.restart = refused("OPERATION_UNKNOWN", { message: "No answer." });
  app.ask("restart");
  app.answer();
  await settle();
  assert.deepEqual([it.state("service"), code(it)], ["failed", "OPERATION_UNKNOWN"]);
  it.replies.service = undefined;
  app.operations.again("service");
  await settle();
  assert.deepEqual([it.state("service"), service.get().looking], [undefined, true]);
  it.last("service").answer({ availability: "running", version: VERSION, kind: "app", own: true, identityKnown: true, agents: [], lines: [] });
  await settle();
  assert.deepEqual([service.get().portrait?.availability, service.get().looking], ["running", false]);
});

test("the button on a start that didn't finish looks first", async context => {
  const it = stage(context, stoppedByYou()), { service, operations } = it.app;
  await service.read();
  it.replies.start = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await service.start();
  operations.again("service");
  await settle();
  assert.deepEqual([it.state("service"), it.sent("start").length], [undefined, 1], "nobody saw the end, so it only looks");
  it.replies.start = refused("OPERATION_FAILED", { message: "No." });
  await service.start();
  it.status = working();
  operations.again("service");
  await settle();
  assert.deepEqual([it.state("service"), it.sent("start").length, service.get().phase], [undefined, 2, "ready"], "it runs by now, so there is nothing to start");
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

test("while a stopped service starts its row doesn't call it stopped, and does again when the start fails", async context => {
  const stopped = { availability: "stopped", version: VERSION, kind: "app", own: true, identityKnown: true, agents: [], lines: [] };
  let seen = 0;
  for (const status of [stoppedByYou(), refused("NOT_RUNNING", { detail: { installed: true } })]) for (const read of [false, true]) {
    context.mock.timers.reset();
    const it = stage(context, status), { service, operations } = it.app;
    await service.read();
    it.replies.service = stopped;
    if (read) await service.look();
    const title = () => { const operation = operations.of("service"); return serviceTitle(service.get(), operation !== undefined && operation.state !== "failed"); };
    const before = title();
    it.replies.start = undefined;
    void service.start();
    await settle();
    assert.deepEqual([it.state("service"), title()], ["running", "Background service"]);
    it.last("start").answer(refused("OPERATION_FAILED", { message: "No." }));
    await settle();
    assert.deepEqual([it.state("service"), title()], ["failed", before]);
    if (before.startsWith("Stopped")) seen++;
  }
  assert.equal(seen, 3, "stopped by the person, with and without what set it up, and stopped by itself once that is read");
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

test("Restart is one request whether the service answers or hangs, so it is the service's own check that decides whose it is", async context => {
  const it = stage(context), { service } = it.app;
  it.replies.restart = () => { it.status = working(); return { state: "restarted" }; };
  await service.read();
  await service.restart(["uid-writer"]);
  assert.deepEqual(it.sent("restart"), [{ op: "restart", confirm: true, agents: ["uid-writer"], run: "none" }]);
  it.status = silent();
  await service.read();
  await service.restart();
  assert.deepEqual([it.sent("restart").length, it.sent("stop"), it.sent("start"), service.get().phase], [2, [], [], "ready"]);
  it.status = silent();
  await service.read();
  it.replies.restart = refused("CONFLICT", { native: { code: "ANOTHER_INSTALLATION" } });
  await service.restart();
  assert.deepEqual([it.state("service"), it.sent("stop"), it.sent("start")], ["failed", [], []], "another copy's service is left as it is");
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
  assert.deepEqual(it.sent("remove-service")[1], { op: "remove-service", confirm: true, agents: [], run: RUN });
  assert.equal(service.get().phase, "not-set-up");
});

// After an app update ----------------------------------------------------------------------------------------------------------------

test("a service of the version before is brought up to date by itself only while no agent would notice", async context => {
  const cases: [string, Record<string, unknown>, number][] = [
    ["no agent runs", working({ version: "0.229.0" }), 1], ["an agent runs", working({ version: "0.229.0", agents: [seats("acme", agent("writer"))] }), 0],
    ["the agents can't be read", working({ version: "0.229.0", agents: [{ space: "acme", state: "unreadable" }] }), 0], ["it changes over by itself", working({ version: "0.229.0", compatibleServiceVersion: true }), 0],
    ["it is this version", working(), 0],
    ...["preparing", "switching", "worker-restarting"].map((state): [string, Record<string, unknown>, number] => [`it says ${state}`, working({ version: "0.229.0", generation: { state } }), 0]),
    ["its own try failed", working({ version: "0.229.0", generation: { state: "attempt-failed" } }), 1],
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
  assert.equal(cases.length, 9);
});

test("a service that begins to change over by itself is left alone, and asked at once where that comes to nothing", async context => {
  const it = stage(context, working({ version: "0.229.0" })), { service } = it.app, before = it.status as Record<string, unknown>;
  it.app.facts.set({ version: VERSION });
  const portrait = it.replies.service as Record<string, unknown>;
  it.replies.service = undefined;
  await service.read();
  it.status = { ...before, generation: { state: "preparing" } };
  await service.read();
  it.last("service").answer(portrait);
  await settle();
  assert.deepEqual([it.sent("install"), it.state("service")], [[], undefined]);
  it.replies.service = portrait;
  it.status = { ...before, generation: { state: "attempt-failed" } };
  await service.read();
  await settle();
  assert.equal(it.sent("install").length, 1);
});

test("a service that restarts by itself under the update is no failure", async context => {
  const gone = refused("NOT_RUNNING", { detail: { installed: true } });
  const it = stage(context, working({ version: "0.229.0" })), { service } = it.app;
  it.app.facts.set({ version: VERSION });
  it.replies.install = () => { it.status = gone; return refused("NOT_RUNNING"); };
  await service.read();
  await settle();
  assert.equal(it.state("service"), "running", "it waits for the answer of the one that starts");
  it.status = working();
  await it.pass(500);
  assert.deepEqual([it.state("service"), it.sent("install").length], [undefined, 1]);
});

test("an update of the service that failed is said until the service runs this version, however it got there", async context => {
  const it = stage(context, working({ version: "0.229.0" })), { service } = it.app;
  it.app.facts.set({ version: VERSION });
  it.replies.install = refused("CONFLICT");
  await service.read();
  await settle();
  assert.deepEqual([it.state("service"), it.app.operations.of("service")?.label], ["failed", "Updating the background service…"]);
  await service.read();
  assert.equal(it.state("service"), "failed", "control: it still runs the version before");
  it.status = working();
  await service.read();
  assert.equal(it.state("service"), undefined);
  it.replies.start = refused("CONFLICT");
  it.status = stoppedByYou();
  await service.read();
  await service.start();
  it.status = working();
  await service.read();
  assert.equal(it.state("service"), undefined, "it runs, so a start that failed is over too");
});

test("a failure on the service's row stays until the service is as the person wanted it", async context => {
  const cases: [keyof typeof FAILED, string, Stage["status"], Stage["status"], Stage["status"]][] = [
    ["start", "start", stoppedByYou(), stoppedByYou(), working()],
    ["stop", "stop", working(), silent(), stoppedByYou()],
    ["stop", "stop", working(), refused("NOT_RUNNING"), nothingSetUp()],
    ["restart", "restart", working(runOf(1)), working(runOf(1)), working(runOf(2))],
    ["remove", "remove-service", working(), stoppedByYou(), nothingSetUp()],
  ];
  for (const [what, op, before, other, wanted] of cases) for (const code of ["CONFLICT", "OPERATION_UNKNOWN"]) {
    context.mock.timers.reset();
    const it = stage(context, before), { service, operations } = it.app;
    await service.read();
    it.replies[op] = refused(code, { message: "No." });
    await service[what as "start"]();
    const shown = () => operations.of("service")?.failure;
    assert.equal(shown(), FAILED[what], `${what} ${code}`);
    it.status = other;
    await service.read();
    assert.equal(shown(), FAILED[what], `${what} ${code}: not there yet`);
    it.status = wanted;
    await service.read();
    assert.equal(shown(), undefined, `${what} ${code}: there now`);
  }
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
  assert.equal(service.get().pickup?.reason, "agents-running", "and the row says why it is still the older one");
  await it.pass(600_000);
  await service.read();
  await settle();
  assert.equal(it.sent("install").length, 2);
  assert.ok(Date.now() >= NOW + 600_000);
});
