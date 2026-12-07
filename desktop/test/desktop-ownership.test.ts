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
