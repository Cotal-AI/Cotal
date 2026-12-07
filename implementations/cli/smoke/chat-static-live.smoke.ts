/**
 * LIVE: a static chat session that a detached stack's manager admits, driven through `chat --plain`
 * one typed line at a time. A prepared space uses a controller-owned stack on an isolated port.
 *
 *  1. `chat general --plain` opens a session on #general.
 *  2. `/leave general` leaves it and `/join general` returns to it: the named channel is the
 *     session's read list, and leaving does not change what the session may read. Leaving while
 *     delivery is live retires the earlier durable membership and its backstop stays off until rejoin.
 *  3. `/leave` of a channel the session never joined says it was not on it, and picking one outside
 *     its post grant names the step that opens a session on it.
 *  4. `/reconnect` reconnects and reports the one outage it causes once.
 *  5. A line `hi @peer` posted on #general reaches a `chat general --stdio` session named `peer` as a
 *     message that mentions it.
 *  6. `/quit` retires the session and exits 0.
 *  7. A `chat --stdio` session's `status` request with an activity reaches a second stdio session as
 *     one presence `updated` record carrying both, and its `attention` and `channelMode` requests,
 *     which change no row field, reach it as none.
 *  7. A session opened without --name is on the roster as the OS login, with no suffix, and a
 *     `--stdio` peer's `send` with `mentions: [<login>]` reaches it with `mentionsMe: true`.
 *  8. A second session under the same name is warned at join, naming both ways to change it.
 *  9. A name saved with `cotal config set name` replaces the OS login.
 *
 * On Linux, a registered manager that is suspended makes pinned requests time out. Their telemetry,
 * sent only to a local sink, masks its instance ID.
 *
 * Sandboxes COTAL_HOME and a temp project root, and stops the stack with `cotal down`. It signals
 * only its chat children and the Manager pinned by its own stack journal. Needs `nats-server` on PATH.
 * Run: pnpm smoke:chat-static:live
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSmokeSandboxDown, createSuite, freePort, killAndAwaitExit, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { assertRecordIdentity } from "@cotal-ai/workspace";
import { readStackJournal } from "../src/lib/stack-journal.js";
import { openTelemetryIntake } from "./_telemetry-intake.js";

const PORT = await freePort();
const WT = resolve(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
const TSX = join(WT, "node_modules", ".bin", "tsx");
const home = mkdtempSync(join(tmpdir(), "cotal-chatstatic-home-"));
const root = mkdtempSync(join(tmpdir(), "cotal-chatstatic-root-"));
const configDir = join(home, "xdg");
const anchor = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off" };
const { check, finish } = createSuite();
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cli = (...args: string[]) => {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(anchor, args, options);
  return spawnSync(TSX, [CLI, ...args], options);
};

const partialReason = "fixture-private-retirement-failure";

async function checkRetirementOutcome(space: string, intake: Awaited<ReturnType<typeof openTelemetryIntake>>, arm?: string): Promise<void> {
  const childEnv: NodeJS.ProcessEnv = { ...env, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url, DO_NOT_TRACK: undefined };
  const before = intake.received.length;
  const built = join(WT, "bin", "dist", "cotal.js");
  const child = spawn(process.execPath, [built, "chat", "general", "--stdio", "--space", space, "--name", arm ? "fixture-private-partial-chat" : "fixture-confirmed-chat"], { cwd: root, env: childEnv, stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  let out = "";
  child.stdout.on("data", chunk => { out += chunk; });
  const records = () => out.split("\n").slice(0, -1).filter(Boolean).map(line => JSON.parse(line) as { type: string; id?: string; outcome?: string; close?: { retirement: string; connectionClosed: string; message: string } });
  try {
    child.stdin.write(`${JSON.stringify({ schemaVersion: 1, type: "connection", id: "before-close" })}\n`);
    for (let i = 0; i < 150 && child.exitCode === null && !records().some(row => row.id === "before-close"); i++) await sleep(200);
    const connected = records().some(row => row.id === "before-close" && row.outcome === "ok");
    check(`the ${arm ? "partial" : "normal"} fixture opens a real static chat`, connected);
    if (!connected) return;
    if (arm) writeFileSync(arm, "", { mode: 0o600 });
    child.stdin.end();
    const timeout = setTimeout(() => child.kill("SIGTERM"), 65_000);
    const code = await closed;
    clearTimeout(timeout);
    const close = records().find(row => row.type === "end")?.close;
    await intake.waitForCommand(before);
    const events = intake.received.slice(before).filter(row => row.event === "command" && row.command === "chat"), [event] = events;
    if (arm) {
      check("partial retirement preserves exit 4, confirmed connection close and the local reason",
        code === 4 && close?.connectionClosed === "confirmed" && close.retirement === "requested" && close.message.includes(partialReason),
        { exit: code, retirement: close?.retirement, closed: close?.connectionClosed });
      check("partial retirement records a fixed diagnostic without local reason or chat details",
        events.length === 1 && event?.outcome === "error" && event.exitCode === 4 && event.errorCode === "OPERATION_PARTIAL" &&
        event.errorMessage === "the chat session retirement was requested but not confirmed" && event.errorStack === null &&
        !JSON.stringify(events).includes("fixture-private-"),
        { events: events.length, outcome: event?.outcome, code: event?.errorCode, blank: event?.errorMessage === null });
    } else {
      check("normal retirement still exits 0 without a failure diagnostic",
        code === 0 && close?.retirement === "retired" && close.connectionClosed === "confirmed" &&
        events.length === 1 && event?.outcome === "ok" && event.errorMessage === null);
    }
  } finally { await killAndAwaitExit(child, "SIGTERM"); }
}

/** Fail only the private Manager's retirement terminal. The real admission and reply stay in use. */
async function checkPartialRetirement(space: string, server: string): Promise<void> {
  const up = cli("up", "--space", space, "--detach", "--no-manager", "--server", server);
  if (up.status !== 0) throw new Error("fixture broker did not start");
  const built = join(WT, "bin", "dist", "cotal.js");
  const preload = join(home, "retirement-fixture.mjs"), armed = join(home, "arm-retirement-fixture"), released = join(home, "release-retirement-fixture");
  const lifecycle = pathToFileURL(join(WT, "implementations", "manager", "dist", "managed-static-lifecycle.js")).href;
  writeFileSync(preload, `import { existsSync } from "node:fs";
import { ManagedStaticLifecycle } from ${JSON.stringify(lifecycle)};
const terminal = ManagedStaticLifecycle.prototype.chatTerminal;
ManagedStaticLifecycle.prototype.chatTerminal = function (...args) {
  if (existsSync(${JSON.stringify(armed)}) && !existsSync(${JSON.stringify(released)})) throw new Error(${JSON.stringify(partialReason)});
  return terminal.apply(this, args);
};
`, { mode: 0o600 });
  const intake = await openTelemetryIntake();
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, built, "supervise", "--space", space], { cwd: root, env, stdio: "ignore" });
  try {
    let answered = false;
    for (let i = 0; i < 15 && child.exitCode === null && !answered; i++) {
      answered = cli("ps", "--space", space, "--json").status === 0;
      if (!answered) await sleep(200);
    }
    check("the native Manager registers for the retirement test", answered);
    if (answered) {
      await checkRetirementOutcome(space, intake, armed);
      writeFileSync(released, "", { mode: 0o600 });
      await checkRetirementOutcome(space, intake);
    }
  } finally {
    if (!existsSync(released)) writeFileSync(released, "", { mode: 0o600 });
    await killAndAwaitExit(child, "SIGTERM");
    intake.server.close();
  }
}

function checkUnansweredDescribe(space: string, server: string): void {
  const roster = cli("ps", "--space", space, "--server", server, "--json");
  const on = (JSON.parse(roster.stdout) as { result?: { managers: { instanceId: string; state: string }[] } }).result?.managers.find(row => row.state === "answered")?.instanceId;
  const manager = readStackJournal(root)?.journal.members.find(row => row.role === "manager")?.process;
  if (roster.status !== 0 || !on || !manager || assertRecordIdentity(manager).kind !== "match")
    throw new Error("the fixture did not establish the answering manager and its owned process");
  const built = join(WT, "bin", "dist", "cotal.js");
  const scope = ["--space", space, "--server", server, "--on", on, "--json"];
  const note = "fixture-private-terminal-text";
  const expected = `cotal ps --on ${on} --json --space ${space} --server ${server}`;
  let recovery: string | undefined;
  process.kill(manager.pid, "SIGSTOP");
  try {
    for (const [verb, ...args] of [["stop", "fixture-seat"], ["input", "fixture-seat", "--text", note]] as const) {
      const reply = spawnSync(process.execPath, [built, verb, ...args, ...scope], { cwd: home, env, encoding: "utf8", timeout: 45_000 });
      const error = (JSON.parse(reply.stdout) as { error?: { code: string; message: string; remedy?: string; cause?: { code?: string } } }).error;
      const unsent = reply.status === 2 && error?.code === "TARGET_UNAVAILABLE" && error.cause?.code === "deadline-exceeded" && error.message.includes("was not sent");
      check(`${verb}: the registered manager's describe deadline refuses without sending the action`, unsent, { exit: reply.status, code: error?.code, native: error?.cause?.code });
      const command = /`(cotal ps [^`]+)`/.exec(error?.remedy ?? "")?.[1];
      check(`${verb}: the unanswered describe points to the original manager, space and broker`,
        command === expected && error?.remedy?.includes("retry the original command only once the manager answers") === true && !error.remedy.includes(note));
      if (command === expected) recovery = command;
    }
  } finally {
    if (assertRecordIdentity(manager).kind === "match") process.kill(manager.pid, "SIGCONT");
  }
  if (recovery !== undefined) {
    const followed = spawnSync(process.execPath, [built, ...recovery.slice("cotal ".length).split(" ")], { cwd: home, env, encoding: "utf8", timeout: 45_000 });
    const target = (JSON.parse(followed.stdout) as { target?: { space: string; managerInstanceId: string } }).target;
    check("the suggested roster read reaches the original manager after it resumes", followed.status === 0 && target?.space === space && target.managerInstanceId === on);
  }
}

/** A pinned request to a registered manager that does not answer names its instance ID locally. Its
 *  telemetry, sent only to a local sink, keeps the code and masks the ID in every field. */
async function checkUnansweredTelemetry(space: string, server: string): Promise<void> {
  const roster = cli("ps", "--space", space, "--server", server, "--json");
  const on = (JSON.parse(roster.stdout) as { result?: { managers: { instanceId: string; state: string }[] } }).result?.managers.find(row => row.state === "answered")?.instanceId;
  const manager = readStackJournal(root)?.journal.members.find(row => row.role === "manager")?.process;
  if (roster.status !== 0 || !on || !manager || assertRecordIdentity(manager).kind !== "match")
    throw new Error("the fixture did not establish the answering manager and its owned process");
  const intake = await openTelemetryIntake();
  const childEnv: NodeJS.ProcessEnv = { ...env, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url, DO_NOT_TRACK: undefined };
  const built = join(WT, "bin", "dist", "cotal.js");
  const run = (args: string[]) => new Promise<{ status: number | null; out: string }>((done) => {
    const child = spawn(process.execPath, [built, ...args], { cwd: home, env: childEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 45_000 });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { out += chunk; });
    child.once("close", status => done({ status, out }));
  });
  process.kill(manager.pid, "SIGSTOP");
  try {
    for (const [command, args, code] of [
      ["models", ["models", "--space", space, "--server", server, "--on", on, "--json"], "TARGET_UNAVAILABLE"],
      ["attach", ["attach", "fixture-seat", "--no-reconnect", "--space", space, "--server", server, "--on", on], "OPERATION_UNKNOWN"],
    ] as const) {
      const offset = intake.received.length;
      const reply = await run([...args]);
      await intake.waitForCommand(offset, row => row.command === command);
      const event = intake.received.slice(offset).find(row => row.event === "command" && row.command === command);
      const sent = JSON.stringify(intake.received.slice(offset));
      check(`${command} --on: the unanswered manager's instance ID is named locally and masked in every telemetry field`,
        reply.out.includes(on) && event?.errorCode === code && typeof event.errorMessage === "string" && event.errorMessage.includes("manager instance <id>") && !sent.includes(on),
        { exit: reply.status, code: event?.errorCode, carriesId: sent.includes(on), message: typeof event?.errorMessage === "string" ? event.errorMessage.split(on).join("<the id>") : event?.errorMessage });
    }
  } finally {
    if (assertRecordIdentity(manager).kind === "match") process.kill(manager.pid, "SIGCONT");
    intake.server.close();
  }
}

try {
  // A bare up can use the retained launcher. The retirement case needs the controller's process pin.
  const space = "chat-static";
  const prepared = cli("space", "create", space, "--json");
  if (prepared.status !== 0) throw new Error("the fixture space could not be prepared");
  const server = `nats://127.0.0.1:${PORT}`;
  if (process.platform === "linux") await checkPartialRetirement(space, server);
  const up = cli("up", "--space", space, "--detach", "--server", server);
  check("up --detach starts the static stack", up.status === 0, plain(up.stdout + up.stderr));
  // The detached manager may still be booting; chat needs it to admit the session.
  let answered = false;
  for (let i = 0; i < 15 && !answered; i++) {
    answered = cli("ps").status === 0;
    if (!answered) await sleep(2000);
  }
  check("the detached manager answers", answered);
  if (process.platform === "linux") checkUnansweredDescribe(space, `nats://127.0.0.1:${PORT}`);
  if (process.platform === "linux") await checkUnansweredTelemetry(space, `nats://127.0.0.1:${PORT}`);
  check("general starts durable with replay off", cli("channel", "set", "general", "--delivery", "durable", "--no-replay").status === 0);
  check("the channel #-audit is registered", cli("channel", "set", "#-audit", "--desc", "Audit channel").status === 0);

  const chat = spawn(TSX, [CLI, "chat", "general", "--plain", "--name", "static-chat"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  chat.stdout.on("data", (b: Buffer) => { out += b.toString(); });
  chat.stderr.on("data", (b: Buffer) => { out += b.toString(); });
  const prompted = /\] type a message/;
  /** Type `line` and return what the session printed up to its next prompt (30s at most). */
  const say = async (line: string): Promise<string> => {
    const from = out.length;
    chat.stdin.write(`${line}\n`);
    for (let i = 0; i < 150 && !prompted.test(out.slice(from)); i++) await sleep(200);
    return plain(out.slice(from));
  };
  try {
    for (let i = 0; i < 150 && !prompted.test(out); i++) await sleep(200);
    check("chat general --plain opens a session the manager admits", prompted.test(out), plain(out));
    const readMembers = () => {
      const members = cli("channel", "members", "general", "--json");
      return members.status === 0 ? (JSON.parse(members.stdout) as { result: { members: { name: string | null; durable: boolean }[] } }).result.members : undefined;
    };
    const membersUntil = async (test: (members: NonNullable<ReturnType<typeof readMembers>>) => boolean) => {
      for (const end = Date.now() + 30_000; Date.now() < end; await sleep(200)) {
        const members = readMembers();
        if (members && test(members)) return true;
      }
      return false;
    };
    check("the chat establishes a durable membership", await membersUntil((members) => members.some((m) => m.name === "static-chat" && m.durable)));
    const initialJoin = await say("/join general");
    check("/join reports the channel the chat opened on as already joined", initialJoin.includes("already on #general"), initialJoin);
    check("general switches to live", cli("channel", "set", "general", "--delivery", "live").status === 0);
    const left = await say("/leave general");
    check("/leave of its own channel leaves it", left.includes("left #general"), left);
    check("general switches back to durable", cli("channel", "set", "general", "--delivery", "durable").status === 0);
    check("leaving while live retires the earlier durable membership", await membersUntil((members) => !members.some((m) => m.name === "static-chat")));
    const gap = "post during the leave gap";
    check("a post is accepted while chat has left", cli("send", "-c", "general", gap).status === 0);
    const back = await say("/join general");
    check("/join returns to the channel it left", back.includes("joined #general") && !back.includes("denied"), back);
    const repeatJoin = await say("/join general");
    check("a repeated /join reports that the chat is already on the channel", repeatJoin.includes("already on #general"), repeatJoin);
    const family = await say("/join family.>");
    check("/join refuses a channel family without suggesting an unusable chat command",
      family.includes("/join denied (USAGE_INVALID): name one concrete channel, without wildcards") && !family.includes("cotal chat"), family);
    const audit = await say("/join #-audit");
    check("a denied join gives a copyable reopen command for a channel starting with a hyphen",
      audit.includes("/join denied (PERMISSION_DENIED): #-audit is outside this session's read grant. Leave and run `cotal chat '#-audit' --plain --name static-chat` to open a session on it"), audit);
    const fresh = "fresh post after rejoin";
    check("a fresh post is accepted after rejoin", cli("send", "-c", "general", fresh).status === 0);
    for (let i = 0; i < 150 && !out.includes(fresh); i++) await sleep(200);
    check("chat receives only the fresh post after rejoin", out.includes(fresh) && !out.includes(gap), plain(out.slice(-600)));
    const ops = await say("/leave ops");
    check("/leave of a channel it never joined says it was not on it", ops.includes("not on #ops"), ops);
    const pickOps = await say(":to #ops");
    check("picking a channel outside the post grant names the step that opens a session on it",
      pickOps.includes("your grant does not allow posting to #ops. Leave and run `cotal chat ops --plain --name static-chat` to open a session on it"), pickOps);
    await say(":to #general");
    const again = await say("/reconnect");
    check("/reconnect reconnects and reports its one outage once", again.includes("reconnected as the same session") && (again.match(/^gap: /gm) ?? []).length === 1, again);
    const peer = spawn(TSX, [CLI, "chat", "general", "--stdio", "--name", "peer"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
    let peerRecords = "";
    peer.stdout.on("data", (b: Buffer) => { peerRecords += b.toString(); });
    const mention = () => peerRecords.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; message?: { text: string; channel?: string; mentionsMe: boolean } })
      .find((r) => r.type === "message" && r.message?.text === "hi @peer")?.message;
    try {
      peer.stdin.write(`${JSON.stringify({ schemaVersion: 1, type: "connection", id: "c0" })}\n`);
      for (let i = 0; i < 150 && !peerRecords.includes('"id":"c0"'); i++) await sleep(200);
      chat.stdin.write("hi @peer\n");
      const sent = await say("y");
      for (let i = 0; i < 150 && !mention(); i++) await sleep(200);
      check("a --plain line `hi @peer` reaches a --stdio session named peer as a message that mentions it",
        sent.includes("[stored]") && mention()?.channel === "general" && mention()?.mentionsMe === true, { sent, message: mention() });
    } finally {
      peer.stdin.end();
      const code = await new Promise<number | null>((r) => {
        const t = setTimeout(() => r(null), 30_000);
        peer.once("exit", (c) => { clearTimeout(t); r(c); });
        if (peer.exitCode !== null) { clearTimeout(t); r(peer.exitCode); }
      });
      if (code === null) peer.kill("SIGTERM");
    }
    chat.stdin.write("/quit\n");
    const code = await new Promise<number | null>((r) => {
      const t = setTimeout(() => r(null), 30_000);
      chat.once("exit", (c) => { clearTimeout(t); r(c); });
      if (chat.exitCode !== null) { clearTimeout(t); r(chat.exitCode); }
    });
    check("/quit retires the session and exits 0", code === 0, plain(out.slice(-600)));
  } finally {
    if (chat.exitCode === null && chat.signalCode === null) chat.kill("SIGTERM");
  }

  const reopened = spawnSync(TSX, [CLI, "chat", "#-audit", "--plain", "--name", "static-chat"], {
    cwd: root, env, encoding: "utf8", timeout: 120_000, input: "/quit\n",
  });
  check("the suggested reopen command opens #-audit and exits cleanly on /quit",
    reopened.status === 0 && plain(reopened.stdout).includes("[to #-audit] type a message"), plain(reopened.stdout + reopened.stderr));

  // A peer's presence records, as a second `chat --stdio` session writes them.
  const watcher = spawn(TSX, [CLI, "chat", "--stdio", "--name", "watcher"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
  let records = "";
  watcher.stdout.on("data", (b: Buffer) => { records += b.toString(); });
  const request = (fields: Record<string, unknown>) => `${JSON.stringify({ schemaVersion: 1, ...fields })}\n`;
  const actorRows = (change: string, name = "actor") => records.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; change?: string; row?: { name: string; status: string; activity?: string } })
    .filter((r) => r.type === "presence" && r.row?.name === name && r.change === change).map((r) => [r.row!.status, r.row!.activity ?? null]);
  try {
    watcher.stdin.write(request({ type: "connection", id: "c0" }));
    for (let i = 0; i < 150 && !records.includes('"id":"c0"'); i++) await sleep(200);
    const actor = spawnSync(TSX, [CLI, "chat", "--stdio", "--name", "actor"], { cwd: root, env, encoding: "utf8", timeout: 120_000,
      input: request({ type: "connection", id: "c0" }) + request({ type: "status", id: "s1", status: "working", activity: "reviewing" }) });
    for (let i = 0; i < 150 && actorRows("left").length === 0; i++) await sleep(200);
    check("a status request with an activity reaches a peer as one presence record carrying both",
      actor.status === 0 && actor.stdout.includes('"id":"s1","outcome":"ok"') && JSON.stringify(actorRows("updated")) === JSON.stringify([["working", "reviewing"]]), { updated: actorRows("updated"), actor: actor.stdout.slice(-600) });
    // Attention and channel modes are not in the row, so changing them changes no row.
    const moder = spawnSync(TSX, [CLI, "chat", "general", "--stdio", "--name", "moder"], { cwd: root, env, encoding: "utf8", timeout: 120_000,
      input: request({ type: "connection", id: "c0" }) + request({ type: "attention", id: "a1", mode: "dnd" }) + request({ type: "channelMode", id: "m1", channel: "general", mode: "quiet" }) });
    for (let i = 0; i < 150 && actorRows("left", "moder").length === 0; i++) await sleep(200);
    check("attention and channelMode requests reach a peer as no updated record, since its row does not change",
      moder.status === 0 && moder.stdout.includes('"id":"a1","outcome":"ok"') && moder.stdout.includes('"id":"m1","outcome":"ok"') && actorRows("joined", "moder").length === 1 && actorRows("updated", "moder").length === 0,
      { updated: actorRows("updated", "moder"), moder: moder.stdout.slice(-600) });
  } finally {
    watcher.stdin.end();
    const code = await new Promise<number | null>((r) => {
      const t = setTimeout(() => r(null), 30_000);
      watcher.once("exit", (c) => { clearTimeout(t); r(c); });
      if (watcher.exitCode !== null) { clearTimeout(t); r(watcher.exitCode); }
    });
    if (code === null) watcher.kill("SIGTERM");
  }

  // The name a session takes with no --name, and the mention that reaches it by that name.
  const login = userInfo().username.trim();
  type Line = { type: string; id?: string; outcome?: string; result?: { rows?: { name: string; sessionKind?: string }[] }; message?: { text: string; mentionsMe: boolean }; close?: { retirement: string; connectionClosed: string } };
  const openSession = (childEnv: NodeJS.ProcessEnv, ...args: string[]) => {
    const child = spawn(TSX, [CLI, "chat", "general", "--stdio", ...args], { cwd: root, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    const s = { child, out: "", err: "", records: (): Line[] => s.out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line) };
    child.stdout.on("data", (b: Buffer) => { s.out += b.toString(); });
    child.stderr.on("data", (b: Buffer) => { s.err += b.toString(); });
    return s;
  };
  const session = (...args: string[]) => openSession(env, ...args);
  const reply = async (s: ReturnType<typeof session>, id: string) => {
    for (let i = 0; i < 150 && !s.records().some((r) => r.id === id); i++) await sleep(200);
    return s.records().find((r) => r.id === id);
  };
  const named = async (peer: ReturnType<typeof session>, id: string) => ((await reply(peer, id))?.result?.rows ?? []).filter((r) => r.sessionKind === "chat").map((r) => r.name);
  const opened: ReturnType<typeof session>[] = [];
  try {
    const human = session();
    opened.push(human);
    human.child.stdin.write(request({ type: "connection", id: "c0" }));
    await reply(human, "c0");
    const peer = session("--name", "mention-peer");
    opened.push(peer);
    peer.child.stdin.write(request({ type: "roster", id: "r1" }));
    const roster = await named(peer, "r1");
    check("a session opened without --name is on the roster as the OS login, with no suffix", roster.includes(login), { login, roster, err: human.err });
    peer.child.stdin.write(request({ type: "send", id: "s1", channel: "general", text: `over to you @${login}`, mentions: [login] }));
    const mentioned = () => human.records().find((r) => r.type === "message" && r.message?.text === `over to you @${login}`);
    for (let i = 0; i < 150 && !mentioned(); i++) await sleep(200);
    check("a peer's send with mentions: [<login>] reaches it with mentionsMe: true", mentioned()?.message?.mentionsMe === true, { message: mentioned(), human: human.out.slice(-600) });

    const second = session();
    opened.push(second);
    second.child.stdin.write(request({ type: "connection", id: "c0" }));
    await reply(second, "c0");
    check("a second session under the same name is warned at join, naming both ways to change it",
      new RegExp(`cotal chat: the name "${login}" is already in use here by \\S+ \\(chat session\\); a direct message to "${login}" refuses as ambiguous while both are present, so pass another --name, or save one with \`cotal config set name <name>\`, to be reached by name`).test(plain(second.err)), plain(second.err));

    const spaced = cli("config", "set", "name", "Ops Lead");
    check("a name an @mention cannot reach is refused as USAGE_INVALID with the rule",
      spaced.status === 1 && plain(spaced.stdout + spaced.stderr).includes('a name is 1 to 128 letters, digits, "_", "." or "-", starting and ending with a letter, digit or "_", so an @mention can reach it'), plain(spaced.stdout + spaced.stderr));
    const saved = cli("config", "set", "name", "ops-lead");
    const lead = session();
    opened.push(lead);
    lead.child.stdin.write(request({ type: "connection", id: "c0" }));
    await reply(lead, "c0");
    peer.child.stdin.write(request({ type: "roster", id: "r2" }));
    const after = await named(peer, "r2");
    check("a name saved with cotal config set name replaces the OS login", saved.status === 0 && after.includes("ops-lead"), { after, saved: plain(saved.stdout + saved.stderr) });
  } finally {
    for (const s of opened) s.child.stdin.end();
    for (const s of opened) {
      const code = await new Promise<number | null>((r) => {
        const t = setTimeout(() => r(null), 30_000);
        s.child.once("exit", (c) => { clearTimeout(t); r(c); });
        if (s.child.exitCode !== null) { clearTimeout(t); r(s.child.exitCode); }
      });
      if (code === null) s.child.kill("SIGTERM");
    }
  }

  if (process.platform === "linux") {
    const manager = readStackJournal(root)?.journal.members.find((row) => row.role === "manager")?.process;
    if (!manager || assertRecordIdentity(manager).kind !== "match") throw new Error("the fixture did not record its manager process");
    const intake = await openTelemetryIntake();
    const childEnv: NodeJS.ProcessEnv = { ...env, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url };
    delete childEnv.DO_NOT_TRACK;
    const name = "fixture-private-close";
    const s = openSession(childEnv, "--name", name);
    let suspended = false;
    try {
      s.child.stdin.write(request({ type: "connection", id: "before-close" }));
      if ((await reply(s, "before-close"))?.outcome !== "ok") throw new Error("the fixture chat never opened");
      if (assertRecordIdentity(manager).kind !== "match") throw new Error("the fixture manager changed before the retirement check");
      process.kill(manager.pid, "SIGSTOP");
      suspended = true;
      const closed = new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 65_000);
        s.child.once("close", (code) => { clearTimeout(timer); resolve(code); });
      });
      s.child.stdin.end();
      const exit = await closed;
      const end = s.records().find((row) => row.type === "end");
      await intake.waitForCommand();
      const event = intake.received.find((row) => row.event === "command" && row.command === "chat");
      check("an unconfirmed retirement reports a fixed diagnostic without the private close report",
        exit === 3 && end?.close?.retirement === "unknown" && end.close.connectionClosed === "confirmed" &&
        event?.exitCode === 3 && event.errorCode === "OPERATION_UNKNOWN" && event.errorMessage === "the chat session retirement was not confirmed" &&
        event.errorStack === null && !JSON.stringify(intake.received).includes(name));
    } finally {
      if (suspended && assertRecordIdentity(manager).kind === "match") process.kill(manager.pid, "SIGCONT");
      if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill("SIGTERM");
      await new Promise<void>((resolve) => intake.server.close(() => resolve()));
    }
  }
} finally {
  const down = cli("down", "--yes");
  check("down stops the stack", down.status === 0, plain(down.stdout + down.stderr));
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  finish();
}
