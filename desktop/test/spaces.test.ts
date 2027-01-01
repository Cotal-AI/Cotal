import assert from "node:assert/strict";
import { test } from "node:test";
import { otherSpaceMessage } from "../../bin/daemon/account-state.ts";
import { accountsHere, spaceRows, type SpaceRow } from "../src/space-rows.ts";
import { Hidden, type Keeper } from "../src/state/hidden.ts";
import { account, agent, CLOUD, connected, host, listed, Lost, nothingSetUp, refused, seats, settle, silent, stage, started, stoppedByYou, working, NOW, type Stage } from "./stage.ts";

/** What setup says right before it switches a space on. */
const CONNECTING = { event: "setup-progress", progress: { step: "connect", outcome: "", detail: "" } } as const;
const SELF = "https://cloud.example.com/api/auth";
/** A second host that keeps no record of this computer, beside Cotal Cloud. */
const perSpace = (...hosts: Record<string, unknown>[]) => working({ account: { ...account([connected("acme")]), accounts: [account([connected("acme")]), account([], { idpUrl: SELF, mode: "per-space", hostSupport: "unsupported" })] }, managers: [host("acme"), ...hosts] });
const NOT_READ = "Your spaces from Cotal Cloud couldn't be refreshed. The list may be out of date.", NOT_REFRESHED = "Your spaces couldn't be refreshed. The list may be out of date.";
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

/** The window's storage, as one computer keeps it between two starts of the app. */
const storage = (saved: Record<string, string> = {}): Keeper => ({ getItem: key => saved[key] ?? null, setItem: (key, value) => { saved[key] = value; } });

test("a space that is off can be hidden, and stays hidden after a restart of the app", async context => {
  const it = await open(context), keeper = storage(), hidden = new Hidden(it.app, keeper);
  assert.equal(hidden.has(row(it, "launch")), false);
  hidden.hide(row(it, "launch"));
  assert.deepEqual([hidden.has(row(it, "launch")), hidden.has(row(it, "lab")), hidden.has(row(it, "acme"))], [true, false, false]);
  const later = new Hidden(it.app, keeper);
  assert.deepEqual([later.has(row(it, "launch")), later.has(row(it, "lab"))], [true, false]);
  assert.equal(later.has({ ...row(it, "launch"), provider: SELF }), false, "the same short name under another sign-in is another space");
  assert.equal(later.has({ ...row(it, "launch"), catalogId: "another" }), false, "and so is one that was made anew");
  later.toggle();
  later.show(row(it, "launch"));
  assert.deepEqual([later.has(row(it, "launch")), later.get().open, new Hidden(it.app, keeper).get().spaces], [false, false, []]);
  assert.deepEqual(it.asked.filter(item => ["setup", "service-disconnect"].includes(item.body.op)), [], "nothing is asked of the service for it");
});

test("a hidden space that is in use here is on the list again, also after it was turned off", async context => {
  const it = await open(context), { hidden } = it.app;
  hidden.hide(row(it, "launch"));
  hidden.hide(row(it, "lab"));
  it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] });
  await it.app.service.read();
  await settle();
  assert.deepEqual([row(it, "launch").group, hidden.has(row(it, "launch")), hidden.has(row(it, "lab"))], ["using", false, true]);
  it.status = working();
  await it.app.service.read();
  await settle();
  assert.deepEqual([row(it, "launch").group, hidden.has(row(it, "launch")), hidden.has(row(it, "lab"))], ["other", false, true]);
});

test("hidden spaces that can't be saved are said, and a saved text that makes no sense hides nothing", async context => {
  const it = await open(context), full = new Hidden(it.app, { getItem: () => null, setItem: () => { throw new Error("full"); } });
  full.hide(row(it, "launch"));
  assert.equal(full.has(row(it, "launch")), true, "it goes from the list all the same");
  assert.match(it.app.window.get().notices.at(-1)?.text ?? "", /couldn't save which spaces are hidden/);
  for (const text of ["{", "null", "{}", "[null, 1, {\"space\": 2}]"]) assert.deepEqual(new Hidden(it.app, storage({ "hidden-spaces": text })).get().spaces, [], text);
});

test("several spaces are added at once, each with its own progress and its own Cancel", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = undefined;
  void spaces.add(row(it, "launch"));
  void spaces.add(row(it, "lab"));
  await settle();
  assert.deepEqual(it.sent("setup"), [{ op: "setup", space: "launch", idp: CLOUD }, { op: "setup", space: "lab", idp: CLOUD }]);
  const [launch, lab] = it.asked.filter(item => item.body.op === "setup");
  lab!.tell({ event: "setup-progress", progress: { step: "applications", outcome: "", detail: "" } });
  assert.deepEqual([operations.of("space:launch")?.line, operations.of("space:lab")?.line], [undefined, "Looking for your agent apps…"]);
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

test("a cancelled add that was taken back leaves its row at once", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = undefined;
  it.stops.setup = refused("USAGE_INVALID", { message: "You stopped this.", native: { code: "CANCELLED", detail: { turnedOn: false } } });
  void spaces.add(row(it, "launch"));
  await settle();
  it.last("setup").tell(CONNECTING);
  // It was on its way, and the last status says so.
  await it.say(working({ account: account([connected("acme"), connected("launch", { observed: "starting" })]), managers: [host("acme"), host("launch", { state: "starting" })] }));
  assert.equal(it.state("space:launch"), "running");
  it.status = working();
  operations.end("space:launch");
  await settle();
  assert.deepEqual([it.state("space:launch"), row(it, "launch").group, row(it, "launch").text, row(it, "launch").fix, spaces.get().attempts, spaces.get().notes], [undefined, "other", row(it, "lab").text, undefined, {}, {}], "no second passed, and nothing is left to look for");
  assert.equal(it.sent("setup").length, 1);
});

test("a Cancel that comes too late asks whether to turn the space off again, and does nothing by itself", async context => {
  const here = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] });
  for (const when of ["before Cancel", "after Cancel"] as const) await context.test(when, async each => {
    const it = await open(each), { spaces, operations } = it.app;
    it.replies.setup = undefined;
    it.replies["service-disconnect-review"] = { kind: "service-disconnect-review", space: "launch", agents: [] };
    void spaces.add(row(it, "launch"));
    await settle();
    it.last("setup").tell(CONNECTING);
    it.status = when === "before Cancel" ? here : working({ account: account([connected("acme"), connected("launch", { observed: "starting" })]), managers: [host("acme"), host("launch", { state: "starting" })] });
    operations.end("space:launch");
    await settle();
    assert.deepEqual([it.state("space:launch"), row(it, "launch").group], [undefined, "using"]);
    const asked = spaces.get().questions.launch;
    assert.deepEqual([asked?.kind, asked?.lead, asked?.text], ["remove", "Launch week is already on. Turn it off again?", "No agents are running from this space."]);
    assert.ok(it.asked.every(({ body }) => !["space-intent", "service-disconnect"].includes(body.op)), "somebody may have turned it on in the dashboard meanwhile");
    await it.say(here);
    assert.deepEqual([row(it, "launch").word, spaces.get().attempts, spaces.get().notes, spaces.added, spaces.get().questions.launch?.kind], ["Working", {}, {}, undefined, "remove"]);
    if (when === "before Cancel") {
      spaces.keep("launch");
      assert.deepEqual([spaces.get().questions, row(it, "launch").word, it.sent("service-disconnect")], [{}, "Working", []], "it can stay");
      return;
    }
    it.replies["service-disconnect"] = () => { it.status = working(); return { state: "disconnected" }; };
    await spaces.remove(row(it, "launch"));
    assert.deepEqual([it.sent("service-disconnect").length, row(it, "launch").group], [1, "other"]);
  });
});

test("a Cancel whose space shows up only later says so on its row", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = undefined;
  void spaces.add(row(it, "launch"));
  await settle();
  it.last("setup").tell(CONNECTING);
  it.status = silent();
  operations.end("space:launch");
  for (let i = 0; i < 11; i++) await it.pass(500);
  await it.say(working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] }));
  assert.match(spaces.get().notes.launch!, /^It was turned on before Cancel reached it\./);
  assert.deepEqual([row(it, "launch").word, spaces.get().attempts, spaces.get().questions, spaces.added], ["Working", {}, {}, undefined]);
});

test("a Cancel takes nothing from before it for an answer while the service doesn't give one", async context => {
  const here = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] });
  for (const [when, answer] of [["in time", here], ["later, on", here], ["later, off", working()]] as const) await context.test(when, async each => {
    const it = await open(each), { spaces, operations } = it.app;
    it.replies.setup = undefined;
    it.replies["service-disconnect-review"] = { kind: "service-disconnect-review", space: "launch", agents: [] };
    void spaces.add(row(it, "launch"));
    await settle();
    it.last("setup").tell(CONNECTING);
    await it.say(here);
    it.status = silent();
    operations.end("space:launch");
    await it.pass(500);
    assert.deepEqual([it.state("space:launch"), spaces.get().questions, spaces.get().notes, spaces.get().attempts.launch?.cancelled], ["stopping", {}, {}, true], "it goes on looking");
    if (when === "in time") {
      it.status = answer;
      await it.pass(500);
      assert.deepEqual([it.state("space:launch"), spaces.get().questions.launch?.lead, spaces.get().attempts], [undefined, "Launch week is already on. Turn it off again?", {}]);
      return;
    }
    for (let i = 0; i < 11; i++) await it.pass(500);
    assert.deepEqual([it.state("space:launch"), spaces.get().questions, spaces.get().notes, spaces.get().attempts.launch?.cancelled], [undefined, {}, {}, true], "and nothing says that turning it off failed");
    await it.say(answer);
    assert.deepEqual([row(it, "launch").group, "launch" in spaces.get().notes], when === "later, on" ? ["using", true] : ["review", false]);
  });
});

test("a Cancel that comes after setup finished asks the same, also in a space whose host keeps no record of this computer", async context => {
  const it = await started(context, perSpace(), given => { given.replies.spaces = { spaces: [listed("acme"), listed("lab", "The lab", SELF)] }; }), { spaces, operations } = it.app;
  it.replies["service-disconnect-review"] = { kind: "service-disconnect-review", space: "lab", agents: null };
  it.replies.setup = () => { it.status = silent(); return { state: "connected" }; };
  void spaces.add(row(it, "lab"));
  await settle();
  assert.equal(it.state("space:lab"), "running", "set up, and the service has not said so yet");
  it.status = perSpace(host("lab"));
  operations.end("space:lab");
  await settle();
  assert.deepEqual([it.state("space:lab"), row(it, "lab").group], [undefined, "using"]);
  assert.deepEqual([spaces.get().questions.lab?.lead, spaces.get().questions.lab?.text], ["The lab is already on. Turn it off again?", "Cotal couldn't check which agents are running. Any that are running from this space stop."]);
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

test("what else is registered for this computer in a space changes nothing on its row, because agents run without it", async context => {
  const it = await open(context);
  it.replies.setup = () => { it.status = working({ account: account([connected("acme"), connected("launch", { machineService: "approval-pending", lastRefusal: "proposal-expired" })]), managers: [host("acme"), host("launch")] }); return { state: "approval-pending", launchReady: true }; };
  await it.app.spaces.add(row(it, "launch"));
  assert.deepEqual([row(it, "launch").word, row(it, "launch").text, row(it, "launch").fix, row(it, "launch").works], ["Working", "Connected. Agents can run here.", undefined, true]);
  await it.say(working({ account: account([connected("acme"), connected("launch", { observed: "starting", machineService: "approval-pending", lastRefusal: "proposal-refused" })]), managers: [host("acme"), host("launch", { state: "starting" })] }));
  assert.deepEqual([row(it, "launch").text, row(it, "launch").fix], ["Connecting…", undefined], "and a start is no question for the space's owner");
});

test("an add nobody saw the end of stays in review, and is sent again only after a new yes", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = new Lost("OPERATION_UNKNOWN: The background service took too long to answer.");
  await spaces.add(row(it, "launch"));
  assert.deepEqual(failure(it, "launch"), ["failed", "OPERATION_UNKNOWN"], "also where the app itself gave up waiting");
  operations.dismiss("space:launch");
  await it.say(working());
  assert.deepEqual([row(it, "launch").group, row(it, "launch").fix?.label], ["review", "Check again"]);
  assert.match(row(it, "launch").text, /couldn.t confirm whether this space is on for this computer/);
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
    assert.deepEqual([row(it, "lab").group, row(it, "lab").word, row(it, "lab").text, row(it, "lab").fix?.label], ["review", "Reconnecting", "Cotal is turning this space off.", "Check again"], state);
  }
  await it.say(perSpace());
  assert.deepEqual([row(it, "lab").group, row(it, "lab").fix], ["other", undefined], "it is gone, so it can be added again");
  await it.say({ ...perSpace(), managers: undefined });
  for (const space of ["lab", "launch"]) assert.deepEqual([row(it, space).group, row(it, space).fix?.action], ["other", "restart-service"], space);
});

test("a row stays while something runs for its space, and goes with it", async context => {
  const stray = working({ managers: [host("acme"), host("stray")] }), it = await open(context, stray), { spaces } = it.app;
  it.replies["service-disconnect-review"] = { kind: "service-disconnect-review", space: "stray", agents: [] };
  it.replies["service-disconnect"] = undefined;
  void spaces.askRemove(row(it, "stray"));
  await settle();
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
    ["its other registration is lost", {}, ["using", "Working", "Connected. Agents can run here.", undefined, undefined, true]],
    ["it says nothing of its agent apps", { connectors: undefined }, ["using", "Reconnecting", "Connected. Cotal doesn't know yet which agent apps it can use here.", "check", "Check again", false]],
    ["the space doesn't know it yet", { instanceId: undefined }, ["using", "Reconnecting", "Connected. This computer isn't known in the space yet, so no agent can start here.", "check", "Check again", false]],
    ["it needs a sign-in", { state: "refused", hostingIntent: true, startupFailure: "sign-in-required" }, ["using", "Needs you", "Sign in again to use this space.", "sign-in", "Sign in", false]],
    ["the agent app connections couldn't be set up", { state: "refused", hostingIntent: true, startupFailure: "connector-setup-failed" }, ["using", "Needs you", "Cotal couldn't set up the connections to your agent apps.", "connectors", "Set up agent apps again", false]],
    ["a folder is open to other accounts", { state: "refused", hostingIntent: true, startupFailure: "folder-protection" }, ["using", "Needs you", "Cotal can't use a folder it needs on this computer.", "start", "Try again", false]],
    ["it stopped", { state: "stopped", hostingIntent: true }, ["using", "Needs you", "Stopped. Choose Try again to connect it.", "start", "Try again", false]],
  ] as const) {
    await it.say({ ...perSpace(host("lab", more)), ...(name === "its other registration is lost" ? { serviceIdentityRepair: [{ space: "lab" }] } : {}) });
    assert.deepEqual(seen(), expected, name);
  }
  const ended = perSpace(host("lab", { state: "refused", hostingIntent: true, startupFailure: "sign-in-required" })), unread = { ...ended, account: { ...ended.account as object, unread: "They can't be read." } };
  await it.say(unread);
  assert.deepEqual(seen(), ["using", "Needs you", "You can sign in once Cotal can read your saved accounts. Settings says what is wrong with them.", undefined, undefined, false], "a sign-in couldn't be saved");
  await it.say({ ...unread, signInFile: { kind: "damaged", digest: "a".repeat(64), names: [] } });
  assert.deepEqual(seen().slice(2, 5), ["Sign in again to use this space.", "sign-in", "Sign in"], "a sign-in leads to the question about the damaged file");
  await it.say(perSpace(host("stray", { state: "refused", hostingIntent: true })));
  assert.deepEqual(seen("stray").slice(0, 5), ["using", "Needs you", "Stopped. Choose Try again to connect it.", "start", "Try again"], "no list names it, and it failed here");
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
  it.replies.setup = refused("DEPENDENCY_UNAVAILABLE", { message: "The space gave an answer that Cotal can't use.", native: { code: "REFUSED" } });
  await spaces.add(row(it, "launch"));
  assert.equal(it.state("space:launch"), "failed");
  it.replies.setup = {};
  operations.again("space:launch");
  await settle();
  assert.equal(it.state("space:launch"), undefined);
  assert.equal(it.sent("setup").length, 2);
});

/** What setup answers when the space gave no answer, before it switched anything on. */
const unanswered = refused("DEPENDENCY_UNAVAILABLE", { message: "The space did not answer.", native: { code: "UNREACHABLE" } });

test("a space that doesn't answer when it is turned on is asked again until it does", async context => {
  const it = await open(context);
  it.replies.setup = unanswered;
  void it.app.spaces.add(row(it, "launch"));
  await settle();
  const said = () => [it.state("space:launch"), it.app.operations.of("space:launch")?.line, it.sent("setup").length];
  let sent = 1;
  for (const ms of [2_000, 5_000, 10_000, 30_000, 30_000]) {
    await it.pass(ms - 1);
    assert.deepEqual(said(), ["running", "Your space doesn't answer yet. Cotal keeps trying.", sent], `not before ${ms} ms`);
    await it.pass(1);
    assert.deepEqual(said(), ["running", "Your space doesn't answer yet. Cotal keeps trying.", ++sent]);
  }
  it.replies.setup = undefined;
  await it.pass(30_000);
  it.last("setup").tell({ event: "setup-progress", progress: { step: "discover", outcome: "", detail: "" } });
  assert.deepEqual(said(), ["running", "Your space doesn't answer yet. Cotal keeps trying.", 7], "a step before the answer says less");
  it.last("setup").tell(CONNECTING);
  assert.deepEqual(said(), ["running", undefined, 7]);
  it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] });
  it.last("setup").answer({ launchReady: true });
  await settle();
  assert.deepEqual([it.state("space:launch"), row(it, "launch").word, it.sent("setup").length], [undefined, "Working", 7]);
});

test("Cancel ends the wait for a space that doesn't answer, and nothing asks it later", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = unanswered;
  void spaces.add(row(it, "launch"));
  await settle();
  await it.pass(2_000);
  assert.deepEqual([it.state("space:launch"), it.sent("setup").length], ["running", 2]);
  operations.end("space:launch");
  await settle();
  assert.deepEqual([it.state("space:launch"), row(it, "launch").group, row(it, "launch").fix, spaces.get().attempts], [undefined, "other", undefined, {}]);
  await it.pass(60_000);
  assert.equal(it.sent("setup").length, 2);
});

test("a space isn't asked again once nobody is signed in there, once it is another person's, or once it may be on", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  for (const [name, change] of [["nobody is signed in", account([], { mode: "signed-out", hostSupport: "unknown" })], ["somebody else is signed in", account([connected("acme")], { sub: "somebody-else" })]] as const) {
    await it.say(working({ account: account([connected("acme")], { sub: "ada" }) }));
    it.replies.setup = unanswered;
    void spaces.add(row(it, "launch"));
    await settle();
    const before = it.sent("setup").length;
    assert.equal(it.state("space:launch"), "running", name);
    await it.say(working({ account: change }));
    await it.pass(60_000);
    assert.deepEqual([it.state("space:launch"), it.sent("setup").length], ["failed", before], name);
    operations.dismiss("space:launch");
  }
  await it.say(working());
  it.replies.setup = undefined;
  void spaces.add(row(it, "launch"));
  await settle();
  const sent = it.sent("setup").length;
  it.last("setup").tell(CONNECTING);
  it.last("setup").answer(unanswered);
  await it.pass(60_000);
  assert.deepEqual([it.state("space:launch"), it.sent("setup").length], ["failed", sent]);
});

test("a space that doesn't answer is asked again only while its row is certain to mean the same one of the same person", async context => {
  const it = await open(context), { spaces, service } = it.app, acme = listed("acme", "Acme Research"), launch = listed("launch", "Launch week");
  const ada = account([connected("acme")], { sub: "ada" }), there = account([], { idpUrl: SELF, sub: "ada-there" }), bob = account([connected("acme")], { sub: "bob" });
  const here = working({ account: { ...ada, accounts: [ada, there] } }), other = working({ account: { ...bob, accounts: [bob, there] } });
  const lists = (...entries: Record<string, unknown>[]) => async () => { it.replies.spaces = { spaces: [acme, ...entries] }; await spaces.load(false); };
  const { catalogId: _, ...unsaid } = launch;
  const stopped = async () => { it.status = stoppedByYou(); await service.read(); };
  // The service says it only when it is asked.
  const answers = (status: Stage["status"]) => () => { it.status = status; };
  it.replies.start = () => { it.status = here; return {}; };
  for (const [name, listing, before, change] of [
    ["the name is a space of the other account by now", launch, undefined, lists(listed("launch", "Launch week", SELF))],
    ["the name is another space of the same account", launch, undefined, lists({ ...launch, catalogId: "catalog-second" })],
    ["the list doesn't say any more which space it is", launch, undefined, lists(unsaid)],
    ["it isn't on the list any more", launch, undefined, lists()],
    ["a space without a number of its own isn't on the list any more", unsaid, undefined, lists()],
    ["nobody can tell which account it belongs to", launch, undefined, () => it.say(working({ account: { ...ada, spaces: [connected("acme"), connected("launch", { provider: null, desired: false, observed: "local-state-error" })], accounts: [ada, there] } }))],
    ["the accounts can't be read", launch, undefined, () => it.say(working({ account: { ...ada, accounts: [ada, there], unread: "They can't be read." } }))],
    ["the service was stopped at the click, and somebody else is signed in", launch, stopped, () => it.say(other)],
    ["the person stops the service", launch, undefined, async () => { it.replies.stop = undefined; void service.stop(); await settle(); }],
    ["the service was stopped", launch, undefined, stopped],
    ["the service doesn't answer", launch, undefined, answers(silent())],
    ["the service ended by itself", launch, undefined, answers(refused("NOT_RUNNING", { detail: { installed: true } }))],
    ["the service has a problem", launch, undefined, answers(refused("DISK_FULL", { message: "no space left" }))],
    ["Cotal is being updated", launch, undefined, answers(refused("SETUP_RUNNING"))],
  ] as const) {
    if (it.state("service") === "running") { it.last("stop").answer({ state: "stopped" }); await settle(); }
    await it.say(here);
    await lists(listing)();
    await before?.();
    it.replies.setup = unanswered;
    const started = it.sent("start").length;
    void spaces.add(row(it, "launch"));
    await settle();
    await it.pass(2_000);
    const asked = it.sent("setup").length;
    assert.deepEqual([it.state("space:launch"), it.sent("setup").slice(-2)], ["running", [{ op: "setup", space: "launch", idp: CLOUD }, { op: "setup", space: "launch", idp: CLOUD }]], `${name}: asked twice before that`);
    await change();
    for (let i = 0; i < 4; i++) await it.pass(30_000);
    assert.deepEqual([it.state("space:launch"), it.sent("setup").length, it.sent("start").length - started, it.sent("install").length], ["failed", asked, before ? 1 : 0, 0], name);
    it.app.operations.dismiss("space:launch");
  }
});

test("a space isn't asked a second time where its row doesn't say whose it is, or the service went silent while it was asked", async context => {
  const it = await open(context), { spaces, operations } = it.app, { idp: _, ...unnamed } = listed("launch", "Launch week");
  for (const [name, entry, status] of [["the row names no account", unnamed, working()], ["the service went silent", listed("launch", "Launch week"), silent()]] as const) {
    await it.say(working());
    it.replies.spaces = { spaces: [listed("acme", "Acme Research"), entry] };
    await spaces.load(false);
    it.replies.setup = () => { it.status = status; return unanswered; };
    const sent = it.sent("setup").length;
    void spaces.add(row(it, "launch"));
    await settle();
    assert.deepEqual([it.state("space:launch"), it.sent("setup").length - sent], ["failed", 1], name);
    await it.pass(60_000);
    assert.equal(it.sent("setup").length - sent, 1, name);
    operations.dismiss("space:launch");
  }
});

test("a space whose account the list names only later is asked for at that account, each time", async context => {
  const it = await open(context), { spaces, service, operations } = it.app, launch = listed("launch", "Launch week", SELF), { idp: _, ...unnamed } = launch;
  const ada = account([connected("acme")], { sub: "ada" }), there = account([], { idpUrl: SELF, sub: "ada-there" }), here = working({ account: { ...ada, accounts: [ada, there] } });
  const lists = async (entry: Record<string, unknown>) => { it.replies.spaces = { spaces: [listed("acme", "Acme Research"), entry] }; await spaces.load(false); };
  for (const [name, press] of [
    ["Try again on a row from before", async () => {
      await spaces.add(row(it, "launch"));
      assert.deepEqual([it.state("space:launch"), it.last("setup").body], ["failed", { op: "setup", space: "launch", idp: CLOUD }], "nobody named another account yet");
      await lists(launch);
      operations.again("space:launch");
    }],
    ["one press while the service starts", async () => {
      it.status = stoppedByYou();
      await service.read();
      it.replies.start = undefined;
      void spaces.add(row(it, "launch"));
      await settle();
      // The service answers already, and the start itself isn't done yet.
      it.status = here;
      await service.read();
      await lists(launch);
      it.last("start").answer({});
    }],
  ] as const) {
    await it.say(here);
    await lists(unnamed);
    it.replies.setup = unanswered;
    await press();
    await settle();
    const before = it.sent("setup").length;
    for (const ms of [2_000, 5_000]) await it.pass(ms);
    assert.deepEqual([it.state("space:launch"), it.sent("setup").slice(before - 1)], ["running", Array(3).fill({ op: "setup", space: "launch", idp: SELF })], name);
    operations.end("space:launch");
    await settle();
  }
});

test("a space isn't turned on where its row means something else by the time the service is up", async context => {
  const it = await open(context), { spaces, service, operations } = it.app, launch = listed("launch", "Launch week", SELF), { idp: _, ...unnamed } = launch, { catalogId: __, ...unsaid } = launch;
  const ada = account([connected("acme")], { sub: "ada" }), there = account([], { idpUrl: SELF, sub: "ada-there" }), gone = account([], { idpUrl: SELF, mode: "signed-out", hostSupport: "unknown" });
  const here = working({ account: { ...ada, accounts: [ada, there] } }), signedOut = working({ account: { ...ada, accounts: [ada, gone] } });
  const lists = async (...entries: Record<string, unknown>[]) => { it.replies.spaces = { spaces: [listed("acme", "Acme Research"), ...entries] }; await spaces.load(false); };
  it.replies.setup = unanswered;
  // One that ended by itself is still known by what it said last, also who was signed in.
  const ended = refused("NOT_RUNNING", { detail: { installed: true } }), at = (idp: string) => [{ op: "setup", space: "launch", idp }];
  for (const [name, before, clicked, later, status, asked, again] of [
    ["the same space number at another account", stoppedByYou(), launch, [listed("launch", "Launch week")], here, [], at(CLOUD)],
    ["another space of the same account", stoppedByYou(), launch, [{ ...launch, catalogId: "catalog-another" }], here, [], at(SELF)],
    ["the list doesn't say any more which space it is", stoppedByYou(), launch, [unsaid], here, [], at(SELF)],
    ["it isn't on the list any more", stoppedByYou(), launch, [], here, [], []],
    ["nobody is signed in there any more", ended, launch, [launch], signedOut, [], at(SELF)],
    ["the same one, and its account is named only now", stoppedByYou(), unnamed, [launch], here, at(SELF), undefined],
  ] as const) {
    await it.say(here);
    await lists(clicked);
    const sent = it.sent("setup").length;
    it.status = before;
    await service.read();
    it.replies.start = undefined;
    void spaces.add(row(it, "launch"));
    await settle();
    // The service answers already, and the start itself isn't done yet.
    it.status = status;
    await service.read();
    await lists(...later);
    it.last("start").answer({});
    await settle();
    assert.deepEqual(it.sent("setup").slice(sent), asked, name);
    if (again) {
      assert.equal(it.state("space:launch"), "failed", name);
      operations.again("space:launch");
      await settle();
      assert.deepEqual(it.sent("setup").slice(sent), again, `${name}: Try again is about the row as it is now`);
    }
    operations.end("space:launch");
    await settle();
    operations.dismiss("space:launch");
  }
});

test("Try again starts nothing for a space that has left the list", async context => {
  const it = await open(context), { spaces, service, operations } = it.app, launch = listed("launch", "Launch week");
  const lists = async (...entries: Record<string, unknown>[]) => { it.replies.spaces = { spaces: [listed("acme", "Acme Research"), ...entries] }; await spaces.load(false); };
  it.replies.setup = refused("PERMISSION_DENIED");
  for (const [name, later, starts, state] of [["it is still on the list", [launch], 1, "failed"], ["it has left the list", [], 0, undefined]] as const) {
    await it.say(working());
    await lists(launch);
    await spaces.add(row(it, "launch"));
    assert.equal(it.state("space:launch"), "failed", name);
    await lists(...later);
    it.status = stoppedByYou();
    await service.read();
    it.replies.start = undefined;
    const before = { start: it.sent("start").length, setup: it.sent("setup").length };
    operations.again("space:launch");
    await settle();
    // Another space takes the short name while the service starts.
    it.status = working();
    await service.read();
    await lists({ ...launch, label: "Launch party", catalogId: "catalog-another" });
    if (it.sent("start").length > before.start) it.last("start").answer({});
    await settle();
    assert.deepEqual([it.sent("start").length - before.start, it.sent("setup").length - before.setup, it.state("space:launch")], [starts, 0, state], name);
    assert.deepEqual([row(it, "launch").label, row(it, "launch").group], ["Launch party", "other"], name);
    operations.dismiss("space:launch");
  }
});

test("a sign-in that gets no answer while a space is turned on ends it, and nothing starts another one", async context => {
  const it = await open(context);
  it.replies.setup = refused("DEPENDENCY_UNAVAILABLE", { message: "The sign-in service did not answer.", native: { code: "SIGN_IN_UNREACHABLE" } });
  await it.app.spaces.add(row(it, "launch"));
  await it.pass(60_000);
  assert.deepEqual([failure(it, "launch"), it.sent("setup").length], [["failed", "DEPENDENCY_UNAVAILABLE"], 1]);
});

test("an add that failed is said once: on the row where that has the button for it, and beside it otherwise", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  for (const [name, more, failed, says] of [
    ["the agent app connections couldn't be set up", { state: "refused", startupFailure: "connector-setup-failed" }, undefined, ["Cotal couldn't set up the connections to your agent apps.", "Set up agent apps again"]],
    ["it needs a sign-in", { state: "refused", startupFailure: "sign-in-required" }, undefined, ["Sign in again to use this space.", "Sign in"]],
    ["it stopped, and only trying again helps", { state: "stopped" }, "failed", ["Stopped. Choose Try again to connect it.", "Try again"]],
    ["the service tries again by itself", { state: "restarting", nextTryAt: new Date(NOW + 2_000).toISOString() }, undefined, ["It didn't connect.", "Try now"]],
    ["it is still starting", { state: "starting", connectors: undefined, startupPhase: { kind: "program", startedAt: new Date(NOW).toISOString() } }, undefined, ["Connecting. Getting Cotal ready for your agents. This takes longer the first time…", undefined]],
  ] as const) {
    it.status = working();
    await it.app.service.read();
    it.replies.setup = () => { it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch", { hostingIntent: true, ...more })] }); return refused("DEPENDENCY_UNAVAILABLE", { message: "The background service refused this request." }); };
    await spaces.add(row(it, "launch"));
    assert.deepEqual([it.state("space:launch"), row(it, "launch").group, row(it, "launch").text, row(it, "launch").fix?.label], [failed, "using", ...says], name);
    operations.dismiss("space:launch");
  }
});

test("why an agent host didn't start is said in its own words, without those of the setup that waited for it", async context => {
  const it = await open(context);
  const waited = refused("LIFECYCLE_BLOCKED", { message: "The agent host needs a newer version of Cotal. The background service cotal-daemon-1 answered. Setup could not confirm an answering Manager for launch on this computer.", native: { code: "REFUSED" } });
  it.replies.setup = () => { it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch", { hostingIntent: true, state: "refused", reason: "The agent host needs a newer version of Cotal." })] }); return waited; };
  await it.app.spaces.add(row(it, "launch"));
  const said = () => [it.state("space:launch"), (it.app.operations.of("space:launch")?.error as Error | undefined)?.message];
  assert.deepEqual(said(), ["failed", "The agent host needs a newer version of Cotal."]);
  it.replies.setup = refused("DEPENDENCY_UNAVAILABLE", { message: "The space gave an answer that Cotal can't use.", native: { code: "REFUSED" } });
  await it.app.spaces.add(row(it, "launch"));
  assert.deepEqual(said(), ["failed", "The space gave an answer that Cotal can't use."], "the space refused before any start, so the agent host's reason is from before");
});

test("a space that was connecting when the service was stopped says so in plain words, and nothing once it connects again", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  const waited = refused("LIFECYCLE_BLOCKED", { message: "The hosted Manager is not answering yet. The background service cotal-daemon-1 answered. Setup could not confirm an answering Manager for launch on this computer.", native: { code: "STOPPED" } });
  const stands = (more: Record<string, unknown>) => working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch", { hostingIntent: true, ...more })] });
  const said = () => [it.state("space:launch"), operations.of("space:launch")?.failure, (operations.of("space:launch")?.error as Error | undefined)?.message];
  for (const [status, phase, text] of [[stoppedByYou(), "stopped", "The background service was stopped before it could connect."], [silent(), "silent", "Cotal couldn't confirm that it connected."],
    [stands({ state: "stopped" }), "ready", "Cotal couldn't confirm that it connected."]] as const) {
    it.status = working();
    await it.app.service.read();
    it.replies.setup = () => { it.status = status; return waited; };
    await spaces.add(row(it, "launch"));
    assert.deepEqual([it.app.service.get().phase, ...said()], [phase, "failed", "Launch week didn't connect", text]);
    await it.say(stands({ state: "stopped" }));
    assert.equal(it.state("space:launch"), "failed", "nothing connects it now");
    await it.say(stands({ state: "starting", connectors: undefined, startupPhase: { kind: "program", startedAt: new Date(NOW).toISOString() } }));
    assert.deepEqual([it.state("space:launch"), row(it, "launch").text], [undefined, "Connecting. Getting Cotal ready for your agents. This takes longer the first time…"]);
  }
});

test("an answer that is lost or a refusal is no failure where the service says that the space is connected or goes on", async context => {
  const it = await open(context), { spaces } = it.app;
  const stands = (more: Record<string, unknown>) => working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch", { hostingIntent: true, ...more })] });
  it.replies.setup = () => { it.status = stands({}); return refused("OPERATION_UNKNOWN", { message: "No answer." }); };
  await spaces.add(row(it, "launch"));
  assert.deepEqual([it.state("space:launch"), row(it, "launch").word, spaces.get().attempts, spaces.added], [undefined, "Working", {}, "launch"]);
  for (const [word, more] of [["Working", {}], ["Reconnecting", { state: "restarting", nextTryAt: new Date(NOW + 2_000).toISOString() }]] as const) {
    await it.say(stands({ state: "stopped" }));
    it.replies["manager-start"] = () => { it.status = stands(more); return { space: "launch", state: "refused", reason: "The agent host needs a newer version of Cotal." }; };
    await spaces.start(row(it, "launch"));
    assert.deepEqual([it.state("space:launch"), row(it, "launch").word], [undefined, word]);
  }
});

test("that a space didn't connect is not said any more once it has, and that it wasn't turned off is", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  const stands = (more: Record<string, unknown>) => working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch", { hostingIntent: true, ...more })] });
  it.replies.setup = () => { it.status = stands({ state: "stopped" }); return refused("DEPENDENCY_UNAVAILABLE", { message: "The background service refused this request." }); };
  it.replies["manager-start"] = { space: "launch", state: "refused", reason: "The agent host needs a newer version of Cotal." };
  for (const [name, act] of [["the switch", () => spaces.add(row(it, "launch"))], ["Try again", () => spaces.start(row(it, "launch"))]] as const) {
    await act();
    assert.equal(it.state("space:launch"), "failed", name);
    await it.say(stands({ state: "stopped" }));
    assert.equal(it.state("space:launch"), "failed", `${name}: it still isn't connected`);
    await it.say(stands({}));
    assert.deepEqual([it.state("space:launch"), row(it, "launch").word], [undefined, "Working"], name);
    await it.say(stands({ state: "stopped" }));
  }
  await it.say(stands({}));
  it.replies["service-disconnect-review"] = refused("DEPENDENCY_UNAVAILABLE", { message: "The background service refused this request." });
  await spaces.askRemove(row(it, "launch"));
  await it.say(stands({}));
  assert.deepEqual([it.state("space:launch"), operations.of("space:launch")?.failure], ["failed", "Launch week wasn't turned off"]);
});

test("an add that failed says so where nobody can say how the space stands now", async context => {
  const it = await open(context);
  it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch", { hostingIntent: true, state: "refused", startupFailure: "connector-setup-failed" })] });
  await it.app.service.read();
  assert.equal(row(it, "launch").fix?.label, "Set up agent apps again");
  it.replies.setup = () => { it.status = silent(); return refused("DEPENDENCY_UNAVAILABLE", { message: "The background service refused this request." }); };
  await it.app.spaces.add(row(it, "launch"));
  assert.deepEqual([it.app.service.get().phase, it.state("space:launch")], ["silent", "failed"], "what the row said before proves nothing");
});

test("a row's button that comes while the service puts it right by itself is no failure", async context => {
  const stands = (more: Record<string, unknown>) => working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch", { hostingIntent: true, ...more })] });
  const it = await open(context, stands({ state: "refused", startupFailure: "connector-setup-failed" })), { spaces, operations } = it.app, nothing = it.replies["repair-plan"] as Record<string, unknown>;
  assert.equal(row(it, "launch").fix?.label, "Set up agent apps again");
  await spaces.fix(row(it, "launch"));
  assert.match((operations.of("fix")?.error as Error).message, /found nothing it can change here/, "it is still wrong");
  it.replies["repair-plan"] = () => { it.status = stands({ state: "starting", connectors: undefined }); return nothing; };
  await spaces.fix(row(it, "launch"));
  assert.deepEqual([operations.of("fix"), row(it, "launch").word, row(it, "launch").fix, it.sent("repair-apply")], [undefined, "Reconnecting", undefined, []]);
  // The same button stands on Home and in Settings after an update.
  await it.say(stands({ state: "refused", startupFailure: "connector-generation-mismatch" }));
  assert.equal(it.app.update().progress?.action?.step, "connectors");
  it.app.updateStep("connectors");
  await settle();
  assert.deepEqual([operations.of("fix"), row(it, "launch").word], [undefined, "Reconnecting"]);
  // Another problem since then has a button with the same words.
  const other = (more: Record<string, unknown>, state: string) => working({ account: account([connected("acme"), connected("launch", more)]), managers: [host("acme"), host("launch", { hostingIntent: true, state })] });
  it.replies["repair-plan"] = nothing;
  await it.say(other({ observed: "reconnect-not-saved" }, "answering"));
  const { fix } = row(it, "launch");
  it.replies["repair-plan"] = () => { it.status = other({}, "stopped"); return nothing; };
  await spaces.fix(row(it, "launch"));
  assert.deepEqual([[fix?.action, fix?.label], [row(it, "launch").fix?.action, row(it, "launch").fix?.label], operations.of("space:launch")], [["fix", "Try again"], ["start", "Try again"], undefined]);
  // Cancel also ends the last look at how things stand.
  it.replies["repair-plan"] = nothing;
  await it.say(stands({ state: "refused", startupFailure: "connector-setup-failed" }));
  it.replies["repair-plan"] = () => { it.replies.status = () => undefined; return nothing; };
  void spaces.fix(row(it, "launch"));
  await settle();
  assert.equal(it.state("fix"), "running");
  operations.end("fix");
  await settle();
  assert.equal(operations.of("fix"), undefined);
  delete it.replies.status;
});

test("a row says what its start waits for before the agent host itself runs", async context => {
  const it = await open(context);
  for (const [kind, text] of [["connectors", "Connecting. Setting up your agent apps…"], ["program", "Connecting. Getting Cotal ready for your agents. This takes longer the first time…"]] as const) {
    it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch", { state: "starting", connectors: undefined, startupPhase: { kind, startedAt: new Date(NOW).toISOString() } })] });
    await it.app.service.read();
    assert.deepEqual([row(it, "launch").word, row(it, "launch").text], ["Reconnecting", text], kind);
  }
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

test("turning a space off says which agents stop, and sends the list that was shown", async context => {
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

test("a space where no agent runs is turned off without a question, and an agent that started by then brings the question", async context => {
  const it = await open(context), { spaces } = it.app;
  it.replies["service-disconnect-review"] = review();
  it.replies["service-disconnect"] = refused("REVIEW_REQUIRED", { review: review("writer") });
  await spaces.askRemove(row(it, "acme"));
  assert.deepEqual(it.sent("service-disconnect"), [{ op: "service-disconnect", space: "acme", reviewed: { agents: [] } }], "sent for no agents, so it stops none");
  assert.deepEqual([spaces.get().questions.acme?.lead, spaces.get().questions.acme?.text], ["The running agents changed. Check the list again.", "This stops 1 running agent: writer (Claude Code)."]);
  assert.equal(it.state("space:acme"), undefined, "a question is not a failure");
  spaces.keep("acme");
  await spaces.remove(row(it, "acme"));
  assert.equal(it.sent("service-disconnect").length, 1, "nothing is turned off without a question that was answered");
  it.replies["service-disconnect"] = () => { it.status = working({ account: account([connected("acme", OFF)]), managers: [] }); return { state: "disconnected" }; };
  await spaces.askRemove(row(it, "acme"));
  assert.deepEqual([it.sent("service-disconnect").length, spaces.get().questions, it.state("space:acme"), row(it, "acme").group, row(it, "acme").text], [2, {}, undefined, "other", "Off. No agent can run here."]);
});

for (const [way, ...agents] of [["Cancel"], ["the switch"], ["Cancel", "writer"]] as const) test(`a space stays on when the person takes it back while Cotal checks for ${agents.length} running agents, also when the answer is there already: ${way}`, async context => {
  const it = await open(context), { spaces, operations } = it.app;
  spaces.turn(row(it, "acme"), false);
  await settle();
  // The answer has arrived, and the window hasn't come to it yet.
  it.last("service-disconnect-review").answer(review(...agents));
  if (way === "Cancel") operations.end("space:acme"); else spaces.turn(row(it, "acme"), true);
  await settle();
  assert.deepEqual([it.sent("service-disconnect-review").length, it.sent("service-disconnect"), spaces.get().questions, it.state("space:acme"), row(it, "acme").word], [1, [], {}, undefined, "Working"]);
});

test("where the look for running agents failed, Try again goes on to turn the space off", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies["service-disconnect-review"] = refused("UNREACHABLE");
  await spaces.askRemove(row(it, "acme"));
  assert.deepEqual([it.state("space:acme"), it.sent("service-disconnect")], ["failed", []]);
  it.replies["service-disconnect-review"] = review();
  it.replies["service-disconnect"] = () => { it.status = working({ account: account([connected("acme", OFF)]), managers: [] }); return { state: "disconnected" }; };
  operations.again("space:acme");
  await settle();
  assert.deepEqual([it.sent("service-disconnect").length, it.state("space:acme"), row(it, "acme").group], [1, undefined, "other"]);
});

test("where nobody can say which agents run, the person is asked", async context => {
  const it = await open(context), { spaces } = it.app;
  it.replies["service-disconnect-review"] = { ...review(), agents: null };
  await spaces.askRemove(row(it, "acme"));
  assert.deepEqual([spaces.get().questions.acme?.text, it.sent("service-disconnect")], ["Cotal couldn't check which agents are running. Any that are running from this space stop.", []]);
});

test("the switch takes back what it started, and ends a start that goes on by itself", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = undefined;
  spaces.turn(row(it, "launch"), true);
  await settle();
  assert.deepEqual([operations.of("space:launch")?.turns, it.sent("setup").length], ["on", 1]);
  spaces.turn(row(it, "launch"), false);
  await settle();
  assert.deepEqual([it.last("setup").stopped, it.state("space:launch"), it.sent("service-disconnect-review")], [true, undefined, []], "it wasn't here yet, so there is nothing to turn off");
  it.replies["service-disconnect-review"] = undefined;
  spaces.turn(row(it, "acme"), false);
  await settle();
  assert.equal(operations.of("space:acme")?.turns, "off");
  spaces.turn(row(it, "acme"), true);
  await settle();
  assert.deepEqual([it.state("space:acme"), it.sent("setup").length, row(it, "acme").word], [undefined, 1, "Working"], "nothing was turned off, so nothing is turned on");
  await it.say(working({ account: account([connected("acme", { observed: "not-requested" })]), managers: [host("acme", { state: "refused", hostingIntent: true })] }));
  it.replies["manager-start"] = undefined;
  void spaces.fix(row(it, "acme"));
  await settle();
  assert.deepEqual([operations.of("space:acme")?.turns, operations.of("space:acme")?.way], ["on", "leave"]);
  it.replies["service-disconnect-review"] = review("writer");
  spaces.turn(row(it, "acme"), false);
  await settle();
  assert.deepEqual([spaces.get().questions.acme?.kind, it.state("space:acme"), it.last("manager-start").answered], ["remove", undefined, false]);
});

for (const state of ["unavailable", "refused", "local-state-error", "removed"]) test(`a removal that could not be confirmed is never shown as done: ${state}`, async context => {
  const it = await open(context);
  it.replies["service-disconnect-review"] = review();
  it.replies["service-disconnect"] = { state };
  await it.app.spaces.askRemove(row(it, "acme"));
  assert.equal(it.state("space:acme"), "failed");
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

test("after a removal nobody saw the end of, the switch asks as well, also when its message was closed and no agent runs", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies["service-disconnect-review"] = review();
  it.replies["service-disconnect"] = { state: "unavailable" };
  spaces.turn(row(it, "acme"), false);
  await settle();
  assert.deepEqual([it.sent("service-disconnect").length, failure(it, "acme")], [1, ["failed", "OPERATION_UNKNOWN"]]);
  operations.dismiss("space:acme");
  spaces.turn(row(it, "acme"), false);
  await settle();
  assert.deepEqual([it.sent("service-disconnect").length, spaces.get().questions.acme?.kind], [1, "remove"], "it asks before it is sent once more");
  await spaces.remove(row(it, "acme"));
  assert.equal(it.sent("service-disconnect").length, 2);
});

/** A space that no list has. Only its agent host shows that it is here. */
const unlisted = (more?: Record<string, unknown>) => working({ managers: [host("acme"), ...(more ? [host("mine", more)] : [])] });
for (const [name, space, before, after, text] of [
  ["its account says that it is off", "acme", working(), working({ account: account([connected("acme", OFF)]), managers: [] }), "Off. No agent can run here."],
  ["its account is taking it off", "acme", working(), working({ account: account([connected("acme", { desired: false, removal: { state: "running" } })]) }), "Turning this space off…"],
  ["it is in no list, and nothing is left of it", "mine", unlisted({ state: "refused", hostingIntent: true }), unlisted(), undefined],
  ["it is in no list, and its agent host is on its way out", "mine", unlisted({ state: "refused", hostingIntent: true }), unlisted({ hostingIntent: false }), "Cotal is turning this space off."],
] as const) test(`a space that was turned off while Try now was on its way is not a failure: ${name}`, async context => {
  const it = await open(context, before);
  it.replies["manager-start"] = () => { it.status = after; return { space, state: "stopped", restarts: 0 }; };
  await it.app.spaces.start(row(it, space));
  assert.deepEqual([it.sent("manager-start").length, it.state(`space:${space}`), it.app.home.get().rows.find(item => item.space === space)?.text], [1, undefined, text]);
});

test("a start in a space that is another one now ends in Turn off, and not in a failure", async context => {
  const ended = { state: "refused", hostingIntent: true }, it = await open(context, working({ managers: [host("acme", ended)] }));
  it.replies["manager-start"] = () => {
    it.status = working({ account: account([connected("acme", { observed: "refused", lastRefusal: "account-mismatch" })]), managers: [host("acme", ended)] });
    return { space: "acme", ...ended, reason: "This space isn't the one that this computer knew before." };
  };
  await it.app.spaces.start(row(it, "acme"));
  assert.deepEqual([it.sent("manager-start").length, it.state("space:acme"), row(it, "acme").fix?.label], [1, undefined, "Turn off"]);
});

test("a start that was refused keeps its reason when the service doesn't answer afterwards", async context => {
  const waits = unlisted({ state: "refused", hostingIntent: true });
  for (const [name, space, before, last, then] of [
    ["it was stopped", "acme", working(), working(), stoppedByYou()],
    ["it is silent, and last said that its account takes the space off", "acme", working(), working({ account: account([connected("acme", { desired: false, removal: { state: "running" } })]) }), silent()],
    ["it is silent, and last named nothing of a space in no list", "mine", waits, unlisted(), silent()],
    ["it is silent, and last said that the agent host is on its way out", "mine", waits, unlisted({ hostingIntent: false }), silent()],
  ] as const) await context.test(name, async each => {
    const it = await open(each, before), done = it.app.spaces.start(row(it, space));
    await settle();
    await it.say(last);
    it.status = then;
    it.last("manager-start").answer({ space, state: "refused", reason: "The agent host needs a newer version of Cotal." });
    await done;
    const { state, error } = it.app.operations.of(`space:${space}`) ?? {};
    assert.deepEqual([state, (error as Error | undefined)?.message], ["failed", "The agent host needs a newer version of Cotal."]);
  });
});

test("a removal that wasn't confirmed stays in review until the service shows that nothing is left", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies["service-disconnect-review"] = review();
  it.replies["service-disconnect"] = { state: "local-state-error" };
  await spaces.askRemove(row(it, "acme"));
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
    assert.deepEqual([row(it, "lab").text, spaces.of(SELF).map(item => item.space)], ["Cotal is turning this space off.", ["lab"]], state);
    spaces.set({ questions: {} });
    await spaces.fix(row(it, "lab"));
    assert.deepEqual([spaces.get().questions.lab?.kind, it.state("space:lab"), it.sent("service-disconnect").length], ["remove", undefined, 1], "the button only looks, and asks");
  }
  it.replies["service-disconnect"] = { state: "disconnected" };
  await spaces.remove(row(it, "lab"));
  assert.deepEqual([it.sent("service-disconnect").length, spaces.get().attempts, spaces.get().questions], [2, {}, {}], "the yes sends it again");
});

test("a look that was cancelled asks nothing, also when its answer is there already", async context => {
  const it = await started(context, perSpace(host("lab")), given => { given.replies.spaces = { spaces: [listed("acme"), listed("lab", "The lab", SELF)] }; }), { spaces, operations } = it.app;
  it.replies["service-disconnect-review"] = { ...review("writer"), space: "lab" };
  it.replies["service-disconnect"] = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await spaces.askRemove(row(it, "lab"));
  await spaces.remove(row(it, "lab"));
  await it.say(perSpace(host("lab", { state: "stopping", hostingIntent: false })));
  it.replies["service-disconnect-review"] = undefined;
  void spaces.fix(row(it, "lab"));
  await settle();
  it.last("service-disconnect-review").answer({ ...review("writer"), space: "lab" });
  operations.end("space:lab");
  await settle();
  assert.deepEqual([spaces.get().questions, it.state("space:lab"), it.sent("service-disconnect").length], [{}, undefined, 1]);
  it.replies["service-disconnect-review"] = { ...review("writer"), space: "lab" };
  await spaces.fix(row(it, "lab"));
  assert.equal(spaces.get().questions.lab?.kind, "remove", "without Cancel the same look asks");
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

test("a look at who holds a space that was cancelled asks nothing, also when its answer is there already", async context => {
  const it = await open(context, held()), { spaces, operations } = it.app;
  it.replies["space-recover"] = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await spaces.fix(row(it, "acme"));
  await spaces.move(row(it, "acme"));
  it.replies.status = undefined;
  operations.again("space:acme");
  await settle();
  it.last("status").answer(held());
  operations.end("space:acme");
  await settle();
  assert.deepEqual([spaces.get().questions, it.state("space:acme"), it.sent("space-recover").length], [{}, undefined, 1]);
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

test("a list that can't be read or has gaps takes no space away, and is never called empty", async context => {
  const it = await open(context), { spaces } = it.app, names = () => it.app.home.get().rows.map(item => item.label);
  it.replies.spaces = {};
  await spaces.refresh();
  assert.deepEqual([names().length, spaces.get().notice], [3, "Your spaces couldn't be refreshed. The list may be out of date."], "an answer without a list is none");
  it.replies.spaces = { spaces: [listed("acme", "Acme Research"), null, { space: 3 }], unreadable: 1 };
  await spaces.load(false);
  assert.deepEqual([names(), spaces.get().partial], [["Acme Research", "Launch week", "The lab"], true]);
  assert.equal(spaces.get().notice, `${NOT_REFRESHED} Some of your spaces couldn't be read on this computer, so there may be more than these.`, "a plain read doesn't take back that the refresh failed");
  await spaces.refresh();
  assert.match(spaces.get().notice, /^Some of your spaces couldn't be read/, "a refresh of such a list says so");
  it.replies.spaces = { spaces: [listed("acme", "Acme Research")] };
  await spaces.load(false);
  assert.deepEqual([names(), spaces.get().partial, spaces.get().notice], [["Acme Research"], false, ""], "a whole list replaces what was there");
  context.mock.timers.reset();
  const bare = await started(context, working({ account: account([]), managers: [] }), given => { given.replies.spaces = { spaces: [], unreadable: 2 }; });
  assert.deepEqual([bare.app.spaces.get().loaded, bare.app.spaces.get().partial, bare.app.home.get().rows], [true, true, []], "the page can say that there may be some");
});

test("a list that no account was asked for, or that one of them didn't give, says nothing about having none", async context => {
  const without = working({ account: account([]), managers: [] }), it = await started(context, without, given => { given.replies.spaces = request => request.refresh ? undefined : { spaces: [] }; }), { spaces } = it.app;
  assert.deepEqual([spaces.get().loaded, spaces.empty()], [true, "reading"], "the accounts are still being asked");
  it.last("spaces").answer({ spaces: [], refresh: "failed", failedProviders: [CLOUD], unreadable: 0 });
  await settle();
  assert.deepEqual([spaces.get().partial, spaces.empty(), spaces.get().notice], [false, "unread", NOT_READ]);
  it.replies.spaces = refused("UNREACHABLE");
  await spaces.refresh();
  assert.equal(spaces.empty(), "unread");
  /** Every account gives its whole list, which is empty. What comes after it has to take that back. */
  const none = async () => {
    it.replies.spaces = { spaces: [], refresh: "complete", failedProviders: [], unreadable: 0 };
    await spaces.refresh();
    assert.deepEqual([spaces.empty(), spaces.get().notice], ["none", ""]);
  };
  await none();
  it.replies.spaces = { spaces: [], refresh: "partial", collisions: 1, collisionSpaces: ["acme"], failedProviders: [] };
  await spaces.refresh();
  assert.deepEqual([spaces.empty(), spaces.get().notice], ["unread", "acme uses a name that another space on this computer already has, so it was not added. Your other spaces are up to date."],
    "every account answered, and a space whose name is taken here isn't listed");
  for (const [refresh, failedProviders] of [["not-signed-in", []], ["not-requested", []], ["failed", []], ["partial", []], ["partial", undefined], ["partial", [3]], ["partial", [SELF]], ["partial", [""]], ["complete", [3]], ["complete", [CLOUD]]] as const) {
    await none();
    it.replies.spaces = { spaces: [], refresh, failedProviders, unreadable: 0 };
    await spaces.refresh();
    assert.equal(spaces.empty(), "unread", `${refresh}, ${JSON.stringify(failedProviders)}: not every account gave its list`);
  }
  await none();
  it.replies.spaces = refused("UNREACHABLE");
  await spaces.refresh();
  assert.equal(spaces.empty(), "unread", "a refresh that failed takes it back too");
});

// A name that is taken --------------------------------------------------------------------------------------------------------------
const PERMIT = { owner: "a".repeat(64), id: "catalog-team", entry: "b".repeat(64) }, TEAM = { space: "team", label: "Team", provider: CLOUD, held: "by-hand", server: "nats://192.0.2.4:4222", permit: PERMIT } as const;
const without = (taken: readonly Record<string, unknown>[], more: Record<string, unknown> = {}) => ({ ...catalog, refresh: "partial", collisions: taken.length, collisionSpaces: taken.map(({ space }) => space), failedProviders: [], taken, ...more });

test("a name that is taken has its own row, and the account's space gets it only for what that row said", async context => {
  const it = await open(context), { spaces, operations } = it.app, key = `taken:team ${CLOUD}`, state = () => { const { state, error } = operations.of(key) ?? {}; return [state, (error as { code?: string } | undefined)?.code]; };
  it.replies.spaces = without([TEAM]);
  await spaces.refresh();
  assert.deepEqual([spaces.get().taken, spaces.get().notice], [[TEAM], ""]);
  it.replies["space-replace"] = refused("LIFECYCLE_BLOCKED", { message: 'This computer still keeps agents of the other "team": writer.' });
  await spaces.take(spaces.get().taken[0]!);
  assert.deepEqual([it.sent("space-replace"), state(), spaces.get().taken], [[{ op: "space-replace", space: "team", ...PERMIT }], ["failed", "LIFECYCLE_BLOCKED"], [TEAM]]);
  // The agents are stopped by now, and the entry is another one.
  it.replies["space-replace"] = refused("CONFLICT", { message: 'The other "team" on this computer changed in the meantime.' });
  operations.again(key);
  await settle();
  assert.deepEqual([it.sent("space-replace").length, state()], [2, ["failed", "CONFLICT"]]);
  const now = { ...TEAM, server: "nats://192.0.2.9:4222", permit: { ...PERMIT, entry: "c".repeat(64) } };
  it.replies.spaces = without([now]);
  operations.again(key);
  await settle();
  assert.deepEqual([it.sent("space-replace").length, spaces.get().taken, state()], [2, [now], [undefined, undefined]], "it only looks, and the row says what is true now");
  it.replies["space-replace"] = () => { it.replies.spaces = { spaces: [...catalog.spaces, listed("team", "Team")] }; return { space: "team", kept: "/home/ada/.cotal/meshes/space.7465616d.json.aside.1" }; };
  await spaces.take(spaces.get().taken[0]!);
  assert.deepEqual([it.sent("space-replace").at(-1), spaces.get().taken, state()], [{ op: "space-replace", space: "team", ...now.permit }, [], [undefined, undefined]]);
  assert.equal(row(it, "team").label, "Team");
  assert.deepEqual(it.app.window.get().notices.map(({ text, problem }) => [text, problem]), [['"team" now means your account\'s space on this computer. Cotal kept the entry that was added by hand in this file:\n/home/ada/.cotal/meshes/space.7465616d.json.aside.1', false]]);
});

test("a list that lost the account's space while its name was being taken is read again", async context => {
  const it = await open(context), { spaces, operations } = it.app, key = `taken:team ${CLOUD}`;
  it.replies.spaces = without([TEAM]);
  await spaces.refresh();
  it.replies["space-replace"] = refused("OPERATION_PARTIAL", { message: "Your account doesn't have this space any more. The entry that was added by hand is off the list now, and a copy of it is kept." });
  await spaces.take(TEAM);
  assert.deepEqual([it.state(key), (operations.of(key)?.error as { code?: string }).code], ["failed", "OPERATION_PARTIAL"]);
  it.replies.spaces = { spaces: catalog.spaces, refresh: "complete", failedProviders: [] };
  operations.again(key);
  await settle();
  assert.deepEqual([it.sent("space-replace").length, spaces.get().taken, it.state(key)], [1, [], undefined]);
});

test("Cancel on a name that is being taken over doesn't say that nothing happened", async context => {
  const it = await open(context), { spaces, operations } = it.app, key = `taken:team ${CLOUD}`;
  it.replies.spaces = without([TEAM]);
  await spaces.refresh();
  it.replies["space-replace"] = undefined;
  const taking = spaces.take(TEAM);
  await settle();
  operations.end(key);
  await taking;
  assert.deepEqual([it.state(key), (operations.of(key)?.error as { code?: string }).code], ["failed", "OPERATION_UNKNOWN"]);
  it.replies.spaces = { spaces: [...catalog.spaces, listed("team", "Team")], refresh: "complete", failedProviders: [] };
  operations.again(key);
  await settle();
  assert.deepEqual([it.sent("space-replace").length, spaces.get().taken, it.state(key), row(it, "team").label], [1, [], undefined, "Team"]);
});

test("a name stays taken while its account's list can't be read, and is over once that account signs out", async context => {
  const both = () => working({ account: { ...account([connected("acme")]), accounts: [account([connected("acme")]), account([], { idpUrl: SELF })] }, managers: [host("acme")] });
  const it = await open(context, both()), { spaces, service } = it.app, other = { ...TEAM, provider: SELF, held: "here", permit: undefined };
  const { permit: _, ...here } = other;
  it.replies.spaces = without([TEAM, here]);
  await spaces.refresh();
  assert.deepEqual(spaces.get().taken, [TEAM, here]);
  await spaces.take(spaces.get().taken[1]!);
  assert.deepEqual(it.sent("space-replace"), [], "a space this computer runs keeps its name");
  it.replies.spaces = without([TEAM], { failedProviders: [SELF] });
  await spaces.refresh();
  assert.deepEqual(spaces.get().taken, [TEAM, here], "nobody said that it is free");
  it.replies.spaces = refused("UNREACHABLE");
  await spaces.refresh();
  assert.deepEqual(spaces.get().taken, [TEAM, here]);
  it.status = working({ account: account([connected("acme")]), managers: [host("acme")] });
  await service.read();
  assert.deepEqual(spaces.get().taken, [TEAM]);
});

test("a refresh that one account didn't answer still counts for what the others said", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await spaces.add(row(it, "launch"));
  operations.dismiss("space:launch");
  await spaces.fix(row(it, "launch"));
  assert.equal(spaces.get().questions.launch?.kind, "add");
  it.replies.spaces = { spaces: [listed("acme", "Acme Research"), { ...listed("launch", "Launch week"), catalogId: "catalog-another" }], refresh: "partial", failedProviders: [CLOUD] };
  await spaces.refresh();
  assert.equal(spaces.get().notice, NOT_READ);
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

test("the button of a space that answers as another one than before turns it off and starts nothing", async context => {
  const it = await open(context), { spaces } = it.app;
  it.replies["service-disconnect-review"] = review("writer");
  const stands = [{ state: "stopped" }, { state: "stopped", hostingIntent: true }, { state: "refused", hostingIntent: true }, { state: "restarting", hostingIntent: true, nextTryAt: new Date(NOW + 20_000).toISOString() }];
  for (const [index, more] of stands.entries()) {
    await it.say(working({ account: account([connected("acme", { observed: "unavailable", lastRefusal: "account-mismatch" })]), managers: [host("acme", more)] }));
    const { word, fix } = row(it, "acme");
    assert.deepEqual([word, fix?.label], ["Needs you", "Turn off"], JSON.stringify(more));
    await spaces.fix(row(it, "acme"));
    assert.deepEqual([spaces.get().questions.acme?.kind, it.sent("service-disconnect-review").length], ["remove", index + 1], JSON.stringify(more));
    spaces.keep("acme");
  }
  assert.deepEqual([it.sent("manager-start"), it.sent("setup"), it.sent("service-disconnect")], [[], [], []]);
});

test("where no account lists such a space on this computer, its agent host says it, and the button does the same", async context => {
  const it = await open(context), { spaces } = it.app;
  it.replies["service-disconnect-review"] = { ...review("writer"), space: "mine" };
  for (const [index, code] of (["account-mismatch", "unsupported-by-space"] as const).entries()) {
    await it.say(unlisted({ state: "refused", hostingIntent: true, startupFailure: "space-unavailable", lastRefusal: otherSpaceMessage(code) }));
    assert.deepEqual([row(it, "mine").word, row(it, "mine").fix?.label], ["Needs you", "Turn off"], code);
    await spaces.fix(row(it, "mine"));
    assert.deepEqual([spaces.get().questions.mine?.kind, it.sent("service-disconnect-review").length], ["remove", index + 1], code);
    spaces.keep("mine");
  }
  assert.deepEqual([it.sent("manager-start"), it.sent("setup"), it.sent("service-disconnect")], [[], [], []]);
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
  it.replies["space-recover"] = {};
  it.replies["service-disconnect-review"] = review("writer");
  assert.deepEqual(await press("recover", { custody: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }), [], "it asks first");
  assert.deepEqual(await press("check"), []);
  assert.deepEqual(await press("remove"), ["service-disconnect-review"]);
  assert.deepEqual(await press("restart-service"), ["service", "update-policy", "full-access", "repair-plan"], "Settings opens and only reads");
  assert.deepEqual([it.sent("update-policy").at(-1), it.sent("full-access").at(-1)], [{ op: "update-policy" }, { op: "full-access" }], "these two could also change something");
  assert.equal(it.app.window.get().ask, "restart");
  assert.deepEqual(await press("fix"), ["repair-plan"]);
  assert.deepEqual(it.sent("repair-plan").at(-1)?.space, "acme");
  assert.deepEqual(await press("connectors"), ["repair-plan"]);
  assert.equal(it.sent("repair-plan").at(-1)?.space, undefined, "the connections belong to the whole computer, and the plan for one space leaves them out");
});

test("a space that connects says how far it is and since when, and one that waits says when it goes on", async context => {
  const at = (ms: number) => new Date(NOW + ms).toISOString(), one = (more: Record<string, unknown>) => working({ account: account([connected("acme", { observed: "starting" })]), managers: [host("acme", { state: "starting", hostingIntent: true, ...more })] });
  const it = await open(context, one({ startup: { progress: 3, elapsedSeconds: 20, startedAt: at(-20_000), step: "clearing", done: 15_434, total: 25_303 } })), { spaces } = it.app;
  const seen = () => { const { word, text, since, retryAt, fix } = row(it, "acme"); return [word, text, since === undefined ? undefined : since - NOW, retryAt === undefined ? undefined : retryAt - NOW, fix?.label]; };
  assert.deepEqual(seen(), ["Reconnecting", "Connecting. Tidying up after last time (60%)…", -20_000, undefined, undefined]);
  await it.say(one({ state: "restarting", exitsInARow: 1, nextTryAt: at(30_000) }));
  assert.deepEqual(seen(), ["Reconnecting", "It didn't connect.", undefined, 30_000, "Try now"]);
  it.replies["manager-start"] = () => { it.status = one({ exitsInARow: 1, startup: { progress: 1, elapsedSeconds: 0, startedAt: at(500), step: "asking" } }); return { space: "acme", state: "starting" }; };
  await spaces.fix(row(it, "acme"));
  assert.deepEqual([it.sent("manager-start"), it.state("space:acme")], [[{ op: "manager-start", space: "acme" }], undefined]);
  assert.deepEqual(seen(), ["Reconnecting", "Trying again. Asking the space to let this computer in…", 500, undefined, undefined]);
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
  assert.deepEqual([it.app.home.get().rows.length, spaces.get().asking, spaces.empty()], [4, 0, "unread"]);
  it.replies.spaces = { spaces: catalog.spaces, refresh: "partial", failedProviders: [CLOUD] };
  await spaces.refresh();
  assert.equal(spaces.get().notice, NOT_READ);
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

/** An account that lists nothing yet, on a computer where nothing runs. */
const holding = (...accounts: ReturnType<typeof account>[]) => working({ account: { ...accounts[0], ...(accounts.length > 1 ? { accounts } : {}) }, managers: [], agents: [] });
const nobody = () => holding({ mode: "signed-out", hostSupport: "unknown", spaces: [] });
/** The service tries to reach the account's host again. */
const AWAY = { cloud: { state: "retrying" } };
const away = () => working({ account: account([connected("acme")], AWAY) });
const unheard = { spaces: [], refresh: "failed", failedProviders: [CLOUD] };
const refreshes = (it: Stage) => it.sent("spaces").filter(({ refresh }) => refresh).length;

test("an account that somebody signed in to in a terminal is asked for its spaces", async context => {
  const it = await started(context, nobody()), { spaces, home } = it.app;
  assert.equal(refreshes(it), 1);
  it.replies.spaces = catalog;
  // The service names it before its host has answered.
  await it.say(holding(account([], { hostSupport: "unknown" })));
  assert.deepEqual([refreshes(it), home.get().rows.map(({ label }) => label), spaces.get().notice], [2, ["Acme Research", "Launch week", "The lab"], ""]);
  await it.say(holding(account()));
  assert.equal(refreshes(it), 2);
  await it.say(holding(account([], { sub: "somebody-else" })));
  assert.equal(refreshes(it), 3, "another account of the same host has its own spaces");
});

test("the accounts are asked again each time a host is back, and never while it is away", async context => {
  // The host goes away while it is being asked, right after the window opened.
  const it = await started(context, working(), given => { given.replies.spaces = ({ refresh }) => refresh ? undefined : { spaces: [] }; }), { spaces, home } = it.app;
  assert.deepEqual([refreshes(it), spaces.empty()], [1, "reading"]);
  await it.say(away());
  it.last("spaces").answer(unheard);
  await settle();
  await it.say(away());
  assert.deepEqual([refreshes(it), spaces.empty(), spaces.get().notice], [1, "unread", NOT_READ]);
  it.replies.spaces = catalog;
  await it.say(working());
  await it.say(working());
  assert.deepEqual([refreshes(it), home.get().rows.length, spaces.get().notice], [2, 3, ""]);
  // The person asks before the service has noticed that it is away.
  it.replies.spaces = unheard;
  await spaces.refresh();
  await it.say(working());
  assert.deepEqual([refreshes(it), spaces.empty()], [3, "unread"], "a host that the service reaches all along isn't asked again and again");
  await it.say(away());
  it.replies.spaces = catalog;
  await it.say(working());
  assert.deepEqual([refreshes(it), spaces.get().notice], [4, ""]);
  await it.say(away());
  await it.say(working());
  assert.equal(refreshes(it), 5, "a list that it gave may have changed meanwhile");
});

test("until the accounts were asked for the first time the spaces are being read, also where the host is away", async context => {
  for (const [saved, more] of [[{ spaces: [] }, AWAY], [refused("UNREACHABLE"), AWAY], [{ spaces: [], unreadable: 1 }, AWAY], [refused("UNREACHABLE"), {}]] as const) {
    context.mock.timers.reset();
    const it = stage(context, holding(account([], more))), { spaces, service } = it.app, shown = new Set<string>(), look = () => shown.add(spaces.empty());
    spaces.subscribe(look);
    service.subscribe(look);
    it.replies.spaces = undefined;
    void it.app.start();
    await settle();
    assert.deepEqual([service.get().phase, it.sent("spaces")], ["ready", [{ op: "spaces", refresh: false }]]);
    look();
    it.last("spaces").answer(saved);
    await settle();
    look();
    assert.deepEqual([refreshes(it), [...shown]], [1, ["reading"]]);
    it.last("spaces").answer(unheard);
    await settle();
    assert.equal(spaces.empty(), "unread");
  }
});

test("an account whose host was away when the window opened is asked once it is back", async context => {
  const it = await started(context, holding(account([], AWAY)), given => { given.replies.spaces = unheard; }), { spaces, home } = it.app;
  assert.deepEqual([refreshes(it), spaces.empty()], [1, "unread"]);
  it.replies.spaces = catalog;
  await it.say(holding(account()));
  assert.deepEqual([refreshes(it), home.get().rows.length], [2, 3]);
});

test("an account that the service can't tell anything about is asked all the same, and nobody waits for it for good", async context => {
  const it = await started(context, nobody()), { spaces } = it.app, unclear = () => holding(account([], { hostSupport: "unknown", cloud: { state: "new-word" }, message: "Cotal couldn't read this computer's record." }));
  it.replies.spaces = unheard;
  await it.say(unclear());
  await it.say(unclear());
  assert.deepEqual([refreshes(it), spaces.empty()], [2, "unread"]);
  it.replies.spaces = { spaces: [] };
  await spaces.refresh();
  assert.equal(spaces.empty(), "none");
});

test("a refresh that fails again by itself still ends on the page", async context => {
  const it = await started(context, holding(account()), given => { given.replies.spaces = unheard; }), { spaces } = it.app, shown: string[] = [];
  spaces.subscribe(() => shown.push(spaces.empty()));
  await it.say(holding(account([], AWAY)));
  it.replies.spaces = undefined;
  await it.say(holding(account()));
  assert.deepEqual([refreshes(it), shown.at(-1)], [2, "reading"]);
  it.last("spaces").answer(unheard);
  await settle();
  assert.equal(shown.at(-1), "unread");
});

test("a refresh that failed because the service went away is asked once more when it is back", async context => {
  const back = (pid: number) => ({ ...holding(account()), pid });
  const it = await started(context, holding(account()), given => { given.replies.spaces = ({ refresh }) => refresh ? undefined : catalog; }), { spaces } = it.app;
  assert.equal(refreshes(it), 1);
  it.last("spaces").answer(refused("DAEMON_LOST"));
  await settle();
  assert.match(spaces.get().notice, /The list may be out of date\.$/, "the page says so");
  await it.say(holding(account()));
  assert.equal(refreshes(it), 1, "control: the same run of the service isn't asked again");
  await it.say(back(4243));
  assert.equal(refreshes(it), 2);
  it.last("spaces").answer({ spaces: [listed("acme")], refresh: "complete" });
  await settle();
  assert.equal(spaces.get().notice, "");
  await it.say(back(4244));
  assert.equal(refreshes(it), 2, "a list that was read is asked for no more");
});

test("a refresh whose failure is heard only once the next service answers is asked again as well, and one that fails there too stays", async context => {
  const it = await started(context, holding(account()), given => { given.replies.spaces = ({ refresh }) => refresh ? undefined : catalog; }), { spaces } = it.app, first = it.last("spaces");
  await it.say({ ...holding(account()), pid: 4243 });
  it.replies.spaces = refused("UNREACHABLE");
  first.answer(refused("NOT_RUNNING"));
  await settle();
  assert.deepEqual([refreshes(it), spaces.get().notice], [2, NOT_REFRESHED]);
  await it.say({ ...holding(account()), pid: 4243 });
  assert.equal(refreshes(it), 2);
});

test("a Refresh that finds an account nobody asked yet asks once, and its Cancel ends that", async context => {
  const it = await started(context, nobody()), { spaces, operations, home } = it.app;
  it.replies.spaces = ({ refresh }) => refresh ? undefined : catalog;
  // Somebody signed in in a terminal, and Refresh is the first to hear of it.
  it.status = holding(account());
  void spaces.refresh();
  await settle();
  assert.deepEqual([refreshes(it), spaces.empty()], [2, "reading"]);
  it.last("spaces").answer({ ...catalog, refresh: "complete" });
  await settle();
  assert.deepEqual([refreshes(it), spaces.get().asking, home.get().rows.length], [2, 0, 3], "it was asked by the Refresh");
  // The same with a second account, and a Cancel.
  it.status = holding(account(), account([], { idpUrl: "https://cotal.example/api/auth" }));
  void spaces.refresh();
  await settle();
  assert.deepEqual([refreshes(it), spaces.get().asking], [3, 1]);
  operations.end("spaces");
  await settle();
  assert.deepEqual([refreshes(it), spaces.get().asking, it.state("spaces")], [3, 0, undefined]);
});

test("a Refresh that is cancelled before it asked anybody leaves that to the window", async context => {
  const it = await started(context, nobody()), { spaces, operations } = it.app;
  it.replies.status = undefined;
  void spaces.refresh();
  await settle();
  // The service names the account while Refresh still waits for its own look.
  await it.say(holding(account()));
  assert.equal(refreshes(it), 1);
  operations.end("spaces");
  await settle();
  assert.deepEqual([refreshes(it), spaces.get().asking], [2, 0]);
});

test("an account that was away or signed out while a Refresh ran is asked again when that ends", async context => {
  for (const [gone, how] of [[holding(account([], AWAY)), "away"], [nobody(), "signed out"]] as const) {
    context.mock.timers.reset();
    const it = await started(context, holding(account())), { spaces, home } = it.app;
    it.replies.spaces = undefined;
    void spaces.refresh();
    await settle();
    await it.say(gone);
    await it.say(holding(account()));
    assert.deepEqual([refreshes(it), spaces.empty()], [2, "reading"], `${how}: the Refresh still runs`);
    const refresh = it.last("spaces");
    it.replies.spaces = catalog;
    refresh.answer(unheard);
    await settle();
    assert.deepEqual([refreshes(it), home.get().rows.length, spaces.get().notice], [3, 3, ""], how);
    await it.say(holding(account()));
    assert.equal(refreshes(it), 3, `${how}: once`);
  }
});

test("what an account listed before it was signed out says nothing about it after the next sign-in", async context => {
  const it = await started(context, holding(account())), { spaces } = it.app, again = () => holding(account([], AWAY));
  assert.deepEqual([refreshes(it), spaces.empty()], [1, "none"]);
  await it.say(again());
  assert.equal(spaces.empty(), "none", "it is still the same sign-in");
  await it.say(nobody());
  await it.say(again());
  assert.deepEqual([refreshes(it), spaces.empty()], [1, "unread"]);
  await it.say(holding(account()));
  assert.deepEqual([refreshes(it), spaces.empty()], [2, "none"]);
  // The same while a Refresh runs, which then ends with the list from before. The host may have been away already when it began.
  for (const more of [{}, AWAY]) {
    it.replies.spaces = { spaces: [] };
    await it.say(holding(account()));
    await it.say(holding(account([], more)));
    const before = refreshes(it);
    it.replies.spaces = undefined;
    void spaces.refresh();
    await settle();
    await it.say(nobody());
    await it.say(again());
    it.last("spaces").answer({ spaces: [], refresh: "complete", failedProviders: [] });
    await settle();
    assert.deepEqual([refreshes(it) - before, spaces.empty()], [1, "unread"]);
  }
});

test("a Refresh that the person chose before the window asked is the first time", async context => {
  for (const cancelled of [false, true]) {
    context.mock.timers.reset();
    const it = stage(context, holding(account())), { spaces, operations } = it.app;
    it.replies.spaces = undefined;
    void it.app.start();
    await settle();
    const saved = it.last("spaces");
    void spaces.refresh();
    await settle();
    assert.deepEqual([saved.body.refresh, refreshes(it), it.app.window.get().started], [false, 1, false]);
    it.replies.spaces = ({ refresh }) => refresh ? undefined : { spaces: [] };
    const refresh = it.last("spaces");
    saved.answer({ spaces: [] });
    await settle();
    assert.equal(it.app.window.get().started, true);
    if (cancelled) operations.end("spaces");
    else refresh.answer({ spaces: [], refresh: "complete", failedProviders: [] });
    await settle();
    assert.deepEqual([refreshes(it), spaces.empty()], [1, cancelled ? "unread" : "none"]);
  }
});

test("a refresh that ends late changes nothing that a newer one said", async context => {
  const it = await started(context, holding(account())), { spaces } = it.app, none = { spaces: [], refresh: "complete", failedProviders: [] };
  const away = refused("UNREACHABLE");
  for (const [newer, older, said] of [[none, unheard, ["none", ""]], [unheard, none, ["unread", NOT_READ]], [none, away, ["none", ""]], [away, none, ["unread", NOT_REFRESHED]]] as const) {
    it.replies.spaces = undefined;
    void spaces.load(true);
    const late = it.last("spaces");
    it.replies.spaces = newer;
    await spaces.refresh();
    assert.equal(spaces.empty(), "reading", "one of them still runs");
    late.answer(older);
    await settle();
    assert.deepEqual([spaces.empty(), spaces.get().notice], said);
  }
});

test("a sign-in in this window reads the list once", async context => {
  const it = await started(context, nobody(), given => { given.replies.spaces = ({ refresh }) => ({ spaces: [], ...(refresh ? { refresh: "not-signed-in" } : {}) }); });
  const { accounts, spaces } = it.app;
  it.replies.spaces = catalog;
  it.replies.login = undefined;
  void accounts.signIn(CLOUD);
  await settle();
  await it.say(holding(account([], { hostSupport: "unknown" })));
  assert.deepEqual([refreshes(it), spaces.empty()], [1, "reading"], "the service named the account before the sign-in ended");
  it.last("login").answer({ outcome: "signed-in" });
  await settle();
  assert.deepEqual([refreshes(it), it.state(`account:${CLOUD}`)], [2, undefined]);
  await it.say(holding(account()));
  assert.equal(refreshes(it), 2);
});

test("an account that somebody signed in to in a terminal is asked once what runs for it in this window has ended", async context => {
  const it = await started(context, nobody()), { accounts, home, operations, spaces } = it.app;
  it.replies.spaces = catalog;
  it.replies.login = undefined;
  void accounts.signIn(CLOUD);
  await settle();
  // The person went on in a terminal, and doesn't need the browser's page any more.
  await it.say(holding(account()));
  // A look that was stopped before it was sent asked nobody.
  await assert.rejects(spaces.load(true, AbortSignal.abort()));
  assert.equal(refreshes(it), 1);
  operations.end(`account:${CLOUD}`);
  await settle();
  assert.deepEqual([refreshes(it), home.get().rows.length], [2, 3]);
});

test("while one of two accounts didn't give its list, nobody is told that there are no spaces", async context => {
  // This window couldn't open the second one's address.
  const other = "http://127.0.0.2:8080/api/auth", both = (more = {}) => holding(account(), account([], { idpUrl: other, ...more }));
  const it = await started(context, both(), given => { given.replies.spaces = { spaces: [], refresh: "partial", failedProviders: [other] }; }), { spaces } = it.app;
  assert.deepEqual([refreshes(it), spaces.empty(), spaces.get().notice], [1, "unread", "Your spaces from 127.0.0.2:8080 couldn't be refreshed. The list may be out of date."]);
  await it.say(both(AWAY));
  assert.deepEqual([refreshes(it), spaces.empty()], [1, "unread"], "nothing is being read while it is away");
  it.replies.spaces = { spaces: [] };
  await it.say(both());
  assert.deepEqual([refreshes(it), spaces.empty()], [2, "none"]);
});

test("what a refresh couldn't do for an account is over when that account signs out", async context => {
  const one = () => holding(account()), both = () => holding(account(), account([], { idpUrl: SELF })), said = () => it.app.spaces.get().notice;
  const theirs = "Your spaces from cloud.example.com couldn't be refreshed. The list may be out of date.";
  const it = await started(context, both(), given => { given.replies.spaces = { spaces: [], refresh: "partial", failedProviders: [SELF] }; }), { spaces } = it.app;
  assert.equal(said(), theirs);
  await it.say(one());
  assert.equal(said(), "");
  await it.say(both());
  assert.equal(said(), theirs, "it is asked again after its next sign-in");
  it.replies.spaces = { spaces: [], refresh: "failed", failedProviders: [CLOUD, SELF] };
  await spaces.refresh();
  assert.equal(said(), "Your spaces from Cotal Cloud and cloud.example.com couldn't be refreshed. The list may be out of date.");
  await it.say(one());
  assert.equal(said(), NOT_READ, "the other one is still signed in");
  it.replies.spaces = undefined;
  await it.say(both());
  await it.say(one());
  it.last("spaces").answer({ spaces: [], refresh: "partial", failedProviders: [SELF] });
  await settle();
  assert.equal(said(), "", "it signed out before the answer came");
  it.replies.spaces = refused("UNREACHABLE");
  await it.say(both());
  assert.equal(said(), NOT_REFRESHED);
  await it.say(one());
  assert.equal(said(), NOT_REFRESHED, "the whole refresh failed, so it is about the other one too");
  await it.say(nobody());
  assert.equal(said(), "");
  it.replies.spaces = undefined;
  await it.say(one());
  await it.say(nobody());
  it.last("spaces").answer(refused("UNREACHABLE"));
  await settle();
  assert.equal(said(), "", "the whole refresh failed after the last one signed out");
});

test("nor is it said on after a sign-out that this window didn't see in a list", async context => {
  const one = () => holding(account()), both = () => holding(account(), account([], { idpUrl: SELF })), theirs = "Your spaces from cloud.example.com couldn't be refreshed. The list may be out of date.";
  const it = await started(context, one(), given => { given.replies.spaces = catalog; }), { spaces, service } = it.app, said = () => spaces.get().notice;
  const read = async (status: Stage["status"]) => { it.status = status; await service.read(); };
  it.replies.spaces = undefined;
  void spaces.refresh();
  await settle();
  await read(both());
  await read(silent());
  it.last("spaces").answer({ spaces: [], refresh: "partial", failedProviders: [SELF] });
  await settle();
  assert.equal(said(), theirs, "it signed in while the accounts were being asked");
  await read(one());
  assert.equal(said(), "");
  it.replies.spaces = { spaces: [], refresh: "partial", failedProviders: [CLOUD] };
  await spaces.refresh();
  for (const status of [stoppedByYou(), nothingSetUp(), silent()]) {
    await read(status);
    assert.equal(said(), NOT_READ, "only a service that answers says who is signed in");
  }
  const { account: before } = one();
  await read(working({ account: { ...before as object, mode: "signed-out", unread: "It can't be read." }, managers: [], agents: [] }));
  assert.equal(said(), NOT_READ, "nor can one that can't read the accounts saved here");
  await read(nobody());
  assert.equal(said(), "", "they signed out while the service was stopped");
});

test("what is over for an account that signed out doesn't come back by itself", async context => {
  const one = () => holding(account()), both = () => holding(account(), account([], { idpUrl: SELF })), it = await open(context, one()), { spaces, service } = it.app, said = () => spaces.get().notice;
  const read = async (status: Stage["status"]) => { it.status = status; await service.read(); };
  for (const [failed, words] of [[unheard, NOT_READ], [refused("UNREACHABLE"), NOT_REFRESHED], [{ spaces: [], refresh: "failed", failedProviders: [3] }, "Some of your spaces couldn't be refreshed. The list may be out of date."],
    [{ spaces: [], refresh: "partial", collisions: 1, collisionSpaces: ["acme"] }, "acme uses a name that another space on this computer already has, so it was not added. Your other spaces are up to date."]] as const) {
    it.replies.spaces = failed;
    await spaces.refresh();
    assert.equal(said(), words);
    it.replies.spaces = undefined;
    await read(nobody());
    assert.equal(said(), "", "nobody is signed in");
    await read(silent());
    assert.equal(said(), "", "the service stops answering");
    await read(one());
    assert.equal(said(), "", "the same person signs in again and is asked once more");
  }
  it.replies.spaces = refused("UNREACHABLE");
  await spaces.refresh();
  it.replies.spaces = undefined;
  await read(holding(account([], { idpUrl: SELF })));
  assert.equal(said(), "", "somebody else is signed in now");
  await read(both());
  assert.equal(said(), "");
});

test("whose list it was is told by the address of the sign-in, not by the place alone", async context => {
  const at = (...paths: string[]) => holding(...paths.map(path => account([], { idpUrl: `https://cloud.example.com/${path}` }))), theirs = "Your spaces from cloud.example.com couldn't be refreshed. The list may be out of date.";
  const it = await open(context, at("api/auth", "team")), { spaces, service } = it.app, said = () => spaces.get().notice;
  const read = async (status: Stage["status"]) => { it.status = status; await service.read(); };
  it.replies.spaces = { spaces: [], refresh: "partial", failedProviders: ["https://cloud.example.com/team/"] };
  await spaces.refresh();
  assert.equal(said(), theirs, "the same address in another spelling");
  await read(at("team"));
  assert.equal(said(), theirs);
  it.replies.spaces = undefined;
  await read(at("api/auth"));
  assert.equal(said(), "", "the other sign-in at that place gave its list");
});

test("an account is also told by an address that this window wouldn't open", async context => {
  const there = "http://127.0.0.2:8080/api/auth", it = await open(context, holding(account(), account([], { idpUrl: there }))), { spaces, service } = it.app;
  it.replies.spaces = { spaces: [], refresh: "partial", failedProviders: [`${there}/`] };
  await spaces.refresh();
  assert.equal(spaces.get().notice, "Your spaces from 127.0.0.2:8080 couldn't be refreshed. The list may be out of date.");
  it.replies.spaces = undefined;
  it.status = holding(account());
  await service.read();
  assert.equal(spaces.get().notice, "");
});

test("a sign-in address counts as the same one however it is written, and one that differs in anything else as another", async context => {
  const it = await open(context), { spaces, service } = it.app, there = "http://127.0.0.2:8080/api/auth";
  for (const [here, failed, same] of [
    [there, "http://127.0.0.2:8080", true], [there, "http://127.0.0.2:8080/", true], ["http://127.0.0.2/api/auth", "http://127.0.0.2:80/api/auth", true],
    ["http://sign-in.example.com/api/auth", "HTTP://Sign-In.Example.com/api/auth/", true], [there, "http://127.0.0.2:8080/api/./auth", true],
    [there, `${there}?for=team`, false], [there, `${there}#team`, false], [there, "http://127.0.0.2:8080/api/Auth", false], [`${there}?for=team`, "http://127.0.0.2:8080/?for=team", false],
    ["idp://alpha.example.com/api/auth", "idp://beta.example.com/api/auth", false], ["https://someone@example.com/api/auth", "https://example.com/api/auth", false],
  ] as const) {
    it.replies.spaces = { spaces: [], refresh: "partial", failedProviders: [failed] };
    it.status = holding(account(), account([], { idpUrl: here }));
    await service.read();
    await spaces.refresh();
    assert.equal(spaces.get().notice, same ? `Your spaces from ${new URL(failed).host} couldn't be refreshed. The list may be out of date.` : "", failed);
  }
});

test("a refresh that failed while nobody could say who is signed in is over with the next one", async context => {
  const { account: before } = holding(account()), other = holding(account([], { idpUrl: SELF }));
  const it = await open(context, holding(account())), { spaces, service } = it.app, said = () => spaces.get().notice;
  const read = async (status: Stage["status"]) => { it.status = status; await service.read(); await settle(); };
  for (const status of [silent(), working({ account: { ...before as object, unread: "It can't be read." }, managers: [], agents: [] })]) {
    await read(status);
    it.replies.spaces = refused("UNREACHABLE");
    await spaces.load(true);
    assert.equal(said(), NOT_REFRESHED);
    it.replies.spaces = undefined;
    await read(other);
    assert.equal(said(), NOT_REFRESHED, "somebody else had signed in by then");
    it.last("spaces").answer(catalog);
    await settle();
    assert.equal(said(), "");
    it.replies.spaces = catalog;
    await read(holding(account()));
  }
});

test("a refresh that the app itself gave up on says that the list may be old", async context => {
  const it = await open(context), { spaces } = it.app;
  it.replies.spaces = new Lost("the background service couldn't be reached");
  await spaces.refresh();
  assert.deepEqual([spaces.get().notice, it.app.home.get().rows.length], [NOT_REFRESHED, 3]);
  it.replies.spaces = catalog;
  await spaces.refresh();
  assert.equal(spaces.get().notice, "");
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
  assert.deepEqual(view({ hostingIntent: false, state: "stopped", registrationCleanup: "pending" }), ["review", "Needs you", "remove", "Finish turning it off", false]);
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
