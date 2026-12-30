/**
 * An agent's terminal on the agent's own computer, without the mesh.
 *
 * `cotal attach` asks this computer's Manager over its private socket before it asks the mesh. This
 * suite runs the shipped parts of both ends over real sockets and a real pty, with no broker at all:
 * the Manager's answer ({@link TerminalInput.openDirect}), its session plane, the frames, and the
 * caller's side ({@link openDirectTerminal}). The private socket itself has its own suite
 * (manager-unit-supervisor), and the whole way through the installed command runs in
 * daemon-direct-terminal.
 *
 * Proven: the screen, typed text and a resize go through; only an agent of the computer's own account,
 * in the named instance and run, is opened, and anything else gets no answer, so that the mesh is
 * asked; a terminal that is opened again never lands on another run of the same name; a sleeping or
 * ended agent gets its true answer; the session counts against the same ceiling
 * and ends with the same reasons; a viewer that falls behind gets the whole screen again; the log
 * names the agent and holds nothing that was typed; a command inside an agent doesn't come this way.
 *
 * Run: pnpm smoke:direct-terminal
 */
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { duplexPair } from "node:stream";
import { launchEnv } from "@cotal-ai/connector-core"; // dev-only smoke import: the OS env allow-list a real connector supplies
import { registry, type AttachSession } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
// source import: the caller's side, which `cotal attach` runs
import { eachTerminalFrame, openDirectTerminal, sendTerminalBytes, sendTerminalFrame, type DirectTerminalHost, type DirectTerminalRequest, type TerminalRun } from "../../../packages/workspace/src/attach/direct.js";
import type { TerminalTransport } from "../../../packages/workspace/src/attach/attach-client.js";
import { createRuntime } from "../src/index.js";
import { serveDirectTerminal } from "../src/session/direct.js";
import { ManagerSessionPlane } from "../src/session/index.js";
import { TerminalInput } from "../src/terminal-input.js";

// Whatever runs this suite may itself be an agent.
delete process.env.COTAL_LIFECYCLE_UID;
delete process.env.COTAL_MANAGER_INSTANCE;

const { check, finish } = createSuite();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(met: () => boolean, ms = 8_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!met() && Date.now() < end) await wait(20);
  return met();
}

const OWNER = "owner-one", INSTANCE = "i".repeat(26), UID = "u".repeat(26);
const plane = new ManagerSessionPlane({ space: "here", serving: { instanceId: INSTANCE, epoch: 1 }, maxSessions: 2, viewerCheckMs: 50 } as never);
const agents = new Map<string, Record<string, unknown>>();
const asleep = new Map<string, unknown>();
const managerOf = (remoteAuthority: unknown) => new TerminalInput({ remoteAuthority } as never,
  { agents: () => agents, sleep: () => ({ asleepEntry: (name: string) => asleep.get(name) }) } as never,
  { servePlane: { sessionPlane: plane } } as never, {} as never);
let manager = managerOf({ owner: OWNER, instanceId: INSTANCE });

// `quit` ends the program after one last line. Everything else comes back.
const CHILD = `process.stdout.write("SCREEN-BEFORE\\n"); process.stdin.on("data", d => { if (String(d).includes("quit")) { process.stdout.write("LAST-LINE\\n"); process.exit(0); } process.stdout.write(d); });`;
const runtime = createRuntime("pty", "direct-terminal-smoke");
const start = (name: string, lifecycleUid = UID, userOwner = OWNER) => {
  const handle = runtime.spawn(name, { command: process.execPath, args: ["-e", CHILD], env: launchEnv() }, process.cwd());
  agents.set(name, { id: `${userOwner}.${name}`, name, lifecycleUid, userOwner, agent: "smoke", launch: {}, handle });
  return handle;
};

// The Manager's private socket, reduced to what it does with this request: it hands the connection over.
const served: Socket[] = [];
const server = createServer((socket) => {
  socket.on("error", () => {});
  served.push(socket);
  socket.once("data", (line) => manager.openDirect(JSON.parse(String(line)) as DirectTerminalRequest, socket));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
let asked = 0, unreachable = false;
const host: DirectTerminalHost = {
  kind: "direct-terminal", name: "hosted-manager",
  async open(request) {
    asked++;
    if (unreachable) throw new Error("Hosted Manager control closed");
    const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
    await once(socket, "connect");
    const answer = once(socket, "data");
    socket.write(`${JSON.stringify(request)}\n`);
    const reply = JSON.parse(String((await answer)[0])) as { kind: string; ok: boolean; run: TerminalRun; refusal?: string };
    if (reply.kind !== "machine-terminal-result") throw new Error("not an answer to a terminal request");
    if (reply.ok) return { socket, run: reply.run };
    socket.destroy();
    return reply.refusal === undefined ? undefined : { refusal: reply.refusal };
  },
};
registry.provide({ provides: [{ kind: host.kind, name: host.name }], load: async () => registry.register(host) });

const log: string[] = [];
const write = console.error;
console.error = (...words: unknown[]) => { log.push(words.join(" ")); };

interface View { transport: TerminalTransport; run: TerminalRun; ready: boolean; text: string; end?: string }
const watch = ({ transport, run }: { transport: TerminalTransport; run: TerminalRun }): View => {
  const view: View = { transport, run, ready: false, text: "" };
  transport.onReady(() => { view.ready = true; });
  transport.onData((bytes) => { view.text += bytes.toString("utf8"); });
  transport.onEnd((_error, reason) => { view.end = reason ?? "none"; });
  return view;
};
const request = (agent: string, rest: Partial<DirectTerminalRequest> = {}): DirectTerminalRequest => ({ space: "here", instance: INSTANCE, agent, ...rest });
async function open(agent: string, rest?: Partial<DirectTerminalRequest>): Promise<View> {
  const opened = await openDirectTerminal(request(agent, rest));
  if (!opened || "refusal" in opened) throw new Error(`the terminal of ${agent} did not open: ${JSON.stringify(opened)}`);
  return watch(opened);
}

try {
  console.log("A. a person's terminal");
  const writer = start("writer");
  await wait(400);
  const first = await open("writer", { lifecycle: UID });
  check("the terminal opens with the screen that was there before", await until(() => first.ready && first.text.includes("SCREEN-BEFORE")), first);
  first.transport.send(Buffer.from("typed-by-a-person\r"));
  check("typed text reaches the program, and its answer comes back", await until(() => first.text.split("typed-by-a-person").length > 2), first.text);
  const accent = Buffer.from("é\r");
  first.transport.send(accent.subarray(0, 1));
  await wait(50);
  first.transport.send(accent.subarray(1));
  check("a character sent in two parts arrives whole", await until(() => first.text.includes("é")) && !first.text.includes("�"), first.text);
  first.transport.resize(91, 27);
  const size = writer.attach();
  check("a resize reaches the terminal", await until(() => size.cols === 91 && size.rows === 27), { cols: size.cols, rows: size.rows });
  check("the session counts like one over the mesh", plane.liveSessions === 1 && plane.terminalsOf("writer", UID) === 1 && plane.terminalsOf("writer", "x".repeat(26)) === 0);

  console.log("B. the ceiling");
  const second = await open("writer");
  const third = await openDirectTerminal(request("writer"));
  check("a viewer over the ceiling is refused with the Manager's own words", third !== undefined && "refusal" in third && third.refusal.includes("maximum of 2 concurrent sessions"), third);
  second.transport.close();
  check("a detach ends the session and gives its place back", second.end === "detached" && await until(() => plane.liveSessions === 1), { end: second.end, live: plane.liveSessions });
  check("the other viewer keeps its terminal", first.end === undefined);

  console.log("C. whose agent, which instance, which run");
  start("theirs", UID, "owner-two");
  const quiet = async (what: string, asks: DirectTerminalRequest) => {
    const before = served.length, answer = await openDirectTerminal(asks);
    check(`${what} gets no terminal here, so the mesh is asked`, answer === undefined && served.length === before + 1 && plane.liveSessions === 1, answer);
  };
  await quiet("another owner's agent", request("theirs"));
  await quiet("another instance", request("writer", { instance: "o".repeat(26) }));
  await quiet("an earlier run of the name", request("writer", { lifecycle: "p".repeat(26) }));
  await quiet("a name that isn't here", request("nobody"));
  manager = managerOf(undefined);
  await quiet("a Manager that no account registered", request("writer"));
  manager = managerOf({ owner: OWNER, instanceId: INSTANCE });
  unreachable = true;
  check("a Manager that closes the connection, as an older one does, leaves it to the mesh", await openDirectTerminal(request("writer")) === undefined);
  unreachable = false;
  for (const name of ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"]) {
    const before = asked;
    process.env[name] = "agent";
    check(`a command inside an agent (${name}) asks the mesh`, await openDirectTerminal(request("writer")) === undefined && asked === before);
    delete process.env[name];
  }

  console.log("D. an agent that can't be opened says why");
  asleep.set("writer", { record: { agent: { identity: { lifecycleUid: UID } }, sleep: { at: new Date().toISOString() } } });
  const sleeping = await openDirectTerminal(request("writer"));
  check("a sleeping agent", sleeping !== undefined && "refusal" in sleeping && /asleep/i.test(sleeping.refusal), sleeping);
  asleep.clear();
  const gone = start("gone");
  gone.stop({ graceful: false });
  await until(() => gone.status() !== "running");
  const ended = await openDirectTerminal(request("gone"));
  check("an agent that isn't running", ended !== undefined && "refusal" in ended && ended.refusal.includes("is not running"), ended);
  check("a refused terminal keeps no place", plane.liveSessions === 1);

  console.log("E. how a session ends");
  const helper = start("helper");
  await wait(400);
  const exits = await open("helper");
  await until(() => exits.ready);
  exits.transport.send(Buffer.from("quit\r"));
  check("the program's end comes after its last line", await until(() => exits.end !== undefined) && exits.end === "process-exit" && exits.text.includes("LAST-LINE"), exits);
  helper.stop({ graceful: false });
  plane.expectEnd("writer", UID, "target-despawn");
  plane.endForTarget("writer", UID, "target-despawn");
  check("a stopped agent's terminal says so", await until(() => first.end === "target-despawn") && await until(() => plane.liveSessions === 0), first.end);
  const cut = await open("writer");
  await until(() => cut.ready);
  served.at(-1)!.destroy();
  check("a connection that breaks is one that attach opens again", await until(() => cut.end !== undefined) && ["peer-closed", "connection-closed"].includes(cut.end!) && await until(() => plane.liveSessions === 0), cut.end);
  const RUN = "a".repeat(26), NEXT_RUN = "b".repeat(26);
  const replaced = start("again", RUN);
  const before = await open("again");
  await until(() => before.ready);
  replaced.stop({ graceful: false });
  await until(() => replaced.status() !== "running" && before.end !== undefined && plane.liveSessions === 0);
  start("again", NEXT_RUN);
  const reopened = await openDirectTerminal(request("again", { lifecycle: before.run.lifecycleUid }));
  check("a terminal names its run, and another run under the same name isn't opened for it",
    before.run.id === `${OWNER}.again` && before.run.lifecycleUid === RUN && reopened === undefined && plane.liveSessions === 0, { run: before.run, reopened });
  const [left] = duplexPair();
  left.destroy();
  manager.openDirect(request("writer"), left);
  check("a connection that is already gone takes no place", plane.liveSessions === 0);
  const last = await open("writer");
  await until(() => last.ready);
  await plane.drain("manager-restart");
  check("a Manager that stops ends its terminals first", await until(() => last.end === "manager-restart") && plane.liveSessions === 0, last.end);
  writer.stop({ graceful: false });

  console.log("F. the log");
  const lines = log.filter((line) => line.startsWith("terminal of "));
  check("each opened terminal is one line with the agent's name", lines.length === 6 && lines.every((line) => /^terminal of (writer|helper|again) opened on this computer$/.test(line)), lines);
  check("nothing typed or shown is in the log", !/typed-by-a-person|SCREEN-BEFORE|LAST-LINE|quit/.test(log.join("\n")));

  console.log("G. output that is faster than its viewer");
  const stub = () => {
    let data: ((bytes: Buffer) => void) | undefined, exit: (() => void) | undefined, screen: () => Promise<Buffer> = async () => Buffer.from("[screen]");
    const typed: string[] = [];
    const session = { cols: 80, rows: 24, backlog: () => screen(), onData: (cb: typeof data) => { data = cb; return () => { data = undefined; }; }, onExit: (cb: typeof exit) => { exit = cb; return () => { exit = undefined; }; }, write: (text: string) => { typed.push(text); }, resize() {} } as unknown as AttachSession;
    return { session, typed, say: (bytes: Buffer | string) => data?.(Buffer.from(bytes)), leave: () => exit?.(), paint: (next: () => Promise<Buffer>) => { screen = next; } };
  };
  {
    const [near, far] = duplexPair(), program = stub();
    let release!: () => void;
    program.paint(async () => { await new Promise<void>((r) => { release = r; }); return Buffer.from("[screen]"); });
    serveDirectTerminal({ socket: far, session: program.session, exitReason: () => "process-exit" });
    let text = "", end = "";
    void eachTerminalFrame(near, (frame) => { if (frame.k === "data") text += Buffer.from(frame.b, "base64").toString(); else if (frame.k === "end") end = frame.reason; }).catch(() => {});
    program.say("[before ready]");
    sendTerminalFrame(near, { k: "ready" });
    await until(() => release !== undefined);
    program.say("[meanwhile]");
    program.leave();
    release();
    check("output while the screen is read comes after the screen, and the end comes last", await until(() => end !== "") && text === "[screen][meanwhile]" && end === "process-exit", { text, end });
  }
  {
    const [near, far] = duplexPair(), program = stub();
    let paints = 0;
    program.paint(async () => Buffer.from(`[screen ${++paints}]`));
    const terminal = serveDirectTerminal({ socket: far, session: program.session, exitReason: () => "process-exit" });
    sendTerminalFrame(near, { k: "ready" });
    await until(() => paints === 1);
    await wait(50);
    const part = Buffer.alloc(64 * 1024, "x");
    for (let i = 0; i < 200; i++) program.say(part);
    const held = far.writableLength;
    let bytes = 0, tail = "";
    void eachTerminalFrame(near, (frame) => { if (frame.k !== "data") return; const got = Buffer.from(frame.b, "base64"); bytes += got.length; tail = (tail + got.toString()).slice(-40); }).catch(() => {});
    const repainted = await until(() => tail.endsWith("[screen 2]"));
    program.say("[next]");
    check("a viewer that falls behind holds back no more than a bounded part, then gets the whole screen and what follows",
      held < 3 * 1024 * 1024 && repainted && await until(() => tail.endsWith("[screen 2][next]")) && bytes < 200 * part.length, { held, bytes, tail: tail.slice(-40), paints });
    terminal.end("closed");
  }
  {
    const [near, far] = duplexPair(), program = stub();
    const terminal = serveDirectTerminal({ socket: far, session: program.session, exitReason: () => "process-exit" });
    near.on("error", () => {});
    near.resume();
    sendTerminalFrame(near, { k: "ready" });
    sendTerminalBytes(near, Buffer.from("ok"));
    await until(() => program.typed.length === 1);
    near.write("not a frame\n");
    sendTerminalBytes(near, Buffer.from("too late"));
    let closed = false;
    void terminal.closed.then(() => { closed = true; });
    check("anything that isn't a frame ends the connection, and nothing after it reaches the program", await until(() => closed) && program.typed.join() === "ok", program.typed);
  }
} finally {
  console.error = write;
  for (const agent of agents.values()) try { (agent.handle as ReturnType<typeof start>).stop({ graceful: false }); } catch { /* it has ended */ }
  for (const socket of served) socket.destroy();
  server.close();
}
finish();
process.exit();
