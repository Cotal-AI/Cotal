/** Connected command-hook acceptance on the personal-native auth fixture. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { SignJWT } from "jose";
import { CotalEndpoint, type AgentPrompt, type EpPrincipal, type PromptsOutput, type PromptState } from "@cotal-ai/core";
import type { createAppHost } from "../../../extensions/connector-claude-code/src/app-host.js";
import { bindPersonalSession, readPersonalBinding } from "../../../extensions/connector-claude-code/src/native-binding.js";
import { nativeSocketPath, openWakeFeed, wakeSocketPath } from "../../../extensions/connector-claude-code/src/wake-feed.js";
import { personalRoutes } from "../../../extensions/connector-claude-code/src/personal-hook-routes.js";

type Host = ReturnType<typeof createAppHost>;
type Connection = NonNullable<Awaited<ReturnType<Host["find"]>>>;
interface Fixture {
  a: Connection;
  b: Connection;
  owner: string;
  uid: string;
  space: string;
  servers: string;
  sentinelCreds: string;
  idpUrl: string;
  exchange: string;
  privateKey: KeyObject;
}

function hook(event: Record<string, unknown>, root: string, signal?: AbortSignal): Promise<string> {
  const path = join(import.meta.dirname, "../../../extensions/connector-claude-code/dist/hook.cjs");
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path], { env, signal, stdio: ["pipe", "pipe", "pipe"] });
    let output = "", errors = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => { output += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { errors += text; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(output) : reject(new Error(`Claude hook exited ${code}: ${errors}`)));
    child.stdin.end(JSON.stringify(event));
  });
}

async function openOwner(o: Fixture): Promise<CotalEndpoint> {
  const origin = new URL(o.idpUrl).origin;
  const now = Math.floor(Date.now() / 1000);
  const idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "personal-fixture" })
    .setIssuer(origin).setAudience(origin).setSubject("personal-fixture-human").setIssuedAt(now).setExpirationTime(now + 600)
    .sign(o.privateKey);
  const exchange = await fetch(o.exchange, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ idpToken, actor: "cli", ttlSec: 600 }) });
  assert(exchange.ok, `fixture owner exchange returned ${exchange.status}`);
  const { token } = await exchange.json() as { token: string };
  assert(token);
  const endpoint = new CotalEndpoint({ space: o.space, servers: o.servers, bearer: token, sentinelCreds: o.sentinelCreds,
    lifecycleUid: o.uid, channels: [], consume: false, registerPresence: false, watchChannels: false, watchPresence: true,
    card: { owner: o.owner, actor: "cli", name: "cli", kind: "agent" } });
  endpoint.on("error", () => {});
  try { await endpoint.start(); return endpoint; }
  catch (error) { await endpoint.stop().catch(() => {}); throw error; }
}

function promptCalls(owner: CotalEndpoint, connection: Connection) {
  const { owner: target, actor } = connection.config.userAuth!;
  const principal: EpPrincipal = { owner: target, actor, uid: connection.config.lifecycleUid!, runtimeId: connection.agent.ep.runtimeId };
  const call = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
    const response = await owner.callPrincipal({ endpoint: "agent", principal, command, authority: "owner", args, deadlineMs: 5_000 });
    if (!response.ok) throw new Error(`${command}: ${response.error.code} ${response.error.message}`);
    return response.data as T;
  };
  return {
    list: () => call<PromptsOutput>("prompts", {}),
    read: (id: string) => call<{ prompt: AgentPrompt }>("prompt", { id }),
    answer: (prompt: AgentPrompt, option: string, fields: Record<string, unknown> = {}) =>
      call<{ state: PromptState }>("prompt-answer", { id: prompt.id, digest: prompt.digest, option, ...fields }),
  };
}

async function until<T>(read: () => Promise<T | undefined>, message: string): Promise<T> {
  const end = Date.now() + 10_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await wait(50);
  } while (Date.now() < end);
  throw new Error(message);
}

async function sendUnproven(path: string, event: Record<string, unknown>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path, () => socket.end(`${JSON.stringify({ op: "native", event })}\n`));
    socket.setTimeout(2_000, () => socket.destroy());
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET" && error.code !== "EPIPE") reject(error);
    });
    socket.resume();
    socket.once("close", () => resolve());
  });
}

async function checkPrompts(o: Fixture, root: string, observed: Record<string, unknown>[]): Promise<void> {
  const owner = await openOwner(o);
  const script = new AbortController();
  const base = { session_id: "native-a", transcript_path: join(root, "native-a.jsonl"), cwd: root };
  const event = (name: string, payload: Record<string, unknown> = {}) => ({ ...base, hook_event_name: name, ...payload });
  const run = (name: string, payload?: Record<string, unknown>) => hook(event(name, payload), root, script.signal);
  const calls = promptCalls(owner, o.a);
  const legacy = nativeSocketPath(wakeSocketPath(process.pid));
  const control = personalRoutes(base.session_id, base.transcript_path)[0]?.endpoint.path;
  assert(control, "the explicitly bound host announced an authenticated hook route");
  const permission = { tool_name: "Bash", tool_input: { command: "printf PRIVATE_TOOL_INPUT" } };
  const started = observed.length;
  const next = async () => {
    const summary = await until(async () => (await calls.list()).open.find((p) => p.state.kind === "open"), "no connected prompt opened");
    return (await calls.read(summary.id)).prompt;
  };
  try {
    assert.equal(await run("UserPromptSubmit", { prompt: "PRIVATE_PROMPT" }), "");
    assert.equal(await run("PreToolUse", permission), "");
    for (const socket of [legacy, control]) await sendUnproven(socket, event("PermissionRequest", permission));
    assert.equal((await calls.list()).open.length, 0, "an unproven local frame cannot open a prompt");

    const decision = run("PermissionRequest", permission);
    void decision.catch(() => {});
    const pending = await next();
    assert.equal(pending.content.kind, "permission");
    assert.deepEqual(pending.content.subject, { type: "tool", name: "Bash", cwd: root, input: { kind: "shown", value: permission.tool_input } });
    assert.equal((await promptCalls(owner, o.b).list()).open.length, 0, "the other session did not receive the hold");
    assert.equal(await run("Notification", { notification_type: "permission_prompt" }), "");
    for (const socket of [legacy, control]) {
      for (const name of ["PostToolBatch", "Stop", "SessionEnd"])
        await sendUnproven(socket, event(name, { tool_calls: [permission] }));
    }
    assert.equal((await calls.read(pending.id)).prompt.state.kind, "open", "unproven lifecycle cannot settle a held prompt or end its session");

    const holdMs = 180_000;
    assert.equal(await Promise.race([decision.then(() => "exited"), wait(holdMs, "held", { signal: script.signal })]), "held");
    const denied = await calls.answer(pending, "deny", { note: "Fixture refusal" });
    assert(denied.state.kind === "sent" && denied.state.delivery === "delivered");
    assert.equal(await decision, '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Fixture refusal"}}}\n');
    assert.deepEqual(await calls.answer(pending, "deny", { note: "Fixture refusal" }), denied);
    assert.equal(await run("StopFailure", { error: "rate_limit" }), "");
    console.log("  ✓ a connected permission waited three minutes, rejected unproven events and printed one denial");

    const questions = [{ question: "Take which route?", header: "Route", options: [
      { label: "North", description: "Take the north route" }, { label: "South", description: "Take the south route" },
    ], multiSelect: false }];
    const question = run("PermissionRequest", { tool_name: "AskUserQuestion", tool_input: { questions } });
    void question.catch(() => {});
    const form = await next();
    assert.equal(form.content.kind, "question");
    const reply = await calls.answer(form, "submit", { values: { q0: "South" } });
    assert(reply.state.kind === "sent" && reply.state.delivery === "delivered");
    assert.deepEqual((await question).trim().split("\n").map((line) => JSON.parse(line)), [{ hookSpecificOutput: {
      hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { questions, answers: { "Take which route?": "South" } } },
    } }]);
    assert.equal(await run("PostToolBatch", { tool_calls: [{ tool_name: "AskUserQuestion", tool_input: { questions } }] }), "");
    assert.equal((await calls.list()).open.length, 0, "authenticated batch evidence settles the question");
    assert.equal(await run("SessionEnd"), "");
    assert.deepEqual(observed.slice(started).map((row) => row.hook_event_name),
      ["UserPromptSubmit", "PreToolUse", "Notification", "StopFailure", "PostToolBatch", "SessionEnd"]);
    assert.equal(observed.find((row) => row.hook_event_name === "StopFailure")?.error, "rate_limit");
    assert(!JSON.stringify(observed).includes("PRIVATE_"));
    console.log("  ✓ a connected AskUserQuestion received one native answer and lifecycle metadata stayed unchanged");
  } finally {
    script.abort();
    await owner.stop();
  }
}

export async function connectedPromptFeed(host: Host, root: string) {
  assert.equal(process.platform, "linux");
  const old = process.env.TMPDIR;
  process.env.TMPDIR = root;
  const observed: Record<string, unknown>[] = [];
  const restore = () => { if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old; };
  const feed = await openWakeFeed(process.pid).catch((error: unknown) => { restore(); throw error; });
  feed.onNative(async (event, proven) => {
    await host.nativeEvent(event, proven);
    if (proven) observed.push(event);
  });
  feed.onPrompt(host.promptEvent, host.promptReply);
  return {
    async bind(event: { session_id: string }) {
      assert.equal(await hook(event, root), "");
      await bindPersonalSession(readPersonalBinding(event.session_id), process.pid);
    },
    check: (fixture: Fixture) => checkPrompts(fixture, root, observed),
    close() {
      feed.close();
      restore();
    },
  };
}
