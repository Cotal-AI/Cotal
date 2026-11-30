import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { setImmediate as tick, setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { AgentAppOperations, type AgentAppRequester } from "../daemon/agent-app-operations.js";
import { checkedDeviceApproval } from "../daemon/agent-app-approval.js";
import { agentAppSessionFrames } from "../daemon/agent-app-session-frames.js";
import { runNativeAgentAppSession } from "../daemon/agent-app-native-session.js";
import { decodeAgentAppSessionRequest } from "../daemon/agent-app-session-request.js";
import { createAgentAppRequest } from "../daemon/agent-app-request.js";

const remote = { kind: "manager", caller: "owner", instance: "manager-a" } as const;
const others: AgentAppRequester[] = [
  { ...remote, caller: "other" }, { ...remote, instance: "manager-b" }, { kind: "native", session: "owner" },
];

test("the native host only installs a third-party app after confirmation for its current declaration", async () => {
  const native = { kind: "native", session: "confirmation-test" } as const;
  const confirmation = "a".repeat(64);
  const row = { name: "third-party", title: "Third-party app", maker: "Fixture Maker", state: "missing",
    package: "custom-extension", install: { source: "example.invalid", address: "https://example.invalid/install.sh", confirmation }, update: { state: "unknown" } } as const;
  let installs = 0;
  const host = createAgentAppRequest({
    list: async () => ({ management: "local", apps: [row] }),
    install: async () => { installs++; return { app: { ...row, state: "installed" } }; },
  });
  for (const raw of [{ op: "install", app: row.name }, { op: "install", app: row.name, confirmation: "b".repeat(64) }]) {
    const request = decodeAgentAppSessionRequest(raw);
    assert.ok(request);
    const result = await host.request(request, native);
    assert.equal(result.kind, "refusal", "unconfirmed or stale disclosure must not start a third-party install");
    assert.equal(installs, 0);
  }
  const confirmed = decodeAgentAppSessionRequest({ op: "install", app: row.name, confirmation });
  assert.ok(confirmed);
  assert.equal((await host.request(confirmed, native)).kind, "operation");
  await tick();
  assert.equal(installs, 1);
});

test("Manager rows do not certify a legacy local sign-in or allow a third-party installer", async () => {
  const host = createAgentAppRequest({
    list: async () => ({ management: "service", apps: [
      { name: "claude", title: "Claude Code", state: "signed-in", signIn: true, update: { state: "unknown" } },
      { name: "third-party", title: "Third-party app", state: "missing", package: "custom-extension", install: { source: "example.invalid" }, update: { state: "unknown" } },
    ] }),
    install: async () => assert.fail("unverified install reached the maker"),
  });
  const rows = await host.request({ op: "list" }, remote);
  assert.equal(rows.kind, "list");
  assert.equal(rows.apps[0]?.state, "installed");
  assert.ok(!Object.hasOwn(rows.apps[0]!, "auth"));
  assert.deepEqual(rows.apps[1]?.actions, []);
  const attempt = await host.request({ op: "install", app: "third-party" }, remote);
  assert.equal(attempt.kind, "refusal");
  assert.equal(attempt.reason.code, "unsupported");
});

test("only the original caller and exact Manager instance can read, answer or cancel", async () => {
  const ops = new AgentAppOperations<string, string, string>();
  const sent: string[] = [];
  let done!: () => void;
  const waiting = new Promise<void>(resolve => { done = resolve; });
  let openPrompt!: () => void;
  const started = ops.start(remote, "claude", 2_000, async work => {
    openPrompt = () => work.approval("approval-page", Date.now() + 1_000,
      { valid: code => /^fixture-[A-Z]{4}$/.test(code), send: code => { sent.push(code); return true; } });
    openPrompt();
    await waiting;
    return { state: "succeeded" };
  })!;
  await tick();
  assert.deepEqual(ops.read(remote, started.operationId)?.events, [{ seq: 1, event: "approval-page" }]);
  for (const other of others) {
    assert.equal(ops.read(other, started.operationId), undefined);
    assert.equal(ops.cancel(other, started.operationId), undefined);
    assert.equal(ops.answer(other, started.operationId, "fixture-TEST"), false);
  }
  assert.equal(ops.answer(remote, started.operationId, "https://example.invalid/callback?code=fixture-TEST"), false);
  assert.equal(ops.answer(remote, started.operationId, "fixture-TEST\n"), false);
  assert.equal(ops.answer(remote, started.operationId, "fixture-TEST"), true);
  openPrompt();
  assert.equal(ops.answer(remote, started.operationId, "fixture-TEST"), false);
  assert.deepEqual(sent, ["fixture-TEST"]);
  assert.deepEqual(ops.read(remote, started.operationId)?.events, []);
  done();
  await tick();
  assert.equal(ops.read(remote, started.operationId)?.state, "succeeded");
  assert.ok(!JSON.stringify(ops.read(remote, started.operationId)).includes("fixture-TEST"));
});

test("an approval is purged on expiry, cancellation and completion", async () => {
  for (const terminal of ["expiry", "cancel", "complete"] as const) {
    const ops = new AgentAppOperations<string, string, string>();
    let done!: () => void;
    const running = new Promise<void>(resolve => { done = resolve; });
    const started = ops.start(remote, "codex", 2_000, async work => {
      work.event("started");
      work.approval("approval-page", Date.now() + (terminal === "expiry" ? 35 : 1_000), {
        valid: () => true, send: () => assert.fail("expired answer reached the child"),
      });
      work.event("waiting");
      await running;
      return { state: work.signal.aborted ? "cancelled" : "succeeded" };
    })!;
    await tick();
    assert.deepEqual(ops.read(remote, started.operationId)?.events.map(item => item.event), ["started", "approval-page", "waiting"]);
    if (terminal === "expiry") await pause(60);
    if (terminal === "cancel") ops.cancel(remote, started.operationId);
    if (terminal === "complete") { done(); await tick(); }
    assert.deepEqual(ops.read(remote, started.operationId)?.events.map(item => item.event), ["started", "waiting"]);
    assert.equal(ops.answer(remote, started.operationId, "fixture-TEST"), false);
    done();
    await tick();
  }
});

test("progress windows are bounded and cancellation does not release an unsettled mutation", async () => {
  const ops = new AgentAppOperations<string, string, string>(120_000, 2, 2);
  const native = { kind: "native", session: "session-a" } as const;
  let done!: () => void;
  let signal!: AbortSignal;
  const waiting = new Promise<void>(resolve => { done = resolve; });
  const started = ops.start(native, "claude", 2_000, async work => {
    signal = work.signal;
    work.event("Starting");
    work.event("Waiting");
    work.event("Checking");
    await waiting;
    return { state: work.signal.aborted ? "cancelled" : "failed" };
  })!;
  await tick();
  assert.deepEqual(ops.read(native, started.operationId)?.events.map(item => item.seq), [2, 3]);
  assert.equal(ops.read(native, started.operationId)?.lostBefore, 2);
  assert.deepEqual(ops.read(native, started.operationId, 2)?.events, [{ seq: 3, event: "Checking" }]);
  const otherNative = { ...native, session: "session-b" };
  assert.equal(ops.read(otherNative, started.operationId), undefined);
  ops.disconnect(otherNative);
  assert.equal(signal.aborted, false);
  assert.equal(ops.cancel(native, started.operationId)?.state, "running");
  assert.equal(signal.aborted, true);
  assert.equal(ops.start(native, "codex", 2_000, async () => ({ state: "succeeded" })), undefined);
  done();
  await tick();
  assert.equal(ops.read(native, started.operationId)?.state, "cancelled");
  assert.ok(ops.start(native, "codex", 2_000, async () => ({ state: "succeeded" })));
});

test("expiry aborts the worker and retained handles expire without reporting success", async () => {
  const ops = new AgentAppOperations<string, string, string>(100, 2, 2);
  const started = ops.start(remote, "claude", 10, async ({ signal }) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { state: "cancelled" };
  })!;
  await pause(25);
  assert.equal(ops.read(remote, started.operationId)?.state, "expired");
  await pause(150);
  assert.equal(ops.read(remote, started.operationId), undefined);
});

test("a cancellation request does not hide uncertainty about the mutation", async () => {
  const ops = new AgentAppOperations<string, string, string>();
  const started = ops.start(remote, "claude", 2_000, async ({ signal }) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { state: "unknown" };
  })!;
  await tick();
  ops.cancel(remote, started.operationId);
  await tick();
  assert.equal(ops.read(remote, started.operationId)?.state, "unknown");
});

test("maker device approval only retains the exact public URL and code", () => {
  const declaration = { host: "maker.example", pathname: "/device", userCode: /[A-Z]{4}-[A-Z]{4}/ };
  const url = "https://maker.example/device", userCode = "ABCD-EFGH";
  assert.deepEqual(checkedDeviceApproval(declaration, { url, userCode, deviceId: "never relay" }), { url, userCode });
  for (const invalid of ["http://maker.example/device", "https://maker.example:443/device", "https://maker.example.evil/device", "https://evil@maker.example/device", `${url}/`, `${url}#`, `${url}?`, `${url}?code=${userCode}`, "https://maker.example/other/../device"]) {
    assert.equal(checkedDeviceApproval(declaration, { url: invalid, userCode }), undefined);
  }
  assert.equal(checkedDeviceApproval(declaration, { url, userCode: `${userCode}-EXTRA` }), undefined);
  const queryDeclaration = { ...declaration, codeQuery: "user_code" };
  assert.deepEqual(checkedDeviceApproval(queryDeclaration, { url: `${url}?user_code=${userCode}`, userCode }), { url: `${url}?user_code=${userCode}`, userCode });
  for (const invalid of [url, `${url}?user_code=REDA-CTED`, `${url}?user_code=${userCode}&user_code=${userCode}`]) {
    assert.equal(checkedDeviceApproval(queryDeclaration, { url: invalid, userCode }), undefined);
  }
});

test("the app-owned pipe preserves frame ordering and bounds invalid requests without echoing them", async () => {
  const read = async (chunks: Buffer[], max = 32) => {
    async function* input() { yield* chunks; }
    const frames: unknown[] = [];
    for await (const frame of agentAppSessionFrames(input(), max)) frames.push(frame);
    return frames;
  };
  const ready = Buffer.from('{"text":"é"}\n{"op":"read"}\n');
  const split = ready.indexOf(0xc3) + 1;
  assert.deepEqual(await read([ready.subarray(0, split), ready.subarray(split)]), [{ text: "é" }, { op: "read" }]);
  assert.deepEqual(await read([Buffer.from("0\n1\n2\n")], 1), [0, 1, 2]);
  await assert.rejects(read([Buffer.from("123"), Buffer.from("4\n")], 3), { message: "The agent app request is too large." });
  await assert.rejects(read([Buffer.from('"incomplete')]), { message: "The agent app request ended before the frame was complete." });
  await assert.rejects(read([Buffer.from([34, 0xff, 34, 10])]), { message: "The agent app request is invalid." });
  await assert.rejects(read([Buffer.from("private_fixture_value\n")]), { message: "The agent app request is invalid." });
});

test("each native pipe has its own requester and disconnects it on EOF or lost output", async () => {
  const saved: AgentAppRequester[] = [];
  const closed: AgentAppRequester[] = [];
  const host = {
    decode: (value: unknown) => typeof value === "string" ? value : undefined,
    request: async (request: string, caller: AgentAppRequester) => {
      saved.push(caller);
      if (request === "fail") throw new Error("private_fixture_value");
      return { state: "checked" };
    },
    disconnect: (caller: AgentAppRequester) => { closed.push(caller); },
  };
  const input = new PassThrough(), output = new PassThrough();
  let replies = "";
  output.on("data", bytes => { replies += String(bytes); });
  const session = runNativeAgentAppSession(input, output, host);
  input.write('{"v":1,"id":"1","request":"read"}\n{"v":1,"id":"2","request":"fail"}\n{"v":1,"id":"3","request":"read","session":"forged"}\n');
  await tick();
  input.end();
  await session;
  assert.deepEqual(replies.trim().split("\n").map(line => JSON.parse(line)), [
    { v: 1, id: "1", ok: true, result: { state: "checked" } },
    { v: 1, id: "2", ok: false, error: "unconfirmed" },
    { v: 1, id: null, ok: false, error: "bad-request" },
  ]);
  assert.ok(saved[0]);
  assert.equal(saved[0], saved[1]);
  assert.deepEqual(closed, [saved[0]]);
  const nextInput = new PassThrough(), nextOutput = new PassThrough();
  const next = runNativeAgentAppSession(nextInput, nextOutput, host);
  nextOutput.destroy();
  await next;
  assert.equal(nextInput.destroyed, true);
  assert.notDeepEqual(closed[0], closed[1]);
  assert.equal(closed.length, 2);
});

test("EOF cancels a retained native operation after the start reply", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const ops = new AgentAppOperations<string, string, string>();
  let operationSignal: AbortSignal | undefined;
  const received = new Promise<void>(resolve => output.once("data", () => resolve()));
  const session = runNativeAgentAppSession(input, output, {
    decode: decodeAgentAppSessionRequest,
    request: async (_req, scope) => ops.start(scope, "claude", 2_000, async ({ signal }) => {
      operationSignal = signal;
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { state: "cancelled" };
    }),
    disconnect: scope => ops.disconnect(scope),
  });
  input.write('{"v":1,"id":"1","request":{"op":"install","app":"claude"}}\n');
  await received;
  assert.equal(operationSignal?.aborted, false);
  input.end();
  await session;
  assert.equal(operationSignal?.aborted, true);
});

test("native app requests name one command and never supply a caller, path or redirect", () => {
  for (const op of ["install", "update", "remove", "sign-in", "sign-out", "switch"]) {
    const request = { op, app: "codex" };
    assert.deepEqual(decodeAgentAppSessionRequest(request), request);
    assert.equal(decodeAgentAppSessionRequest({ ...request, path: "/other" }), undefined);
    assert.equal(decodeAgentAppSessionRequest({ ...request, app: "codex\n" }), undefined);
  }
  assert.equal(decodeAgentAppSessionRequest({ op: "list", session: "other" }), undefined);
  assert.equal(decodeAgentAppSessionRequest({ op: "operation", operationId: "a", after: 2 ** 53 }), undefined);
  assert.equal(decodeAgentAppSessionRequest({ op: "operation", operationId: "a\n" }), undefined);
  assert.deepEqual(decodeAgentAppSessionRequest({ op: "operation", operationId: "a", after: 0 }), { op: "operation", operationId: "a", after: 0 });
  for (const code of ["https://example.invalid/callback", "fixture\n", "", "✨"])
    assert.equal(decodeAgentAppSessionRequest({ op: "answer", operationId: "a", code }), undefined);
  const fixture = { op: "answer", operationId: "a", code: "fixture-TEST" };
  assert.deepEqual(decodeAgentAppSessionRequest(fixture), fixture);
});
