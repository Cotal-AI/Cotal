/*
 * The interactive Claude Code seat's native reads (`interactive-native.ts`) from the shipped native
 * lane down to the command socket, with this suite as the command mod. The feed is the real one,
 * opened with this process's pid as the Claude pid, and the built `dist/command-reader.cjs` runs as
 * this process's child, so its hello and the one-shot `answer` helper travel the real socket.
 *
 * Covered: with no feed or no reader the lane serves no native controls and refuses the catalog
 * `unimplemented`. With a reader, presence shows native reads (never native actions), the catalog
 * lists settings, rules and hooks only, and MCP, extensions, sessions and tasks are refused
 * `unimplemented`. Each read asks the mod for `policy` and answers closed rows with no matcher, hook
 * command or private setting. A mod that fails or answers late is `unavailable`, never an empty
 * view. A mod on a Claude Code that reports the engine's values adds MCP and extensions to the
 * catalog, with the mode on settings, and the native counter moves when it does. The reader leaving
 * withdraws the flag.
 *
 * Run: pnpm smoke:claude-interactive-native
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";
import { NativeLane } from "../../connector-core/dist/native-lane.js";
import { openCommandFeed, type CommandFeed } from "../src/command-feed.js";
import { interactiveNative } from "../src/interactive-native.js";

const EXPECTED_CELLS = 29;
const READER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "command-reader.cjs");
const scratch = mkdtempSync(join(tmpdir(), "interactive-native-"));
process.env.TMPDIR = scratch;
const env = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LANG: "C.UTF-8" };
const { check, finish, passed, failed } = createSuite();
const children = new Set<ChildProcess>();
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const PRIVATE = "private-interactive-fixture";

type Request = Record<string, unknown> & { id: string; op: string; route: string };

/** The reader's next request, which must be `op`; anything else ends the suite with a named failure
 *  rather than a TypeError on a missing request. */
async function expectOp(reader: ReturnType<typeof startReader>, op: string): Promise<Request> {
  const req = await reader.next();
  if (req?.op !== op) throw new Error(`expected the dispatcher to ask the mod for ${op}, got ${req ? req.op : "no request"}`);
  return req;
}

async function until(cond: () => boolean, ms = 5_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) if (cond()) return true;
  return cond();
}

function startReader(claude: string) {
  const child = spawn(process.execPath, [READER, "read", "--claude", claude], { env, stdio: ["ignore", "pipe", "ignore"] });
  children.add(child);
  const lines: Request[] = [];
  createInterface({ input: child.stdout! }).on("line", (l) => lines.push(JSON.parse(l) as Request));
  const next = async (): Promise<Request | undefined> => ((await until(() => lines.length > 0)) ? lines.shift() : undefined);
  return { child, next };
}

function answer(req: Request, frame: Record<string, unknown>): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [READER, "answer", req.route], { env, stdio: ["pipe", "ignore", "ignore"] });
    children.add(child);
    child.on("close", (code) => resolve(code));
    child.stdin!.on("error", () => {});
    child.stdin!.end(JSON.stringify({ id: req.id, ...frame }));
  });
}

const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const POLICY = {
  op: "policy", session: SESSION,
  effective: { autoMemoryEnabled: false, showTurnDuration: true, spinnerTipsEnabled: false, autoUpdatesChannel: "stable" },
  rules: [
    { behavior: "allow", rule: "Bash(sleep 8)", source: "userSettings" },
    { behavior: "deny", rule: `Read(./${PRIVATE})`, source: "projectSettings" },
  ],
  hooks: [{ event: "PreCompact", source: "userSettings" }],
};

const RUNTIME = "rt-interactive";
const caller = { self: false, caller: "alice.web.1", envelopeId: "e1", runtimeId: RUNTIME };
const budget = () => ({ deadlineMs: 30_000, receivedAt: performance.now() });

let feed: CommandFeed | undefined;
const lane = new NativeLane();
lane.bindRuntime({ id: RUNTIME, startedAt: 1 });
let seq = 0;
let titles = new Set<string>();
const titled = async (id: string, title: string) => id === SESSION && titles.has(title);
lane.attach(interactiveNative(() => feed, titled), true, (s) => { seq = s; });
const read = (kind: string) => lane.read({ runtimeId: RUNTIME, kind } as never, budget(), caller);

async function unserved(): Promise<void> {
  const noFeed = new NativeLane();
  noFeed.bindRuntime({ id: RUNTIME, startedAt: 1 });
  noFeed.attach(interactiveNative(() => undefined), true);
  const catalog = await noFeed.read({ runtimeId: RUNTIME, kind: "catalog" }, budget(), caller);
  check("with no command socket, presence shows no native controls and the catalog is unimplemented",
    !noFeed.flags().nativeControls && !catalog.ok && catalog.code === "unimplemented", catalog);
  const none = await read("catalog");
  check("with no reader, the catalog is unimplemented", !lane.flags().nativeControls && !none.ok && none.code === "unimplemented", none);
}

async function served(reader: ReturnType<typeof startReader>): Promise<void> {
  const before = seq;
  check("a reader saying hello moves the native counter and shows native reads, never native actions",
    await until(() => seq > before && lane.flags().nativeControls) && !lane.flags().nativeActions, { seq, flags: lane.flags() });
  // The dispatcher asks each new reader once what it serves; an older Claude Code reports no engine values.
  await answer(await expectOp(reader, "policy"), POLICY);
  const catalog = await read("catalog");
  check("the catalog lists the seat's session, rules, hooks and settings, none writable",
    catalog.ok && catalog.data.kind === "catalog" && JSON.stringify(catalog.data.items) === JSON.stringify([
      { kind: "sessions", writable: false }, { kind: "rules", writable: false }, { kind: "hooks", writable: false }, { kind: "settings", writable: false }]), catalog);
  const refusals = await Promise.all(["mcp", "extensions", "checkpoints", "tasks"].map(read));
  check("MCP, extensions, checkpoints and tasks are unimplemented",
    refusals.every((r) => !r.ok && r.code === "unimplemented"), refusals);

  const settingsRead = read("settings");
  const req = await reader.next();
  check("a settings read asks the mod for policy", req?.op === "policy", req);
  if (!req) throw new Error("the settings read asked the mod nothing");
  await answer(req, POLICY);
  const settings = await settingsRead;
  const rows = settings.ok && settings.data.kind === "settings" ? settings.data.items : [];
  check("settings answers the four preferences, read-only with no offers",
    JSON.stringify(rows.map((r) => [r.setting, r.value, r.editable, r.actions.length, r.scope]).sort()) ===
      JSON.stringify([["auto-memory", false, false, 0, "session"], ["show-turn-duration", true, false, 0, "session"], ["spinner-tips", false, false, 0, "session"], ["update-channel", "stable", false, 0, "session"]]), rows);

  const rulesRead = read("rules");
  await answer(await expectOp(reader, "policy"), POLICY);
  const rules = await rulesRead;
  const ruleRows = rules.ok && rules.data.kind === "rules" ? rules.data.items : [];
  check("rules carry each effect, tool label and scope, without the matcher",
    ruleRows.some((r) => r.subject === "Bash" && r.effect === "allow" && r.scope === "profile") &&
    ruleRows.some((r) => r.subject === "Read" && r.effect === "deny" && r.scope === "project" && r.description === "Rule details are hidden.") &&
    !JSON.stringify(rules).includes(PRIVATE) && !JSON.stringify(rules).includes("sleep 8"), rules);

  const hooksRead = read("hooks");
  await answer(await expectOp(reader, "policy"), POLICY);
  const hooks = await hooksRead;
  check("hooks carry the event and its scope", hooks.ok && hooks.data.kind === "hooks" &&
    hooks.data.items.length === 1 && hooks.data.items[0]!.event === "PreCompact" && hooks.data.items[0]!.scope === "profile", hooks);

  const failing = read("rules");
  await answer(await expectOp(reader, "policy"), { op: "error", reason: "$.settings.read threw" });
  const failedRead = await failing;
  check("a mod that cannot read settings is unavailable, never an empty view", !failedRead.ok && failedRead.code === "unavailable", failedRead);

  const late = read("settings");
  await expectOp(reader, "policy");
  const lateRead = await late;
  check("a mod that does not answer is unavailable", !lateRead.ok && lateRead.code === "unavailable", lateRead);

  const bad = read("hooks");
  await answer(await expectOp(reader, "policy"), { ...POLICY, hooks: [{ event: "PreCompact", source: "policySettings" }] });
  const badRead = await bad;
  check("a policy answer naming a managed source is dropped by the parser, and the read is unavailable", !badRead.ok && badRead.code === "unavailable", badRead);
}

const ENGINE = {
  ...POLICY, mode: "plan", rewind: true, renamable: true,
  servers: [{ name: "cotal", scope: "dynamic", state: "connected" }, { name: "docs", scope: "user", state: "needs-auth" }],
  plugins: [{ name: "cotal", scope: "session", state: "enabled" }, { name: "off-plugin", scope: "user", state: "disabled" }],
};

async function engine(): Promise<ReturnType<typeof startReader>> {
  const reader = startReader("2.1.346");
  const probe = await expectOp(reader, "policy");
  const before = seq;
  await answer(probe, ENGINE);
  check("a new reader whose probe reports the engine's values moves the native counter", await until(() => seq > before), { seq, before });
  const settingsRead = read("settings");
  await answer(await expectOp(reader, "policy"), ENGINE);
  const settings = await settingsRead;
  const rows = settings.ok && settings.data.kind === "settings" ? settings.data.items : [];
  check("settings then carries the permission mode, read-only",
    rows.some((r) => r.setting === "permission-mode" && r.value === "plan" && !r.editable && !r.actions.length), rows);
  const catalog = await read("catalog");
  check("the catalog now lists MCP and extensions read-only, and sessions and checkpoints writable",
    catalog.ok && catalog.data.kind === "catalog" && JSON.stringify(catalog.data.items) === JSON.stringify([
      { kind: "mcp", writable: false }, { kind: "extensions", writable: false }, { kind: "sessions", writable: true }, { kind: "checkpoints", writable: true },
      { kind: "rules", writable: false }, { kind: "hooks", writable: false }, { kind: "settings", writable: false }]), catalog);
  check("...and presence now shows native actions", lane.flags().nativeActions, lane.flags());
  const mcpRead = read("mcp");
  await answer(await expectOp(reader, "policy"), ENGINE);
  const mcp = await mcpRead;
  const servers = mcp.ok && mcp.data.kind === "mcp" ? mcp.data.items : [];
  const extRead = read("extensions");
  await answer(await expectOp(reader, "policy"), ENGINE);
  const ext = await extRead;
  const plugins = ext.ok && ext.data.kind === "extensions" ? ext.data.items : [];
  check("MCP rows carry each server's state and scope, and extension rows each plugin's, with no offers",
    servers.some((r) => r.title === "cotal" && "connection" in r && r.connection === "connected" && r.scope === "session") &&
    servers.some((r) => r.title === "docs" && "connection" in r && r.connection === "needs-auth" && r.scope === "profile") &&
    plugins.some((r) => r.title === "off-plugin" && "enabled" in r && r.enabled === false && r.scope === "profile") &&
    [...servers, ...plugins].every((r) => r.actions.length === 0), { servers, plugins });
  await rewinding(reader);
  await renaming(reader);
  return reader;
}

async function renaming(reader: ReturnType<typeof startReader>): Promise<void> {
  const viewRead = read("sessions");
  await answer(await expectOp(reader, "policy"), ENGINE);
  const view = await viewRead;
  const row = view.ok && view.data.kind === "sessions" ? view.data.items[0] : undefined;
  check("sessions holds the seat's own session, titled generically, offering rename",
    view.ok && view.data.items.length === 1 && row?.current === true && row.title === "Claude session" &&
    row.actions.map((a) => a.action).join() === "session-rename", view);
  const revision = view.ok ? view.data.revision : "";
  if (!row) throw new Error("the sessions view has no row to rename");
  const renaming = act("session-rename", revision, row.id, { title: "Release notes" });
  const ask = await expectOp(reader, "rename");
  titles = new Set(["Release notes"]);
  await answer(ask, { op: "rename", outcome: "started", session: SESSION });
  const renamed = await renaming;
  check("a rename asks the mod for /rename with the title, and applies once the transcript shows it",
    ask?.op === "rename" && ask.title === "Release notes" && renamed.ok && renamed.data.state.status === "applied", { ask, renamed });
  const again = read("sessions");
  await answer(await expectOp(reader, "policy"), ENGINE);
  const fresh = await again;
  const freshRow = fresh.ok && fresh.data.kind === "sessions" ? fresh.data.items[0] : undefined;
  if (!freshRow) throw new Error("the fresh sessions view has no row to rename");
  const refusing = act("session-rename", fresh.ok ? fresh.data.revision : "", freshRow.id, { title: "/clear" });
  await answer(await expectOp(reader, "rename"), { op: "rename", outcome: "refused", reason: "a session title is plain words, not a command or a URL" });
  const refused = await refusing;
  check("a title the mod refuses is refused, failed-precondition, with nothing renamed",
    refused.ok && refused.data.state.status === "refused" && refused.data.state.code === "failed-precondition", refused);
}

const act = (action: string, revision: string, resourceId: string, args: Record<string, unknown> = {}, key = `k${Math.random().toString(36).slice(2).padEnd(20, "0")}`) =>
  lane.act({ runtimeId: RUNTIME, revision, key, action, resourceId, args } as never, budget(), { ...caller, envelopeId: key });

async function rewinding(reader: ReturnType<typeof startReader>): Promise<void> {
  const viewRead = read("checkpoints");
  const ask = await expectOp(reader, "checkpoints");
  await answer(ask, { op: "checkpoints", points: [{ index: 2, digest: "0a1b2c3d" }, { index: 4, digest: "4e5f6071" }] });
  const view = await viewRead;
  const points = view.ok && view.data.kind === "checkpoints" ? view.data.items : [];
  check("checkpoints lists each point as a conversation point offering preview and restore, with no prompt text",
    ask?.op === "checkpoints" && points.length === 2 && points.every((r) => r.checkpointType === "conversation" &&
      r.actions.map((a) => a.action).join() === "checkpoint-preview,checkpoint-restore"), view);
  const revision = view.ok ? view.data.revision : "";
  const target = points[1];
  if (!target) throw new Error("the checkpoints view has no second point to act on");
  const previewing = act("checkpoint-preview", revision, target.id);
  const previewAsk = await expectOp(reader, "rewind");
  await answer(previewAsk, { op: "rewind", outcome: "restorable" });
  const preview = await previewing;
  check("a preview asks the mod to check that point only, and answers restorable",
    previewAsk?.op === "rewind" && previewAsk.index === 4 && previewAsk.digest === "4e5f6071" && previewAsk.preview === true &&
    preview.ok && preview.data.state.status === "preview" && preview.data.state.restorable === true, { previewAsk, preview });
  const previewKey = preview.ok ? preview.data.key : "";
  const restoring = act("checkpoint-restore", revision, target.id, { previewKey });
  const restoreAsk = await expectOp(reader, "rewind");
  await answer(restoreAsk, { op: "rewind", outcome: "loaded" });
  const restored = await restoring;
  // The rewind changed the conversation, so the view the restore was offered on is stale now.
  const stale = await act("checkpoint-preview", revision, target.id);
  check("a restore asks the mod to rewind there, applies, and makes the earlier view stale",
    restoreAsk?.op === "rewind" && restoreAsk.preview === false && restored.ok && restored.data.state.status === "applied" &&
    !stale.ok && stale.code === "failed-precondition", { restoreAsk, restored, stale });
  const again = await read("checkpoints");
  await answer(await expectOp(reader, "checkpoints"), { op: "checkpoints", points: [{ index: 2, digest: "0a1b2c3d" }] });
  const fresh = await again;
  const freshRev = fresh.ok ? fresh.data.revision : "";
  const freshId = fresh.ok && fresh.data.kind === "checkpoints" ? fresh.data.items[0]?.id : undefined;
  if (!freshId) throw new Error("the fresh checkpoints view has no point to act on");
  const refusing = act("checkpoint-preview", freshRev, freshId);
  await answer(await expectOp(reader, "rewind"), { op: "rewind", outcome: "refused", reason: "a turn is running" });
  const refused = await refusing;
  check("a point the mod refuses is refused, failed-precondition, and nothing changed",
    refused.ok && refused.data.state.status === "refused" && refused.data.state.code === "failed-precondition", refused);
}

async function leaves(reader: ReturnType<typeof startReader>, which: string): Promise<void> {
  const before = seq;
  reader.child.kill("SIGTERM");
  check(`the ${which} reader leaving moves the counter and withdraws native reads`, await until(() => seq > before && !lane.flags().nativeControls), lane.flags());
  const after = await read("settings");
  check(`...and a read after the ${which} reader left is unimplemented`, !after.ok && after.code === "unimplemented", after);
}

try {
  await unserved();
  feed = await openCommandFeed(process.pid, { warn: () => {} });
  lane.attach(interactiveNative(() => feed, titled), true, (s) => { seq = s; });
  const reader = startReader("2.1.332");
  await served(reader);
  await leaves(reader, "first");
  await leaves(await engine(), "second");
  feed.close();
} catch (e) {
  check("the suite ran to its end", false, (e as Error).stack);
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
  check(`the suite ran its ${EXPECTED_CELLS} cells`, passed() + failed() === EXPECTED_CELLS, passed() + failed());
  finish();
  process.exit();
}
