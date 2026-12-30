/**
 * A Claude Code agent that comes back keeps its permission mode. It starts in the mode its launch named, or in a
 * lower one when the person changed it to that while it ran, and in no higher one.
 *
 *  a. An agent started without a mode and then set to Ask comes back in Ask: after a stop, after a second one, when
 *     its process is restarted after a crash, and when another Manager resumes it.
 *  b. An agent started with a mode, as a start from a page names it, is kept and comes back in that mode.
 *  c. A mode lowered in such an agent stays lowered, and `plan` counts as the mode that asks.
 *  d. A mode record that can't be read counts as the mode that asks. One without a mode, from an earlier version,
 *     changes nothing.
 *  e. A session change and a mode change close together lose neither.
 *  f. Where this computer doesn't allow Full access any more, an agent that started with it isn't started again.
 *  g. The Manager's record of the agent names the mode it was started in. What the agent changes in its folder raises
 *     nothing. An agent whose record names no mode, or whose file for it is gone, is refused by name. The file goes when
 *     the agent is removed.
 *  h. An agent whose program is killed is kept, and comes back in the mode it was last in.
 *  i. Every other launch option comes back with its value, which only the secret store holds: after a sleep, after a crash
 *     and from the next process of the same Manager. No record, answer or log has the value. Where one value of them is
 *     gone or changed, or another Manager asks, nothing starts, and a running agent goes on. The checks of a first start
 *     run on them again. An agent starts, stops and goes also when the store fails, and what stays behind is removed later.
 *
 * No shipped runtime restarts a crashed Claude Code seat in place, so the crash part of a. builds that launch and
 * starts nothing. The resume part stops before its process starts too.
 *
 * Live: a JWT-auth scratch broker, the delivery daemon, the real Manager on its pty runtime and the real Claude Code
 * connector running a scripted `claude` (claude-session-proof-seat.mjs) under a private HOME.
 *
 * Run: pnpm smoke:manager-claude-permission-kept
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, createSpaceAuth, discardLaunchArtifacts, mintCreds, mintLifecycleUid, newIdentity, provisionAgent, setupSpaceStreams, type ControlReply, type LaunchSpec } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, setFullAccess, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import { wireRefusal } from "../src/sleep-dispatch.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "linux") skipSuite("the scripted claude seat runs on the Linux pty runtime");

const here = dirname(fileURLToPath(import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-claude-mode-")));
const home = join(root, "home"), profile = join(root, "profile"), bin = join(root, "bin");
for (const dir of [home, profile, bin, join(root, ".cotal", "agents")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const claude = join(bin, "claude");
writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${join(here, "claude-session-proof-seat.mjs")}" "$@"\n`);
chmodSync(claude, 0o700);
writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
// Its first setup is finished, so each seat gets a terminal.
writeFileSync(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }), { mode: 0o600 });
const MODES = ["default", "acceptEdits", "auto", "bypassPermissions"] as const;
for (const name of ["asked", ...MODES.map((mode) => `starts-${mode.toLowerCase()}`), "full", "two-options", "never-asks", "with-options", "store-fails", "no-options", "late-store", "no-file"])
  writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nClaude seat.\n`);
Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal-home"), PATH: [bin, process.env.PATH ?? ""].join(delimiter) });
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];

let passed = 0, failed = 0;
const check = (label: string, condition: boolean, detail?: unknown): void => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
  if (condition) passed++; else failed++;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(probe: () => T | undefined | false, ms: number): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
    const value = probe();
    if (value) return value;
  }
  return undefined;
}
const said: string[] = [], print = console.error;
console.error = (...args: unknown[]) => { said.push(args.map(String).join(" ")); print(...args); };

type LogEntry = { seat?: string; pid?: number; argv?: string[]; hook?: string; reply?: string };
const logEntries = (): LogEntry[] => {
  const path = join(root, "claude-log.jsonl");
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry);
};
const modeIn = (argv: readonly string[] | undefined): string | undefined => {
  const at = argv?.indexOf("--permission-mode") ?? -1;
  return at < 0 ? undefined : argv?.[at + 1];
};
/** The scripted program logs every run without a terminal under one name. */
const starts = (name: string): string[][] => logEntries().flatMap((e) => e.seat === (name === "full" ? "structured-dozer" : name) && e.argv ? [e.argv] : []);
const startedIn = (name: string): string | undefined => modeIn(starts(name).at(-1));

const space = `claude-mode-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const broker = await bootBroker(auth);
saveSpaceAuth(authDir(root), auth);
const manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let peer: CotalEndpoint | undefined;
let provisioner: CotalEndpoint | undefined;
let next: Manager | undefined;

const uids = new Map<string, string>();
const statePath = (name: string): string => join(root, ".cotal", "claude-sessions", `${name}-${uids.get(name)}.json`);
const inline = join(root, ".cotal", "run", "inline");
const modeFile = (name: string, mode: string): string => join(inline, `${uids.get(name)}.claude-permission-mode.${mode}`);
/** Every file about its mode that lies there for an agent. */
const modeFiles = (name: string): string[] => existsSync(inline) ? readdirSync(inline).filter((file) => file.startsWith(`${uids.get(name)}.claude-permission-mode.`)).map((file) => join(inline, file)) : [];
const recorded = (name: string): Record<string, unknown> => JSON.parse(readFileSync(statePath(name), "utf8")) as Record<string, unknown>;
const roster = (name: string) => peer!.getRoster().find((p) => p.card.name === name);

let turns = 0;
/** One turn, so the agent has a conversation and its hooks name its mode. `mode` is what the person set before it. */
const turn = async (name: string, mode?: string): Promise<void> => {
  if (mode !== undefined) writeFileSync(join(root, `mode-${name}`), mode);
  await until(() => roster(name)?.status === "idle", 30_000);
  const text = `TURN_${++turns}_`;
  await peer!.unicastAttributed(roster(name)!.card.id, text);
  await until(() => logEntries().some((e) => e.reply?.includes(text)), 20_000);
  await until(() => roster(name)?.status === "idle", 15_000);
};
const start = async (name: string, launchOptions?: Record<string, unknown>): Promise<ControlReply> => {
  const reply = await manager.startAgent({ name, agent: "claude", events: false, ...(launchOptions ? { launchOptions } : {}) });
  if (!reply.ok) throw new Error(`${name} did not start: ${reply.error}`);
  uids.set(name, manager["agents"].get(name)!.lifecycleUid);
  return reply;
};
/** Stop an agent as the page does, change what lies on disk while it is stopped, and start it again. */
const comesBack = async (name: string, whileStopped?: () => void): Promise<{ mode?: string; conversation?: string; error?: string }> => {
  const before = starts(name).length;
  const stopped = await manager.sleep(name, undefined, { now: true });
  if (!stopped.ok) return { error: `not kept: ${stopped.error}` };
  whileStopped?.();
  const woke = await manager.wake(name);
  if (!woke.ok) return { error: `not started again: ${woke.error}` };
  await until(() => starts(name).length > before, 10_000);
  return { mode: startedIn(name), conversation: (woke.data as { conversation?: string }).conversation };
};
const same = (got: { mode?: string; conversation?: string }, mode: string): boolean => got.mode === mode && got.conversation === "same";

try {
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  await manager.start();
  provisioner = new CotalEndpoint({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), card: { name: "prov", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  await provisioner.start();
  const peerId = newIdentity(), peerUid = mintLifecycleUid();
  const peerCreds = await provisionAgent(provisioner, auth, peerId, { subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: peerUid });
  peer = new CotalEndpoint({ space, servers: broker.servers, creds: peerCreds, lifecycleUid: peerUid, card: { id: peerId.id, name: "peer", kind: "agent" }, channels: ["general"], consume: false });
  peer.on("error", () => {});
  await peer.start();

  // a. No mode in the launch. The Manager starts it in Auto, and the person then sets it to Ask.
  await start("asked");
  const first = startedIn("asked");
  await turn("asked");
  await turn("asked", "default");
  const back = await comesBack("asked");
  check("a1. an agent started without a mode and then set to Ask comes back in Ask", first === "auto" && same(back, "default"), { first, back });
  await turn("asked");
  const again = await comesBack("asked");
  check("a2. and in Ask a second time", same(again, "default"), again);
  await turn("asked", "default");

  // The launches after a crash and after a change of Manager, built by the code that starts them.
  const seat = manager["agents"].get("asked")!;
  const connector = await manager["resolveConnector"]("claude");
  const restarted: { spec: LaunchSpec } = await manager["sessionRecovery"]["buildRestart"](seat, seat.restart!, connector, undefined);
  discardLaunchArtifacts(restarted.spec.artifacts);
  check("a3. its restart after a crash starts it in Ask", modeIn(restarted.spec.args) === "default", { mode: modeIn(restarted.spec.args) });
  const entry = manager["resumeEntryOf"](seat);
  const successor = new Manager({ space, runtime: "pty", workspaceRoot: root });
  let resumed: LaunchSpec | undefined;
  successor["reserveCustody"] = () => undefined;
  successor["spawnCustodied"] = async (_runtime, _name, spec) => {
    resumed = spec;
    discardLaunchArtifacts(spec.artifacts);
    throw new Error("the suite starts no process here");
  };
  await turn("asked", "default");
  const resume = await successor["resumePreservedAgent"]({ ...entry, identity: { mode: "open", id: "asked", lifecycleUid: seat.lifecycleUid },
    launch: { ...entry.launch, sessionId: recorded("asked").sessionId as string } });
  check("a4. a resume by another Manager starts it in Ask", modeIn(resumed?.args) === "default", { mode: modeIn(resumed?.args), ...(resumed ? {} : { resume }) });

  // d. What the record says is the only change here: the agent itself was in Ask.
  await turn("asked", "default");
  const older = await comesBack("asked", () => {
    const { permissionMode: _, ...rest } = recorded("asked");
    writeFileSync(statePath("asked"), JSON.stringify(rest), { mode: 0o600 });
  });
  check("d1. a record without a mode, from an earlier version, changes nothing", same(older, "auto"), older);
  await turn("asked");
  const logged = said.length;
  const damaged = await comesBack("asked", () => writeFileSync(statePath("asked"), JSON.stringify({ ...recorded("asked"), permissionMode: 7 }), { mode: 0o600 }));
  check("d2. a record whose mode can't be read counts as Ask", same(damaged, "default"), damaged);
  check("d3. and the Manager's log says so", said.slice(logged).some((line) => line.includes("asked") && line.includes("last permission mode couldn't be read, so it asks before it acts")),
    said.slice(logged).filter((line) => line.includes("permission")));

  // e. The person changes the mode and clears the conversation at once.
  await turn("asked", "acceptEdits");
  const session = recorded("asked").sessionId;
  writeFileSync(join(root, "switch-asked"), "");
  const switched = await until(() => recorded("asked").sessionId !== session && recorded("asked"), 15_000);
  check("e1. a new session keeps the mode recorded before it", switched !== undefined && switched.permissionMode === "acceptEdits", { switched: switched !== undefined, mode: switched?.permissionMode });
  await turn("asked", "plan");
  const both = recorded("asked");
  check("e2. and a new mode keeps the session recorded before it", both.sessionId === switched?.sessionId && both.permissionMode === "plan",
    { session: both.sessionId === switched?.sessionId, mode: both.permissionMode });

  // b. and c. The page sends the mode as a launch option.
  for (const mode of MODES) {
    const name = `starts-${mode.toLowerCase()}`;
    await start(name, { "permission-mode": mode });
    await turn(name);
    const kept = await comesBack(name);
    check(`b. an agent started with ${mode} is kept and comes back in it`, startedIn(name) === mode && same(kept, mode), kept);
  }
  for (const [name, changed, expected] of [["starts-bypasspermissions", "acceptEdits", "acceptEdits"], ["starts-auto", "plan", "default"], ["starts-acceptedits", "bypassPermissions", "acceptEdits"]] as const) {
    await turn(name, changed);
    const lowered = await comesBack(name);
    check(`c. ${name.replace("starts-", "started with ")}, last in ${changed}: it comes back in ${expected}`, same(lowered, expected), lowered);
  }

  // f. Without its terminal nothing can ask, so this computer's setting decides at each start.
  setFullAccess("allowed");
  await start("full", { "seat-mode": "structured", "permission-mode": "bypassPermissions" });
  await turn("full");
  const stopped = await manager.sleep("full", undefined, { now: true });
  setFullAccess("never");
  const runs = starts("full").length;
  const never = await manager.wake("full");
  check("f1. an agent started with Full access isn't started again where that is set to Never, and the answer says why",
    stopped.ok && !never.ok && /was started with Full access, and this computer doesn't allow that now/.test(never.error ?? "") && /set to Never/.test(never.error ?? "") && starts("full").length === runs, { stopped, never });
  setFullAccess("allowed");
  const allowed = await manager.wake("full");
  await until(() => starts("full").length > runs, 10_000);
  check("f2. it starts again with Full access once that is allowed", allowed.ok && starts("full").length === runs + 1 && startedIn("full") === "bypassPermissions", { allowed, starts: starts("full").length - runs, mode: startedIn("full") });

  // g. The agent runs as the same user, so it can write in the folder of its files, and into the record of its last mode.
  const auto = "starts-auto";
  const says = (permissionMode: string): string => `${JSON.stringify({ version: 1, lifecycleUid: uids.get(auto), permissionMode })}\n`;
  await turn(auto, "auto");
  const full = (): void => writeFileSync(statePath(auto), JSON.stringify({ ...recorded(auto), permissionMode: "bypassPermissions" }), { mode: 0o600 });
  const changed = await comesBack(auto, () => { for (const file of modeFiles(auto)) writeFileSync(file, says("bypassPermissions"), { mode: 0o600 }); full(); });
  check("g1. an agent started with auto comes back in auto although its file and the record of its last mode say Full access", same(changed, "auto"), changed);
  await turn(auto, "auto");
  const beside = await comesBack(auto, () => { writeFileSync(modeFile(auto, "bypassPermissions"), says("bypassPermissions"), { mode: 0o600 }); full(); });
  check("g2. and although a file for Full access lies beside it", same(beside, "auto"), beside);

  await turn(auto, "auto");
  const asleep = await manager.sleep(auto, undefined, { now: true });
  const before = starts(auto).length, own = modeFile(auto, "auto"), was = existsSync(own);
  rmSync(own, { force: true });
  const gone = await manager.wake(auto);
  check("g3. an agent whose own file for the mode is gone isn't started", asleep.ok && was && !gone.ok && (gone.error ?? "").includes(own) && starts(auto).length === before, { asleep, was, gone });
  writeFileSync(own, "", { mode: 0o600 });
  const held = manager["sleepComponent"]["asleep"].get(auto)!, kept = held.record;
  const others = kept.agent.dependencies.filter((path) => path !== own);
  const refusals: Record<string, string | undefined> = {};
  for (const [what, files] of [["names none", []], ["names two", [own, modeFile(auto, "bypassPermissions")]], ["names another agent's", [modeFile("starts-bypasspermissions", "bypassPermissions")]],
    ["names a mode Cotal doesn't keep", [modeFile(auto, "dontAsk")]], ["names a file elsewhere", [join(root, `${uids.get(auto)}.claude-permission-mode.auto`)]]] as const) {
    held.record = { ...kept, agent: { ...kept.agent, dependencies: [...others, ...files] } };
    const refused = await manager.wake(auto);
    refusals[what] = refused.ok ? "started" : refused.error;
  }
  held.record = kept;
  check("g4. a record that doesn't name this agent's own file for one mode starts nothing", others.length < kept.agent.dependencies.length && starts(auto).length === before &&
    Object.values(refusals).every((error) => /imperative launch options have no non-secret durable source \(permission-mode\)/.test(error ?? "")), refusals);
  const restored = await manager.wake(auto);
  await until(() => starts(auto).length > before, 10_000);
  check("g5. with its own record and file it starts again", restored.ok && startedIn(auto) === "auto" && starts(auto).length === before + 1, { restored, mode: startedIn(auto) });
  const target = "starts-default";
  await turn(target);
  delete manager["agents"].get(target)!.launch.claudePermissionMode;
  const earlier = await manager.sleep(target, undefined, { now: true });
  check("g6. an agent started before Cotal recorded the mode can't sleep, and the answer names the option", !earlier.ok && earlier.outcome === "not-executed" && /were not kept \(permission-mode\)/.test(earlier.error ?? ""), earlier);
  await start("two-options", { "permission-mode": "auto", verbose: "" });
  await turn("two-options");
  await turn("two-options", "acceptEdits");
  const second = await comesBack("two-options");
  check("g7. an agent started with a second option comes back with it, in the lower mode it was last in", same(second, "acceptEdits") && starts("two-options").at(-1)!.includes("--verbose") && !modeFiles("two-options").length, second);
  await start("never-asks", { "permission-mode": "dontAsk" });
  await turn("never-asks");
  const other = await comesBack("never-asks");
  check("g8. and so does one started with a mode that has no file of its own", same(other, "dontAsk") && !modeFiles("never-asks").length, other);

  // h. The program ends by itself, so its hooks say nothing more.
  const crashes = async (name: string): Promise<{ mode?: string; conversation?: string; error?: string }> => {
    const runs = starts(name).length;
    process.kill(logEntries().filter((e) => e.seat === name && e.argv).at(-1)!.pid!, "SIGKILL");
    const status = (): string | undefined => manager["list"]().find((row) => row.name === name)?.status;
    if (!await until(() => status() === "asleep", 20_000)) return { error: `not kept: ${status() ?? "gone"}` };
    const woke = await manager.wake(name);
    if (!woke.ok) return { error: `not started again: ${woke.error}` };
    await until(() => starts(name).length > runs, 10_000);
    return { mode: startedIn(name), conversation: (woke.data as { conversation?: string }).conversation };
  };
  await turn(auto, "auto");
  const killed = await crashes(auto);
  check("h1. an agent started with auto whose program is killed is kept and comes back in auto", same(killed, "auto"), killed);
  await turn(auto, "default");
  const lowered = await crashes(auto);
  check("h2. and in Ask when it was last in that", same(lowered, "default"), lowered);

  // i. A value can be a key, so it is looked for in everything that the Manager writes about the agent and says.
  const VALUE = `value-${randomUUID()}`, options = "with-options";
  const kept7 = { betas: VALUE, "max-turns": "7" }, names = "betas, max-turns";
  const optionFiles = (name: string): string[] => readdirSync(inline).filter((file) => file.startsWith(`${uids.get(name)}.launch-options.`));
  const instance = manager["startState"].managerInstanceId!;
  const stored = (name: string): string => join(root, ".cotal", "auth", "launch-options", instance, `${uids.get(name)}.json`);
  const has = (name: string): boolean => [["--betas", VALUE], ["--max-turns", "7"]].every(([flag, value]) => { const argv = starts(name).at(-1)!, at = argv.indexOf(flag); return at >= 0 && argv[at + 1] === value; });
  const recordOf = (name: string): string => readFileSync(join(root, ".cotal", "seat-records", space, `${name}.json`), "utf8");
  const answers: unknown[] = [], records: string[] = [];
  const mark = said.length;
  answers.push(await start(options, kept7));
  await turn(options);
  records.push(recordOf(options));
  const asked = await manager.sleep(options, undefined, { check: true });
  const rested = await manager.sleep(options);
  records.push(recordOf(options));
  const runsBefore = starts(options).length;
  const back1 = await manager.wake(options);
  await until(() => starts(options).length > runsBefore, 10_000);
  answers.push(asked, rested, back1);
  check("i1. an agent started with two options sleeps and comes back with both, in its conversation",
    asked.ok && rested.ok && back1.ok && (back1.data as { conversation?: string }).conversation === "same" && starts(options).length === runsBefore + 1 && has(options), { asked, rested, back1 });
  await turn(options);
  const crashed = await crashes(options);
  records.push(recordOf(options));
  check("i2. and after its program was killed", crashed.conversation === "same" && has(options), crashed);
  await turn(options);

  const digest = optionFiles(options)[0]?.split(".").at(-1) ?? "none";
  const running = manager["agents"].get(options)!, live = manager["resumeEntryOf"](running), leaves = manager["resumeEntry"](running);
  check("i3. the record names the options and holds a digest of them, and what leaves this computer has neither value nor digest",
    records.every((text) => text.includes('"unresolvedLaunchOptionKeys":["betas","max-turns"]') && text.includes(digest)) && live.dependencies.some((path) => path.endsWith(digest)) && !JSON.stringify(leaves).includes(digest) && /^[0-9a-f]{64}$/.test(digest));
  const stranger = new Manager({ space, runtime: "pty", workspaceRoot: root });
  stranger["startState"].managerInstanceId = "another";
  check("i4. another Manager on this computer refuses the record by the option names",
    manager["inventoryReferenceError"](live, true) === undefined && stranger["inventoryReferenceError"](live, true) === `imperative launch options have no non-secret durable source (${names})`);

  // Nothing of it, or a part of it: neither may stop a running agent, and neither may start one that sleeps.
  const entry7 = readFileSync(stored(options), "utf8"), pid = running.handle.pid;
  const parsed = JSON.parse(entry7) as { options: string };
  const part = JSON.stringify({ ...parsed, options: JSON.stringify({ betas: VALUE }) });
  rmSync(stored(options));
  const lost = [await manager.sleep(options), await manager.sleep(options, undefined, { now: true }), await manager.sleep(options, undefined, { check: true })];
  answers.push(...lost);
  check("i5. a running agent whose options are gone from the store isn't stopped by any kind of sleep, and each answer names them with the code that an update takes as never",
    lost.every((reply) => !reply.ok && wireRefusal(reply).code === "unimplemented" && reply.outcome === "not-executed" && (reply.error ?? "").includes(`(${names})`)) && manager["agents"].get(options)?.handle.pid === pid && roster(options)?.status === "idle", lost);
  writeFileSync(stored(options), entry7, { mode: 0o600 });
  const again7 = await manager.sleep(options, undefined, { now: true }), atRest = starts(options).length;
  const wakes: ControlReply[] = [];
  for (const text of [part, "{", undefined]) {
    if (text === undefined) rmSync(stored(options)); else writeFileSync(stored(options), text, { mode: 0o600 });
    wakes.push(await manager.wake(options));
  }
  writeFileSync(stored(options), entry7, { mode: 0o600 });
  answers.push(again7, ...wakes);
  check("i6. a sleeping agent isn't started with a part of its options, with a damaged entry or without one, and stays asleep",
    again7.ok && wakes.every((reply) => !reply.ok && (reply.error ?? "").includes(`(${names})`)) && starts(options).length === atRest && manager["sleepComponent"]["asleep"].has(options), wakes);
  const policy = join(root, ".cotal", "config.json");
  writeFileSync(policy, JSON.stringify({ modelPolicy: { worker: { models: ["m-allowed"] } } }));
  const governed = await manager.wake(options);
  rmSync(policy);
  answers.push(governed);
  check("i7. a model policy that came while it slept refuses the wake, as it refuses a start with options", !governed.ok && /modelPolicy\.worker/.test(governed.error ?? "") && starts(options).length === atRest, governed);

  // The store fails for this agent: it starts, and it can be stopped.
  const secrets = manager["config"].secrets, away = (key: string): void => { if (key.includes("launch-options")) throw new Error("the store is not there"); };
  const failing = Object.assign(Object.create(secrets) as typeof secrets, {
    put: async (key: string, value: string) => { away(key); await secrets.put(key, value); },
    delete: async (key: string) => { away(key); await secrets.delete(key); },
  });
  const store = (value: typeof secrets): void => { (manager["config"] as { secrets: unknown }).secrets = value; };
  store(failing);
  answers.push(await start("store-fails", kept7));
  await turn("store-fails");
  const unkept = await manager.sleep("store-fails", undefined, { now: true });
  answers.push(unkept);
  check("i8. where the store fails the agent starts and works, and a sleep is refused by the option names", has("store-fails") && !unkept.ok && unkept.code === "UNSUPPORTED" && (unkept.error ?? "").includes(`(${names})`), unkept);
  await manager["opStop"]({ name: "store-fails", graceful: true }, "owner", true);
  const stoppedAnyway = await until(() => !manager["agents"].has("store-fails"), 20_000);
  store(secrets);
  check("i9. and it stops, with its file left for later", stoppedAnyway === true && optionFiles("store-fails").length === 1);

  const removed: string[] = [];
  let wrote = false;
  store(Object.assign(Object.create(secrets) as typeof secrets, {
    put: async (key: string, value: string) => { if (key.includes("launch-options")) await new Promise((done) => setTimeout(done, 6_000)); await secrets.put(key, value); wrote ||= key.includes("launch-options"); },
    delete: async (key: string) => { if (key.includes("launch-options")) removed.push(key); await secrets.delete(key); },
  }));
  await start("no-options");
  await start("late-store", kept7);
  check("i14. what the store writes after the start stopped waiting for it doesn't stay there", await until(() => wrote && !existsSync(stored("late-store")), 10_000) === true && manager["agents"].has("late-store"));
  removed.length = 0;
  await manager["opStop"]({ name: "no-options", graceful: true }, "owner", true);
  const plain = await until(() => !manager["agents"].has("no-options"), 20_000) === true && removed.length === 0;
  store(secrets);
  await start("no-file", kept7);
  const written = existsSync(stored("no-file"));
  for (const file of optionFiles("no-file")) rmSync(join(inline, file));
  await manager["opStop"]({ name: "no-file", graceful: true }, "owner", true);
  check("i15. the entry of an agent goes also when it removed the file for it, and an agent without options doesn't touch the store",
    written && plain && await until(() => !existsSync(stored("no-file")), 20_000) === true, { written, plain });

  const lay = modeFiles(auto).length;
  await manager["opStop"]({ name: auto, graceful: true }, "owner", true);
  await until(() => !modeFiles(auto).length, 20_000);
  check("g9. every file for its mode goes when the agent is removed", lay === 2 && !modeFiles(auto).length, { lay, now: modeFiles(auto).length });
  await manager["opStop"]({ name: "two-options", graceful: true }, "owner", true);
  check("i10. the entry and the file of an agent's options go when it is removed", await until(() => !optionFiles("two-options").length && !existsSync(stored("two-options")), 20_000) === true);

  // The next process of this Manager. Only the sleeping agent is left for it.
  for (const name of [...manager["agents"].keys()]) await manager["opStop"]({ name, graceful: true }, "owner", true);
  await until(() => manager["agents"].size === 0, 40_000);
  await manager.stop();
  next = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
  await next.start();
  const later = starts(options).length, woke = await next.wake(options);
  await until(() => starts(options).length > later, 10_000);
  answers.push(woke);
  check("i11. the next process of the same Manager wakes the agent with its options", woke.ok && next["startState"].managerInstanceId === instance && starts(options).length === later + 1 && has(options), woke);
  check("i12. and removes what an earlier one left for an agent that is gone", await until(() => !optionFiles("store-fails").length, 10_000) === true && optionFiles(options).length === 1 && existsSync(stored(options)));
  const texts = [...records, ...answers.map((answer) => JSON.stringify(answer)), recordOf(options)], logs = said.slice(mark);
  check("i13. the value is in no record, answer or log, and the digest in no answer or log",
    !texts.some((text) => text.includes(VALUE)) && !logs.some((line) => line.includes(VALUE) || line.includes(digest)) && !answers.some((answer) => JSON.stringify(answer).includes(digest)) && logs.length > 0, { records: records.length, answers: answers.length, logs: logs.length });
} catch (error) {
  check(`scenario threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  await peer?.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  for (const running of [manager, next]) try { await running?.stop({ withAgents: true }); } catch { /* not started, or stopped */ }
  try { await delivery?.stop(); } catch { /* not started */ }
  await broker.stop();
  rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 44;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`claude-permission-kept.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
