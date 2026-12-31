/** Drive the shipped stdio MCP command against private static and open brokers. No native host needed. */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SMOKE_BROKER_TOKEN, freePort, killAndAwaitExit, teardownOnSignal, createSuite } from "@cotal-ai/smoke-kit";
import type { IssuedAuthorityRef } from "@cotal-ai/core";

const { check, finish } = createSuite();
const scratch = mkdtempSync(join(tmpdir(), "cotal-mcp-live-"));
const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
  !entry[0].startsWith("COTAL_") && entry[1] !== undefined));
for (const [key, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_RUNTIME_DIR: "run", COTAL_HOME: "cotal", TMPDIR: "tmp" })) {
  env[key] = join(scratch, folder);
  mkdirSync(env[key]!, { recursive: true, mode: 0o700 });
}
Object.assign(env, { COTAL_TELEMETRY: "off", NO_COLOR: "1" });
process.env.COTAL_HOME = env.COTAL_HOME;
process.env.TMPDIR = env.TMPDIR;
const bin = resolve(import.meta.dirname, "../dist/cotal.js");
const {
  CotalEndpoint, createSpaceAuth, mintCreds, newIdentity, setupSpaceStreams, seedChannelRegistry,
  isReachable, withIssuerSession, issuedAttemptKey, issuedBucket,
} = await import("@cotal-ai/core");
const { authDir, saveSpaceAuth, recordMesh, TERMINAL_SEAT_HORIZON_SEC } = await import("@cotal-ai/workspace");
const { bootBroker } = await import("../../implementations/manager/smoke/_boot-broker.js");

async function until(test: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(50)) if (await test()) return;
  throw new Error(message);
}

interface Reply {
  result?: { isError?: boolean; instructions?: string; content?: Array<{ type: string; text?: string }>; tools?: Array<{ name: string; description?: string }> };
  error?: unknown;
}
const text = (reply: Reply): string => reply.result?.content?.map((c) => c.text ?? "").join("\n") ?? "";
const children: Rpc[] = [];
class Rpc {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<number | null>;
  readonly pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  seq = 0;
  badOutput = "";
  constructor(readonly space: string, readonly tag: string) {
    this.child = spawn(process.execPath, [bin, "mcp", "--space", space], { cwd: scratch, env, stdio: "pipe" });
    children.push(this);
    let output = "", errors = "";
    this.child.stdout.on("data", (chunk) => { output += String(chunk); });
    this.child.stderr.on("data", (chunk) => { errors += String(chunk); });
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      try {
        const reply = JSON.parse(line) as Reply & { id?: number };
        assert.equal((reply as { jsonrpc?: string }).jsonrpc, "2.0");
        if (reply.id === undefined) return;
        const p = this.pending.get(reply.id);
        if (p) { clearTimeout(p.timer); this.pending.delete(reply.id); p.resolve(reply); }
      } catch { this.badOutput += line; }
    });
    this.exited = new Promise((resolveExit, reject) => {
      this.child.once("error", reject);
      this.child.once("close", (code) => {
        writeFileSync(join(scratch, `${tag}.stdout`), output);
        writeFileSync(join(scratch, `${tag}.stderr`), errors);
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(`MCP exited ${code}`)); }
        this.pending.clear();
        resolveExit(code);
      });
    });
  }
  request(method: string, params: object): Promise<Reply> {
    const id = ++this.seq;
    return new Promise((resolveReply, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP request ${method} timed out`)); }, 30_000);
      this.pending.set(id, { resolve: resolveReply, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  call(name: string, args: Record<string, unknown> = {}): Promise<Reply> {
    return this.request("tools/call", { name, arguments: args });
  }
  async initialize(): Promise<string | undefined> {
    const reply = await this.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "mcp-smoke", version: "1" } });
    assert.ok(reply.result);
    assert.equal(reply.error, undefined);
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return reply.result.instructions;
  }
  async end(signal?: "SIGINT" | "SIGTERM"): Promise<void> {
    if (signal) this.child.kill(signal);
    else this.child.stdin.end();
    let timer: NodeJS.Timeout | undefined;
    try {
      const code = await Promise.race([this.exited, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`MCP shutdown of ${this.tag} (pid ${this.child.pid}) timed out after ${signal ?? "stdin EOF"}`)), 15_000); })]);
      assert.equal(code, 0);
      assert.equal(this.badOutput, "", "stdout is exclusively MCP");
    } finally { clearTimeout(timer); }
  }
}
const nameRaces: Array<{ space: string; names: string[]; routed: boolean }> = [];
/** Distinct stdio hosts contend before either one's presence has settled. */
async function competingNames(space: string, mode: "race" | "sequential"): Promise<void> {
  const name = `twin_${mode}`;
  const pair = [new Rpc(space, `${space}-${mode}-one`), new Rpc(space, `${space}-${mode}-two`)];
  const probe = new Rpc(space, `${space}-${mode}-probe`);
  try {
    await Promise.all([...pair, probe].map((rpc) => rpc.initialize()));
    const replies: Reply[] = [];
    if (mode === "race") replies.push(...await Promise.all(pair.map((rpc) => rpc.call("cotal_connect", { name }))));
    else for (const rpc of pair) replies.push(await rpc.call("cotal_connect", { name }));
    for (const reply of replies) assert.ok(!reply.result?.isError, text(reply));
    const names = replies.map((reply) => /^Connected as ([\w-]+)/.exec(text(reply))?.[1] ?? "");
    const connected = await probe.call("cotal_connect", { name: `probe_${mode}` });
    assert.ok(!connected.result?.isError, text(connected));
    const connection_id = /connection_id: ([^\s]+)/.exec(text(connected))?.[1];
    assert.ok(connection_id, text(connected));
    const roster = text(await probe.call("cotal_roster", { connection_id }));
    const delivered = await Promise.all(names.map((to) => probe.call("cotal_dm", { connection_id, to, text: "unique name routing proof" })));
    const routed = delivered.every((reply) => !reply.result?.isError && reply.error === undefined);
    const evidence = { space, mode, names, roster, routed, dm: delivered.map(text) };
    writeFileSync(join(scratch, `${space}-${mode}.json`), JSON.stringify(evidence, null, 2));
    console.log(`Name contention: ${JSON.stringify(evidence)}`);
    if (mode === "race") nameRaces.push({ space, names, routed });
    else check(`${space}: sequential hosts retain the name and report its next free suffix`,
      names[0] === name && names[1] === `${name}_2` && text(replies[1]!).includes("was taken") && routed);
  } finally {
    await Promise.all([...pair, probe].map((rpc) => rpc.end()));
  }
}

async function boundedNames(space: string, name: string, fallback: string, label: string): Promise<void> {
  const first = new Rpc(space, `${label}-one`);
  const second = new Rpc(space, `${label}-two`);
  try {
    await Promise.all([first.initialize(), second.initialize()]);
    const original = await first.call("cotal_connect", { name });
    const duplicate = await second.call("cotal_connect", { name });
    check(`${label}: stdio connects both hosts and reports the bounded fallback`,
      !original.result?.isError && text(original).startsWith(`Connected as ${name}.\n`) &&
      !duplicate.result?.isError && text(duplicate).startsWith(`Connected as ${fallback} (${JSON.stringify(name)} was taken).\n`),
      text(duplicate).split("\n")[0]);
  } finally {
    await Promise.all([first.end(), second.end()]);
  }
}

function run(args: string[]) {
  return spawnSync(process.execPath, [bin, ...args], { cwd: scratch, env, encoding: "utf8", timeout: 30_000 });
}

async function inboxOverflow(space: string): Promise<void> {
  const reader = new Rpc(space, "overflow-reader");
  const writer = new Rpc(space, "overflow-writer");
  try {
    await Promise.all([reader.initialize(), writer.initialize()]);
    const connect = async (rpc: Rpc) => {
      const result = await rpc.call("cotal_connect", { name: rpc.tag });
      const connection_id = /connection_id: (\S+)/.exec(text(result))?.[1];
      assert.ok(connection_id, text(result));
      return async (name: string, args: Record<string, unknown> = {}) => {
        const reply = await rpc.call(name, { connection_id, ...args });
        assert.ok(reply.result && !reply.result.isError, text(reply));
        return text(reply);
      };
    };
    const read = await connect(reader);
    const write = await connect(writer);
    const channel = "general";
    const omitted = /\d+ unread channel posts? (?:was|were) omitted/;
    const notice = "3 unread channel posts were omitted because the local inbox was full.";
    for (let i = 0; i < 203; i++) {
      await write("cotal_send", { channel, text: `overflow-probe-${i} end` });
    }
    let peeked = "";
    await until(async () => {
      peeked = await read("cotal_inbox", { peek: true });
      return peeked.includes("overflow-probe-202 end");
    }, "last overflow probe did not reach the reader");
    const drained = await read("cotal_inbox");
    check("MCP inbox reports how many unread channel posts overflowed and how to recover them",
      drained.includes(notice) && drained.includes("cotal_history reads it, one channel at a time"));
    const pages = [await read("cotal_history", { channel })];
    while (pages.length < 8) {
      const before = /call cotal_history with before: (\d+)\./.exec(pages.at(-1)!)?.[1];
      if (!before) break;
      pages.push(await read("cotal_history", { channel, before: Number(before) }));
    }
    check("MCP channel history gives the reader the posts its full inbox dropped",
      pages.length === 5 && [0, 1, 2, 202].every((i) => pages.some((page) => page.includes(`overflow-probe-${i} end`))),
      pages.map((page) => page.slice(-120)));
    check("MCP peek shows the overflow without clearing the notice or posts",
      peeked.includes(notice) && drained.includes("overflow-probe-3 end") && drained.includes("overflow-probe-202 end") && !drained.includes("overflow-probe-2 end"));
    check("MCP clearing read consumes the overflow notice", !(await read("cotal_inbox")).match(omitted));
    await write("cotal_send", { channel, text: "below-cap-probe" });
    await until(async () => (await read("cotal_inbox", { peek: true })).includes("below-cap-probe"), "control post did not reach the reader");
    const control = await read("cotal_inbox");
    check("an ordinary MCP delivery does not report omissions", control.includes("below-cap-probe") && !omitted.test(control));
  } finally {
    await Promise.all([reader.end(), writer.end()]);
  }
}

/** This suite's identity directories, under the Cotal home where provision makes them or in the temp dir where earlier versions did. */
const identities = () => [join(env.COTAL_HOME!, "app-identities"), env.TMPDIR!].flatMap((parent) => (existsSync(parent) ? readdirSync(parent) : []).filter((name) => name.startsWith("cotal-app-identity-")));
const persona = "---\nname: default\nsubscribe: [general]\nallowSubscribe: [general, team.>]\nallowPublish: [general]\ncapabilities: []\n---\n\nA local conversation.\n";
const staticSpace = `mcpstatic${process.pid}`;
const auth = await createSpaceAuth(staticSpace);
const broker = await bootBroker(auth);
let observer: InstanceType<typeof CotalEndpoint> | undefined;
let sender: InstanceType<typeof CotalEndpoint> | undefined;
let openBroker: ReturnType<typeof spawn> | undefined;
let releaseOpen: (() => void) | undefined;
try {
  for (const args of [["help"], ["help", "mcp"], ["mcp", "--help"]]) {
    const r = run(args);
    assert.ifError(r.error);
    check(`shipped ${args.join(" ")} succeeds and lists mcp`, r.status === 0 && /\bmcp\b/.test(r.stdout));
  }
  const chat = run(["chat", "--help"]);
  check("positive control chat --help still offers --stdio", chat.status === 0 && chat.stdout.includes("--stdio"));
  for (const args of [["mcp", "extra"], ["mcp", "--space", ""]]) {
    const r = run(args);
    check(`invalid MCP arguments are refused before serving (${JSON.stringify(args)})`, r.status !== 0 && r.stdout === "");
  }
  const root = join(scratch, "project");
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(root, ".cotal", "agents", "default.md"), persona);
  saveSpaceAuth(authDir(root), auth);
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: broker.servers, space: staticSpace, creds: provisioner });
  await seedChannelRegistry({ servers: broker.servers, space: staticSpace, creds: provisioner, file: { channels: { general: { replay: false } } } });
  recordMesh({ space: staticSpace, server: broker.servers, root, mode: "auth", origin: "manual", ts: new Date().toISOString() });
  observer = new CotalEndpoint({ space: staticSpace, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "observer"), channels: [], card: { name: "probe", kind: "endpoint" }, consume: false, registerPresence: false });
  observer.on("error", () => {});
  await observer.start();
  sender = new CotalEndpoint({ space: staticSpace, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "operator"), channels: [], card: { name: "sender", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false, watchChannels: false });
  sender.on("error", () => {});
  await sender.start();

  const rpc = new Rpc(staticSpace, "static");
  const instructions = await rpc.initialize();
  const advertised = (await rpc.request("tools/list", {})).result?.tools ?? [];
  const tools = advertised.map((t) => t.name);
  for (const [surface, copy] of [["initialize", instructions], ["tools/list cotal_connect", advertised.find((t) => t.name === "cotal_connect")?.description]]) {
    check(`${surface} describes direct local connections and persona narrowing, not approval`,
      Boolean(copy?.includes("Open and static local spaces connect directly") && copy.includes("default persona") && copy.includes("narrow") && !/approv/i.test(copy)), copy);
  }
  check("the stock gateway advertises connect, wait, inbox and docs, not managed-seat authority", ["cotal_connect", "cotal_wait", "cotal_inbox", "cotal_docs"].every((t) => tools.includes(t)) && !tools.includes("cotal_spawn") && !tools.includes("cotal_yield"));
  check("initialize and tools/list create no identity", identities().length === 0);
  check("initialization never seeds connector packages", !existsSync(join(env.XDG_CONFIG_HOME!, "cotal", "seed")) && !existsSync(join(env.XDG_CONFIG_HOME!, "cotal", "extensions")));
  const extensions = join(env.XDG_CONFIG_HOME!, "cotal", "extensions");
  mkdirSync(join(extensions, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(extensions, "blocks the CLI overlay", { flag: "wx" });
  try {
    const refused = await rpc.call("cotal_connect", { name: "reader" });
    check("a subprocess startup refusal reaches cotal_connect with the CLI diagnostic",
      refused.result?.isError === true && text(refused).includes(`move ${extensions} aside to an unused name`) && identities().length === 0,
      text(refused));
  } finally { unlinkSync(extensions); }
  const connected = await rpc.call("cotal_connect", { name: "reader" });
  assert.equal(connected.result?.isError, undefined, text(connected));
  const handle = /connection_id: ([^\s]+)/.exec(text(connected))?.[1];
  assert.ok(handle, text(connected));
  check("cotal_connect returns a real connection and the persona channel grants", text(connected).includes("general") && identities().length === 1);
  for (const [surface, copy] of [["initialize", instructions ?? ""], ["cotal_connect", text(connected)]]) {
    const unavailable = [...new Set(copy.match(/\bcotal_[a-z][a-z_]*\b/g))].filter((name) => !tools.includes(name));
    check(`${surface} names only tools served by stdio MCP`, unavailable.length === 0, unavailable);
  }
  await until(() => observer!.getRoster().some((p) => p.card.name === "reader"), "reader presence missing");
  const presence = observer.getRoster().find((p) => p.card.name === "reader")!;
  check("presence uses the mcp connector and one stable lifecycle", presence.card.meta?.connector === "mcp" && Boolean(presence.lifecycleUid));
  const who = presence.card.id;
  const evidence = await withIssuerSession({ servers: broker.servers, space: staticSpace, auth, tls: false }, async ({ jsm }) => {
    const bucket = issuedBucket(staticSpace);
    const msg = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.v1.${who}.${presence.lifecycleUid}.*` });
    assert.ok(msg, "issued evidence must exist");
    return JSON.parse(new TextDecoder().decode(msg.data)) as { ref: IssuedAuthorityRef; expiresAt?: number };
  });
  check("static credential issuance lasts to the terminal horizon, not 15 minutes", Number.parseInt(evidence.ref.generation.slice(0, 8), 16) === TERMINAL_SEAT_HORIZON_SEC && (evidence.expiresAt === undefined || evidence.expiresAt === TERMINAL_SEAT_HORIZON_SEC));
  writeFileSync(join(scratch, "issuance.json"), JSON.stringify(evidence, null, 2));
  check("missing connection handle cannot reach the mesh", Boolean((await rpc.call("cotal_roster")).result?.isError));
  check("foreign connection handle cannot reach the mesh", Boolean((await rpc.call("cotal_roster", { connection_id: "foreign" })).result?.isError));
  const duplicate = await rpc.call("cotal_connect", { name: "other" });
  check("one stdio process refuses a second live identity", Boolean(duplicate.result?.isError) && identities().length === 1);
  const status = await rpc.call("cotal_status", { connection_id: handle, attention: "dnd" });
  assert.ok(!status.result?.isError, text(status));
  const wait = rpc.call("cotal_wait", { connection_id: handle, seconds: 5 });
  await sleep(100);
  await sender.unicast(who, "direct wake proof");
  const woke = await wait;
  check("cotal_wait wakes on a real DM without chat or a polling loop", !woke.result?.isError && text(woke).includes("direct wake proof"));
  await sender.multicast("mention wake proof", { channel: "general", mentions: ["reader"] });
  const mention = await rpc.call("cotal_wait", { connection_id: handle, seconds: 5 });
  check("cotal_wait also wakes on a real channel mention in dnd", !mention.result?.isError && text(mention).includes("mention wake proof"));
  const roster = await rpc.call("cotal_roster", { connection_id: handle });
  const active = observer.getRoster().filter((p) => p.card.name === "reader" && p.status !== "offline");
  check("messaging preserves the original principal and lifecycle", !roster.result?.isError && active.length === 1 && active[0]!.card.id === who && active[0]!.lifecycleUid === presence.lifecycleUid);
  const disconnected = await rpc.call("cotal_disconnect", { connection_id: handle });
  check("explicit disconnect retires and removes its local identity", !disconnected.result?.isError && identities().length === 0);
  const retired = await withIssuerSession({ servers: broker.servers, space: staticSpace, auth, tls: false }, async ({ jsm }) => {
    const bucket = issuedBucket(staticSpace);
    const msg = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${issuedAttemptKey(evidence.ref)}` });
    assert.ok(msg, "issued attempt must exist");
    return JSON.parse(new TextDecoder().decode(msg.data)) as { state: string };
  });
  check("disconnect revokes the broker-side issuance", retired.state === "revoked");
  check("a disconnected handle cannot be reused", Boolean((await rpc.call("cotal_roster", { connection_id: handle })).result?.isError));
  await rpc.end();

  const client = new Client({ name: "mcp-live", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, "mcp", "--space", staticSpace], cwd: scratch, env });
  try {
    await client.connect(transport);
    // The SDK does not expose the exit status. Observe the child without changing how close signals it.
    const child = (transport as unknown as { _process: ChildProcess })._process;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; identities: number }>((resolveExit) => {
      child.once("exit", (code, signal) => resolveExit({ code, signal, identities: identities().length }));
    });
    const reply = await client.callTool({ name: "cotal_connect", arguments: { name: "sdk_close" } });
    assert.ok(!reply.isError, JSON.stringify(reply));
    assert.equal(identities().length, 1);
    await client.close();
    const exit = await exited;
    assert.deepEqual(exit, { code: 0, signal: null, identities: 0 });
    check("TypeScript SDK close exits normally with the static identity retired", true);
  } finally {
    await client.close();
  }

  for (const signal of [undefined, "SIGINT", "SIGTERM"] as const) {
    const server = new Rpc(staticSpace, `exit-${signal ?? "eof"}`);
    await server.initialize();
    const reply = await server.call("cotal_connect", { name: `exit_${signal ?? "eof"}` });
    assert.ok(!reply.result?.isError, text(reply));
    assert.equal(identities().length, 1);
    await server.end(signal);
    check(`${signal ?? "stdin EOF"} finishes owned identity cleanup`, identities().length === 0);
  }
  const survivor = new Rpc(staticSpace, "survivor");
  const killed = new Rpc(staticSpace, "killed");
  await survivor.initialize();
  await killed.initialize();
  assert.ok(text(await survivor.call("cotal_connect", { name: "alice" })).includes("Connected as alice"));
  assert.ok(text(await killed.call("cotal_connect", { name: "bob" })).includes("Connected as bob"));
  await until(() => observer!.getRoster().some((p) => p.card.name === "bob" && p.status !== "offline"), "bob presence missing");
  const abandoned = identities();
  killed.child.kill("SIGKILL");
  await killed.exited;
  await sleep(3_000);
  const restarted = new Rpc(staticSpace, "restarted");
  await restarted.initialize();
  const reclaimed = text(await restarted.call("cotal_connect", { name: "bob" }));
  console.log(`Restart result: ${reclaimed}`);
  check("a killed conversation host reclaims its name immediately", reclaimed.startsWith("Connected as bob.\n") && !reclaimed.includes("was taken"));
  check("restart retires only the abandoned identity", identities().length === 2 && abandoned.filter((dir) => identities().includes(dir)).length === 1);
  const collision = new Rpc(staticSpace, "collision");
  await collision.initialize();
  const occupied = text(await collision.call("cotal_connect", { name: "alice" }));
  check("a live conversation still owns its name", occupied.includes("Connected as alice_2") && occupied.includes("was taken"));
  await collision.end();
  await restarted.end();
  await survivor.end();

  const narrowed = new Rpc(staticSpace, "narrow");
  await narrowed.initialize();
  const bad = await narrowed.call("cotal_connect", { name: "limited", channels: [{ channel: "forbidden", access: "read-post" }] });
  check("connect refuses permissions outside the persona without issuing an identity", Boolean(bad.result?.isError) && identities().length === 0);
  await narrowed.end();
  await competingNames(staticSpace, "sequential");
  await competingNames(staticSpace, "race");

  const openSpace = `mcpopen${process.pid}`;
  const port = await freePort();
  const store = mkdtempSync(join(env.TMPDIR!, SMOKE_BROKER_TOKEN));
  openBroker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", store], { stdio: "ignore" });
  releaseOpen = teardownOnSignal(openBroker, store);
  const servers = `nats://127.0.0.1:${port}`;
  await until(async () => openBroker!.exitCode === null && await isReachable(servers), "owned open broker did not start");
  await setupSpaceStreams({ servers, space: openSpace });
  recordMesh({ space: openSpace, server: servers, root, mode: "open", origin: "manual", ts: new Date().toISOString() });
  const open = new Rpc(openSpace, "open");
  await open.initialize();
  const openReply = await open.call("cotal_connect", { name: "reader" });
  const openHandle = /connection_id: (\S+)/.exec(text(openReply))?.[1];
  check("an open mesh also connects through the shipped command", !openReply.result?.isError && Boolean(openHandle));
  assert.ok(openHandle, text(openReply));
  const remaining = new Rpc(openSpace, "remaining");
  await remaining.initialize();
  const remainingReply = await remaining.call("cotal_connect", { name: "remaining" });
  const remainingHandle = /connection_id: (\S+)/.exec(text(remainingReply))?.[1];
  assert.ok(!remainingReply.result?.isError && remainingHandle, text(remainingReply));
  const retiredReply = await open.call("cotal_disconnect", { connection_id: openHandle });
  assert.ok(!retiredReply.result?.isError && text(retiredReply).startsWith("Disconnected "), text(retiredReply));
  await until(async () => /(?:^|\n)· reader(?:\/[^\s]+)? — offline\b/.test(text(await remaining.call("cotal_roster", { connection_id: remainingHandle }))),
    "retired reader did not appear offline");
  const offlineDm = await remaining.call("cotal_dm", { connection_id: remainingHandle, to: "reader", text: "sent after retirement" });
  const receipt = text(offlineDm);
  check("an MCP DM to a retired connection succeeds without promising delivery",
    !offlineDm.result?.isError && receipt.startsWith("Sent to reader. reader is offline.") &&
    receipt.includes("stored, but delivery is not confirmed. Only the same lifecycle can receive it, and only if its inbox still exists.") &&
    receipt.includes("A new session with the same name does not receive it."), receipt);
  const successor = await open.call("cotal_connect", { name: "reader" });
  const successorHandle = /connection_id: (\S+)/.exec(text(successor))?.[1];
  assert.ok(!successor.result?.isError && text(successor).startsWith("Connected as reader.") && successorHandle && successorHandle !== openHandle, text(successor));
  const successorInbox = await open.call("cotal_inbox", { connection_id: successorHandle });
  check("the new same-name MCP connection does not inherit the retired connection's DM",
    !successorInbox.result?.isError && text(successorInbox) === "Inbox empty, no new messages.", text(successorInbox));
  await remaining.end();
  await open.end();
  check("open-mesh EOF removes its identity record", identities().length === 0);
  await competingNames(openSpace, "sequential");
  await competingNames(openSpace, "race");
  await boundedNames(openSpace, "a".repeat(128), `${"a".repeat(126)}_2`, "maximum-length name");
  await boundedNames(openSpace, `${"b".repeat(125)}🙂z`, `${"b".repeat(125)}_2`, "supplementary character at the cut");
  await inboxOverflow(openSpace);

  const userSpace = `mcpuser${process.pid}`;
  recordMesh({ space: userSpace, server: servers, root, mode: "user", origin: "manual", ts: new Date().toISOString(),
    userAuth: { provider: "cotal", idp: { url: "https://example.invalid", issuer: "https://example.invalid", audience: "cotal" }, endpoints: { url: "https://example.invalid" } } });
  const user = new Rpc(userSpace, "user");
  await user.initialize();
  const refused = await user.call("cotal_connect", { name: "reader" });
  check("signed-in spaces refuse instead of inventing native session identity", Boolean(refused.result?.isError) && /native conversation identity/.test(text(refused)) && identities().length === 0);
  await user.end();
  console.log(`Evidence retained at ${scratch}`);
  check("simultaneous hosts on static and open spaces receive distinct names that route unambiguously",
    nameRaces.length === 2 && nameRaces.every(({ names, routed }) =>
      names.length === 2 && names.includes("twin_race") && names.includes("twin_race_2") && routed));
} finally {
  for (const rpc of children) await killAndAwaitExit(rpc.child);
  await sender?.stop();
  await observer?.stop();
  if (openBroker) await killAndAwaitExit(openBroker);
  releaseOpen?.();
  await broker.stop();
}
finish();
