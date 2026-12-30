/**
 * `agent-session` names the conversation an agent holds, to whoever may stop that agent, and leaves it
 * out whenever it is uncertain. The real Manager over stand-in agents: each running one answers on a real
 * control socket, through the same exchange a connector uses.
 *
 * Run: pnpm smoke:agent-session   (no broker)
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlEndpoint } from "@cotal-ai/connector-core";
import { DEV_OWNER, EpEnvelopeError, registry, serverExchange, type Connector, type ControlEndpoint } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";

const { check, finish, passed, failed } = createSuite();
const ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b", NEXT = "0b9d8c7e-1a2b-4c3d-9e8f-7a6b5c4d3e2f";
const root = mkdtempSync(join(tmpdir(), "cotal-agentsession-"));
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
const uidOf = (name: string): string => (name.replace(/[^a-z0-9]/g, "") + "0".repeat(26)).slice(0, 26);

// The connectors a sleeping agent's record names: two confirm the harness's own id, one doesn't.
const stub = (name: string, confirms: boolean): Connector => ({ kind: "connector", name, requires: ["node"],
  ...(confirms ? { confirmsSession: true as const } : {}), buildLaunch: () => { throw new Error("this suite launches nothing"); } });
for (const connector of [stub("claude", true), stub("pi", true), stub("hermes", false)]) registry.register(connector);

const manager = new Manager({ space: "agentsession", runtime: "pty", workspaceRoot: root });
Object.assign(manager as unknown as Record<string, unknown>, {
  ep: { ref: () => ({ id: "local.manager", name: "manager", role: "manager" }), getRoster: () => [], on: () => {}, off: () => {}, stop: async () => {} },
  managerInstanceId: uidOf("managerinstance"),
});
const agents = manager["agents"] as unknown as Map<string, Record<string, unknown>>;
const asleep = manager["sleepComponent"].asleep as unknown as Map<string, unknown>;
const servers: Server[] = [], artifacts: string[] = [];
const asked: string[] = [];

/** One agent's control socket, answering `session` with what `reply` gives. */
async function socketFor(name: string, reply: () => Promise<unknown> | unknown): Promise<ControlEndpoint> {
  const endpoint = controlEndpoint("agentsession", name, artifacts);
  const server = createServer((socket) => {
    socket.on("error", () => {});
    serverExchange(socket, endpoint, ({ request, seal }) => {
      asked.push(`${name}:${(JSON.parse(request) as { op?: string }).op}`);
      void (async () => { const answer = await reply(); if (answer !== undefined) socket.end(seal(JSON.stringify(answer)).line); })();
    });
  });
  servers.push(server);
  await new Promise<void>((ready, fail) => { server.once("error", fail); server.listen(endpoint.path, () => { server.off("error", fail); ready(); }); });
  return endpoint;
}

function running(name: string, control?: ControlEndpoint): Record<string, unknown> {
  const row = {
    id: `${name}nkey`, name, lifecycleUid: uidOf(name), agent: "claude", spawner: `${DEV_OWNER}.alice`, startedAt: Date.now(),
    suppressCleanup: false, terminalizing: false, control, launch: { runtime: "pty", cwd: root, allowSubscribe: [], source: { kind: "persona" } },
    handle: { name, kind: "pty", status: () => "running", stop: () => {}, interrupt: () => {}, attach: () => { throw new Error("not attached here"); } },
  };
  agents.set(name, row);
  return row;
}

function sleeping(name: string, connector: string, extra: { sessionFile?: string | null; unused?: true; state?: "asleep" | "waking" } = {}): void {
  const { state = "asleep", ...file } = extra;
  asleep.set(name, { name, record: { version: "cotal-seat-record/v2", state, instanceId: uidOf("managerinstance"), crashes: [], sleep: { at: Date.now(), sessionId: ID, reopen: true, ...file },
    agent: { name, spawner: `${DEV_OWNER}.alice`, startedAt: new Date().toISOString(), identity: { mode: "static", id: `${name}nkey`, lifecycleUid: uidOf(name) },
      launch: { connector, runtime: "pty", cwd: root, allowSubscribe: [], source: { kind: "persona", ref: name } } } } });
}

type Ask = { actor?: string; mode?: "owner" | "any"; uid?: string; command?: string; on?: Manager };
async function ask(name: string, { actor = "alice", mode = "owner", uid = uidOf(name), command = "agent-session", on = manager }: Ask = {}): Promise<unknown> {
  const handler = on["commandDispatch"].managerServiceDefs().find((def) => def.command === command)!.handler;
  const ctx = { subject: { command, caller: { owner: DEV_OWNER, actor, uid: uidOf(actor) }, target: { mode } },
    request: { target: { owner: DEV_OWNER, actor: `${name}nkey`, lifecycleUid: uid } } } as unknown as Parameters<typeof handler>[0];
  return Promise.resolve().then(() => handler(ctx)).catch((error: unknown) => error);
}
const without = (name: string) => ({ name, lifecycleUid: uidOf(name) });
const same = (a: unknown, b: unknown): boolean => { try { assert.deepEqual(a, b); return true; } catch { return false; } };
const refusedAs = (answer: unknown, code: string): boolean => answer instanceof EpEnvelopeError && answer.code === code && answer.outcome === "not-executed" &&
  !answer.message.includes(ID) && !answer.message.includes(NEXT);

const printed: string[] = [];
const streams = [process.stdout, process.stderr].map((stream) => ({ stream, write: stream.write }));
for (const { stream, write } of streams) stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  printed.push(String(chunk));
  return (write as (...args: unknown[]) => boolean).call(stream, chunk, ...rest);
}) as typeof stream.write;

try {
  // ---- a running agent ------------------------------------------------------------------------------
  let holds: string = ID;
  running("confirmed", await socketFor("confirmed", () => ({ ok: true, sessionId: holds, confirmed: true })));
  check("the agent's requester gets the id its harness confirmed", same(await ask("confirmed"), { ...without("confirmed"), sessionId: ID }));
  holds = NEXT;
  check("after a change of conversation the next answer names the new one", same(await ask("confirmed"), { ...without("confirmed"), sessionId: NEXT }));
  check("an operator's any-mode request gets it too", same(await ask("confirmed", { actor: "operator", mode: "any" }), { ...without("confirmed"), sessionId: NEXT }));

  running("older", await socketFor("older", () => ({ ok: true, sessionId: ID })));
  check("an id its connector doesn't confirm is left out", same(await ask("older"), without("older")));
  running("unready", await socketFor("unready", () => ({ ok: false, error: "session not ready" })));
  check("an agent without a session yet names none", same(await ask("unready"), without("unready")));
  running("malformed", await socketFor("malformed", () => ({ ok: true, sessionId: "../../etc/passwd", confirmed: true })));
  check("an id of another shape is left out", same(await ask("malformed"), without("malformed")));
  running("nosocket");
  check("an agent without a control socket names none", same(await ask("nosocket"), without("nosocket")));
  running("silent", await socketFor("silent", () => undefined));
  const began = performance.now(), late = await ask("silent"), took = performance.now() - began;
  check("an agent that doesn't answer names none, and the answer comes within five seconds", same(late, without("silent")) && took < 5_000, { late, took });

  // ---- who may ask ----------------------------------------------------------------------------------
  const before = asked.length;
  const stranger = await ask("confirmed", { actor: "bob" });
  check("a caller who may not stop the agent is refused, and the agent isn't asked", refusedAs(stranger, "permission-denied") && asked.length === before, String(stranger));
  check("the refusal is the same for an agent that confirms none", refusedAs(await ask("older", { actor: "bob" }), "permission-denied"));
  const withdrawn = running("withdrawn", await socketFor("withdrawn", () => { withdrawn.spawner = `${DEV_OWNER}.carol`; return { ok: true, sessionId: ID, confirmed: true }; }));
  const lost = await ask("withdrawn");
  check("a caller who loses the right while the agent answers is refused", refusedAs(lost, "permission-denied") && asked.includes("withdrawn:session"), String(lost));
  const stale = await ask("confirmed", { uid: uidOf("another") }), staleWake = await ask("confirmed", { uid: uidOf("another"), command: "wake" });
  check("another lifecycle of the agent is refused as a wake refuses it", refusedAs(stale, "expired") && staleWake instanceof EpEnvelopeError &&
    staleWake.code === "expired" && staleWake.message === (stale as Error).message, { stale: String(stale), staleWake: String(staleWake) });
  const none = await ask("confirmed", { on: new Manager({ space: "agentsession", workspaceRoot: root, execution: "none" }) });
  check("a Manager that runs no agents answers as unsupported", refusedAs(none, "unimplemented"), String(none));

  // ---- the agent changes while it is asked ------------------------------------------------------------
  const replaced = running("replaced", await socketFor("replaced", () => { agents.set("replaced", { ...replaced, lifecycleUid: uidOf("successor") }); return { ok: true, sessionId: ID, confirmed: true }; }));
  check("an agent replaced while it is asked gives no id", refusedAs(await ask("replaced"), "expired"));
  const restarted = running("restarted", await socketFor("restarted", () => { restarted.handle = { ...restarted.handle as object }; return { ok: true, sessionId: ID, confirmed: true }; }));
  check("an agent whose process was replaced while it is asked gives no id", same(await ask("restarted"), without("restarted")));

  // ---- a sleeping agent -------------------------------------------------------------------------------
  sleeping("resting", "claude");
  check("a sleeping agent names the conversation a wake opens", same(await ask("resting"), { ...without("resting"), sessionId: ID }));
  check("a sleeping agent refuses a caller who may not stop it", refusedAs(await ask("resting", { actor: "bob" }), "permission-denied"));
  sleeping("unnamed", "hermes");
  check("a sleeping agent whose connector doesn't name the harness's own id gives none", same(await ask("unnamed"), without("unnamed")));
  const kept = join(root, "kept.jsonl");
  writeFileSync(kept, "{}\n");
  sleeping("filed", "pi", { sessionFile: kept });
  check("a sleeping agent whose conversation file is there gives the id", same(await ask("filed"), { ...without("filed"), sessionId: ID }));
  sleeping("fresh", "pi", { sessionFile: join(root, "gone.jsonl") });
  check("a sleeping agent that would wake in a new conversation gives none", same(await ask("fresh"), without("fresh")));
  sleeping("unused", "claude", { unused: true });
  check("a sleeping agent that has had no turn gives none, since its wake begins another conversation", same(await ask("unused"), without("unused")));
  sleeping("waking", "claude", { state: "waking" });
  check("an agent that is waking gives none", same(await ask("waking"), without("waking")));

  // ---- the id stands nowhere else -----------------------------------------------------------------------
  check("the agents that have a control socket were asked for `session` and nothing else", asked.length > 0 && asked.every((line) => line.endsWith(":session")), asked);
  check("the agent list holds no id", !JSON.stringify(manager["sleepComponent"].listRows()).includes(ID));
  check("nothing printed an id", printed.length > 0 && !printed.some((line) => line.includes(ID) || line.includes(NEXT)));
} finally {
  for (const { stream, write } of streams) stream.write = write;
  for (const server of servers) await new Promise<void>((done) => server.close(() => done()));
  for (const dir of [...artifacts, root]) rmSync(dir, { recursive: true, force: true });
}

const EXPECTED = 25;
check(`all ${EXPECTED} cells ran`, passed() + failed() === EXPECTED, passed() + failed());
finish();
