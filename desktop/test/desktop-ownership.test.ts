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

// Fix in Connection's unknown-owner prompt goes when a later ownership read answers validly, so the reader says when a current read
// answers with this copy, no record, or another copy, even when the warning does not flip; a failed, unreadable or superseded read
// says nothing. A press while a read is out waits on that read: `latest` starts no read and settles as that read does.
type Answering = { latest?: () => Promise<void> };
const notRecorded = { ownership: { state: "not-recorded" } };
/** The reader with its fourth argument, told when a current read answers validly; called this way so the file builds before it exists. */
const answeringReader = desktopOwnershipReader as unknown as (read: () => Promise<Record<string, unknown>>, changed: () => void, settled: () => void,
  answered: () => void) => ReturnType<typeof desktopOwnershipReader>;

test("every current valid answer is reported, also when the warning does not flip, and an unreadable or failed one is not", async () => {
  let answer: Record<string, unknown> | Error = malformed;
  let answers = 0, changes = 0;
  const read = async () => { if (answer instanceof Error) throw answer; return answer; };
  const refresh = answeringReader(read, () => { changes++; }, () => {}, () => { answers++; });
  await refresh();
  assert.equal(answers, 0, "an unreadable answer is not an answer");
  answer = new Error("rejected");
  await refresh();
  assert.equal(answers, 0, "a failed read is not an answer");
  answer = same;
  await refresh();
  assert.equal(refresh.anotherInstallation(), false);
  assert.deepEqual([answers, changes], [1, 1], "unknown, then this copy: reported");
  answer = malformed;
  await (refresh as typeof refresh & Inspecting).inspect!();
  answer = notRecorded;
  await (refresh as typeof refresh & Inspecting).inspect!();
  assert.deepEqual([answers, changes], [2, 1], "unknown, then no record, with the warning already false: reported without a flip");
  answer = another;
  await refresh();
  assert.deepEqual([answers, changes], [3, 2], "another copy: reported");
});

test("a superseded read reports nothing, and only the current one does", async () => {
  let resolveOlder!: (answer: Record<string, unknown>) => void;
  const answers: Promise<Record<string, unknown>>[] = [new Promise(resolve => { resolveOlder = resolve; }), Promise.resolve(same)];
  let reported = 0;
  const refresh = answeringReader(() => answers.shift()!, () => {}, () => {}, () => { reported++; });
  const older = refresh();
  await refresh();
  assert.equal(reported, 1, "the current read reported");
  resolveOlder(another);
  await older;
  assert.equal(reported, 1, "the superseded read reported nothing");
  assert.equal(refresh.anotherInstallation(), false);
});

test("latest waits on the read that is out, starts none, and that read settles as it would without it", async () => {
  let resolveStartup!: (answer: Record<string, unknown>) => void;
  let reads = 0, settles = 0;
  const refresh = desktopOwnershipReader(() => { reads++; return new Promise(resolve => { resolveStartup = resolve; }); }, () => {}, () => { settles++; });
  const reader = refresh as typeof refresh & Inspecting & Answering;
  assert.equal(typeof reader.latest, "function", "the reader can wait on the read that is out");
  const startup = refresh();
  let done = false;
  const waited = reader.latest!().then(() => { done = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual([reads, done], [1, false], "no second read, and the wait is still on the read that is out");
  resolveStartup(malformed);
  await startup; await waited;
  assert.deepEqual([reads, settles, done], [1, 1, true], "one read, settled once by its own follow-up");
  assert.equal(reader.unknown!(), true, "the waited read's unreadable answer is what the press then reads");
});

test("latest with no read out returns at once and starts none", async () => {
  let reads = 0;
  const refresh = desktopOwnershipReader(async () => { reads++; return same; }, () => {});
  const reader = refresh as typeof refresh & Answering;
  assert.equal(typeof reader.latest, "function", "the reader can wait on the read that is out");
  await reader.latest!();
  assert.equal(reads, 0);
});

// A check waiting on the read that is out is released when that read ends, even if what the reader calls on its answer throws:
// otherwise Fix in Connection would stay on its progress line.
for (const throwing of ["changed", "valid", "settled"] as const) {
  test(`a waiting check is released when the current read ends, even if ${throwing} throws`, async () => {
    let resolve!: (answer: Record<string, unknown>) => void;
    const boom = (name: string) => () => { if (name === throwing) throw new Error(`${name} failed`); };
    const refresh = answeringReader(() => new Promise(r => { resolve = r; }), boom("changed"), boom("settled"), boom("valid"));
    const reader = refresh as typeof refresh & Answering;
    const read = refresh().catch(() => {});
    let released = false;
    const waited = reader.latest!().then(() => { released = true; });
    resolve(another);
    await read;
    await Promise.race([waited, new Promise<void>(r => setTimeout(r, 50))]);
    assert.equal(released, true, "the waiting check is released");
  });
}
