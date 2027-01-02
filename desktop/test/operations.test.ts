import assert from "node:assert/strict";
import { test } from "node:test";
import { GONE_MS, Operations, pagesOf, type Handle } from "../src/lib/operations.ts";
import { DaemonRefusal } from "../src/model.ts";
import { settle } from "./stage.ts";

/** Work that goes on until the test ends it. */
function work<T = void>() {
  let answer!: (value: T) => void, fail!: (error: unknown) => void, handle!: Handle;
  const promise = new Promise<T>((resolve, reject) => { answer = resolve; fail = reject; });
  return { run: (given: Handle) => { handle = given; return promise; }, answer, fail, get handle() { return handle; } };
}
const start = { label: "Installing…", failure: "It wasn't installed" };

test("any number of things run at once, and one thing only once", async () => {
  const operations = new Operations(), claude = work(), codex = work(), again = work();
  void operations.run("app:claude", start, claude.run);
  void operations.run("app:codex", start, codex.run);
  assert.equal(await operations.run("app:claude", start, again.run), undefined);
  assert.equal(again.handle, undefined, "the second press starts nothing");
  assert.deepEqual(operations.running().map(item => item.key), ["app:claude", "app:codex"]);
  codex.answer();
  await settle();
  assert.equal(operations.of("app:codex"), undefined, "a finished one leaves its row");
  assert.equal(operations.of("app:claude")?.state, "running", "the other goes on");
});

test("progress is kept on its own row, and nothing is written after the end", async () => {
  const operations = new Operations(), claude = work(), codex = work();
  void operations.run("app:claude", start, claude.run);
  void operations.run("app:codex", start, codex.run);
  claude.handle.update({ line: "Downloading", percent: 40 });
  assert.deepEqual([operations.of("app:claude")?.line, operations.of("app:claude")?.percent, operations.of("app:codex")?.line], ["Downloading", 40, undefined]);
  claude.answer();
  await settle();
  claude.handle.update({ line: "Too late" });
  assert.equal(operations.of("app:claude"), undefined);
});

test("a failure stays on its row until it is read, and Try again does the same work", async () => {
  const operations = new Operations();
  let runs = 0;
  const failing = async () => { runs++; throw new Error("no network"); };
  assert.equal(await operations.run("app:claude", start, failing), undefined);
  assert.equal(operations.of("app:claude")?.state, "failed");
  assert.equal((operations.of("app:claude")?.error as Error).message, "no network");
  assert.deepEqual(operations.running(), [], "a failure is not running");
  operations.again("app:claude");
  await settle();
  assert.equal(runs, 2);
  operations.dismiss("app:claude");
  assert.equal(operations.of("app:claude"), undefined);
  operations.again("app:claude");
  await settle();
  assert.equal(runs, 2, "a failure that was read is not started again");
});

test("a step that throws before it waits for anything fails on its row like any other, and its row is free again", async () => {
  const operations = new Operations();
  assert.equal(await operations.run("app:claude", start, () => { throw new Error("no such app"); }), undefined);
  assert.deepEqual([operations.of("app:claude")?.state, (operations.of("app:claude")?.error as Error).message, operations.busy("app:claude")], ["failed", "no such app", false]);
  assert.equal(await operations.run("app:claude", start, async () => "installed"), "installed");
});

test("Cancel stops the work at once, says so while it ends, and leaves no failure", async () => {
  const operations = new Operations(), claude = work();
  const done = operations.run("app:claude", start, claude.run);
  operations.end("app:claude");
  assert.equal(claude.handle.signal.aborted, true);
  assert.equal(operations.of("app:claude")?.state, "stopping");
  operations.end("app:claude");
  claude.fail(new DaemonRefusal("USAGE_INVALID", "You stopped this.", "CANCELLED"));
  assert.equal(await done, undefined);
  assert.equal(operations.of("app:claude"), undefined);
});

test("work that waits in the window ends with the stop itself, which is no failure either", async () => {
  const operations = new Operations();
  const done = operations.run("service", start, ({ signal }) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); }));
  operations.end("service");
  await done;
  assert.equal(operations.of("service"), undefined);
});

test("any other end after Cancel stays on its row: nobody saw the end, or the work failed by itself", async () => {
  for (const error of [new DaemonRefusal("OPERATION_UNKNOWN", "Cotal stopped waiting."), new Error("the disk is full")]) {
    const operations = new Operations(), claude = work();
    const done = operations.run("app:claude", start, claude.run);
    operations.end("app:claude");
    claude.fail(error);
    assert.equal(await done, undefined);
    assert.equal(operations.of("app:claude")?.state, "failed", error.message);
    assert.equal(operations.of("app:claude")?.error, error);
  }
});

test("what nobody saw the end of stays so until a look comes back, however often one fails or is stopped", async () => {
  const operations = new Operations(), unseen = () => operations.of("app:claude")?.unseen, look = { label: "Checking…", failure: "It couldn't be checked", look: true as const };
  let reads = work();
  const looks = () => void operations.run("app:claude", look, handle => { reads = work(); return reads.run(handle); });
  await operations.run("app:claude", { ...start, again: looks }, async () => { throw new DaemonRefusal("OPERATION_UNKNOWN", "Cotal stopped waiting."); });
  const first = operations.of("app:claude")!;
  assert.equal(first.unseen, true);
  operations.again("app:claude");
  assert.deepEqual([operations.of("app:claude")?.state, unseen()], ["running", true]);
  operations.end("app:claude");
  reads.fail(reads.handle.signal.reason);
  await settle();
  assert.equal(operations.of("app:claude"), first, "a look that was stopped leaves the failure where it was");
  operations.again("app:claude");
  reads.fail(new Error("no network"));
  await settle();
  assert.deepEqual([operations.of("app:claude")?.failure, unseen()], [look.failure, true]);
  operations.again("app:claude");
  reads.answer();
  await settle();
  assert.equal(operations.of("app:claude"), undefined);
  await operations.run("app:claude", start, async () => { throw new Error("no network"); });
  assert.equal(unseen(), undefined, "an end that somebody saw");
});

test("a stop is said once, for a person who can't see the row change, and no other end is", async () => {
  const operations = new Operations(), said = () => operations.get().said;
  await operations.run("app:codex", start, async () => {});
  await operations.run("app:pi", start, async () => { throw new Error("no network"); });
  assert.equal(said(), undefined, "the row shows an ordinary end, and a failure has an alert of its own");
  const claude = work(), done = operations.run("app:claude", start, claude.run);
  operations.end("app:claude");
  assert.equal(said(), undefined, "not before it is over");
  claude.fail(claude.handle.signal.reason);
  await done;
  assert.deepEqual(said(), { id: 1, text: "Installing was stopped." });
  await operations.run("app:claude", start, async () => { throw new DaemonRefusal("USAGE_INVALID", "You stopped this.", "CANCELLED"); });
  assert.equal(said(), undefined, "the same words in the same place are no change, so they go first");
  await new Promise(resolve => setTimeout(resolve, GONE_MS + 50));
  assert.deepEqual(said(), { id: 2, text: "Installing was stopped." }, "and are said again");
});

test("a refusal that says the person stopped it is not a failure", async () => {
  const operations = new Operations();
  await operations.run("app:claude", start, async () => { throw new DaemonRefusal("USAGE_INVALID", "You stopped this.", "CANCELLED"); });
  assert.equal(operations.of("app:claude"), undefined);
});

test("what can't be stopped can be left: the row is free at once and its end comes back to nobody", async () => {
  const operations = new Operations(), stop = work();
  const done = operations.run("service", { ...start, way: "leave" }, stop.run);
  operations.end("service");
  assert.equal(await done, undefined);
  assert.equal(stop.handle.signal.aborted, false, "nothing is stopped");
  assert.equal(operations.busy("service"), false);
  const next = work();
  void operations.run("service", start, next.run);
  stop.fail(new Error("late"));
  await settle();
  assert.equal(operations.of("service")?.state, "running", "the late end belongs to what was left, not to what runs now");
});

test("a new decision takes the place of what runs, which is told to stop and never comes back to the row", async () => {
  const operations = new Operations(), old = work(), next = work();
  const done = operations.run("service", start, old.run);
  operations.giveWay("service");
  assert.deepEqual([old.handle.signal.aborted, operations.of("service")], [true, undefined]);
  void operations.run("service", { ...start, label: "Stopping…" }, next.run);
  assert.equal(await done, undefined);
  old.handle.update({ line: "Late" });
  old.fail(new Error("late"));
  await settle();
  assert.deepEqual([operations.of("service")?.label, operations.of("service")?.line, operations.busy("service")], ["Stopping…", undefined, true]);
  next.answer();
  await settle();
  assert.equal(operations.of("service"), undefined);
  operations.giveWay("service");
});

test("Try again does what the start says where the same at once would be wrong", async () => {
  const operations = new Operations();
  let runs = 0, asked = 0;
  await operations.run("service", { ...start, again: () => { asked++; } }, async () => { runs++; throw new Error("no"); });
  operations.again("service");
  await settle();
  assert.deepEqual([runs, asked, operations.of("service")?.state], [1, 1, "failed"]);
});

test("Try again can go by how it failed", async () => {
  const operations = new Operations(), seen: unknown[] = [], errors = [new DaemonRefusal("OPERATION_UNKNOWN", "No answer."), new Error("no")];
  for (const error of errors) {
    await operations.run("service", { ...start, again: error => { seen.push(error); } }, async () => { throw error; });
    operations.again("service");
  }
  assert.deepEqual(seen, errors);
});

test("a stop that came too late is taken off the row", async () => {
  const operations = new Operations(), update = work();
  void operations.run("update", start, update.run);
  operations.end("update");
  update.handle.update({ state: "running", way: "leave", label: "Installing…" });
  assert.deepEqual([operations.of("update")?.state, operations.of("update")?.way, operations.of("update")?.label], ["running", "leave", "Installing…"]);
});

test("whoever waits for some of it to end goes on when all of that has, however it ended", async () => {
  const operations = new Operations(), claude = work(), codex = work(), pi = work();
  void operations.run("app:claude", start, claude.run);
  void operations.run("app:codex", start, codex.run);
  void operations.run("app:pi", start, pi.run);
  let over = false;
  const ids = ["app:claude", "app:codex"].map(key => operations.of(key)!.id);
  void operations.over([...ids, 99]).then(() => { over = true; });
  operations.end("app:claude");
  claude.fail(new DaemonRefusal("USAGE_INVALID", "You stopped this.", "CANCELLED"));
  await settle();
  assert.equal(over, false);
  codex.fail(new Error("no network"));
  await settle();
  assert.deepEqual([over, operations.of("app:pi")?.state], [true, "running"]);
  await operations.over([]);
});

test("dismissing touches only a failure", () => {
  const operations = new Operations(), claude = work();
  void operations.run("app:claude", start, claude.run);
  operations.dismiss("app:claude");
  assert.equal(operations.of("app:claude")?.state, "running");
});

test("each kind of operation is counted on the page that shows it", () => {
  for (const [key, pages] of [
    ["app:claude", ["apps"]], ["apps", ["apps"]], ["space:acme", ["home"]], ["spaces", ["home"]], ["taken:acme https://cotal.cloud/api/auth", ["home"]], ["agent:uid", ["home"]], ["cloud", ["home"]], ["service", ["home", "settings"]],
    ["account:https://cotal.cloud/api/auth", ["home", "settings"]], ["fix", ["home", "settings"]], ["move", ["home", "settings"]], ["update", ["settings"]], ["log", ["settings"]], ["name", ["settings"]],
  ] as const) assert.deepEqual([...pagesOf(key)], [...pages], key);
});
