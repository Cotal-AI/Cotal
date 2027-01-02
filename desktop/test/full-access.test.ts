/** The choice about Full access in Settings. What gives more than there is needs its own question, one yes answers it, and nothing is ever
 *  sent a second time by itself. While something runs here or a question is open, nothing is read beside it. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { failureOf } from "../src/failures.ts";
import { AppProvider, useKeptFocus } from "../src/lib/use-app.ts";
import type { Frame } from "../src/model.ts";
import { Settings } from "../src/pages/Settings.tsx";
import { refused, settle, started, type Stage } from "./stage.ts";

type Context = Parameters<typeof started>[0];
const name = (letter: string): string => letter.repeat(64);
const stands = (choice: string, letter: string, more = {}): Record<string, unknown> => ({ choice, record: name(letter), ...more });
const frame = (result: Record<string, unknown>): Frame => ({ v: 1, event: "result", ok: true, result });
const failing = (code: string, more: Partial<NonNullable<Frame["error"]>> = {}): Frame => ({ v: 1, event: "result", ok: false, error: { code, ...more } });
const TEXT = ["What it does.", "Who can start it."], ASKED = frame({ choice: "allowed", ticket: "ticket", text: TEXT });
const LOOK = { op: "full-access" }, NEVER = { op: "full-access", choice: "never" };

/** Settings, open, with a program behind the question that says `opens`. */
async function settings(context: Context, choice: Record<string, unknown> = stands("undecided", "a"), opens: (args: Record<string, unknown>) => unknown = () => ASKED): Promise<Stage> {
  context.mock.timers.reset();
  const it = await started(context, undefined, it => {
    it.replies["full-access"] = choice;
    it.commands.open_full_access_review = opens;
    it.commands.answer_full_access_review = () => { it.replies["full-access"] = stands("allowed", "f"); return frame(stands("allowed", "f", { saved: true })); };
  });
  it.app.open("settings");
  await settle();
  return it;
}
const opened = (it: Stage) => it.called("open_full_access_review");
const answers = (it: Stage) => it.called("answer_full_access_review");
const closed = (it: Stage) => it.called("close_full_access_review").map(({ ticket }) => ticket);
const changes = (it: Stage) => it.sent("full-access").filter(request => request.choice !== undefined);
const looks = (it: Stage) => it.sent("full-access").filter(request => request.choice === undefined).length;
/** What the failure on the row says, and its button. */
const failed = (it: Stage) => { const { state, error, failure } = it.app.operations.of("full-access") ?? {}, { title, text, label } = failureOf(error, failure ?? ""); return { state, title, text, label }; };
/** An answer that the test gives when it wants to. */
function later(): { wait: () => Promise<unknown>; give: (answer: unknown) => Promise<void> } {
  const held: { go?: (answer: unknown) => void } = {};
  return { wait: () => new Promise(resolve => { held.go = resolve; }), give: async answer => { held.go!(answer); await settle(); } };
}
/** From here on a stop comes too late: the app takes it, and the answer of what it is about is on its way already. */
function stopsTooLate(it: Stage): void {
  const invoke = it.invoke.bind(it);
  it.invoke = async <T>(command: string, args?: Record<string, unknown>) => command === "cancel_request" ? true as T : invoke<T>(command, args);
}

/** Settings, with what the window around it does for the focus. */
function Page() {
  const view = useRef<HTMLElement>(null);
  useKeptFocus(view);
  return createElement("main", { ref: view }, createElement(Settings));
}

for (const [action, choice, expected] of [
  ["Reset to Not decided", stands("allowed", "a"), ["undecided"]],
  ["Check again", { choice: "unreadable" }, []],
] as const) for (const repeat of [false, true]) test(`${action}: ${repeat ? "held Enter" : "second Enter"} saves no extra choice`, async context => {
  const it = await settings(context, choice);
  const before = it.sent("full-access").length;
  it.replies["full-access"] = undefined;
  const { JSDOM } = createRequire(import.meta.url)("jsdom");
  const { window } = new JSDOM("<div id='root'></div>");
  const { document } = window as { document: Document };
  const globals = { window, document, MutationObserver: window.MutationObserver, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => { root.render(createElement(AppProvider, { value: it.app }, createElement(Page))); });
    const row = document.querySelector('[data-row="Full access"]')!, button = row.querySelector<HTMLButtonElement>(`button[aria-label="${action}: Full access"]`)!;
    button.focus();
    // jsdom dispatches keys but does not provide the browser's Enter activation of buttons.
    const enter = (repeat: boolean) => {
      const target = document.activeElement!;
      if (target.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true })) && target instanceof window.HTMLButtonElement) {
        (target as HTMLButtonElement).click();
      }
    };
    await act(async () => { enter(false); await settle(); });
    assert.ok(!button.isConnected, "the action made way for progress");
    await act(async () => { enter(repeat); await settle(); });
    assert.deepEqual(it.sent("full-access").slice(before).map(({ choice }) => choice), expected.length ? expected : [undefined]);
    const saved = stands("undecided", "b", { saved: true });
    it.replies["full-access"] = saved;
    await act(async () => { it.asked.filter(item => item.body.op === "full-access").at(-1)!.answer(saved); await settle(); });
    await act(async () => { enter(repeat); await settle(); });
    assert.deepEqual(changes(it).map(({ choice }) => choice), expected);
    assert.equal(document.getElementById("full-access")!.textContent, "Full access: Not decided", "a screen reader hears what the choice is about");
    assert.ok(row.contains(document.activeElement) && !document.activeElement?.matches("button"));
  } finally {
    await act(async () => { root.unmount(); });
    window.close();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("Settings reads the choice, and again when the person comes back to the window", async context => {
  const it = await settings(context), { fullAccess } = it.app;
  assert.deepEqual([fullAccess.get().choice, it.sent("full-access")], ["undecided", [LOOK]]);
  it.replies["full-access"] = stands("never", "b");
  it.app.focused();
  await settle();
  assert.deepEqual([fullAccess.get().choice, fullAccess.get().record], ["never", name("b")]);
  it.app.open("home");
  const before = looks(it);
  it.app.focused();
  await settle();
  assert.equal(looks(it), before, "a page that doesn't show it reads nothing");
});

test("Allow shows what its program sent, and one yes answers it", async context => {
  const it = await settings(context), { fullAccess } = it.app;
  await fullAccess.ask("allowed");
  assert.deepEqual(opened(it), [{ choice: "allowed", record: name("a") }], "it names the decision that stands in the window");
  assert.deepEqual(fullAccess.get().question, { choice: "allowed", text: TEXT });
  assert.deepEqual(answers(it), [], "nothing is saved before the yes");
  assert.equal(JSON.stringify(fullAccess.get()).includes("ticket"), false, "what answers it is nowhere on the screen");
  await Promise.all([fullAccess.answer(), fullAccess.answer()]);
  assert.deepEqual([answers(it), fullAccess.get().question, fullAccess.get().choice], [[{ ticket: "ticket" }], undefined, "allowed"]);
  await fullAccess.answer();
  assert.deepEqual([answers(it).length, closed(it), changes(it)], [1, [], []], "a third one finds no question, and no plain request goes out at all");
});

test("nothing is read while a question opens or is open, or while a choice is saved, and once when that is over", async context => {
  const opening = later(), saving = later(), it = await settings(context, undefined, opening.wait), { fullAccess } = it.app, before = looks(it);
  const back = async (when: string) => { it.app.focused(); await settle(); assert.equal(looks(it), before, when); };
  it.commands.answer_full_access_review = saving.wait;
  void fullAccess.ask("allowed");
  await back("while it opens");
  await opening.give(ASKED);
  assert.equal(fullAccess.get().question?.choice, "allowed");
  await back("while it is open");
  assert.equal(fullAccess.get().choice, "undecided", "the page shows the decision that the question is about");
  void fullAccess.answer();
  await back("while it is saved");
  it.replies["full-access"] = stands("allowed", "f");
  await saving.give(frame(stands("allowed", "f", { saved: true })));
  assert.deepEqual([looks(it) - before, fullAccess.get().choice, it.state("full-access")], [1, "allowed", undefined]);
  it.app.focused();
  await settle();
  assert.equal(looks(it) - before, 2, "control: now a look goes out again");
});

test("a question that is out of sight is over, and only that one", async context => {
  const ways: [string, (it: Stage) => unknown][] = [
    ["Cancel", it => it.app.fullAccess.close()], ["another page", it => it.app.open("home")], ["a space brought into view", it => it.app.show("acme")],
    ["a hidden window", it => it.emit("desktop-hidden")], ["Never", it => it.app.fullAccess.never()],
  ];
  for (const [way, leave] of ways) {
    const it = await settings(context), { fullAccess } = it.app;
    await fullAccess.ask("allowed");
    assert.deepEqual(closed(it), [], `${way}: control, it is open`);
    const before = looks(it);
    await leave(it);
    await settle();
    assert.deepEqual([fullAccess.get().question, closed(it), looks(it) - before], [undefined, ["ticket"], 1], `${way}: its own program is told, and the choice is read again`);
    await fullAccess.answer();
    assert.deepEqual(answers(it), [], `${way}: a late yes answers nothing`);
  }
  assert.equal(ways.length, 5);
});

test("a question that its own program ends is gone and says why, and no other one goes with it", async context => {
  const SAID = "This question was open for too long. Nothing was saved.", OVER = "This question is no longer open. Nothing was changed.";
  const late = failing("CONFLICT", { message: SAID, detail: { recovery: "check-again" } }), over = failing("CONFLICT", { message: OVER, detail: { recovery: "check-again" } });
  const begin = async (opens: () => unknown = () => ASKED) => {
    const ends: ((said: Frame) => void)[] = [], it = await settings(context, undefined, ({ onEnd }) => { ends.push(onEnd as never); return opens(); });
    const end = async (which: number, said = late) => { ends[which]!(said); await settle(); };
    return { it, end, fullAccess: it.app.fullAccess, before: looks(it) };
  };
  {
    const { it, end, fullAccess, before } = await begin();
    await fullAccess.ask("allowed");
    await it.pass(20 * 60_000);
    assert.ok(fullAccess.get().question, "control: the window keeps no time of its own");
    await end(0);
    assert.deepEqual([fullAccess.get().question, fullAccess.get().note, looks(it) - before, it.state("full-access")], [undefined, SAID, 1, undefined], "it is gone, and the choice is read again");
    await fullAccess.answer();
    fullAccess.close();
    await settle();
    assert.deepEqual([answers(it), closed(it), looks(it) - before], [[], ["ticket"], 1], "nothing is left to answer, and the app lets go of it, once");
    it.app.focused();
    await settle();
    assert.equal(looks(it) - before, 2, "coming back to the window reads it again");
    await fullAccess.ask("allowed");
    assert.deepEqual([fullAccess.get().question?.choice, fullAccess.get().note], ["allowed", undefined], "and the next question opens");
  }
  {
    const { it, end, fullAccess } = await begin();
    await fullAccess.ask("allowed");
    fullAccess.close();
    await settle();
    await fullAccess.ask("allowed");
    const before = looks(it);
    await end(0);
    assert.deepEqual([fullAccess.get().question?.choice, fullAccess.get().note, looks(it) - before], ["allowed", undefined, 0], "the end of an earlier question");
    await end(1);
    assert.deepEqual([fullAccess.get().question, fullAccess.get().note], [undefined, SAID], "control: its own");
  }
  {
    const saving = later(), { it, end, fullAccess } = await begin();
    it.commands.answer_full_access_review = saving.wait;
    await fullAccess.ask("allowed");
    void fullAccess.answer();
    await settle();
    await end(0);
    assert.deepEqual([it.state("full-access"), fullAccess.get().note], ["running", undefined], "after the yes only its answer counts");
    it.replies["full-access"] = stands("allowed", "f");
    await saving.give(frame(stands("allowed", "f", { saved: true })));
    assert.deepEqual([fullAccess.get().choice, fullAccess.get().note, it.state("full-access")], ["allowed", undefined, undefined]);
  }
  {
    const opening = later(), { it, end, fullAccess, before } = await begin(opening.wait);
    void fullAccess.ask("allowed");
    await settle();
    await end(0);
    await opening.give(ASKED);
    assert.deepEqual([fullAccess.get().question, fullAccess.get().note, looks(it) - before, it.state("full-access")], [undefined, SAID, 1, undefined], "the end came before the text");
  }
  {
    const { it, end, fullAccess, before } = await begin();
    await fullAccess.ask("allowed");
    await end(0, over);
    assert.deepEqual([fullAccess.get().question, fullAccess.get().note, looks(it) - before], [undefined, OVER, 1], "the app closed it by itself");
    await fullAccess.answer();
    assert.deepEqual(answers(it), [], "and no yes is left on the page");
  }
});

test("one that is left while it opens never opens, also when its text was on its way already", async context => {
  const ways: [string, (it: Stage) => unknown][] = [["Cancel", it => it.app.operations.end("full-access")], ["another page", it => it.app.open("apps")], ["a hidden window", it => it.emit("desktop-hidden")], ["Never", it => it.app.fullAccess.never()]];
  for (const [way, leave] of ways) for (const late of [false, true]) {
    const opening = later(), it = await settings(context, undefined, opening.wait), { fullAccess } = it.app, what = `${way}${late ? ", too late" : ""}`;
    void fullAccess.ask("allowed");
    await settle();
    assert.equal(it.state("full-access"), "running", what);
    if (late) stopsTooLate(it);
    void leave(it);
    await settle();
    if (late) await opening.give(ASKED);
    assert.deepEqual([fullAccess.get().question, closed(it), it.state("full-access")], [undefined, late ? ["ticket"] : [], undefined], what);
    await fullAccess.answer();
    assert.deepEqual([answers(it), changes(it)], [[], way === "Never" ? [NEVER] : []], what);
  }
  assert.equal(ways.length, 4);
});

test("no question opens about a decision that is gone, and the next one is about the one that stands there", async context => {
  const it = await settings(context), { fullAccess } = it.app;
  it.commands.open_full_access_review = () => { it.replies["full-access"] = stands("never", "b"); return frame(stands("never", "b", { saved: false })); };
  await fullAccess.ask("allowed");
  assert.deepEqual([fullAccess.get().question, fullAccess.get().choice, fullAccess.get().record, it.state("full-access")], [undefined, "never", name("b"), undefined]);
  assert.match(fullAccess.get().note!, /in the meantime/);
  it.commands.open_full_access_review = () => frame({ choice: "undecided", ticket: "next", text: TEXT });
  await fullAccess.ask("undecided");
  assert.deepEqual([opened(it).at(-1), fullAccess.get().note, fullAccess.get().question?.choice], [{ choice: "undecided", record: name("b") }, undefined, "undecided"]);
});

test("a person who left before that answer came is told nothing about another choice", async context => {
  const opening = later(), it = await settings(context, undefined, opening.wait), { fullAccess, operations } = it.app;
  void fullAccess.ask("allowed");
  await settle();
  stopsTooLate(it);
  operations.end("full-access");
  it.replies["full-access"] = stands("never", "b");
  await opening.give(frame(stands("never", "b", { saved: false })));
  assert.deepEqual([fullAccess.get().question, fullAccess.get().choice, fullAccess.get().note, it.state("full-access")], [undefined, "never", undefined, undefined]);
});

test("nobody is said to have chosen where the file can't be opened any more", async context => {
  const gone = { choice: "unreadable" }, it = await settings(context), { fullAccess } = it.app;
  it.commands.open_full_access_review = () => { it.replies["full-access"] = gone; return frame({ ...gone, saved: false }); };
  await fullAccess.ask("allowed");
  assert.deepEqual([fullAccess.get().choice, fullAccess.get().record, fullAccess.get().note], ["unreadable", undefined, undefined]);
});

test("the page asks what the program holds, and nothing where it says no such thing", async context => {
  const it = await settings(context, stands("never", "a"), () => frame({ choice: "undecided", ticket: "ticket", text: TEXT })), { fullAccess } = it.app;
  await fullAccess.ask("allowed");
  assert.equal(fullAccess.get().question?.choice, "undecided");
  fullAccess.close();
  await settle();
  const odd: Record<string, unknown>[] = [{ choice: "never", ticket: "one", text: TEXT }, { choice: "allowed", ticket: "two" }, { choice: "allowed", ticket: "three", text: [] }, { choice: "allowed", ticket: "four", text: ["What it does.", " "] },
    { choice: "allowed", ticket: "five", text: [1] }, { choice: "allowed", ticket: "six", text: TEXT, saved: false }, { choice: "allowed", text: TEXT }, { choice: "never", record: name("b") }, {}];
  for (const answer of odd) {
    it.commands.open_full_access_review = () => frame(answer);
    await fullAccess.ask("allowed");
    assert.deepEqual([fullAccess.get().question, fullAccess.get().choice, failed(it).state, failed(it).label, closed(it).at(-1)], [undefined, "never", "failed", "Check again", answer.ticket ?? "six"], JSON.stringify(answer));
  }
  await fullAccess.answer();
  assert.deepEqual([answers(it), closed(it)], [[], ["ticket", "one", "two", "three", "four", "five", "six"]]);
});

test("a yes that failed is looked after and never sent again", async context => {
  const LATE = "This question was open for too long. Nothing was saved.";
  const ends: [string, () => unknown, { title: string; text?: string; lost: boolean }][] = [
    ["the program was lost", () => failing("OPERATION_UNKNOWN", { message: "No answer." }), { title: "This may not have finished", lost: true }],
    ["the disk is full", () => failing("OPERATION_FAILED", { message: "This computer's disk is full. Nothing was changed.", detail: { recovery: "check-again" } }), { title: "Your choice wasn't saved", lost: false }],
    ["its time was up", () => failing("CONFLICT", { message: LATE, detail: { recovery: "check-again" } }), { title: "Your choice wasn't saved", text: LATE, lost: false }],
    ["the app is being replaced", () => new Error("Cotal is finishing an update. Wait for it to complete."), { title: "Your choice wasn't saved", lost: false }],
  ];
  for (const [end, answer, { title, text, lost }] of ends) {
    const it = await settings(context), { fullAccess, operations } = it.app;
    it.commands.answer_full_access_review = answer;
    await fullAccess.ask("allowed");
    const before = looks(it);
    await fullAccess.answer();
    assert.deepEqual([failed(it).state, failed(it).title, failed(it).label], ["failed", title, "Check again"], end);
    if (text) assert.equal(failed(it).text, text, end);
    assert.deepEqual([fullAccess.get().lost, fullAccess.get().choice, looks(it) - before], [lost, lost ? undefined : "undecided", lost ? 0 : 1], `${end}: what applies now`);
    const from = it.asked.length;
    it.replies["full-access"] = stands("allowed", "f");
    operations.again("full-access");
    await settle();
    assert.deepEqual(it.asked.slice(from).map(item => item.body), [LOOK], `${end}: the button only looks`);
    assert.deepEqual([answers(it).length, opened(it).length, fullAccess.get().choice, it.state("full-access")], [1, 1, "allowed", undefined], end);
  }
  assert.equal(ends.length, 4);
});

test("Cancel while a choice is saved leaves it open what came of it, until it is read", async context => {
  for (const reads of ["the button", "coming back to the window"]) {
    const it = await settings(context), { fullAccess, operations } = it.app;
    it.commands.answer_full_access_review = () => new Promise(() => {});
    await fullAccess.ask("allowed");
    const before = looks(it);
    void fullAccess.answer();
    await settle();
    assert.deepEqual([it.state("full-access"), operations.of("full-access")?.way], ["running", "cancel"], "control: it is on its way");
    operations.end("full-access");
    await settle();
    assert.deepEqual([failed(it).title, failed(it).label, fullAccess.get().choice, fullAccess.get().lost, looks(it) - before], ["This may not have finished", "Check again", undefined, true, 0], reads);
    it.replies["full-access"] = stands("allowed", "f");
    if (reads === "the button") operations.again("full-access"); else it.app.focused();
    await settle();
    assert.deepEqual([fullAccess.get().choice, fullAccess.get().lost, it.state("full-access"), answers(it).length, changes(it)], ["allowed", false, undefined, 1, []], `${reads} settles it, and nothing goes out a second time`);
  }
});

test("after Cancel nothing is read before the app says that the program has ended", async context => {
  const saving = later(), it = await settings(context), { fullAccess, operations } = it.app;
  it.commands.answer_full_access_review = saving.wait;
  await fullAccess.ask("allowed");
  void fullAccess.answer();
  await settle();
  stopsTooLate(it);
  const before = looks(it);
  operations.end("full-access");
  it.app.focused();
  await fullAccess.check();
  await settle();
  assert.deepEqual([it.state("full-access"), looks(it) - before], ["stopping", 0], "its program was told to end, and may still save the yes");
  it.replies["full-access"] = stands("allowed", "f");
  await saving.give(failing("OPERATION_UNKNOWN", { message: "No answer." }));
  assert.deepEqual([failed(it).title, fullAccess.get().choice, looks(it) - before], ["This may not have finished", undefined, 0]);
  operations.again("full-access");
  await settle();
  assert.deepEqual([fullAccess.get().choice, looks(it) - before, answers(it).length], ["allowed", 1, 1]);
});

test("a save whose program couldn't be ended may still come, and the page keeps saying so", async context => {
  const still = failing("OPERATION_UNKNOWN", { message: "No answer.", detail: { stillRunning: true } }), gone = failing("OPERATION_UNKNOWN", { message: "No answer." });
  for (const [answer, late] of [[still, true], [gone, undefined]] as const) {
    const it = await settings(context), { fullAccess, operations } = it.app;
    it.commands.answer_full_access_review = () => answer;
    await fullAccess.ask("allowed");
    await fullAccess.answer();
    assert.deepEqual([failed(it).title, fullAccess.get().lost, fullAccess.get().late], ["This may not have finished", true, late]);
    operations.again("full-access");
    await settle();
    assert.deepEqual([fullAccess.get().choice, fullAccess.get().lost, fullAccess.get().late], ["undecided", false, late], "the read shows the decision from before");
    it.replies["full-access"] = stands("allowed", "f");
    it.app.focused();
    await settle();
    assert.deepEqual([fullAccess.get().choice, fullAccess.get().late], ["allowed", late], "it came after that read, and the next one shows it");
    it.replies["full-access"] = request => request.choice === "never" ? { ...stands("never", "b"), saved: true } : stands("never", "b");
    await fullAccess.never();
    assert.deepEqual([fullAccess.get().choice, fullAccess.get().late], ["never", late], "Never goes out all the same");
  }
});

test("a yes that Never replaced, and whose program couldn't be ended, may still come too", async context => {
  for (const detail of [{ stillRunning: true }, undefined]) {
    const saving = later(), it = await settings(context), { fullAccess } = it.app;
    it.commands.answer_full_access_review = saving.wait;
    await fullAccess.ask("allowed");
    void fullAccess.answer();
    await settle();
    stopsTooLate(it);
    it.replies["full-access"] = request => request.choice === "never" ? { ...stands("never", "b"), saved: true } : stands("never", "b");
    void fullAccess.never();
    await settle();
    await saving.give(failing("OPERATION_UNKNOWN", { message: "No answer.", detail }));
    assert.deepEqual([fullAccess.get().choice, fullAccess.get().late, it.state("full-access")], ["never", detail && true, undefined]);
  }
});

test("Never goes out at once, whatever runs or stands there", async context => {
  const cases: [string, Record<string, unknown>, (it: Stage) => unknown][] = [
    ["a reset on its way", stands("allowed", "a"), it => it.app.fullAccess.reset()], ["a look on its way", stands("allowed", "a"), it => it.app.fullAccess.check()],
    ["a question that opens", stands("undecided", "a"), it => it.app.fullAccess.ask("allowed")], ["another Never on its way", stands("allowed", "a"), it => it.app.fullAccess.never()],
    ["Never stands there already", stands("never", "a"), () => undefined], ["a file that can't be opened", { choice: "unreadable" }, () => undefined], ["nothing that could be read", refused("BUSY", { message: "Setup is running." }) as never, () => undefined],
  ];
  for (const [what, stood, begin] of cases) {
    const it = await settings(context, stood, () => new Promise(() => {})), { fullAccess } = it.app;
    it.replies["full-access"] = undefined as never;
    void begin(it);
    await settle();
    let now = stood;
    it.replies["full-access"] = request => request.choice === "never" ? { ...now = stands("never", "b"), saved: true } : now;
    const from = it.asked.length;
    await fullAccess.never();
    assert.deepEqual(it.asked.slice(from).map(item => item.body), [NEVER, LOOK], what);
    assert.deepEqual([fullAccess.get().choice, fullAccess.get().record, it.state("full-access")], ["never", name("b"), undefined], what);
  }
  assert.equal(cases.length, 7);
});

test("Never and a yes that was on its way: nothing is read before both have ended", async context => {
  for (const first of ["Never", "the yes"]) {
    const saving = later(), it = await settings(context), { fullAccess } = it.app;
    it.commands.answer_full_access_review = saving.wait;
    await fullAccess.ask("allowed");
    void fullAccess.answer();
    await settle();
    stopsTooLate(it);
    it.replies["full-access"] = undefined as never;
    const before = looks(it);
    void fullAccess.never();
    await settle();
    const never = it.last("full-access");
    assert.deepEqual(never.body, NEVER, "it doesn't wait for the yes");
    const ends = { "Never": async () => { never.answer(stands("never", "b", { saved: true })); await settle(); }, "the yes": () => saving.give(frame(stands("allowed", "f", { saved: true }))) };
    await ends[first as keyof typeof ends]();
    assert.deepEqual([looks(it), fullAccess.get().choice === "allowed"], [before, false], `${first} ended first: what the yes answers is shown nowhere`);
    await ends[first === "Never" ? "the yes" : "Never"]();
    assert.equal(looks(it) - before, 1, first);
    it.last("full-access").answer(stands("never", "b"));
    await settle();
    assert.deepEqual([fullAccess.get().choice, fullAccess.get().record, fullAccess.get().note, it.state("full-access")], ["never", name("b"), undefined, undefined], first);
    assert.deepEqual([answers(it).length, changes(it)], [1, [NEVER]], first);
  }
});

test("the way back from Allowed asks nothing, and is about that one decision", async context => {
  const it = await settings(context, stands("allowed", "a")), { fullAccess } = it.app;
  let now = stands("allowed", "a");
  it.replies["full-access"] = request => request.choice ? { ...now = stands("undecided", "b"), saved: true } : now;
  await fullAccess.reset();
  assert.deepEqual([changes(it), fullAccess.get().choice, opened(it)], [[{ op: "full-access", choice: "undecided", record: name("a") }], "undecided", []]);
});

test("a reset that failed is never tried once more by its button, so it takes back no later Allowed", async context => {
  const it = await settings(context, stands("allowed", "a")), { fullAccess, operations } = it.app;
  it.replies["full-access"] = request => request.choice ? refused("SETUP_RUNNING", { message: "Cotal is being updated." }) : stands("allowed", "c");
  await fullAccess.reset();
  assert.deepEqual([failed(it).title, failed(it).label, fullAccess.get().record], ["Your choice wasn't saved", "Check again", name("c")], "by now another Allowed stands there");
  operations.again("full-access");
  await settle();
  assert.deepEqual([changes(it).length, fullAccess.get().choice, it.state("full-access")], [1, "allowed", undefined]);
  it.replies["full-access"] = request => request.choice ? refused("SETUP_RUNNING", { message: "Cotal is being updated." }) : stands("allowed", "c");
  await fullAccess.never();
  assert.equal(failed(it).label, "Try again", "control: a Never is about no decision, so its button may send it again");
  operations.again("full-access");
  await settle();
  assert.deepEqual(changes(it).slice(1), [NEVER, NEVER]);
});

test("why one choice wasn't saved is never said about the next one", async context => {
  const it = await settings(context, stands("allowed", "a")), { fullAccess } = it.app;
  it.replies["full-access"] = request => request.choice === "undecided" ? stands("allowed", "c", { saved: false }) : undefined;
  void fullAccess.reset();
  await settle();
  assert.deepEqual([it.last("full-access").body, fullAccess.get().note], [LOOK, undefined], "it was not saved, and the look after it has no answer yet");
  let now = stands("allowed", "c");
  it.replies["full-access"] = request => request.choice === "never" ? { ...now = stands("never", "b"), saved: true } : now;
  await fullAccess.never();
  await settle();
  assert.deepEqual([fullAccess.get().choice, fullAccess.get().note], ["never", undefined]);
  it.replies["full-access"] = request => request.choice ? stands("allowed", "d", { saved: false }) : stands("allowed", "d");
  await fullAccess.look();
  await fullAccess.reset();
  assert.match(fullAccess.get().note!, /in the meantime/, "control: where it is the last thing that happened, it is said");
});

test("an answer that was asked for earlier never hides a newer one", async context => {
  const it = await settings(context, stands("undecided", "a")), { fullAccess } = it.app;
  it.replies["full-access"] = undefined as never;
  const held = async () => { it.app.focused(); await settle(); return it.last("full-access"); };
  const first = await held();
  stopsTooLate(it);
  const second = await held();
  assert.notEqual(first, second);
  second.answer(stands("never", "b"));
  await settle();
  first.answer(stands("allowed", "c"));
  await settle();
  assert.deepEqual([fullAccess.get().choice, fullAccess.get().record], ["never", name("b")], "the older of two looks");
  const third = await held();
  it.replies["full-access"] = request => request.choice === "never" ? stands("never", "d", { saved: true }) : undefined;
  void fullAccess.never();
  await settle();
  third.answer(stands("allowed", "c"));
  await settle();
  assert.equal(fullAccess.get().choice, undefined, "a look from before a change says nothing about what applies after it");
  it.last("full-access").answer(stands("never", "d"));
  await settle();
  assert.deepEqual([fullAccess.get().choice, fullAccess.get().record], ["never", name("d")]);
});

test("a look that fails takes back what stood there", async context => {
  const it = await settings(context, stands("allowed", "a")), { fullAccess } = it.app;
  it.replies["full-access"] = refused("BUSY", { message: "Setup is running." });
  it.app.focused();
  await settle();
  assert.deepEqual([fullAccess.get().choice, fullAccess.get().record, fullAccess.get().lost], [undefined, undefined, true]);
  await fullAccess.reset();
  await fullAccess.ask("undecided");
  assert.deepEqual([changes(it), opened(it)], [[], []], "nothing is offered that depends on it");
  it.replies["full-access"] = stands("never", "b");
  it.app.focused();
  await settle();
  assert.deepEqual([fullAccess.get().choice, fullAccess.get().lost], ["never", false], "the next look settles it");
});

test("a file that can't be opened leaves only Never and another look", async context => {
  const it = await settings(context, { choice: "unreadable" }), { fullAccess } = it.app;
  await fullAccess.ask("allowed");
  await fullAccess.reset();
  assert.deepEqual([opened(it), changes(it)], [[], []]);
  it.replies["full-access"] = stands("undecided", "a");
  await fullAccess.check();
  assert.equal(fullAccess.get().record, name("a"));
});

test("a choice that was never read says so, and the look for it says why", async context => {
  const it = await settings(context, refused("BAD_REQUEST", { message: "no" }) as never), { fullAccess } = it.app;
  assert.deepEqual([fullAccess.get().choice, fullAccess.get().lost, it.state("full-access")], [undefined, true, undefined]);
  await fullAccess.check();
  assert.equal(it.state("full-access"), "failed");
  it.replies["full-access"] = stands("never", "a");
  it.app.operations.again("full-access");
  await settle();
  assert.deepEqual([fullAccess.get().choice, fullAccess.get().lost, it.state("full-access")], ["never", false, undefined]);
});
