import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mintLifecycleUid, type ControlReply } from "@cotal-ai/core";
import { MeshAgent } from "@cotal-ai/connector-core";
import { clearOpencode2Launch } from "../src/opencode2-launch.js";
import { bootPlugin2, fakeOpenCode2Context } from "./_boot-plugin.js";

type Invoke = (this: MeshAgent, command: string, args: Record<string, unknown> | undefined,
  options?: { target?: { mode: string }; deadlineMs?: number }) => Promise<ControlReply & { instanceId?: string }>;

async function until(label: string, ready: () => boolean): Promise<void> {
  const end = Date.now() + 8_000;
  while (!ready()) {
    assert.ok(Date.now() < end, `managed wake retry did not reach ${label}`);
    await delay(25);
  }
}

/** Use the stock OpenCode v2 plugin, a scripted Manager reply and the native HTTP wire shape. */
export async function managedWakeYieldRetry(servers: string, space: string, root: string, scenario: "retry" | "replace" = "retry"): Promise<{
  posts: number; refusals: number; accepted: number; idleResults: number;
}> {
  const name = "ManagedWakeRetry";
  const sessionId = "ses_managed_wake_retry";
  const instanceId = mintLifecycleUid();
  const goal = {
    goalId: "w".repeat(43), payload: JSON.stringify({ context: "Complete the managed wake receipt", managedParticipant: true }),
    acceptedAt: Date.now(), deadlineAt: Date.now() + 90_000,
  };
  const expected = { goalId: goal.goalId, status: "blocked" };
  const posts: { id: string; text: string }[] = [];
  const attempts: unknown[] = [];
  const accepted: unknown[] = [];
  let pending = true;
  let nativeEnded = false;
  let holdRetry = false;
  let offeredAfterRefusal = false;
  let historyReads = 0;
  let agent: MeshAgent | undefined;
  let releaseRefusal!: () => void;
  const heldRefusal = new Promise<void>(resolve => { releaseRefusal = resolve; });
  let releaseHistory!: () => void;
  const heldHistory = new Promise<void>(resolve => { releaseHistory = resolve; });
  let recoveringAgent: MeshAgent | undefined;
  let replacementAgent: MeshAgent | undefined;
  const session = `/api/session/${sessionId}`;
  const password = "fixture-only";
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== auth) return res.writeHead(401).end();
    const answer = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.method === "POST" && req.url === "/api/session") return answer({ data: { id: sessionId } });
    if (req.method === "GET" && req.url === session) return answer({ data: { id: sessionId } });
    if (req.method === "GET" && req.url === "/api/session/active") {
      return answer({ data: holdRetry ? { [sessionId]: { type: "running" } } : {} });
    }
    if (req.method === "GET" && req.url === `${session}/message?limit=200&order=desc`) {
      if (nativeEnded) historyReads++;
      if (scenario === "replace") await heldHistory;
      const users = posts.map((post, index) => ({ ...post, type: "user", time: { created: index + 1 } })).reverse();
      const idle = { id: "msg_failed_end", type: "idle", outcome: "failed", time: { created: posts.length + 1 } };
      return answer({ data: nativeEnded ? [idle, ...users] : users, cursor: { next: null } });
    }
    if (req.method === "POST" && req.url === `${session}/prompt`) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      posts.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof posts[number]);
      // The session keeps the message even if this plugin misses its delivery event.
      return res.writeHead(204).end();
    }
    return res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const originalEnv = process.env;
  const proto = MeshAgent.prototype as unknown as { managerInvoke: Invoke };
  const invoke = proto.managerInvoke;
  const contexts: ReturnType<typeof fakeOpenCode2Context>[] = [];
  let dispose: (() => Promise<void>) | void = undefined;
  const boot = async () => {
    const context = fakeOpenCode2Context();
    contexts.push(context);
    return await bootPlugin2(context);
  };
  try {
    process.env = {
      ...Object.fromEntries(Object.entries(originalEnv).filter(([key]) => !key.startsWith("COTAL_"))),
      COTAL_NAME: name, COTAL_ID: name.toLowerCase(), COTAL_SERVERS: servers, COTAL_SPACE: space,
      COTAL_LIFECYCLE_UID: mintLifecycleUid(), COTAL_MANAGER_INSTANCE: instanceId,
      COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      COTAL_OPENCODE_VERSION: "2.4.3", COTAL_OPENCODE_SESSION_STATE: join(root, `managed-wake-yield-${scenario}.json`),
      OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: password,
    };
    proto.managerInvoke = async function (command, args, options) {
      if (this.config.name !== name || (command !== "turn-pending" && command !== "turn-yield")) return invoke.call(this, command, args, options);
      assert.equal(options?.target?.mode, "self");
      agent = this;
      if (command === "turn-pending") {
        if (scenario === "replace" && recoveringAgent && this !== recoveringAgent && options?.deadlineMs === 2_000) {
          replacementAgent = this;
        }
        if (pending && attempts.length === 1 && options?.deadlineMs !== 2_000) offeredAfterRefusal = true;
        return { ok: true, instanceId, data: { turns: pending ? [goal] : [], notices: true } };
      }
      attempts.push(args);
      if (scenario === "replace") {
        assert.equal(this, replacementAgent, "only the replacement agent may yield the recovered result");
        assert.deepEqual(args, expected);
        assert.ok(pending, "only one result may be accepted for the original goal");
        pending = false;
        accepted.push(args);
        return { ok: true, instanceId, data: { goalId: goal.goalId, state: "succeeded" } };
      }
      if (attempts.length === 1) {
        await heldRefusal;
        holdRetry = true;
        return { ok: false, code: "unavailable", error: "fixture refuses the first recovered yield" };
      }
      assert.deepEqual(args, expected);
      assert.ok(pending && offeredAfterRefusal, "the result must follow a fresh offer of the original goal");
      pending = false;
      accepted.push(args);
      return { ok: true, instanceId, data: { goalId: goal.goalId, state: "succeeded" } };
    };

    dispose = await boot();
    assert.ok(dispose, "initial managed plugin did not start");
    await until("the first native POST", () => posts.length > 0);
    assert.equal(posts.length, 1);
    assert.ok(posts[0]?.id && posts[0].text.includes(goal.goalId));
    nativeEnded = true;
    contexts.at(-1)?.end();
    await dispose();
    dispose = undefined;
    assert.deepEqual(attempts, [], "the old plugin had not seen a native end");

    dispose = await boot();
    assert.ok(dispose, "replacement managed plugin did not start");
    if (scenario === "replace") {
      await until("the first agent's held recovery history read", () => historyReads > 0);
      assert.deepEqual(attempts, []);
      assert.ok(agent);
      recoveringAgent = agent;
      contexts.at(-1)?.end();
      await dispose();
      dispose = undefined;

      const readsBeforeReplacement = historyReads;
      dispose = await boot();
      assert.ok(dispose, "second recovering plugin did not start");
      await until("the second agent confirming the same goal", () => replacementAgent !== undefined);
      // The second agent must enter recovery before we release the stopped agent's read.
      await until("the second agent reading history while the first history answer is held", () => historyReads > readsBeforeReplacement);
      assert.deepEqual(attempts, []);
      releaseHistory();
      await until("the second agent settling the goal", () => accepted.length === 1 && replacementAgent?.activeTurnCount() === 0);
      assert.deepEqual(attempts, [expected]);
      assert.deepEqual(accepted, [expected]);
      assert.equal(posts.length, 1, "replacement recovery must not POST another prompt");
      return { posts: posts.length, refusals: attempts.length - accepted.length, accepted: accepted.length,
        idleResults: attempts.filter((result) => (result as { status?: unknown } | undefined)?.status === "done").length };
    }
    await until("the recovered yield waiting for its answer", () => attempts.length > 0);
    // Keep the first answer held while the overlapping startup drives can reach native history.
    await delay(50);
    console.log(`managed wake recoveries before first answer: ${historyReads}`);
    assert.equal(historyReads, 1, "one managed wake recovery may start before its first answer");
    assert.ok(agent);
    const current = agent;
    await current.setStatus("working");
    await current.setStatus("idle");
    // The automatic yield is fire-and-forget; let it reach the responder before releasing the refusal.
    await delay(0);
    assert.deepEqual(attempts, [expected], "an unrelated idle must not yield done while the recovered result awaits its answer");
    releaseRefusal();
    await until("the refused recovered yield and unsurfacing", () => attempts.length === 1 && agent?.peekPendingTurns(true)?.goalIds[0] === goal.goalId);
    assert.deepEqual(attempts, [expected]);
    assert.ok(historyReads > 0);
    assert.deepEqual(accepted, []);
    await current.setStatus("working");
    await current.setStatus("idle");
    assert.deepEqual(attempts, [expected], "an unrelated idle must not produce a result while the goal is unsurfaced");

    const readsBeforeRetry = historyReads;
    holdRetry = false;
    const pull = () => (current as unknown as { pollTurns(): Promise<void> }).pollTurns();
    await pull();
    await until("the kept result", () => accepted.length === 1);
    await pull();
    await until("the settled goal leaving the connector", () => current.activeTurnCount() === 0);
    await current.setStatus("working");
    await current.setStatus("idle");
    assert.deepEqual(attempts, [expected, expected], "one refusal and one retry, with the same result");
    assert.deepEqual(accepted, [expected]);
    assert.ok(historyReads > readsBeforeRetry, "the retry must recover the same native message again");
    assert.equal(posts.length, 1, "recovering the original native message must not POST another prompt");
    const idleResults = attempts.filter((result) => (result as { status?: unknown } | undefined)?.status === "done").length;
    return { posts: posts.length, refusals: attempts.length - accepted.length, accepted: accepted.length, idleResults };
  } finally {
    releaseRefusal();
    releaseHistory();
    for (const context of contexts) context.end();
    try { await dispose?.(); }
    finally {
      proto.managerInvoke = invoke;
      clearOpencode2Launch();
      process.env = originalEnv;
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }
}
