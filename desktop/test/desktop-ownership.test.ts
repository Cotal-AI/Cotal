import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopOwnershipReader } from "../src/desktop-ownership.ts";

const another = { ownership: { state: "another-installation" } };
const same = { ownership: { state: "same-installation" } };

test("a failed ownership read keeps the last answer", async () => {
  let fails = false;
  let changes = 0;
  const refresh = desktopOwnershipReader(async () => {
    if (fails) throw new Error("ownership unavailable");
    return another;
  }, () => { changes++; });
  await refresh();
  fails = true;
  await refresh();
  assert.equal(refresh.anotherInstallation(), true);
  assert.equal(changes, 1);
});

test("an older ownership answer is ignored after a newer request starts", async () => {
  let resolveOlder!: (answer: typeof another) => void;
  let resolveNewer!: (answer: typeof same) => void;
  const older = new Promise<typeof another>(resolve => { resolveOlder = resolve; });
  const newer = new Promise<typeof same>(resolve => { resolveNewer = resolve; });
  let changes = 0;
  const answers = [older, newer];
  const refresh = desktopOwnershipReader(() => answers.shift()!, () => { changes++; });
  const first = refresh();
  const second = refresh();
  resolveOlder(another);
  await first;
  assert.equal(refresh.anotherInstallation(), undefined);
  assert.equal(changes, 0);
  resolveNewer(same);
  await second;
  assert.equal(refresh.anotherInstallation(), false);
  assert.equal(changes, 1);
});

test("an unknown ownership state is ignored", async () => {
  let answer = another;
  let changes = 0;
  const refresh = desktopOwnershipReader(async () => answer, () => { changes++; });
  await refresh();
  answer = { ownership: { state: "unknown" } };
  await refresh();
  assert.equal(refresh.anotherInstallation(), true);
  assert.equal(changes, 1);
});

// Fix in Connection reads ownership to show what is true now, without the automatic follow-up a settled answer starts: an
// inspection publishes a changed warning as a refresh does, keeps the same generation, and never calls `settled`.
type Inspecting = { inspect?: () => Promise<void>; unknown?: () => boolean };
const malformed = { ownership: { state: "something-else" } };

test("an inspection publishes a changed answer and never calls settled", async () => {
  let answer: Record<string, unknown> = another;
  let changes = 0, settles = 0;
  const refresh = desktopOwnershipReader(async () => answer, () => { changes++; }, () => { settles++; });
  await refresh();
  assert.deepEqual([changes, settles], [1, 1], "a plain read settles");
  const reader = refresh as typeof refresh & Inspecting;
  assert.equal(typeof reader.inspect, "function", "the reader offers an inspection");
  answer = same;
  await reader.inspect!();
  assert.equal(refresh.anotherInstallation(), false);
  assert.deepEqual([changes, settles], [2, 1], "the inspection published the change and did not settle");
});

test("an inspection and a plain read share one generation, so only the latest one publishes", async () => {
  let resolveInspection!: (answer: typeof another) => void;
  const answers: Promise<Record<string, unknown>>[] = [new Promise(resolve => { resolveInspection = resolve; }), Promise.resolve(same)];
  let changes = 0, settles = 0;
  const refresh = desktopOwnershipReader(() => answers.shift()!, () => { changes++; }, () => { settles++; });
  const reader = refresh as typeof refresh & Inspecting;
  assert.equal(typeof reader.inspect, "function", "the reader offers an inspection");
  const inspection = reader.inspect!();
  await refresh();
  resolveInspection(another);
  await inspection;
  assert.equal(refresh.anotherInstallation(), false, "the superseded inspection is ignored");
  assert.deepEqual([changes, settles], [1, 1]);
});

test("a plain read started before an inspection neither publishes nor settles when it completes after it", async () => {
  let resolvePlain!: (answer: Record<string, unknown>) => void;
  const answers: Promise<Record<string, unknown>>[] = [Promise.resolve(another), new Promise(resolve => { resolvePlain = resolve; }), Promise.resolve(same)];
  let changes = 0, settles = 0;
  const refresh = desktopOwnershipReader(() => answers.shift()!, () => { changes++; }, () => { settles++; });
  const reader = refresh as typeof refresh & Inspecting;
  await refresh();
  assert.deepEqual([changes, settles], [1, 1]);
  assert.equal(typeof reader.inspect, "function", "the reader offers an inspection");
  const plain = refresh();
  const inspection = reader.inspect!();
  assert.equal(refresh.confirmed(false), false, "nothing is confirmed while a read is pending");
  await inspection;
  assert.equal(refresh.anotherInstallation(), false, "the inspection's answer is shown");
  resolvePlain(another);
  await plain;
  assert.equal(refresh.anotherInstallation(), false, "the stale plain answer does not publish");
  assert.deepEqual([changes, settles], [2, 1], "the stale plain read neither changed the warning nor settled");
});

test("an unreadable inspection keeps the shown answer but does not confirm this copy runs the service", async () => {
  let answer: Record<string, unknown> = same;
  const refresh = desktopOwnershipReader(async () => answer, () => {});
  const reader = refresh as typeof refresh & Inspecting;
  await refresh();
  assert.equal(refresh.confirmed(false), true, "a readable same-installation answer confirms");
  assert.equal(typeof reader.inspect, "function", "the reader offers an inspection");
  answer = malformed;
  await reader.inspect!();
  assert.equal(refresh.anotherInstallation(), false, "the shown answer stands");
  assert.equal(refresh.confirmed(false), false, "an unreadable answer authorizes nothing");
});

test("an unreadable or rejected inspection leaves the last answer and reports unknown until a read answers", async () => {
  let answer: Record<string, unknown> | Error = another;
  const refresh = desktopOwnershipReader(async () => { if (answer instanceof Error) throw answer; return answer; }, () => {});
  const reader = refresh as typeof refresh & Inspecting;
  assert.equal(typeof reader.unknown, "function", "the reader says whether its last answer was unreadable");
  await refresh();
  assert.equal(reader.unknown!(), false);
  for (const next of [malformed, new Error("rejected")]) {
    answer = next;
    await reader.inspect!();
    assert.equal(refresh.anotherInstallation(), true, "the last readable answer stands");
    assert.equal(reader.unknown!(), true);
  }
  answer = same;
  await reader.inspect!();
  assert.equal(reader.unknown!(), false);
});

test("control: a plain read that answers settles once, and an unreadable one does too", async () => {
  let answer: Record<string, unknown> = same;
  let settles = 0;
  const refresh = desktopOwnershipReader(async () => answer, () => {}, () => { settles++; });
  await refresh();
  answer = malformed;
  await refresh();
  assert.equal(settles, 2);
});
