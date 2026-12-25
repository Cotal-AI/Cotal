import assert from "node:assert/strict";
import { test } from "node:test";
import { spaceRows, type SpaceRow } from "../src/space-rows.ts";
import { account, agent, CLOUD, connected, host, listed, nothingSetUp, refused, seats, settle, started, working, type Stage } from "./stage.ts";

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

test("a cancelled add leaves the space as it was, also when it had already been switched on", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = undefined;
  it.replies["space-intent"] = () => { it.status = working(); return {}; };
  void spaces.add(row(it, "launch"));
  await settle();
  operations.end("space:launch");
  await settle();
  assert.deepEqual(it.sent("space-intent"), [], "nothing was switched on, so nothing is switched off");
  void spaces.add(row(it, "launch"));
  await settle();
  it.status = working({ account: account([connected("acme"), connected("launch", { observed: "starting" })]) });
  operations.end("space:launch");
  await settle();
  assert.deepEqual(it.sent("space-intent"), [{ op: "space-intent", space: "launch", enabled: false }]);
  assert.equal(row(it, "launch").group, "other");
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

const review = (...names: string[]) => ({ kind: "service-disconnect-review", space: "acme", agents: names.map(name => ({ id: `id-${name}`, name, application: "claude-code" })) });

test("removing a space says which agents stop, and sends the list that was shown", async context => {
  const it = await open(context), { spaces } = it.app;
  it.replies["service-disconnect-review"] = review("writer");
  await spaces.askRemove(row(it, "acme"));
  assert.equal(spaces.get().questions.acme?.text, "This stops 1 running agent: writer (Claude Code).");
  assert.deepEqual(it.sent("service-disconnect"), [], "nothing changed yet");
  it.replies["service-disconnect"] = () => { it.status = working({ account: account([]), managers: [] }); return { state: "removed" }; };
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
  for (const state of ["unavailable", "refused", "local-state-error"]) {
    it.replies["service-disconnect"] = { state };
    await spaces.askRemove(row(it, "acme"));
    await spaces.remove(row(it, "acme"));
    assert.equal(it.state("space:acme"), "failed", state);
    it.app.operations.dismiss("space:acme");
  }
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
  assert.deepEqual(await press("recover", { custody: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }), ["space-recover"]);
  assert.deepEqual(await press("check"), []);
  assert.deepEqual(await press("remove"), ["service-disconnect-review"]);
  assert.deepEqual(await press("restart-service"), ["service"], "only the agents it would stop are read");
  assert.equal(it.app.window.get().ask, "restart");
  assert.deepEqual(await press("fix"), ["repair-plan"]);
});

test("refreshing the list can be cancelled and keeps the list that is there", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.spaces = undefined;
  void spaces.refresh();
  await settle();
  assert.equal(it.state("spaces"), "running");
  operations.end("spaces");
  await settle();
  assert.equal(it.state("spaces"), undefined);
  assert.equal(it.app.home.get().rows.length, 3);
  it.replies.spaces = { spaces: catalog.spaces, refresh: "partial", failedProviders: ["https://cloud.example.com/api/auth"] };
  await spaces.refresh();
  assert.equal(spaces.get().notice, "Spaces from cloud.example.com could not be refreshed. Saved entries from that host may be out of date.");
});

test("no saved list and no account means no rows", () => {
  assert.deepEqual(spaceRows({}, []), []);
});

test("setting up on a computer with nothing set up starts the service first", async context => {
  const it = await started(context, nothingSetUp(), given => { given.replies.spaces = catalog; });
  const target = it.app.home.get().rows.find(item => item.space === "launch")!;
  it.replies.install = () => { it.status = working({ agents: [seats("acme", agent("writer"))] }); return {}; };
  it.replies.setup = {};
  await it.app.spaces.add(target);
  assert.deepEqual(it.asked.map(item => item.body.op).filter(op => op === "install" || op === "setup"), ["install", "setup"]);
});
