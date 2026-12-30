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
 *  g. An agent whose saved start mode is gone, damaged, another agent's or none that Cotal keeps is refused by name,
 *     and so is one that was started with a second option. The saved mode goes when the agent is removed.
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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, createSpaceAuth, discardLaunchArtifacts, mintCreds, mintLifecycleUid, newIdentity, provisionAgent, setupSpaceStreams, type ControlReply, type LaunchSpec } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, setFullAccess, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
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
for (const name of ["asked", ...MODES.map((mode) => `starts-${mode.toLowerCase()}`), "full", "two-options", "never-asks"])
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

type LogEntry = { seat?: string; argv?: string[]; hook?: string; reply?: string };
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

const uids = new Map<string, string>();
const statePath = (name: string): string => join(root, ".cotal", "claude-sessions", `${name}-${uids.get(name)}.json`);
const savedModePath = (name: string): string => join(root, ".cotal", "run", "inline", `${uids.get(name)}.claude-permission-mode.json`);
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

  // g. The saved start mode.
  const target = "starts-default";
  await turn(target);
  const asleep = await manager.sleep(target, undefined, { now: true });
  const saved = existsSync(savedModePath(target)) ? readFileSync(savedModePath(target), "utf8") : undefined;
  const before = starts(target).length;
  const refusals: Record<string, string | undefined> = {};
  const parsed = saved === undefined ? {} : JSON.parse(saved) as Record<string, unknown>;
  for (const [what, text] of [["gone", undefined], ["damaged", "{"], ["another agent's", JSON.stringify({ ...parsed, lifecycleUid: uids.get("starts-auto") })],
    ["a mode Cotal doesn't keep", JSON.stringify({ ...parsed, permissionMode: "dontAsk" })]] as const) {
    if (text === undefined) rmSync(savedModePath(target), { force: true }); else if (saved !== undefined) writeFileSync(savedModePath(target), text, { mode: 0o600 });
    const refused = await manager.wake(target);
    refusals[what] = refused.ok ? "started" : refused.error;
  }
  check("g1. an agent whose saved start mode is gone, damaged, another agent's or none that Cotal keeps isn't started",
    asleep.ok && saved !== undefined && starts(target).length === before && Object.values(refusals).every((error) => /permission.mode/.test(error ?? "") && error !== "started"), { asleep, refusals });
  if (saved !== undefined) writeFileSync(savedModePath(target), saved, { mode: 0o600 });
  const restored = await manager.wake(target);
  await until(() => starts(target).length > before, 10_000);
  check("g2. with the saved mode in place it starts again", restored.ok && startedIn(target) === "default" && starts(target).length === before + 1, { restored, mode: startedIn(target) });
  await turn(target);
  rmSync(savedModePath(target), { force: true });
  const earlier = await manager.sleep(target, undefined, { now: true });
  check("g3. an agent started before Cotal saved the mode is refused as before", !earlier.ok && /imperative launch options have no non-secret durable source \(permission-mode\)/.test(earlier.error ?? ""), earlier);
  await start("two-options", { "permission-mode": "auto", verbose: "" });
  await turn("two-options");
  const second = await manager.sleep("two-options", undefined, { now: true });
  check("g4. an agent started with a second option is refused as before", !second.ok && /\(permission-mode, verbose\)/.test(second.error ?? "") && !existsSync(savedModePath("two-options")), second);
  await start("never-asks", { "permission-mode": "dontAsk" });
  await turn("never-asks");
  const other = await manager.sleep("never-asks", undefined, { now: true });
  check("g5. and so is one started with a mode Cotal doesn't keep", !other.ok && /\(permission-mode\)/.test(other.error ?? "") && !existsSync(savedModePath("never-asks")), other);
  const gone = savedModePath("starts-auto"), was = existsSync(gone);
  await manager["opStop"]({ name: "starts-auto", graceful: true }, "owner", true);
  await until(() => !existsSync(gone), 20_000);
  check("g6. the saved mode goes when the agent is removed", was && !existsSync(gone), { was, now: existsSync(gone) });
} catch (error) {
  check(`scenario threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  await peer?.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  try { await manager.stop({ withAgents: true }); } catch { /* not started */ }
  try { await delivery?.stop(); } catch { /* not started */ }
  await broker.stop();
  rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 24;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`claude-permission-kept.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
