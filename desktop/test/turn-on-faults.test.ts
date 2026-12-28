import assert from "node:assert/strict";
import { test } from "node:test";
import { account, connected, host, listed, refused, settle, silent, started, working, type Stage } from "./stage.ts";

const row = (it: Stage) => it.app.home.get().rows.find(row => row.space === "launch")!;
const open = (context: Parameters<typeof started>[0]) => started(context, working({ account: account([connected("acme")], { sub: "ada" }) }), it => {
  it.replies.spaces = { spaces: [listed("acme"), listed("launch", "Launch week")] };
});

test("a plain refusal after a confirmed retry takes the place of Check again", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = refused("OPERATION_UNKNOWN");
  await spaces.add(row(it));
  operations.again("space:launch");
  await settle();
  assert.equal(spaces.get().questions.launch?.kind, "add");
  it.replies.setup = refused("OPERATION_FAILED", { message: "This space refused the connection." });
  await spaces.addAgain(row(it));
  assert.equal(it.sent("setup").length, 2);
  assert.equal(operations.of("space:launch")?.state, "failed");
  assert.deepEqual([row(it).group, row(it).fix?.label], ["other", undefined]);
});

test("an uncertain turn-on waits for a status answer after setup", async context => {
  const it = await open(context), { spaces, operations } = it.app;
  it.replies.setup = undefined;
  const adding = spaces.add(row(it));
  await settle();
  const here = working({ account: account([connected("acme"), connected("launch")], { sub: "ada" }), managers: [host("acme"), host("launch")] });
  await it.say(here);
  it.status = silent();
  it.last("setup").answer(refused("OPERATION_UNKNOWN"));
  await adding;
  const shown = () => [operations.of("space:launch")?.unseen, spaces.get().attempts.launch?.kind, spaces.added];
  assert.deepEqual(shown(), [true, "add", undefined]);
  await it.say(here);
  assert.deepEqual(shown(), [undefined, undefined, "launch"]);
});
