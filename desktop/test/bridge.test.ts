import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { DaemonRefusal } from "../src/model.ts";
import { CLOUD, refused, settle, stage, TAKEN } from "./stage.ts";

test("every request has its own number and hears only its own progress", async context => {
  const it = stage(context), { bridge } = it.app, heard: string[] = [];
  it.replies["agent-app-install"] = undefined;
  const first = bridge.request({ op: "agent-app-install", name: "claude" }, { onEvent: frame => heard.push(`claude ${frame.line}`) });
  const second = bridge.request({ op: "agent-app-install", name: "codex" }, { onEvent: frame => heard.push(`codex ${frame.line}`) });
  const [claude, codex] = it.asked;
  assert.notEqual(claude!.id, codex!.id);
  codex!.tell({ event: "agent-app-progress", line: "one" });
  claude!.tell({ event: "agent-app-progress", line: "two" });
  assert.deepEqual(heard, ["codex one", "claude two"]);
  codex!.answer({ name: "codex" });
  claude!.answer({ name: "claude" });
  assert.deepEqual([await first, await second], [{ name: "claude" }, { name: "codex" }]);
});

test("stopping one request stops only that one", async context => {
  const it = stage(context), { bridge } = it.app, stop = new AbortController();
  it.replies["agent-app-install"] = undefined;
  const first = bridge.request({ op: "agent-app-install", name: "claude" }, { signal: stop.signal });
  void bridge.request({ op: "agent-app-install", name: "codex" });
  stop.abort();
  await assert.rejects(first, error => error instanceof DaemonRefusal && error.native === "CANCELLED");
  assert.deepEqual(it.asked.map(item => item.stopped), [true, false]);
});

test("after Cancel a read is over, also when its answer came first, and a change still tells how it ended", async context => {
  const { reads } = JSON.parse(readFileSync(new URL("./window-stops.json", import.meta.url), "utf8")) as { reads: unknown[] };
  const it = stage(context), { bridge } = it.app;
  let over = 0;
  for (const body of TAKEN) for (const [answer, told] of [[{}, "done"], [refused("UNREACHABLE"), "UNREACHABLE"]] as const) {
    const stop = new AbortController(), read = reads.some(form => isDeepStrictEqual(form, body));
    it.replies[body.op] = undefined;
    const ended = bridge.request(body, { signal: stop.signal }).then(() => "done", (error: unknown) => error === stop.signal.reason ? "over" : error instanceof DaemonRefusal ? error.code : error);
    it.last(body.op).answer(answer);
    stop.abort();
    assert.equal(await ended, read ? "over" : told, JSON.stringify(body));
    if (read) over++;
  }
  assert.equal(over, reads.length * 2, "every read of the app's own list was asked");
});

test("a stop that comes before the app has the request is asked again until it is taken", async context => {
  const it = stage(context), { bridge } = it.app, stop = new AbortController(), invoke = it.invoke.bind(it);
  let early = 2, tries = 0;
  it.invoke = async <T>(command: string, args?: Record<string, unknown>) => {
    if (command === "cancel_request" && (tries++, early-- > 0)) return false as T;
    return invoke<T>(command, args);
  };
  it.replies.setup = undefined;
  const asked = bridge.request({ op: "setup", space: "acme", idp: CLOUD }, { signal: stop.signal });
  asked.catch(() => undefined);
  stop.abort();
  await settle();
  assert.equal(it.last("setup").stopped, false);
  await it.pass(100);
  await it.pass(100);
  assert.equal(it.last("setup").stopped, true);
  await assert.rejects(asked);
  await it.pass(1_000);
  assert.equal(tries, 3, "nothing is asked once the request has ended");
});

test("a command of the app itself has a number too, and stopping it leaves the requests alone", async context => {
  const it = stage(context), { bridge } = it.app, stop = new AbortController();
  it.commands.open_full_access_review = () => new Promise(() => {});
  it.replies["agent-app-install"] = undefined;
  void bridge.request({ op: "agent-app-install", name: "claude" });
  const asked = bridge.command("open_full_access_review", { choice: "allowed", record: "a" }, stop.signal);
  stop.abort();
  await assert.rejects(asked, error => error instanceof DaemonRefusal && error.native === "CANCELLED");
  assert.deepEqual([it.called("open_full_access_review"), it.asked.map(item => item.stopped)], [[{ choice: "allowed", record: "a" }], [false]]);
});

test("a request that was stopped before it was sent is never sent", async context => {
  const it = stage(context), stop = new AbortController();
  stop.abort();
  await assert.rejects(it.app.bridge.request({ op: "setup", space: "acme", idp: CLOUD }, { signal: stop.signal }));
  assert.deepEqual(it.sent("setup"), []);
});

test("an update waits for what is running and holds back reads nobody asked for", async context => {
  const it = stage(context), { bridge } = it.app;
  it.replies.setup = undefined;
  const setup = bridge.request({ op: "setup", space: "acme", idp: CLOUD });
  void bridge.request({ op: "status-watch" }, { background: true });
  let quiet = false;
  const release = bridge.quiet().then(done => { quiet = true; return done; });
  await settle();
  const read = bridge.request({ op: "status" }, { background: true });
  await settle();
  assert.equal(quiet, false, "the setup is still running; the watch is not waited for");
  assert.deepEqual(it.sent("status"), []);
  it.last("setup").answer();
  await setup;
  await settle();
  assert.equal(quiet, true);
  (await release)();
  await read;
  assert.equal(it.sent("status").length, 1, "the read goes out once the update let go");
});

test("an update doesn't wait for a plain list of agent apps, which it ends itself, and waits for the person's own check", async context => {
  const it = stage(context), { bridge } = it.app;
  it.replies["agent-apps"] = undefined;
  void bridge.request({ op: "agent-apps" });
  let quiet = 0;
  void bridge.quiet().then(() => { quiet++; });
  await settle();
  assert.equal(quiet, 1);
  void bridge.request({ op: "agent-apps", refresh: true });
  void bridge.quiet().then(() => { quiet++; });
  await settle();
  assert.equal(quiet, 1);
  it.last("agent-apps").answer({ management: "service", apps: [] });
  await settle();
  assert.equal(quiet, 2);
});

test("an update waits 30 seconds at most", async context => {
  const it = stage(context), { bridge } = it.app;
  it.replies.setup = undefined;
  void bridge.request({ op: "setup", space: "acme", idp: CLOUD });
  let quiet = false;
  void bridge.quiet().then(() => { quiet = true; });
  await it.pass(29_999);
  assert.equal(quiet, false);
  await it.pass(1);
  assert.equal(quiet, true);
});

test("a refusal reaches the window with its codes, its detail and no command to type", async context => {
  const it = stage(context);
  it.replies.install = refused("CONFLICT", { message: "run `cotal daemon uninstall` first", remedy: "run `cotal daemon uninstall`", native: { code: "ANOTHER_INSTALLATION", detail: { owner: { kind: "cli" } } } });
  await assert.rejects(it.app.bridge.request({ op: "install", acceptsPending: true }), error => {
    assert.ok(error instanceof DaemonRefusal);
    assert.deepEqual([error.code, error.native, error.detail], ["CONFLICT", "ANOTHER_INSTALLATION", { owner: { kind: "cli" } }]);
    assert.doesNotMatch(error.message, /cotal daemon/);
    return true;
  });
});
