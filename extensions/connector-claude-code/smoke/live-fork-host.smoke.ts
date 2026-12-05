/**
 * A live Claude Code fork end to end through two real Claude Code seats on a local broker, each
 * launched from `claudeConnector.buildLaunch` in its own terminal and talking to a local mock
 * Messages endpoint. Channels need a claude.ai sign-in, so each prompt is typed at the seat's terminal,
 * as a person there would. Seat A takes a turn and refuses a fork source while it runs one; when idle, its
 * control socket answers the fork-source exchange the Manager makes. Seat B launches from that
 * snapshot, comes up on a new session, and its next turn reaches the model with A's turn in its
 * history. A's transcript is only appended to, and A keeps serving turns without seeing B's.
 *
 * Run: COTAL_CLAUDE_FORK_BIN=/abs/path/to/claude tsx extensions/connector-claude-code/smoke/live-fork-host.smoke.ts
 * Add SMOKE_SEAT_UMASK=002 to run the seats as on a host where each user has a private group.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clientExchange, CotalEndpoint, isReachable, LOCAL_FORK_SNAPSHOT_MAX_BYTES, mintLifecycleUid, type ControlEndpoint, type LaunchOpts } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";
import { claudeConnector } from "../src/extension.js";

const bin = process.env.COTAL_CLAUDE_FORK_BIN;
if (process.platform !== "linux") skipSuite("Claude Code live forks are offered on Linux only");
if (!bin) skipSuite("set COTAL_CLAUDE_FORK_BIN to an installed claude executable");
const seatUmask = process.env.SMOKE_SEAT_UMASK ?? "022";
if (!/^0[0-7]{2}$/.test(seatUmask)) throw new Error(`SMOKE_SEAT_UMASK must be a umask such as 022, not ${seatUmask}`);
const { check, finish } = createSuite();

const provider = await startMockProvider(["mock-model"]);
const dir = realpathSync(mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)));
const work = join(dir, "work");
const home = join(dir, "home");
mkdirSync(work);
mkdirSync(join(home, ".claude"), { recursive: true });
// What `cotal setup` and an operator's first run leave behind: the declared wake server, onboarding
// done, this folder trusted and the one-time acceptance of Bypass Permissions mode.
writeFileSync(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, mcpServers: { cotal: { command: "node", args: ["cotal-seat"] } },
  projects: { [work]: { hasTrustDialogAccepted: true } } }));
writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
const previousHome = process.env.HOME;
process.env.HOME = home;
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const space = "claudefork";
const sender = new CotalEndpoint({ space, servers, card: { name: "sender", id: "sender", kind: "agent" }, channels: [] });
sender.on("error", () => {});
const children: ChildProcess[] = [];
const artifacts: string[] = [];
let output = "";

async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, ms = 120_000): Promise<T> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(200)) {
    const value = await probe();
    if (value !== undefined) return value;
  }
  throw new Error(`timeout waiting for ${what}\n${output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").slice(-3000)}`);
}

function exchange(ep: ControlEndpoint, frame: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(ep.path);
    const timer = setTimeout(() => socket.destroy(new Error(`control ${String(frame.op)} timed out`)), 20_000);
    socket.on("close", () => clearTimeout(timer));
    socket.on("error", reject);
    socket.on("connect", () => clientExchange(socket, ep, frame, (result) => {
      socket.destroy();
      if (!result.ok) reject(new Error(result.reason));
      else resolve(JSON.parse(result.reply) as Record<string, unknown>);
    }, { maxReplyBytes: Math.ceil(LOCAL_FORK_SNAPSHOT_MAX_BYTES / 3) * 4 + 2048 }));
  });
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Claude Code runs in a terminal; `script` gives it one, and the gate the Manager's runtime answers
 *  once is answered here the same way. */
function launch(opts: LaunchOpts) {
  const spec = claudeConnector.buildLaunch({ ...opts, resolvedBinaries: { claude: bin! } });
  artifacts.push(...(spec.artifacts ?? []));
  const env: NodeJS.ProcessEnv = { ...spec.env, HOME: home, TERM: "xterm-256color", COTAL_HOME: join(dir, "mesh-home"),
    ANTHROPIC_BASE_URL: provider.url.replace(/\/v1$/, ""), ANTHROPIC_AUTH_TOKEN: "mock", DISABLE_AUTOUPDATER: "1",
    PATH: [dirname(process.execPath), dirname(bin!), process.env.PATH].join(delimiter) };
  // A fork is placed only in a project folder no other account can write to, so Claude Code creates
  // its folders under umask 022 here. SMOKE_SEAT_UMASK=002 runs it as on a host whose users each have
  // a private group, which needs the host user to have one.
  const command = `umask ${seatUmask}; stty cols 160 rows 50; exec ${[spec.command, ...spec.args].map(quote).join(" ")}`;
  const child = spawn("script", ["-qfec", command, "/dev/null"], { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] });
  let screen = "";
  const shows = (text: string) => screen.includes(text.replace(/\s/g, ""));
  let confirmed = false;
  child.stdout?.on("data", (c) => {
    output += String(c);
    // Claude draws with cursor moves, so the screen is compared with its whitespace removed.
    screen = (screen + String(c).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\s/g, "")).slice(-20_000);
    if (!confirmed && spec.confirm && shows(spec.confirm)) {
      confirmed = true;
      setTimeout(() => child.stdin?.write("\r"), 300);
    }
  });
  child.stderr?.on("data", (c) => { output += String(c); });
  children.push(child);
  if (!spec.control) throw new Error("no control endpoint");
  /** Type a prompt at the seat once Claude Code shows its input screen. */
  const type = async (text: string) => {
    await waitFor(`${opts.name}'s input screen`, () => (spec.confirmReady ?? []).some(shows) || undefined);
    child.stdin?.write(text);
    await sleep(300);
    child.stdin?.write("\r");
  };
  return { child, control: spec.control, type };
}

const seen = (token: string) => provider.requests().some((r) => r.last.includes(token));
const forkSource = (control: ControlEndpoint, revision?: unknown) =>
  exchange(control, { op: "fork-source", directory: work, ...(revision !== undefined && { revision }) }).catch(() => ({ ok: false }) as Record<string, unknown>);
const transcriptOf = (session: string) => join(home, ".claude", "projects", work.replace(/[^a-zA-Z0-9]/g, "-"), `${session}.jsonl`);

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await sender.start();
  const base = { space, workspaceRoot: dir, servers, events: false, cwd: work } satisfies Partial<LaunchOpts>;
  const a = launch({ ...base, name: "source", id: "source", lifecycleUid: mintLifecycleUid() });
  await waitFor("the source seat on the mesh", async () => sender.getRoster().some((p) => p.card.name === "source") || undefined);
  await a.type("ECHO:alpha-123");
  await waitFor("the source turn", () => seen("alpha-123") || undefined);
  const proof = await waitFor("an idle fork source", async () => {
    const reply = await forkSource(a.control);
    return reply.ok === true ? reply : undefined;
  });
  const sourceSession = String(proof.sessionId);
  check("the source seat answers a revision for its own session", /^[0-9a-f-]{36}$/.test(sourceSession) &&
    /^[a-f0-9]{64}$/.test(String(proof.revision)) && proof.snapshot === undefined, proof);
  check("another directory is refused", JSON.stringify(await exchange(a.control, { op: "fork-source", directory: dir })) === '{"ok":false}');
  const captured = await forkSource(a.control, proof.revision);
  const snapshot = Buffer.from(String(captured.snapshot ?? ""), "base64");
  check("the capture answers bytes with that revision", captured.ok === true && createHash("sha256").update(snapshot).digest("hex") === proof.revision);
  check("the snapshot holds the source's turn", snapshot.toString("utf8").includes("alpha-123"));
  const sourceBytes = readFileSync(transcriptOf(sourceSession));

  await a.type("SLOW:30 ECHO:busy-000");
  await waitFor("the slow turn to reach the model", () => seen("busy-000") || undefined);
  check("a seat running a turn refuses a fork source", (await forkSource(a.control)).ok === false);
  await waitFor("the slow turn to end", async () => ((await forkSource(a.control)).ok === true) || undefined);

  const b = launch({
    ...base, name: "forked", id: "forked", lifecycleUid: mintLifecycleUid(),
    resume: sourceSession, resumeFromHandle: true, resumeSource: { cwd: work, store: "live:rt", revision: String(proof.revision), snapshot },
  });
  await waitFor("the forked seat on the mesh", async () => sender.getRoster().some((p) => p.card.name === "forked") || undefined);
  const before = provider.requests().length;
  await b.type("ECHO:beta-456");
  await waitFor("the forked turn", () => seen("beta-456") || undefined);
  const forked = provider.requests().slice(before).find((r) => r.last.includes("beta-456"));
  check("the forked seat's turn reaches the model with the source's turn in its history",
    !!forked && forked.text.includes("alpha-123") && !forked.text.includes("busy-000"));
  const forkProof = await waitFor("the forked seat's own fork source", async () => {
    const reply = await forkSource(b.control);
    return reply.ok === true ? reply : undefined;
  });
  check("the forked seat runs a new session", forkProof.sessionId !== sourceSession, forkProof);
  await a.type("ECHO:gamma-789");
  await waitFor("the source's next turn", () => seen("gamma-789") || undefined);
  const sourceNext = provider.requests().find((r) => r.last.includes("gamma-789"));
  check("the source keeps serving and never sees the fork's turn", !!sourceNext && !sourceNext.text.includes("beta-456"));
  check("the source transcript was only appended to", readFileSync(transcriptOf(sourceSession)).subarray(0, sourceBytes.length).equals(sourceBytes));
} catch (e) {
  check("live fork through two Claude Code seats", false, (e as Error).message);
} finally {
  for (const child of children) await killAndAwaitExit(child).catch(() => undefined);
  await sender.stop().catch(() => undefined);
  await provider.close();
  await killAndAwaitExit(broker).catch(() => undefined);
  releaseBroker();
  for (const path of artifacts) rmSync(path, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(dir, { recursive: true, force: true });
}
finish();
