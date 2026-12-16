/**
 * A Jcode seat's native controls (SPEC 13.22, revision 11) against the installed Jcode binary: the
 * shipped dispatcher and the shipped native lane over a real private Jcode instance, launched and
 * connected the way the seat does it, in a private home. No provider is configured and no model turn
 * runs: the session's history is written with Jcode's own `send_message` without a reply.
 *
 * Covered against Jcode itself: the bridge advertises `runtime_commands` and the catalog lists
 * extensions, sessions and history; sessions lists the seat's own session as current and another
 * saved session of the same folder, with Jcode's titles and no native id or path; history pages the
 * seat's own session's messages in Jcode's order, and another session's history is `unavailable`
 * because Jcode answers only the attached connection; a project skill is listed with project scope;
 * `session-rename` renames the seat's session and Jcode's own listing, read from a second
 * connection, shows the new title while the other session keeps its own; a refused title and a
 * rename of another session's row change nothing in Jcode; and the rev 10 `rename` command still
 * renames through the same request.
 *
 * Needs the Jcode binary: `COTAL_JCODE_BIN` (default `jcode` on PATH). Without it the suite says SKIP
 * and passes, so the gated run on a machine with no Jcode proves only the fake-client half
 * (jcode-native-controls.smoke.ts).
 *
 * Run: pnpm smoke:jcode-native-controls   (runs this file after the fake-client half)
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JcodeClient, launchInstance } from "@1jehuang/jcode-sdk";
import { AGENT_CONTRACTS, type NativeActionOutput, type NativeControlsOutput } from "@cotal-ai/core";
import { NativeLane } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { jcodeCommands } from "../src/commands.js";
import { recordMcpReadyEvents } from "../src/native-mcp.js";
import type { HostTurnState } from "../src/host-turns.js";

const binary = process.env.COTAL_JCODE_BIN?.trim() || "jcode";
const version = spawnSync(binary, ["--version"], { encoding: "utf8" });
if (version.status !== 0) {
  console.log(`SKIP Jcode native controls live: ${binary} is not installed`);
  process.exit(0);
}
console.log(`  jcode: ${version.stdout.trim()}`);

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "jcode-native-live-"));
const home = join(root, "home"), cwd = join(root, "work");
const skillFixtures = [
  { name: "native-agents-skill", path: join(cwd, ".agents", "skills"), scope: "project" },
  { name: "native-claude-skill", path: join(cwd, ".claude", "skills"), scope: "project" },
  { name: "native-live-skill", path: join(cwd, ".jcode", "skills"), scope: "project" },
  { name: "native-profile-skill", path: join(home, "skills"), scope: "profile" },
  { name: "native-foreign-skill", path: join(root, "other-work", ".agents", "skills"), scope: "absent" },
];
for (const { name, path } of skillFixtures) {
  mkdirSync(join(path, name), { recursive: true });
  writeFileSync(join(path, name, "SKILL.md"), `---\nname: ${name}\ndescription: An inert fixture skill.\n---\n\nDo nothing.\n`);
}
mkdirSync(home, { recursive: true });
writeFileSync(join(home, "mcp.json"), JSON.stringify({
  servers: {
    "disabled-live-mcp": { command: "/bin/true", enabled: false },
  },
}));
const RID = "jcode-native-live-runtime";
const json = (v: unknown) => JSON.stringify(v);
/** A page as the suite reads it: every kind's rows, with the fields the checks look at. */
type Row = { id: string; kind: string; writable: boolean; title: string; scope: string; state: string; current?: true; actions: unknown[]; role: string; text: string; cut?: true; category: string; description?: string };
type Read = { runtime: NativeControlsOutput["runtime"]; kind: string; revision: string; items: Row[]; nextCursor?: string };

// Native manifest fixture only. Do not start a child run or ask a model to make one.
function overnightFixture(runId: string, parent: string, status: "running" | "completed", minute: number): string {
  const dir = join(home, "overnight", "runs", runId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "manifest.json"), at = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  writeFileSync(file, json({
    version: 1, run_id: runId, parent_session_id: parent, coordinator_session_id: `fixture-${runId}`,
    coordinator_session_name: "fixture coordinator", started_at: at, target_wake_at: at, handoff_ready_at: at,
    post_wake_grace_until: at, last_activity_at: at, status, mission: "private fixture mission", working_dir: cwd,
    provider_name: "fixture provider", model: "fixture model", max_agents_guidance: 1, process_id: 0, run_dir: dir,
    events_path: join(dir, "events.jsonl"), human_log_path: join(dir, "log.md"), review_path: join(dir, "review.html"),
    review_notes_path: join(dir, "notes.md"), preflight_path: join(dir, "preflight.json"), task_cards_dir: join(dir, "cards"),
    issue_drafts_dir: join(dir, "drafts"), validation_dir: join(dir, "validation"),
  }));
  return file;
}

const instance = await launchInstance({ binary, jcodeHome: home, workingDir: cwd, inheritLogins: false, env: { JCODE_HOME: home, JCODE_NO_AUTO_UPDATE: "1", JCODE_DISABLE_CLAUDE_MCP: "1" } });
const seat = await JcodeClient.connect({ socketPath: instance.socketPath, requestTimeoutMs: 15_000 });
recordMcpReadyEvents(seat);
const other = await JcodeClient.connect({ socketPath: instance.socketPath, requestTimeoutMs: 15_000 });
try {
  // Another saved session of the same folder, written and left by a second connection.
  const earlier = await other.createSession(cwd);
  await other.sendMessage(earlier.session_id, "EARLIER-SESSION-TOKEN", { noReply: true });
  await other.renameSession(earlier.session_id, "Earlier work");
  const session = await seat.createSession(cwd);
  for (const text of ["NATIVE-FIRST-TOKEN", "NATIVE-SECOND-TOKEN", "NATIVE-THIRD-TOKEN"]) await seat.sendMessage(session.session_id, text, { noReply: true });

  const host = { client: seat, sessionId: session.session_id, turnActive: false, driving: false, reconnecting: false, jcodeHome: home } as unknown as Pick<HostTurnState, "client" | "sessionId" | "turnActive" | "driving" | "reconnecting" | "jcodeHome">;
  const dispatcher = jcodeCommands(host as never, async () => { throw new Error("no turn in this smoke"); }, () => {}, cwd);
  const lane = new NativeLane();
  lane.bindRuntime({ id: RID, startedAt: 1 });
  lane.attach(dispatcher.native!, true);
  let envelopes = 0;
  const caller = () => ({ self: false, caller: `u_${"a".repeat(26)}.web.${"w".repeat(26)}`, envelopeId: `live-${++envelopes}`, runtimeId: RID });
  const budget = () => ({ deadlineMs: 25_000, receivedAt: performance.now() });
  const read = async (kind: string, extra: Record<string, unknown> = {}) =>
    lane.read({ runtimeId: RID, kind, ...extra } as never, budget(), caller()) as Promise<{ ok: true; data: Read } | { ok: false; code: string; message: string }>;
  let keys = 0;
  const act = async (view: Read, resourceId: string, title: string) =>
    lane.act({ runtimeId: RID, revision: view.revision, key: `live-rename-${String(++keys).padStart(8, "0")}`, action: "session-rename", resourceId, args: { title } }, budget(), caller()) as Promise<{ ok: true; data: NativeActionOutput } | { ok: false; code: string }>;
  const titles = async () => Object.fromEntries((await other.listSessions({ includeArchived: true })).map((s) => [s.session_id === session.session_id ? "seat" : s.session_id === earlier.session_id ? "earlier" : "other", s.title]));

  check("Jcode's bridge advertises runtime_commands", seat.supports("runtime_commands"), seat.capabilities);
  const catalog = await read("catalog");
  check("the negotiated catalog includes read-only MCP and Tasks views", catalog.ok && json(catalog.data.items.map((i) => i.kind)) === json(["mcp", "extensions", "sessions", "history", "tasks", "settings"]), catalog);
  const mcp = await read("mcp");
  const mcpRow = mcp.ok ? (mcp.data.items[0] as (Row & { transport: string; connection: string; enabled?: boolean }) | undefined) : undefined;
  check("MCP view validates against the revision 11 schema and reports the disabled server without leaking paths",
    mcp.ok && AGENT_CONTRACTS["native-controls"].output.validate(mcp.data) && mcpRow?.title === "disabled-live-mcp" &&
      mcpRow.transport === "stdio" && mcpRow.connection === "disabled" && mcpRow.enabled === false && !json(mcp.data).includes(root), mcp);
  const empty = await read("tasks");
  check("a fresh Jcode session reports no Overnight run", empty.ok && empty.data.items.length === 0, empty);
  const ownRun = overnightFixture("private-owned-run", session.session_id, "running", 1);
  const otherRun = overnightFixture("private-foreign-run", earlier.session_id, "completed", 2);
  const manifestBytes = [ownRun, otherRun].map((p) => readFileSync(p, "utf8"));
  const tasks = await read("tasks");
  const row = tasks.ok ? tasks.data.items[0] as (Row & { taskType: string }) | undefined : undefined;
  check("the real bridge returns only the attached session's opaque run, despite a newer foreign run", tasks.ok &&
    AGENT_CONTRACTS["native-controls"].output.validate(tasks.data) && tasks.data.items.length === 1 && row?.title === "Overnight run" &&
    row.taskType === "background" && row.scope === "session" && row.state === "running" && !row.actions.length &&
    ![root, session.session_id, earlier.session_id, "private-", "fixture model"].some((s) => json(tasks.data).includes(s)), tasks);
  check("the Overnight read did not modify either native manifest", json([ownRun, otherRun].map((p) => readFileSync(p, "utf8"))) === json(manifestBytes));

  const expected = [];
  for (const command of ["memory", "autoreview", "autojudge"]) {
    const request = { req: "runtime_command", session_id: session.session_id, command, args: ["status"] };
    const response = (await seat.request(request as unknown as Parameters<JcodeClient["request"]>[0])) as unknown as { ev?: string; data?: { enabled?: unknown } };
    expected.push([command, response.ev === "runtime_command_result" ? response.data?.enabled : undefined]);
  }
  const settings = await read("settings");
  const settingRows = settings.ok ? settings.data.items as (Row & { setting: string; value: boolean; editable: boolean })[] : [];
  check("the real settings page agrees with the attached native session, and all values are read-only",
    settings.ok && AGENT_CONTRACTS["native-controls"].output.validate(settings.data) &&
      expected.every(([, value]) => typeof value === "boolean") && json(settingRows.map((r) => [r.setting, r.value])) === json(expected) &&
      settingRows.every((r) => r.scope === "session" && !r.editable && !r.actions.length) && !json(settings).includes(root) && !json(settings).includes(session.session_id), settings);

  const sessions = await read("sessions");
  const rows = sessions.ok ? (sessions.data.items as { id: string; title: string; state: string; current?: true }[]) : [];
  check("sessions lists the seat's session as current and the earlier session as saved, with Jcode's titles",
    json(rows.map((r) => [r.title, r.state, r.current ?? false])) === json([["NATIVE-FIRST-TOKEN", "active", true], ["Earlier work", "saved", false]]), rows);
  check("no native session id or path reaches a row", sessions.ok && !json(sessions).includes(session.session_id) && !json(sessions).includes(earlier.session_id) && !json(sessions).includes(root), json(sessions));
  check("the sessions page matches the revision 11 schema", sessions.ok && AGENT_CONTRACTS["native-controls"].output.validate(sessions.data));
  const mine = rows[0]!, theirs = rows[1]!;
  if (!sessions.ok) throw new Error(`sessions did not read: ${sessions.code}: ${sessions.message}`);
  const view = sessions.data;

  const texts: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await read("history", { resourceId: mine.id, limit: 1, ...(cursor ? { cursor } : {}) });
    if (!page.ok) { texts.push(`error ${page.code}`); break; }
    texts.push(...(page.data.items as { text: string }[]).map((r) => r.text));
    cursor = page.data.nextCursor;
    if (!cursor) break;
  }
  check("history pages the seat's session in Jcode's order, one message a page", json(texts) === json(["NATIVE-FIRST-TOKEN", "NATIVE-SECOND-TOKEN", "NATIVE-THIRD-TOKEN"]), texts);
  const foreign = await read("history", { resourceId: theirs.id });
  check("another session's history is unavailable, not an empty page", !foreign.ok && foreign.code === "unavailable", foreign);

  const skillRequest = { req: "runtime_command", session_id: session.session_id, command: "skills" };
  const native = await seat.request(skillRequest as unknown as Parameters<typeof seat.request>[0]) as unknown as {
    ev?: string; data?: { skills?: { name: string; path: string }[] };
  };
  const nativePaths = new Map(native.data?.skills?.map((row) => [row.name, row.path]));
  check("the installed Jcode reports each selected project and profile skill at its native path, but no foreign skill",
    native.ev === "runtime_command_result" && skillFixtures.every(({ name, path, scope }) =>
      scope === "absent" ? !nativePaths.has(name) : nativePaths.get(name) === join(path, name, "SKILL.md")),
    skillFixtures.map(({ name, path }) => [name, nativePaths.get(name) === join(path, name, "SKILL.md")]));
  const skills = await read("extensions");
  const projected = new Map(skills.ok ? skills.data.items.map(row => [row.title, row]) : []);
  check("each Jcode skill retains its project or profile scope without paths or actions",
    skills.ok && skillFixtures.every(({ name, scope }) => scope === "absent" ? !projected.has(name) :
      projected.get(name)?.scope === scope && projected.get(name)?.category === "skill" && !projected.get(name)?.actions.length) &&
      !json(skills).includes(root) && !json(skills).includes("SKILL.md"),
    skillFixtures.map(({ name }) => [name, projected.get(name)?.scope ?? "absent"]));

  const before = await titles();
  const refused = await act(view, mine.id, "/compact");
  const otherRow = await act(view, theirs.id, "Not mine");
  check("a command-like title is refused, and another session's row, which offers no rename, is refused before Jcode is asked",
    refused.ok && refused.data.state.status === "refused" && !otherRow.ok && otherRow.code === "failed-precondition", { refused, otherRow });
  check("neither refusal changed a title in Jcode", json(await titles()) === json(before), { before, after: await titles() });

  const title = `Native rename ${Date.now()}`;
  const renamed = await act(view, mine.id, title);
  const after = await titles();
  check("session-rename is applied and Jcode's own listing shows the new title from a second connection", renamed.ok && renamed.data.state.status === "applied" && after.seat === title, { renamed, after });
  check("the earlier session keeps its title", after.earlier === "Earlier work", after);
  const fresh = await read("sessions");
  check("a fresh read shows the new title on the current row", fresh.ok && (fresh.data.items[0] as { title: string }).title === title, fresh);
  const state = renamed.ok ? lane.state({ runtimeId: RID, key: `live-rename-${String(keys).padStart(8, "0")}` }, caller()) : undefined;
  check("native-action-state reads the rename back as applied", state?.ok === true && state.data.state.status === "applied", state);

  await dispatcher.dispatch({ target: "command", name: "rename", args: "Renamed by the command" });
  check("the rev 10 rename command still renames through Jcode", (await titles()).seat === "Renamed by the command");
} finally {
  seat.close();
  other.close();
  await instance.shutdown();
  rmSync(root, { recursive: true, force: true });
}
finish();
