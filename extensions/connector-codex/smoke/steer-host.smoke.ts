/**
 * Codex `steer` through the agent endpoint (SPEC 13.22): the real Codex host, launched as a child on
 * an open mesh with its event plane armed, driving the scripted fake app-server.
 *
 * Covered: an armed seat's presence says it serves `steer`, and one launched without an event plane
 * says it does not. On the armed seat, a turn holds open until a steer lands; the owner reads the run
 * the event plane shows open and steers it by that run's `threadId` and `runId`. The reply is
 * `delivered: "running-turn"`, Codex was sent `turn/steer` with that run's turn as `expectedTurnId`,
 * and the words are in that turn. The same key again answers the same steer and sends nothing more.
 * After the run ends, a steer on it is refused `failed-precondition`, not-executed, before Codex is
 * asked. The unarmed seat answers `unimplemented`.
 *
 * Run: pnpm smoke:codex-steer-host   (needs `nats-server` on PATH; local-only)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_ENDPOINT, CotalEndpoint, EpEnvelopeError, eventChannel, isAguiFramePart, isReachable, mintLifecycleUid, seedChannelRegistry,
  type EndpointReply, type EpPrincipal, type Presence,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") skipSuite("managed Codex agents are POSIX-only");

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 15_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (read()) return true;
  return read();
};
const verdict = (r: { ok: true; value: EndpointReply } | { ok: false; error: unknown }): string =>
  r.ok ? (r.value.ok ? "ok" : `${r.value.error.code}/${r.value.error.outcome ?? "-"}`)
    : r.error instanceof EpEnvelopeError ? `${r.error.code}/${r.error.outcome ?? "-"}` : `threw ${(r.error as Error).message}`;
async function settled<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await p }; } catch (error) { return { ok: false, error }; }
}

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = "codexsteer";
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const BIN = join(dir, "fake-codex");
writeFileSync(BIN, `#!/bin/sh\nexec "${process.execPath}" "${join(repo, "extensions/connector-codex/smoke/fake-codex.mjs")}" "$@"\n`);
chmodSync(BIN, 0o755);

interface Entry { ev: string; method?: string; turnId?: string; params?: { expectedTurnId?: string }; input?: { text?: string }[] }
const entries = (log: string): Entry[] => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry) : [];
const steersSent = (log: string) => entries(log).filter((e) => e.ev === "recv" && e.method === "turn/steer");

const hosts: ChildProcess[] = [];
const out: string[] = [];
function startHost(name: string, armed: boolean): { log: string; uid: string } {
  const home = join(dir, name);
  mkdirSync(home, { recursive: true });
  const log = join(dir, `${name}.jsonl`);
  const uid = mintLifecycleUid();
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("COTAL_") || k.startsWith("FAKE_CODEX_")) delete env[k];
  Object.assign(env, {
    COTAL_SPACE: space, COTAL_NAME: name, COTAL_ID: name, COTAL_SERVERS: servers, COTAL_LIFECYCLE_UID: uid,
    COTAL_CODEX_BIN: BIN, COTAL_CODEX_HOME: home, COTAL_CODEX_TUI: "0", COTAL_MODEL: "fake-model",
    FAKE_CODEX_LOG: log, FAKE_CODEX_ROLLOUT: "1", FAKE_CODEX_BUILD: "0.172.0", FAKE_CODEX_RESTART_BUILD: "0.173.0",
    ...(armed ? { COTAL_EVENTS: "1", COTAL_WORKSPACE_ROOT: home } : {}),
  });
  const child = spawn(join(repo, "node_modules/.bin/tsx"), [join(repo, "extensions/connector-codex/src/host-main.ts")], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (c) => out.push(String(c)));
  child.stderr?.on("data", (c) => out.push(String(c)));
  hosts.push(child);
  return { log, uid };
}

const operator = new CotalEndpoint({ space, servers, card: { name: "operator", kind: "agent", id: "operator" }, channels: ["team"] });
operator.on("error", () => {});
interface Frame { threadId: string; runId: string; events: { type: string }[] }
const frames: Frame[] = [];
operator.on("message", (msg: { parts: unknown[] }) => {
  for (const part of msg.parts) if (isAguiFramePart(part)) frames.push(part as Frame);
});
/** The run the event plane shows open now: started and not finished. */
const openRun = (): { threadId: string; runId: string } | undefined => {
  const open = new Map<string, Frame>();
  for (const f of frames) for (const e of f.events) {
    if (e.type === "RUN_STARTED") open.set(f.runId, f);
    if (e.type === "RUN_FINISHED" || e.type === "RUN_ERROR") open.delete(f.runId);
  }
  const f = [...open.values()].at(-1);
  return f ? { threadId: f.threadId, runId: f.runId } : undefined;
};

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: { team: { replay: false } } } });
  await operator.start();

  const armed = startHost("steerpeer", true);
  const plain = startHost("plainpeer", false);
  const row = (name: string): Presence | undefined => operator.getRoster().find((p) => p.card.name === name);
  const up = await until(() => [row("steerpeer"), row("plainpeer")].every((p) => p?.status === "idle" && p.agentEndpoint !== undefined && p.runtime !== undefined), 30_000);
  check("both seats came online and serve the agent endpoint", up, up ? undefined : out.join("").slice(-3000));
  check("the armed seat's presence says it serves steer", row("steerpeer")?.agentEndpoint?.steer === true, row("steerpeer")?.agentEndpoint);
  check("the seat with no event plane says it does not", row("plainpeer")?.agentEndpoint?.steer === false, row("plainpeer")?.agentEndpoint);
  const armedCard = row("steerpeer")?.agentEndpoint;
  const plainCard = row("plainpeer")?.agentEndpoint;
  check("the armed 0.172.0 seat advertises user input on the next request", armedCard?.steerAs === "user" && armedCard.steerReach === "next-request", armedCard);
  check("the unarmed seat omits both steer words", !!plainCard && plainCard.steerAs === undefined && plainCard.steerReach === undefined, plainCard);
  const principal = (name: string, uid: string): EpPrincipal => {
    const p = row(name)!;
    return { owner: p.card.owner!, actor: p.card.actor!, uid, runtimeId: p.runtime!.id };
  };
  const steer = (to: EpPrincipal, args: Record<string, unknown>) =>
    settled(operator.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: to, command: "steer", authority: "owner", args, deadlineMs: 20_000 }));
  const a = principal("steerpeer", armed.uid);
  await operator.joinChannel(eventChannel({ owner: a.owner, actor: a.actor }));

  await operator.unicast(row("steerpeer")!.card.id, "STEERME please");
  const opened = await until(() => openRun() !== undefined);
  const run = openRun();
  check("the event plane shows the turn's run open", opened && run !== undefined, frames.length);
  // The turn Codex runs now: the fake's first turn, the one the STEERME message started.
  const turnId = entries(armed.log).some((e) => e.ev === "recv" && e.method === "turn/start") ? "turn_1" : undefined;
  const key = "steer-key-host-000001";
  const first = await steer(a, { text: "OWNER-STEER", run, key });
  check("a steer on the open run answers delivered: running-turn", first.ok && first.value.ok && (first.value.data as { delivered?: string }).delivered === "running-turn", verdict(first));
  const sent = steersSent(armed.log);
  check("Codex was sent turn/steer once, with that run's turn as expectedTurnId", sent.length === 1 && sent[0]!.params?.expectedTurnId === turnId, sent);
  check("and the words are in that turn", entries(armed.log).some((e) => e.ev === "steered" && e.turnId === turnId && e.input?.[0]?.text === "OWNER-STEER"));
  const again = await steer(a, { text: "OWNER-STEER", run, key });
  const firstId = first.ok && first.value.ok ? (first.value.data as { id?: string }).id : undefined;
  check("the same key again answers the same steer and sends nothing more",
    again.ok && again.value.ok && (again.value.data as { id?: string }).id === firstId && steersSent(armed.log).length === 1, verdict(again));
  const ended = await until(() => openRun() === undefined);
  const late = await steer(a, { text: "TOO-LATE", run, key: "steer-key-host-000002" });
  check("after the run ends, a steer on it is refused failed-precondition, not-executed, before Codex is asked",
    ended && verdict(late) === "failed-precondition/not-executed" && steersSent(armed.log).length === 1, [verdict(late), steersSent(armed.log).length]);
  const off = await steer(principal("plainpeer", plain.uid), { text: "hello", run: run ?? { threadId: "t", runId: "r" }, key: "steer-key-host-000003" });
  check("the seat with no event plane answers unimplemented, not-executed", verdict(off) === "unimplemented/not-executed", verdict(off));

  await operator.unicast(row("steerpeer")!.card.id, "DIE once");
  const resumed = await until(() => {
    const p = row("steerpeer");
    return entries(armed.log).some(e => e.method === "thread/resume") && p?.status === "idle" && p.agentEndpoint?.steer === true
      && p.agentEndpoint.steerAs === undefined && p.agentEndpoint.steerReach === undefined;
  }, 30_000);
  check("a 0.173.0 restart on the 0.172.0 thread withdraws both words", resumed, row("steerpeer")?.agentEndpoint);
} finally {
  for (const h of hosts) await killAndAwaitExit(h).catch(() => {});
  await operator.stop().catch(() => {});
  await killAndAwaitExit(broker);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}

finish();
