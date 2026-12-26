import assert from "node:assert/strict";
import { test } from "node:test";
import { failureOf } from "../src/failures.ts";
import { accountsHere, spaceRows, type SpaceRow } from "../src/space-rows.ts";
import { account, agent, CLOUD, connected, host, listed, Lost, nothingSetUp, refused, seats, settle, silent, started, stoppedByYou, working, type Stage } from "./stage.ts";

/** What setup says right before it switches a space on. */
const CONNECTING = { event: "setup-progress", progress: { step: "connect", outcome: "", detail: "" } } as const;
const SELF = "https://cloud.example.com/api/auth";
/** A second host that keeps no record of this computer, beside Cotal Cloud. */
const perSpace = (...hosts: Record<string, unknown>[]) => working({ account: { ...account([connected("acme")]), accounts: [account([connected("acme")]), account([], { idpUrl: SELF, mode: "per-space", hostSupport: "unsupported" })] }, managers: [host("acme"), ...hosts] });
const failure = (it: Stage, space: string) => { const { state, error } = it.app.operations.of(`space:${space}`) ?? {}; return [state, (error as { code?: string } | undefined)?.code]; };

const catalog = { spaces: [listed("acme", "Acme Research"), listed("launch", "Launch week"), listed("lab", "The lab")] };
const row = (it: Stage, space: string): SpaceRow => {
  const found = it.app.home.get().rows.find(item => item.space === space);
  assert.ok(found, `${space} is on the page`);
  return found;
};
const open = (context: Parameters<typeof started>[0], status?: Parameters<typeof started>[1]) => started(context, status, it => { it.replies.spaces = catalog; });

test("every space of the account is on one list, in use ones first", async context => {
  const it = await open(context);
  assert.deepEqual(it.app.home.get().rows.map(item => [item.label, item.group, item.word]), [["Acme Research", "using", "Working"], ["Launch week", "other", undefined], ["The lab", "other", undefined]]);
});

test("several spaces are added at once, each with its own progress and its own Cancel", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = undefined;
  void spaces.add(row(it, "launch"));
  void spaces.add(row(it, "lab"));
  await settle();
  assert.deepEqual(it.sent("setup"), [{ op: "setup", space: "launch", idp: CLOUD }, { op: "setup", space: "lab", idp: CLOUD }]);
  const [launch, lab] = it.asked.filter(item => item.body.op === "setup");
  lab!.tell({ event: "setup-progress", progress: { step: "manager", outcome: "", detail: "" } });
  assert.deepEqual([operations.of("space:launch")?.line, operations.of("space:lab")?.line], [undefined, "Starting the agent host…"]);
  operations.end("space:launch");
  await settle();
  assert.deepEqual([launch!.stopped, lab!.stopped], [true, false]);
  assert.deepEqual([it.state("space:launch"), it.state("space:lab")], [undefined, "running"]);
  it.status = working({ account: account([connected("acme"), connected("lab")]), managers: [host("acme"), host("lab")] });
  lab!.answer({ launchReady: true });
  await settle();
  assert.equal(it.state("space:lab"), undefined);
  assert.equal(row(it, "lab").word, "Working");
});

test("a cancelled add that isn't here leaves the row as it was", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = undefined;
  void spaces.add(row(it, "launch"));
  await settle();
  operations.end("space:launch");
  await settle();
  assert.deepEqual([it.state("space:launch"), row(it, "launch").group, spaces.get().attempts], [undefined, "other", {}], "nothing was sent yet");
  void spaces.add(row(it, "launch"));
  await settle();
  it.last("setup").tell(CONNECTING);
  operations.end("space:launch");
  await settle();
  assert.equal(it.state("space:launch"), "stopping", "what was sent before the Cancel may still arrive");
  for (let i = 0; i < 11; i++) await it.pass(500);
  assert.deepEqual([it.state("space:launch"), row(it, "launch").group, row(it, "launch").fix, spaces.get().attempts], [undefined, "other", undefined, {}]);
});

test("a Cancel that comes too late says that the space is here, and leaves taking it off to the person", async context => {
  const here = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] });
  for (const when of ["before Cancel", "after Cancel"] as const) await context.test(when, async each => {
    const it = await open(each), { spaces, operations } = it.app;
    it.replies.setup = undefined;
    void spaces.add(row(it, "launch"));
    await settle();
    it.last("setup").tell(CONNECTING);
    it.status = when === "before Cancel" ? here : working({ account: account([connected("acme"), connected("launch", { observed: "starting" })]), managers: [host("acme"), host("launch", { state: "starting" })] });
    operations.end("space:launch");
    await settle();
    assert.deepEqual([it.state("space:launch"), row(it, "launch").group], [undefined, "using"]);
    if (when === "after Cancel") { assert.deepEqual([spaces.get().notes, row(it, "launch").word], [{}, "Reconnecting"]); await it.say(here); }
    assert.match(spaces.get().notes.launch!, /^It was added before Cancel reached it\./);
    assert.deepEqual([row(it, "launch").word, spaces.get().attempts, spaces.added], ["Working", {}, undefined]);
    assert.ok(it.asked.every(({ body }) => !["space-intent", "service-disconnect"].includes(body.op)), "somebody may have turned it on in the dashboard meanwhile");
  });
});

test("a Cancel that comes after setup finished says the same, also in a space whose host keeps no record of this computer", async context => {
  const it = await started(context, perSpace(), given => { given.replies.spaces = { spaces: [listed("acme"), listed("lab", "The lab", SELF)] }; }), { spaces, operations } = it.app;
  it.replies.setup = () => { it.status = silent(); return { state: "connected" }; };
  void spaces.add(row(it, "lab"));
  await settle();
  assert.equal(it.state("space:lab"), "running", "set up, and the service has not said so yet");
  it.status = perSpace(host("lab"));
  operations.end("space:lab");
  await settle();
  assert.deepEqual([it.state("space:lab"), row(it, "lab").group], [undefined, "using"]);
  assert.match(spaces.get().notes.lab!, /^It was added before Cancel reached it\./);
});

test("a Cancel whose end can't be read stays in review, and its button only looks", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = undefined;
  void spaces.add(row(it, "launch"));
  await settle();
  it.last("setup").tell(CONNECTING);
  it.status = silent();
  operations.end("space:launch");
  for (let i = 0; i < 11; i++) await it.pass(500);
  await it.say(working());
  assert.deepEqual([it.state("space:launch"), row(it, "launch").group, row(it, "launch").fix?.label], [undefined, "review", "Check again"]);
  await spaces.fix(row(it, "launch"));
  assert.deepEqual([it.sent("setup").length, spaces.get().questions, spaces.get().attempts, row(it, "launch").group], [1, {}, {}, "other"], "nobody is asked to add what they cancelled");
});

test("what an add still waits for in the space is said, and an agent host that answers is not called missing", async context => {
  const it = await open(context);
  it.replies.setup = () => { it.status = working({ account: account([connected("acme"), connected("launch", { machineService: "approval-pending" })]), managers: [host("acme"), host("launch")] }); return { state: "approval-pending", launchReady: true }; };
  await it.app.spaces.add(row(it, "launch"));
  assert.deepEqual([row(it, "launch").word, row(it, "launch").text, row(it, "launch").works], ["Working", "Connected. Sharing computer status needs owner approval.", true]);
  context.mock.timers.reset();
  const other = await started(context, perSpace(), given => { given.replies.spaces = { spaces: [listed("acme"), listed("lab", "The lab", SELF)] }; });
  other.replies["service-status"] = { state: "refused" };
  other.replies.setup = () => { other.status = perSpace(host("lab")); return { state: "refused", launchReady: true }; };
  await other.app.spaces.add(row(other, "lab"));
  assert.deepEqual([row(other, "lab").word, row(other, "lab").note], ["Working", "The space didn't accept this computer's registration, so it can't show this computer's status."]);
});

test("an add nobody saw the end of stays in review, and is sent again only after a new yes", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = new Lost("OPERATION_UNKNOWN: The background service took too long to answer.");
  await spaces.add(row(it, "launch"));
  assert.deepEqual(failure(it, "launch"), ["failed", "OPERATION_UNKNOWN"], "also where the app itself gave up waiting");
  operations.dismiss("space:launch");
  await it.say(working());
  assert.deepEqual([row(it, "launch").group, row(it, "launch").fix?.label], ["review", "Check again"]);
  assert.match(row(it, "launch").text, /couldn.t confirm whether this space was added/);
  await spaces.fix(row(it, "launch"));
  assert.deepEqual([spaces.get().questions.launch?.kind, it.sent("setup").length, it.state("space:launch")], ["add", 1, undefined], "the service not showing it doesn't mean that nothing is on its way");
  it.replies.setup = () => { it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] }); return { state: "connected" }; };
  await spaces.add(row(it, "launch"));
  assert.deepEqual([it.sent("setup").length, row(it, "launch").word, spaces.get().attempts, spaces.get().questions], [2, "Working", {}, {}]);
});

test("an add that shows up by itself later is over", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await spaces.add(row(it, "launch"));
  operations.dismiss("space:launch");
  assert.equal(row(it, "launch").group, "review");
  await it.say(working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] }));
  assert.deepEqual([row(it, "launch").word, row(it, "launch").fix, spaces.get().attempts], ["Working", undefined, {}]);
});

test("an add is only over once the service shows that very space connected", async context => {
  const it = await open(context), { spaces, operations } = it.app, SUB = { sub: "ada" }, both = (more: Record<string, unknown>, ...hosts: Record<string, unknown>[]) => working({ account: account([connected("acme"), connected("launch", more)], SUB), managers: [host("acme"), ...hosts] });
  await it.say(working({ account: account([connected("acme")], SUB) }));
  it.replies.setup = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await spaces.add(row(it, "launch"));
  operations.dismiss("space:launch");
  for (const [name, status] of [
    ["it starts", both({ observed: "starting" }, host("launch", { state: "starting" }))],
    ["it was refused", both({ observed: "not-requested", lastRefusal: "space connection refused; inspect daemon status" })],
    ["another sign-in holds it", both({ observed: "connected", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }, host("launch"))],
    ["somebody else signed in", working({ account: account([connected("acme"), connected("launch")], { sub: "bob" }), managers: [host("acme"), host("launch")] })],
  ] as const) {
    await it.say(status);
    assert.deepEqual([spaces.get().attempts.launch?.kind, spaces.added], ["add", undefined], name);
  }
  await it.say(both({ observed: "starting" }, host("launch", { state: "starting" })));
  await spaces.fix({ ...row(it, "launch"), fix: { action: "check", label: "Check again", text: "" } });
  assert.deepEqual(spaces.get().questions, {}, "nobody is asked to add what is on its way here");
  await it.say(both({}, host("launch", { connectors: [] })));
  assert.deepEqual([spaces.get().attempts, spaces.added, row(it, "launch").text], [{}, "launch", "Connected. Install an agent app to run agents here."], "an agent app may still be missing");
});

test("a yes to add a space once more is for the space that the question was about", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await spaces.add(row(it, "launch"));
  operations.dismiss("space:launch");
  await spaces.fix(row(it, "launch"));
  assert.equal(spaces.get().questions.launch?.kind, "add");
  it.replies.spaces = { spaces: [listed("acme", "Acme Research"), { ...listed("launch", "Launch week"), catalogId: "catalog-another" }] };
  await spaces.load(false);
  assert.deepEqual([spaces.get().questions, row(it, "launch").group], [{}, "other"], "another space has that name now, and nothing was tried with it");
  await spaces.addAgain(row(it, "launch"));
  assert.equal(it.sent("setup").length, 1, "an answer without its question sends nothing");
  it.replies.spaces = catalog;
  await spaces.load(false);
  await spaces.fix(row(it, "launch"));
  it.replies.setup = () => { it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] }); return { state: "connected" }; };
  await spaces.addAgain(row(it, "launch"));
  assert.deepEqual([it.sent("setup").length, row(it, "launch").word], [2, "Working"], "the same space again");
});

test("a look never asks about another space or account than the one that was tried, nor while the space says itself how it stands", async context => {
  const SUB = { sub: "ada" }, both = (managers?: unknown[]) => ({ ...perSpace(), account: { ...account([connected("acme")], SUB), accounts: [account([connected("acme")], SUB), account([], { idpUrl: SELF, mode: "per-space", hostSupport: "unsupported" })] }, managers });
  const it = await started(context, both([host("acme")]), given => { given.replies.spaces = { spaces: [listed("acme"), listed("launch", "Launch week"), listed("lab", "The lab", SELF)] }; }), { spaces, operations } = it.app;
  it.replies["service-status"] = { state: "disconnected" };
  it.replies.setup = refused("OPERATION_UNKNOWN", { message: "No answer." });
  for (const space of ["launch", "lab"]) await spaces.add(row(it, space));
  // The button on the failure looks, and by then somebody else is signed in.
  it.status = { ...both([host("acme")]), account: account([connected("acme")], { sub: "bob" }) };
  operations.again("space:launch");
  await settle();
  assert.deepEqual([spaces.get().questions, it.state("space:launch")], [{}, undefined]);
  for (const [name, managers] of [["on its way out", [host("acme"), host("lab", { state: "stopping", hostingIntent: false })]], ["nobody says what runs here", undefined]] as const) {
    it.status = both(managers as unknown[] | undefined);
    await spaces.fix({ ...row(it, "lab"), fix: { action: "check", label: "Check again", text: "" } });
    assert.deepEqual(spaces.get().questions, {}, name);
  }
  it.status = both([host("acme")]);
  await spaces.fix({ ...row(it, "lab"), fix: { action: "check", label: "Check again", text: "" } });
  assert.deepEqual([Object.keys(spaces.get().questions), it.sent("setup").length], [["lab"], 2], "the same space, and nothing else is known of it");
});

test("a space can't be added while it is on its way out, or while nobody says what runs here", async context => {
  const it = await started(context, perSpace(host("lab")), given => { given.replies.spaces = { spaces: [listed("acme"), listed("launch"), listed("lab", "The lab", SELF)] }; });
  for (const state of ["answering", "stopping"]) {
    await it.say(perSpace(host("lab", { state, hostingIntent: false })));
    assert.deepEqual([row(it, "lab").group, row(it, "lab").word, row(it, "lab").text, row(it, "lab").fix?.label], ["review", "Reconnecting", "This space is being removed from this computer.", "Check again"], state);
  }
  it.replies["service-status"] = { state: "disconnected" };
  await it.say(perSpace());
  assert.deepEqual([row(it, "lab").group, row(it, "lab").fix], ["other", undefined], "it is gone, so it can be added again");
  await it.say({ ...perSpace(), managers: undefined });
  for (const space of ["lab", "launch"]) assert.deepEqual([row(it, space).group, row(it, space).fix?.action], ["other", "restart-service"], space);
});

test("a row stays while something runs for its space, and goes with it", async context => {
  const stray = working({ managers: [host("acme"), host("stray")] }), it = await open(context, stray), { spaces } = it.app;
  it.replies["service-disconnect-review"] = { kind: "service-disconnect-review", space: "stray", agents: [] };
  await spaces.askRemove(row(it, "stray"));
  it.replies["service-disconnect"] = undefined;
  void spaces.remove(row(it, "stray"));
  await it.say(working());
  assert.deepEqual([row(it, "stray").group, it.state("space:stray")], ["review", "running"], "nothing else names it any more");
  it.last("service-disconnect").answer({ state: "disconnected" });
  await settle();
  assert.deepEqual([it.state("space:stray"), it.app.home.get().rows.some(item => item.space === "stray")], [undefined, false]);
});

test("a space's own agent host says what it needs", async context => {
  const it = await started(context, perSpace(host("lab")), given => { given.replies.spaces = { spaces: [listed("acme"), listed("lab", "The lab", SELF)] }; });
  const seen = (space = "lab") => { const { group, word, text, fix, works } = row(it, space); return [group, word, text, fix?.action, fix?.label, works]; };
  for (const [name, more, expected] of [
    ["its registration is lost", {}, ["using", "Needs you", "This computer's registration in this space was lost.", "fix", "Register again", true]],
    ["it says nothing of its agent apps", { connectors: undefined }, ["using", "Reconnecting", "Connected. The agent host hasn't said which agent apps it can use.", "check", "Check again", false]],
    ["the space doesn't know it yet", { instanceId: undefined }, ["using", "Reconnecting", "Connected. This computer isn't known in the space yet, so no agent can start here.", "check", "Check again", false]],
    ["it needs a sign-in", { state: "refused", hostingIntent: true, startupFailure: "sign-in-required" }, ["using", "Needs you", "Sign in again to use this space.", "sign-in", "Sign in", false]],
    ["the agent app connections couldn't be set up", { state: "refused", hostingIntent: true, startupFailure: "connector-setup-failed" }, ["using", "Needs you", "Cotal couldn't set up the connections to your agent apps.", "connectors", "Set up agent apps again", false]],
    ["it stopped", { state: "stopped", hostingIntent: true }, ["using", "Needs you", "The agent host for this space stopped.", "start", "Try again", false]],
  ] as const) {
    await it.say({ ...perSpace(host("lab", more)), ...(name === "its registration is lost" ? { serviceIdentityRepair: [{ space: "lab" }] } : {}) });
    assert.deepEqual(seen(), expected, name);
  }
  await it.say(perSpace(host("stray", { state: "refused", hostingIntent: true })));
  assert.deepEqual(seen("stray").slice(0, 5), ["using", "Needs you", "The agent host for this space stopped.", "start", "Try again"], "no list names it, and it failed here");
});

test("a late answer about a registration never replaces a newer one", async context => {
  const it = await started(context, perSpace(host("lab")), given => { given.replies.spaces = { spaces: [listed("acme"), listed("lab", "The lab", SELF)] }; given.replies["service-status"] = undefined; }), { spaces } = it.app;
  const late = it.last("service-status");
  it.replies["service-disconnect-review"] = { kind: "service-disconnect-review", space: "lab", agents: [] };
  it.replies["service-disconnect"] = () => { it.status = perSpace(); return { state: "disconnected" }; };
  await spaces.askRemove(row(it, "lab"));
  await spaces.remove(row(it, "lab"));
  late.answer({ space: "lab", state: "approval-pending" });
  await settle();
  assert.deepEqual([row(it, "lab").group, row(it, "lab").text], ["other", "Not on this computer."]);
  await it.say(perSpace(host("lab")));
  it.last("service-status").answer({ space: "lab", state: "approval-pending" });
  await settle();
  assert.equal(row(it, "lab").note, "Sharing computer status needs owner approval.", "the newest answer counts");
  it.replies["service-status"] = { state: "connected" };
  await spaces.refresh();
  await settle();
  assert.equal(row(it, "lab").note, undefined, "Refresh asks again");
});

test("an add whose result nobody can read says that, and its button only looks", async context => {
  const it = await open(context);
  it.replies.setup = () => { it.status = silent(); return { state: "connected" }; };
  void it.app.spaces.add(row(it, "launch"));
  for (let i = 0; i < 31; i++) await it.pass(500);
  assert.deepEqual(failure(it, "launch"), ["failed", "OPERATION_UNKNOWN"]);
  it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] });
  it.app.operations.again("space:launch");
  await settle();
  assert.deepEqual([it.state("space:launch"), it.sent("setup").length, row(it, "launch").word], [undefined, 1, "Working"]);
});

test("a refused add stays on its own row with its reason, and Try again asks again", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = refused("UNREACHABLE");
  await spaces.add(row(it, "launch"));
  assert.equal(it.state("space:launch"), "failed");
  it.replies.setup = {};
  operations.again("space:launch");
  await settle();
  assert.equal(it.state("space:launch"), undefined);
  assert.equal(it.sent("setup").length, 2);
});

test("a computer without any agent app is connected all the same", async context => {
  const it = await open(context);
  it.replies.setup = () => { it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch", { connectors: [] })] }); return { launchReady: false }; };
  await it.app.spaces.add(row(it, "launch"));
  assert.equal(it.state("space:launch"), undefined, "the add worked");
  const { group, word, text, fix, works } = row(it, "launch");
  assert.deepEqual([group, word, text, fix?.action, works], ["using", "Needs you", "Connected. Install an agent app to run agents here.", "apps", false]);
  await it.say(working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] }));
  assert.deepEqual([row(it, "launch").word, row(it, "launch").works], ["Working", true], "agents can run as soon as an app is there");
});

test("adding a space opens the approval page once and says what it waits for", async context => {
  const it = await open(context);
  it.replies.setup = undefined;
  void it.app.spaces.add(row(it, "launch"));
  await settle();
  it.last("setup").tell({ event: "login-prompt", prompt: { verificationUriComplete: "https://cotal.cloud/device?user_code=AB", userCode: "AB", expiresAt: new Date(Date.now() + 60_000).toISOString() } });
  await settle();
  assert.deepEqual(it.called("open_browser"), [{ url: "https://cotal.cloud/device?user_code=AB" }]);
  assert.equal(it.app.approvals.of(CLOUD)?.code, "AB");
  it.last("setup").answer();
  await settle();
  assert.equal(it.app.approvals.of(CLOUD), undefined, "the page is no longer needed");
});

// Removing --------------------------------------------------------------------------------------------------------------------------

/** How the service shows a space that was taken off this computer. */
const OFF = { observed: "removed on this computer", desired: false };
const review = (...names: string[]) => ({ kind: "service-disconnect-review", space: "acme", agents: names.map(name => ({ id: `id-${name}`, name, application: "claude-code" })) });

test("removing a space says which agents stop, and sends the list that was shown", async context => {
  const it = await open(context), { spaces } = it.app;
  it.replies["service-disconnect-review"] = review("writer");
  await spaces.askRemove(row(it, "acme"));
  assert.equal(spaces.get().questions.acme?.text, "This stops 1 running agent: writer (Claude Code).");
  assert.deepEqual(it.sent("service-disconnect"), [], "nothing changed yet");
  it.replies["service-disconnect"] = () => { it.status = working({ account: account([]), managers: [] }); return { state: "disconnected" }; };
  await spaces.remove(row(it, "acme"));
  assert.deepEqual(it.sent("service-disconnect"), [{ op: "service-disconnect", space: "acme", reviewed: { agents: ["id-writer"] } }]);
  assert.equal(row(it, "acme").group, "other");
});

test("when other agents run by then, the question is asked again", async context => {
  const it = await open(context), { spaces } = it.app;
  it.replies["service-disconnect-review"] = review();
  await spaces.askRemove(row(it, "acme"));
  assert.equal(spaces.get().questions.acme?.text, "No agents are running from this space.");
  it.replies["service-disconnect"] = refused("REVIEW_REQUIRED", { review: review("writer") });
  await spaces.remove(row(it, "acme"));
  assert.deepEqual([spaces.get().questions.acme?.lead, spaces.get().questions.acme?.text], ["The running agents changed. Check the list again.", "This stops 1 running agent: writer (Claude Code)."]);
  assert.equal(it.state("space:acme"), undefined, "a question is not a failure");
  spaces.keep("acme");
  await spaces.remove(row(it, "acme"));
  assert.equal(it.sent("service-disconnect").length, 1, "nothing is removed without a question that was answered");
});

test("a removal that could not be confirmed is never shown as done", async context => {
  const it = await open(context), { spaces } = it.app;
  it.replies["service-disconnect-review"] = review();
  for (const state of ["unavailable", "refused", "local-state-error", "removed"]) {
    it.replies["service-disconnect"] = { state };
    await spaces.askRemove(row(it, "acme"));
    await spaces.remove(row(it, "acme"));
    assert.equal(it.state("space:acme"), "failed", state);
    it.app.operations.dismiss("space:acme");
  }
});

test("the button on a removal nobody saw the end of looks first, and asks again before it removes anything", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies["service-disconnect-review"] = review("writer");
  it.replies["service-disconnect"] = { state: "unavailable" };
  await spaces.askRemove(row(it, "acme"));
  await spaces.remove(row(it, "acme"));
  assert.deepEqual(failure(it, "acme"), ["failed", "OPERATION_UNKNOWN"]);
  it.replies["service-disconnect-review"] = review("writer", "reader");
  operations.again("space:acme");
  await settle();
  assert.equal(it.sent("service-disconnect").length, 1, "nothing is sent on the old answer");
  assert.match(spaces.get().questions.acme!.text, /2 running agents/);
  await spaces.remove(row(it, "acme"));
  assert.deepEqual(it.sent("service-disconnect")[1], { op: "service-disconnect", space: "acme", reviewed: { agents: ["id-writer", "id-reader"] } });
  it.status = working({ account: account([connected("acme", OFF)]), managers: [] });
  operations.again("space:acme");
  await settle();
  assert.deepEqual([it.state("space:acme"), spaces.get().questions.acme, it.sent("service-disconnect-review").length], [undefined, undefined, 2], "it is gone, so there is nothing to ask");
});

test("a removal that wasn't confirmed stays in review until the service shows that nothing is left", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies["service-disconnect-review"] = review();
  it.replies["service-disconnect"] = { state: "local-state-error" };
  await spaces.askRemove(row(it, "acme"));
  await spaces.remove(row(it, "acme"));
  operations.dismiss("space:acme");
  const left = connected("acme", OFF);
  for (const [name, status] of [
    ["the account doesn't list it", working({ account: account([]), managers: [] })],
    ["the service doesn't say which agent hosts it runs", working({ account: account([left]), managers: undefined })],
    ["its agent host is still there", working({ account: account([left]) })],
  ] as const) {
    await it.say(status);
    assert.deepEqual([row(it, "acme").group, row(it, "acme").fix?.label, spaces.get().attempts.acme?.kind], ["review", "Check again", "remove"], name);
  }
  await it.say(working({ account: account([left]), managers: [] }));
  assert.deepEqual([row(it, "acme").group, spaces.get().attempts], ["other", {}]);
});

test("a question closes when its row doesn't offer that any more, and an answer to it sends nothing", async context => {
  for (const [name, status] of [
    ["the removal runs already", working({ account: account([connected("acme", { desired: false, removal: { state: "running" } })]) })],
    ["it is off this computer", working({ account: account([connected("acme", OFF)]), managers: [] })],
  ] as const) await context.test(name, async each => {
    const it = await open(each), { spaces } = it.app;
    it.replies["service-disconnect-review"] = review("writer");
    await spaces.askRemove(row(it, "acme"));
    assert.equal(spaces.get().questions.acme?.kind, "remove");
    await it.say(status);
    assert.equal(spaces.get().questions.acme, undefined);
    await spaces.remove(row(it, "acme"));
    assert.deepEqual(it.sent("service-disconnect"), []);
  });
});

test("a question about an add nobody saw the end of closes as soon as something says how the space stands", async context => {
  const both = (more: Record<string, unknown>, ...hosts: Record<string, unknown>[]) => working({ account: account([connected("acme"), connected("launch", more)]), managers: [host("acme"), ...hosts] });
  for (const [name, status] of [
    ["it starts", both({ observed: "starting" }, host("launch", { state: "starting" }))],
    ["it was refused", both({ observed: "not-requested", lastRefusal: "space connection refused; inspect daemon status" })],
    ["it is being removed", both({ desired: false, removal: { state: "running" } }, host("launch"))],
    ["nobody says what runs here", working({ managers: undefined })],
  ] as const) await context.test(name, async each => {
    const it = await open(each), { spaces, operations } = it.app;
    it.replies.setup = refused("OPERATION_UNKNOWN", { message: "No answer." });
    await spaces.add(row(it, "launch"));
    operations.again("space:launch");
    await settle();
    const { questions: { launch: asked } } = spaces.get();
    assert.equal(asked?.kind, "add");
    await it.say(status);
    assert.deepEqual([spaces.get().questions, spaces.get().attempts.launch?.kind], [{}, "add"]);
    // The press may already be on its way when the question closes.
    spaces.set({ questions: { launch: asked! } });
    await spaces.addAgain(row(it, "launch"));
    assert.deepEqual([it.sent("setup").length, spaces.get().questions], [1, {}]);
  });
});

test("a removal nobody saw the end of can be asked about again, also while the space still says that it is on its way out", async context => {
  const it = await started(context, perSpace(host("lab")), given => { given.replies.spaces = { spaces: [listed("acme"), listed("lab", "The lab", SELF)] }; }), { spaces, operations } = it.app;
  it.replies["service-disconnect-review"] = { ...review("writer"), space: "lab" };
  it.replies["service-disconnect"] = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await spaces.askRemove(row(it, "lab"));
  await spaces.remove(row(it, "lab"));
  operations.again("space:lab");
  await settle();
  assert.deepEqual([spaces.get().questions.lab?.kind, spaces.of(SELF).map(item => item.space)], ["remove", ["lab"]], "it still runs here");
  for (const state of ["answering", "stopping"]) {
    await it.say(perSpace(host("lab", { state, hostingIntent: false })));
    assert.deepEqual([row(it, "lab").text, spaces.of(SELF).map(item => item.space)], ["This space is being removed from this computer.", ["lab"]], state);
    spaces.set({ questions: {} });
    await spaces.fix(row(it, "lab"));
    assert.deepEqual([spaces.get().questions.lab?.kind, it.state("space:lab"), it.sent("service-disconnect").length], ["remove", undefined, 1], "the button only looks, and asks");
  }
  it.replies["service-disconnect"] = { state: "disconnected" };
  await spaces.remove(row(it, "lab"));
  assert.deepEqual([it.sent("service-disconnect").length, spaces.get().attempts, spaces.get().questions], [2, {}, {}], "the yes sends it again");
});

// Moving ----------------------------------------------------------------------------------------------------------------------------
const held = (holder = "https://old.example/api/auth", candidate = "b".repeat(64)) => working({ account: account([connected("acme", { observed: "not-requested", custodyRecovery: { holder, candidate } })]), managers: [host("acme")] });

test("moving a space is asked about before anything is sent, and Cancel sends nothing", async context => {
  const it = await open(context, held()), { spaces } = it.app;
  assert.equal(row(it, "acme").fix?.label, "Move to this account");
  await spaces.fix(row(it, "acme"));
  assert.deepEqual([spaces.get().questions.acme?.kind, spaces.get().questions.acme?.lead, it.sent("space-recover")], ["move", "Move Acme Research to your account at Cotal Cloud?", []]);
  assert.match(spaces.get().questions.acme!.text, /^It's set up with a sign-in at old\.example on this computer\./);
  spaces.keep("acme");
  await spaces.move(row(it, "acme"));
  assert.deepEqual(it.sent("space-recover"), [], "Cancel, and an answer without a question");
  await spaces.fix(row(it, "acme"));
  it.replies["space-recover"] = () => { it.status = working(); return {}; };
  await spaces.move(row(it, "acme"));
  assert.deepEqual(it.sent("space-recover"), [{ op: "space-recover", space: "acme", holder: "https://old.example/api/auth", candidate: "b".repeat(64) }]);
  assert.deepEqual([row(it, "acme").word, spaces.get().questions.acme], ["Working", undefined]);
});

test("a yes counts only for the sign-in that was named, and a move nobody saw the end of is asked about again", async context => {
  const it = await open(context, held()), { spaces, operations } = it.app;
  await spaces.fix(row(it, "acme"));
  await it.say(held("https://newer.example/api/auth"));
  await spaces.move(row(it, "acme"));
  assert.deepEqual([it.sent("space-recover"), spaces.get().questions.acme?.lead], [[], "Move Acme Research to your account at Cotal Cloud?"]);
  assert.match(spaces.get().questions.acme!.text, /^This changed in the meantime, and nothing was moved\. .*newer\.example/);
  it.replies["space-recover"] = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await spaces.move(row(it, "acme"));
  assert.deepEqual([it.sent("space-recover").map(request => request.holder), failure(it, "acme")], [["https://newer.example/api/auth"], ["failed", "OPERATION_UNKNOWN"]]);
  operations.again("space:acme");
  await settle();
  assert.deepEqual([it.sent("space-recover").length, spaces.get().questions.acme?.kind, it.state("space:acme")], [1, "move", undefined]);
  spaces.keep("acme");
  await it.say(working());
  await spaces.move(row(it, "acme"));
  assert.equal(it.sent("space-recover").length, 1, "nobody holds it any more");
});

test("another account took the place of the one that was asked about, so the question names the new one", async context => {
  const holder = "https://old.example/api/auth", first = "https://first.example/api/auth", second = "https://second.example/api/auth";
  // Both ways the service can list it: as the account's own space, and as one that only the other sign-in has.
  for (const listedAs of ["its own", "the holder's"] as const) {
    context.mock.timers.reset();
    const by = (provider: string, candidate: string) => working({ account: { ...account([connected("acme", { provider: listedAs === "its own" ? provider : holder, observed: "not-requested", custodyRecovery: { holder, candidate } })]), idpUrl: provider } });
    const it = await open(context, by(first, "a".repeat(64))), { spaces } = it.app;
    await spaces.fix(row(it, "acme"));
    assert.equal(spaces.get().questions.acme?.lead, "Move Acme Research to your account at first.example?", listedAs);
    await it.say(by(second, "b".repeat(64)));
    await spaces.move(row(it, "acme"));
    assert.deepEqual([it.sent("space-recover"), spaces.get().questions.acme?.lead], [[], "Move Acme Research to your account at second.example?"], listedAs);
    assert.match(spaces.get().questions.acme!.text, /^This changed in the meantime, and nothing was moved\. .*old\.example/, listedAs);
    it.replies["space-recover"] = () => { it.status = working(); return {}; };
    await spaces.move(row(it, "acme"));
    assert.deepEqual(it.sent("space-recover"), [{ op: "space-recover", space: "acme", holder, candidate: "b".repeat(64) }], listedAs);
  }
});

test("a space that a signed-out account holds is offered to the account that can take it, and the question names both", async context => {
  const holder = "https://old.example/api/auth", offer = connected("acme", { provider: holder, observed: "not-requested", custodyRecovery: { holder, candidate: "b".repeat(64) } });
  const it = await open(context, working({ account: { ...account([offer]), accounts: [account([], { idpUrl: holder, mode: "signed-out", hostSupport: "unknown" }), account([offer])] } })), { spaces } = it.app;
  assert.deepEqual([row(it, "acme").group, row(it, "acme").provider, row(it, "acme").fix?.label, row(it, "acme").custody?.to], ["using", CLOUD, "Move to this account", CLOUD]);
  await spaces.fix(row(it, "acme"));
  assert.equal(spaces.get().questions.acme?.lead, "Move Acme Research to your account at Cotal Cloud?");
  assert.match(spaces.get().questions.acme!.text, /a sign-in at old\.example on this computer/);
  assert.deepEqual(spaces.of(CLOUD), [], "it isn't that account's yet, so removing the account's spaces leaves it alone");
});

// What is on the list ---------------------------------------------------------------------------------------------------------------

test("a space that runs here is on the list, whoever it belongs to", async context => {
  const it = await open(context, working({ account: account([connected("acme"), connected("lost", { provider: null })]), managers: [host("acme"), host("lost"), host("stray"), host("launch")] }));
  const seen = (space: string) => { const { group, word, note } = row(it, space); return [group, word, note]; };
  assert.deepEqual(seen("lost"), ["using", "Working", "Cotal can't tell which account it belongs to."], "the service couldn't tell whose it is");
  assert.deepEqual(seen("stray"), ["using", "Working", "Cotal can't tell which account it belongs to."], "no list names it");
  assert.deepEqual(seen("launch"), ["using", "Working", undefined], "its account lists it as off, and its agent host answers");
});

test("a space whose host keeps no record of this computer says how its registration stands, also in a window that opens later", async context => {
  const it = await started(context, perSpace(host("lab")), given => { given.replies.spaces = { spaces: [listed("acme"), listed("lab", "The lab", SELF), listed("den", "The den", SELF)] }; given.replies["service-status"] = { state: "approval-pending" }; });
  assert.deepEqual([row(it, "lab").word, row(it, "lab").note], ["Working", "Sharing computer status needs owner approval."]);
  assert.deepEqual([row(it, "den").group, row(it, "den").text], ["using", "Waiting for the space owner to approve this computer."], "also without an agent host");
  assert.ok(it.sent("service-status").every(({ space }) => space !== "acme"), "an account that keeps the record says it by itself");
  const asked = it.sent("service-status").length;
  it.replies["service-status"] = { state: "connected" };
  await it.pass(60_000);
  assert.deepEqual([row(it, "lab").note, it.sent("service-status").length], [undefined, asked + 2], "the owner's approval arrives without a word from the service");
  await it.pass(10 * 60_000);
  assert.equal(it.sent("service-status").length, asked + 2, "and is not asked for again");
});

test("a list that can't be read or has gaps takes no space away, and is never called empty", async context => {
  const it = await open(context), { spaces } = it.app, names = () => it.app.home.get().rows.map(item => item.label);
  it.replies.spaces = {};
  await spaces.refresh();
  assert.deepEqual([names().length, spaces.get().notice], [3, "Your spaces couldn't be refreshed. The list may be out of date."], "an answer without a list is none");
  it.replies.spaces = { spaces: [listed("acme", "Acme Research"), null, { space: 3 }], unreadable: 1 };
  await spaces.load(false);
  assert.deepEqual([names(), spaces.get().partial], [["Acme Research", "Launch week", "The lab"], true]);
  assert.match(spaces.get().notice, /^Some of your spaces couldn't be read/);
  await spaces.refresh();
  assert.match(spaces.get().notice, /^Some of your spaces couldn't be read/, "a refresh of such a list says the same");
  it.replies.spaces = { spaces: [listed("acme", "Acme Research")] };
  await spaces.load(false);
  assert.deepEqual([names(), spaces.get().partial, spaces.get().notice], [["Acme Research"], false, ""], "a whole list replaces what was there");
  context.mock.timers.reset();
  const bare = await started(context, working({ account: account([]), managers: [] }), given => { given.replies.spaces = { spaces: [], unreadable: 2 }; });
  assert.deepEqual([bare.app.spaces.get().loaded, bare.app.spaces.get().partial, bare.app.home.get().rows], [true, true, []], "the page can say that there may be some");
});

test("a list that no account was asked for, or that one of them didn't give, says nothing about having none", async context => {
  const without = working({ account: account([]), managers: [] }), it = await started(context, without, given => { given.replies.spaces = request => request.refresh ? undefined : { spaces: [] }; }), { spaces } = it.app;
  assert.deepEqual([spaces.get().loaded, spaces.get().heard], [true, undefined], "the accounts are still being asked");
  it.last("spaces").answer({ spaces: [], refresh: "failed", failedProviders: [CLOUD], unreadable: 0 });
  await settle();
  assert.deepEqual([spaces.get().partial, spaces.get().heard, spaces.get().notice], [false, false, "Spaces from cotal.cloud could not be refreshed. Saved entries from that host may be out of date."]);
  it.replies.spaces = refused("UNREACHABLE");
  await spaces.refresh();
  assert.equal(spaces.get().heard, false);
  /** Every account gives its whole list, which is empty. What comes after it has to take that back. */
  const none = async () => {
    it.replies.spaces = { spaces: [], refresh: "complete", failedProviders: [], unreadable: 0 };
    await spaces.refresh();
    assert.deepEqual([spaces.get().heard, spaces.empty(), spaces.get().notice], [true, "none", ""]);
  };
  await none();
  it.replies.spaces = { spaces: [], refresh: "partial", collisions: 1, collisionSpaces: ["acme"], failedProviders: [] };
  await spaces.refresh();
  assert.deepEqual([spaces.get().heard, spaces.empty(), spaces.get().notice], [false, "unread", "acme uses a name another registration on this computer already has, so it was not added. Your other spaces are up to date."],
    "every account answered, and a space whose name is taken here isn't listed");
  for (const refresh of ["not-signed-in", "not-requested"]) {
    await none();
    it.replies.spaces = { spaces: [], refresh, failedProviders: [], unreadable: 0 };
    await spaces.refresh();
    assert.deepEqual([spaces.get().heard, spaces.empty()], [false, "unread"], `${refresh}: nobody was asked`);
  }
});

test("a refresh that one account didn't answer still counts for what the others said", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await spaces.add(row(it, "launch"));
  operations.dismiss("space:launch");
  await spaces.fix(row(it, "launch"));
  assert.equal(spaces.get().questions.launch?.kind, "add");
  it.replies.spaces = { spaces: [listed("acme", "Acme Research"), { ...listed("launch", "Launch week"), catalogId: "catalog-another" }], refresh: "partial", failedProviders: [SELF] };
  await spaces.refresh();
  assert.match(spaces.get().notice, /could not be refreshed/);
  assert.deepEqual(spaces.get().questions, {}, "the question was about another space of that name");
});

// The button on a row ---------------------------------------------------------------------------------------------------------------

test("starting a space again is over once the service says it starts, without waiting for its end", async context => {
  const stopped = working({ account: account([connected("acme", { observed: "unavailable", lastRefusal: "space connection refused; inspect daemon status" })]), managers: [host("acme", { state: "stopped" })] });
  const it = await open(context, stopped), { spaces } = it.app;
  assert.equal(row(it, "acme").fix?.action, "start");
  it.replies["manager-start"] = undefined;
  void spaces.fix(row(it, "acme"));
  await settle();
  assert.deepEqual(it.sent("manager-start"), [{ op: "manager-start", space: "acme" }]);
  it.status = working({ account: account([connected("acme", { observed: "starting" })]), managers: [host("acme", { state: "starting" })] });
  await it.pass(500);
  assert.equal(it.state("space:acme"), undefined);
});

test("only a start from after the button counts as one", async context => {
  const at = (pid: number) => working({ account: account([connected("acme", { observed: "unreachable" })]), managers: [host("acme", { state: "restarting", pid })] });
  const it = await open(context, at(7)), { spaces } = it.app;
  it.replies["manager-start"] = undefined;
  void spaces.start(row(it, "acme"));
  for (let i = 0; i < 4; i++) await it.pass(500);
  assert.equal(it.state("space:acme"), "running", "it was on its way before");
  it.status = at(8);
  await it.pass(500);
  assert.equal(it.state("space:acme"), undefined);
});

test("a start the service refuses says why", async context => {
  const stopped = working({ account: account([connected("acme", { observed: "unavailable", lastRefusal: "space connection refused; inspect daemon status" })]), managers: [host("acme", { state: "stopped" })] });
  const it = await open(context, stopped), { spaces, operations } = it.app;
  it.replies["manager-start"] = { space: "acme", state: "refused", reason: "The agent host needs a newer version of Cotal." };
  await spaces.start(row(it, "acme"));
  assert.deepEqual([it.state("space:acme"), (operations.of("space:acme")?.error as Error).message], ["failed", "The agent host needs a newer version of Cotal."]);
  it.replies["manager-start"] = { space: "acme", state: "refused", reason: "cotal login", startupFailure: "sign-in-required" };
  operations.again("space:acme");
  await settle();
  assert.deepEqual([it.sent("manager-start").length, failure(it, "acme")], [2, ["failed", "NOT_SIGNED_IN"]]);
});

test("each fix button on a row asks for its own change", async context => {
  const it = await open(context), { spaces } = it.app, base = row(it, "acme");
  const press = async (action: NonNullable<SpaceRow["fix"]>["action"], more: Partial<SpaceRow> = {}) => {
    const from = it.asked.length;
    await spaces.fix({ ...base, ...more, fix: { action, label: "Register again", text: "" } });
    it.app.operations.dismiss("space:acme");
    return it.asked.slice(from).map(item => item.body.op).filter(op => op !== "status");
  };
  it.replies["register-again"] = { outcome: "pending" };
  it.replies["space-recover"] = {};
  it.replies["service-disconnect-review"] = review();
  assert.deepEqual(await press("ask-again"), ["register-again"]);
  assert.deepEqual(await press("recover", { custody: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }), [], "it asks first");
  assert.deepEqual(await press("check"), []);
  assert.deepEqual(await press("remove"), ["service-disconnect-review"]);
  assert.deepEqual(await press("restart-service"), ["service", "update-policy", "repair-plan"], "Settings opens and only reads");
  assert.equal(it.app.window.get().ask, "restart");
  assert.deepEqual(await press("fix"), ["repair-plan"]);
  assert.deepEqual(it.sent("repair-plan").at(-1)?.space, "acme");
  assert.deepEqual(await press("connectors"), ["repair-plan"]);
  assert.equal(it.sent("repair-plan").at(-1)?.space, undefined, "the connections belong to the whole computer, and the plan for one space leaves them out");
});

test("a request to the space's owner that couldn't be sent says why, and once that is read the row offers to ask again", async context => {
  const waits = working({ account: account([connected("acme", { lastRefusal: "proposal-expired" })]) }), it = await open(context, waits), { spaces, operations } = it.app;
  const said = () => { const { state, error, failure } = operations.of("space:acme")!, { text, next } = failureOf(error, failure); return [state, text, next]; };
  for (const [reason, text, next] of [
    ["not-signed-in", "This computer is not signed in.", "sign-in"],
    ["credential-expired", "Your saved sign-in has expired.", "sign-in"],
    ["not-registered", "This space is not registered on this computer.", "retry"],
    ["unsupported-by-space", "This space does not support background service approval.", "retry"],
    ["rate-limited", "The space takes no more requests for now. Try again in a few minutes.", "retry"],
    ["something new", "The background service refused the request. Nothing is assumed to have changed.", "retry"],
  ] as const) {
    it.replies["register-again"] = { outcome: "refused", reason };
    await spaces.askAgain(row(it, "acme"));
    assert.deepEqual(said(), ["failed", text, next], reason);
    operations.dismiss("space:acme");
    assert.deepEqual([row(it, "acme").fix?.action, row(it, "acme").fix?.label], ["ask-again", "Ask again"], "a new sign-in, or a wait, may be all it took");
  }
  it.replies["register-again"] = { outcome: "unconfirmed" };
  await spaces.askAgain(row(it, "acme"));
  assert.deepEqual(failure(it, "acme"), ["failed", "OPERATION_UNKNOWN"], "it may have arrived all the same");
  const sent = it.sent("register-again").length;
  operations.again("space:acme");
  await settle();
  assert.deepEqual([it.sent("register-again").length, it.state("space:acme")], [sent, undefined], "the button only looks");
  await it.say(working({ account: account([connected("acme", { machineService: "approval-pending" })]) }));
  assert.equal(row(it, "acme").text, "Connected. Sharing computer status needs owner approval.");
});

test("a cancelled refresh says that nobody saw its end, and shows the list that is saved by then", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.spaces = ({ refresh }) => refresh ? undefined : { spaces: [...catalog.spaces, listed("new", "Saved before it ended")] };
  void spaces.refresh();
  await settle();
  assert.equal(it.state("spaces"), "running");
  operations.end("spaces");
  await settle();
  assert.deepEqual([it.last("spaces").body, it.state("spaces")], [{ op: "spaces", refresh: false }, undefined]);
  assert.equal(spaces.get().notice, "Cotal stopped waiting before the refresh ended. The list may be out of date.");
  assert.deepEqual(it.app.home.get().rows.map(item => item.label).includes("Saved before it ended"), true);
  assert.equal(it.app.home.get().rows.length, 4);
  it.replies.spaces = { spaces: catalog.spaces, refresh: "partial", failedProviders: ["https://cloud.example.com/api/auth"] };
  await spaces.refresh();
  assert.equal(spaces.get().notice, "Spaces from cloud.example.com could not be refreshed. Saved entries from that host may be out of date.");
});

test("a saved list that was asked for earlier never replaces a newer one", async context => {
  const it = await open(context), { spaces } = it.app, names = () => it.app.home.get().rows.map(item => item.label);
  it.replies.spaces = undefined;
  void spaces.load(false);
  const older = it.last("spaces");
  it.replies.spaces = { spaces: [listed("acme", "Acme Research"), listed("new", "New one")] };
  await spaces.refresh();
  assert.deepEqual(names(), ["Acme Research", "New one"]);
  older.answer(catalog);
  await settle();
  assert.deepEqual(names(), ["Acme Research", "New one"]);
});

test("spaces that couldn't be read when the window opened are read once the service answers, and are never called none", async context => {
  const it = await open(context, stoppedByYou()), { spaces, service } = it.app;
  assert.deepEqual([spaces.get().loaded, spaces.get().unread, spaces.get().notice], [false, true, ""]);
  assert.deepEqual(it.sent("spaces"), [{ op: "spaces", refresh: false }]);
  it.replies.start = () => { it.status = working(); return {}; };
  await service.start();
  await settle();
  assert.deepEqual([spaces.get().loaded, spaces.get().unread, it.app.home.get().rows.length], [true, false, 3]);
  assert.deepEqual(it.sent("spaces"), [{ op: "spaces", refresh: false }, { op: "spaces", refresh: true }]);
  it.status = silent();
  await service.read();
  it.status = working();
  await service.read();
  await settle();
  assert.equal(it.sent("spaces").length, 2, "a short gap asks for nothing again");
});

test("the account stays on the list while the service is stopped, and can be signed out there", async context => {
  const it = await open(context, stoppedByYou()), here = () => accountsHere(it.app.service.get()).map(({ idpUrl, label, mode }) => [idpUrl, label, mode]);
  assert.deepEqual(here(), [[CLOUD, "ada@example.com", "account"]]);
  it.status = nothingSetUp();
  await it.app.service.read();
  assert.deepEqual(here(), []);
  it.status = working({ account: account([], { mode: "signed-out" }) });
  await it.app.service.read();
  assert.deepEqual(here(), [[CLOUD, "ada@example.com", "signed-out"]], "a service that runs knows better");
});

test("no saved list and no account means no rows", () => {
  assert.deepEqual(spaceRows({}, []), []);
});

test("a space whose host keeps no record of this computer is not called removed while its registration is still there", () => {
  const entry = { space: "lab", label: "The lab", provider: "https://cloud.example.com/api/auth" };
  const view = (manager: Record<string, unknown>) => { const { group, word, fix, works } = spaceRows({ managers: [{ space: "lab", ...manager }] }, [entry])[0]!; return [group, word, fix?.action, fix?.label, works]; };
  assert.deepEqual(view({ hostingIntent: false, state: "stopped" }), ["other", undefined, undefined, undefined, false]);
  assert.deepEqual(view({ hostingIntent: false, state: "stopped", registrationCleanup: "pending" }), ["review", "Needs you", "remove", "Finish removing", false]);
  assert.deepEqual(view({ hostingIntent: false, state: "stopped", registrationCleanup: "unknown" }), ["review", "Needs you", "check", "Check again", false]);
  assert.deepEqual(view({ hostingIntent: true, state: "refused", startupFailure: "manager-cleanup-repair-required" }), ["using", "Needs you", "fix", "Remove old registration", false], "starting it again would fail the same way");
});

test("setting up on a computer with nothing set up starts the service first", async context => {
  const it = await open(context), target = row(it, "launch");
  it.status = nothingSetUp();
  await it.app.service.read();
  it.replies.install = () => { it.status = working({ agents: [seats("acme", agent("writer"))] }); return {}; };
  it.replies.setup = {};
  await it.app.spaces.add(target);
  assert.deepEqual(it.asked.map(item => item.body.op).filter(op => op === "install" || op === "setup"), ["install", "setup"]);
});
