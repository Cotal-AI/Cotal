import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AGENT_CLUSTER_REVISION, AGENT_CONTRACTS, type McpChangeOutput, type McpTemplatesOutput, type ModelChoicesOutput, type NativeActionOutput, type NativeControlsOutput, type NativeKind, type Presence } from "@cotal-ai/core";
import { AgentCallFailed } from "../../src/owner-session/index.js";
import { call, idle, runStarts, settledItem, token, turnFor, until, type CellResult, type RunCtx, type SeatProbe } from "./cells.js";
import { route } from "./harnesses.js";

type NativeCell = readonly [n: number, name: string, run: (probe: SeatProbe, ctx: RunCtx) => Promise<CellResult>];
type Options = Readonly<Record<string, unknown>>;
const key = () => randomBytes(18).toString("base64url");
const result = (n: number, cell: string, verdict: CellResult["verdict"], detail: string): CellResult => ({ n, cell, verdict, detail });

function runtime(p: SeatProbe): string {
  const row = p.mesh.presence(p.seat) as Pick<Presence, "runtime"> | undefined;
  if (!row?.runtime) throw new Error("native cell could not pin the seat runtime");
  return row.runtime.id;
}

async function read(p: SeatProbe, kind: NativeControlsOutput["kind"], options: Options = {}): Promise<NativeControlsOutput> {
  const data = await p.mesh.agentCall(p.seat, "native-controls", { runtimeId: runtime(p), kind, ...options });
  if (!AGENT_CONTRACTS["native-controls"]!.output.validate(data)) throw new Error("native-controls reply failed the pinned output contract");
  return data as NativeControlsOutput;
}

async function refused(p: SeatProbe, command: string, args: Options): Promise<string> {
  try { await p.mesh.agentCall(p.seat, command, { runtimeId: runtime(p), ...args }); return "accepted"; }
  catch (error) {
    if (!(error instanceof AgentCallFailed)) throw error;
    return `${error.code}/${error.outcome}`;
  }
}

const kinds = ["mcp", "extensions", "sessions", "accounts", "rules", "settings"] as const satisfies readonly NativeKind[];
const absent = "unimplemented/not-executed";

async function discovery(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const flags = p.mesh.served(p.seat);
  if (!ctx.nativeExpected) {
    const answer = await refused(p, "native-controls", { kind: "catalog" });
    const ok = !flags?.nativeControls && !flags?.nativeActions && answer === absent;
    return result(16, "native discovery", ok ? "not-served" : "fail", `catalog ${answer}, reads ${!!flags?.nativeControls}, writes ${!!flags?.nativeActions}`);
  }
  const catalog = await read(p, "catalog");
  const expected = [...kinds, "history", "checkpoints", ...(ctx.openCode243 ? ["tasks"] : [])].sort().join(",");
  const actual = catalog.kind === "catalog" && catalog.items.every((r) =>
    r.writable === (r.kind === "mcp" || r.kind === "sessions" || (ctx.openCode243 === true && r.kind === "tasks")))
    ? catalog.items.map((r) => r.kind).sort().join(",") : "wrong variant or write capability";
  const pages = await Promise.all(kinds.map((kind) => read(p, kind)));
  const declined = await refused(p, "native-controls", { kind: "limits" });
  const other = await ctx.connectOwner();
  let agrees: boolean;
  try {
    const second = await read({ ...p, mesh: other }, "catalog");
    agrees = JSON.stringify(second) === JSON.stringify(catalog);
  } finally { await other.close(); }
  const closed = pages.every((page, i) => page.kind === kinds[i] && page.items.every((row) =>
    "actions" in row && (page.kind === "mcp" || page.kind === "sessions" || row.actions.length === 0)));
  const ok = actual === expected && agrees && closed && declined === absent && flags?.nativeControls && flags.nativeActions;
  return result(16, "native discovery", ok ? "pass" : "fail", `catalog ${actual}; row validation ${closed}; second owner ${agrees}; limits ${declined}; revision ${AGENT_CLUSTER_REVISION}`);
}

async function mcp(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const r = await read(p, "mcp");
  const rows = r.kind === "mcp" ? r.items : [];
  if (route() !== "mock") return result(18, "native MCP", "no-evidence", "the operator route has no disposable connected and failed fixture");
  const connected = rows.find(row => row.title === "native-live-connected");
  const failed = rows.find(row => row.title === "native-live-unavailable");
  const label = connected?.description === (ctx.openCode243 ? "Local Fixture Service" : undefined);
  if (r.kind !== "mcp" || connected?.connection !== "connected" || failed?.connection !== "failed" || failed.description !== undefined || !label)
    return result(18, "native MCP", "fail", "connected and failed native fixtures were not reported");
  // Change only the failed fixture; the connected one is also used by the status refresh cell.
  const disabled = await call<NativeActionOutput>(p, "native-action", { runtimeId: r.runtime.id, revision: r.revision,
    key: key(), action: "mcp-disable", resourceId: failed.id, args: {} });
  const next = await read(p, "mcp");
  const changed = next.kind === "mcp" && next.items.find(row => row.id === failed.id);
  const ok = disabled.ok && disabled.data.state.status === "applied" && changed && changed.connection === "disabled" &&
    changed.actions.some(offer => offer.action === "mcp-enable") && next.revision !== r.revision;
  return result(18, "native MCP", ok ? "pass" : "fail", `${rows.length} rows; owner disconnected the failed fixture and OpenCode read back disabled: ${!!ok}`);
}

async function mcpRefresh(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "OpenCode native MCP status refresh";
  if (route() !== "mock") return result(26, name, "no-evidence", "the operator route does not stop MCP servers");
  const before = await read(p, "mcp", { limit: 1 });
  if (before.kind !== "mcp" || !before.nextCursor || before.items[0]?.connection !== "connected") {
    return result(26, name, "fail", "the fixture did not start with a connected MCP server and a cursor");
  }
  const seq = p.mesh.nativeCounter?.(p.seat)?.seq;
  if (seq === undefined) return result(26, name, "fail", "the owner did not receive a native counter");
  writeFileSync(join(ctx.cwd, "native-live-mcp.closed"), "close");
  const changed = await until(() => (p.mesh.nativeCounter?.(p.seat)?.seq ?? -1) > seq ? true : undefined, 5_000);
  const after = await read(p, "mcp");
  const closed = after.kind === "mcp" ? after.items.find(r => r.title === "native-live-connected") : undefined;
  const updated = closed?.connection === "failed" || closed?.connection === "disconnected";
  const sameRegistration = closed?.id === before.items[0].id && closed?.description === undefined;
  const stale = await refused(p, "native-controls", { kind: "mcp", cursor: before.nextCursor });
  const ok = updated && sameRegistration && changed && stale === "not-found/not-executed" && after.revision !== before.revision;
  return result(26, name, ok ? "pass" : "fail", `native connection closed ${updated}; registration kept without handshake title ${sameRegistration}; owner counter advanced ${Boolean(changed)}; older cursor ${stale}`);
}

async function settledMcpChange(p: SeatProbe, first: McpChangeOutput, ms: number): Promise<McpChangeOutput> {
  if (first.state.status !== "pending" && first.state.status !== "applying") return first;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    const next = await call<McpChangeOutput>(p, "mcp-change-state", { runtimeId: first.runtime.id, key: first.key });
    if (!next.ok || !AGENT_CONTRACTS["mcp-change-state"]!.output.validate(next.data)) continue;
    if (next.data.state.status !== "pending" && next.data.state.status !== "applying") return next.data;
  }
  return first;
}

function toolOutcome(p: SeatProbe, since: number, tool: string): { called: boolean; result: boolean; failed: boolean; refusal: boolean } {
  let callId: string | undefined, resultSeen = false, failed = false, refusal = false;
  for (const frame of p.frames().slice(since)) {
    for (const event of frame.events) {
      if (event.type === "TOOL_CALL_START" && event.toolCallName === tool && typeof event.toolCallId === "string") callId = event.toolCallId;
      if (event.type === "CUSTOM" && event.name === "cotal.toolResult") {
        const value = event.value as { toolCallId?: unknown; isError?: unknown } | undefined;
        if (value?.toolCallId === callId) failed = value.isError === true;
      }
      if (!callId || event.toolCallId !== callId) continue;
      if (event.type === "TOOL_CALL_RESULT") {
        resultSeen = true;
        if (typeof event.content === "string") refusal ||= /unknown|removed|not found/i.test(event.content);
      }
    }
  }
  return { called: callId !== undefined, result: resultSeen, failed, refusal };
}

async function sessionMcpLifecycle(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "OpenCode session-only MCP create, call, revoke and denied call";
  if (!ctx.openCode243) return result(29, name, "not-served", "this acceptance cell is pinned to OpenCode 2.4.3");
  if (route() !== "mock") return result(29, name, "no-evidence", "the operator route has no disposable provider and MCP fixtures");
  const runtimeId = runtime(p);
  const templates = await call<McpTemplatesOutput>(p, "mcp-templates", { runtimeId });
  if (!templates.ok || !AGENT_CONTRACTS["mcp-templates"]!.output.validate(templates.data))
    return result(29, name, "fail", `session MCP templates refused or invalid: ${templates.ok ? "invalid" : templates.code}`);
  const stdio = templates.data.templates.find((entry) => entry.transport === "stdio");
  const offered = templates.data.consent === "allowed" && stdio?.availability === "enabled" &&
    stdio.persistence.some((entry) => entry.value === "session" && entry.effect === "now");
  if (!offered) return result(29, name, "fail", "consent or the session stdio template was not enabled");

  const serverName = "cloud-session";
  const toolNames = [`${serverName}_session_echo`, `mcp__${serverName}__session_echo`, "session_echo"];
  const callMarker = join(ctx.cwd, `${token("SESSION-MCP-CALLS")}.jsonl`);
  const sentinel = token("SESSION-MCP-ECHO");
  const createKey = key();
  const createdCall = await call<McpChangeOutput>(p, "mcp-change", {
    runtimeId, key: createKey, templates: templates.data.revision, op: "create", persistence: "session",
    definition: { name: serverName, server: { transport: "stdio", command: process.execPath,
      args: [join(ctx.cwd, "native-live-session-mcp.cjs"), callMarker] } },
  });
  if (!createdCall.ok || !AGENT_CONTRACTS["mcp-change"]!.output.validate(createdCall.data))
    return result(29, name, "fail", `session MCP create refused or invalid: ${createdCall.ok ? "invalid" : createdCall.code}`);
  const created = await settledMcpChange(p, createdCall.data, ctx.turnMs);
  const createdView = await read(p, "mcp");
  const row = createdView.kind === "mcp" ? createdView.items.find((entry) => entry.title === serverName) : undefined;
  const registered = created.state.status === "applied" && created.evidence?.live === "proved" && row?.connection === "connected";
  if (!registered || createdView.kind !== "mcp" || !row)
    return result(29, name, "fail", `session MCP create was not applied and listed connected: ${created.state.status}`);

  const offeredAt = Date.now();
  await p.mesh.agentCall(p.seat, "turn", { text: p.harness.prompt("Reply with the token.", `ECHO:${sentinel}`) });
  const offeredRequest = await until(() => p.nativeTools?.(offeredAt).find((tools) => toolNames.some((tool) => tools.includes(tool))), ctx.turnMs);
  const nativeTool = toolNames.find((tool) => offeredRequest?.includes(tool));
  await until(() => idle(p), ctx.turnMs);
  if (!nativeTool) return result(29, name, "fail", "the created server's echo tool was not offered to the real model request");
  const firstAt = p.frames().length, providerAt = Date.now();
  const first = await turnFor(p, p.harness.prompt("Call the session echo tool once, then reply.",
    `TOOL:${nativeTool}:${JSON.stringify({ text: sentinel })}`), "TOOL-DONE", ctx.turnMs);
  await until(() => idle(p), ctx.turnMs);
  const firstOutcome = toolOutcome(p, firstAt, nativeTool);
  const calls = existsSync(callMarker) ? readFileSync(callMarker, "utf8").trim().split("\n").filter(Boolean) : [];
  let recordedText: unknown;
  try { recordedText = calls[0] === undefined ? undefined : (JSON.parse(calls[0]) as { text?: unknown }).text; } catch { recordedText = undefined; }
  const followUpSawSentinel = p.providerSaw?.(providerAt).some((text) => text.includes(`echo:${sentinel}`)) === true;
  const called = first.sent.ok && first.replied && firstOutcome.called && firstOutcome.result && !firstOutcome.failed && calls.length === 1 &&
    recordedText === sentinel && followUpSawSentinel;
  if (!called) return result(29, name, "fail", `configured MCP tool did not run once: turn ${first.replied}, event ${JSON.stringify(firstOutcome)}, calls ${calls.length}`);

  const removeCall = await call<McpChangeOutput>(p, "mcp-change", {
    runtimeId, key: key(), templates: templates.data.revision, op: "remove", persistence: "session",
    revision: createdView.revision, resourceId: row.id,
  });
  if (!removeCall.ok || !AGENT_CONTRACTS["mcp-change"]!.output.validate(removeCall.data))
    return result(29, name, "fail", `session MCP remove refused or invalid: ${removeCall.ok ? "invalid" : removeCall.code}`);
  const removed = await settledMcpChange(p, removeCall.data, ctx.turnMs);
  const removedView = await read(p, "mcp");
  const absentAfterRemove = removed.state.status === "applied" && removed.evidence?.live === "proved" &&
    removedView.kind === "mcp" && !removedView.items.some((entry) => entry.title === serverName);
  if (!absentAfterRemove) return result(29, name, "fail", `session MCP remove was not applied and absent: ${removed.state.status}`);

  const deniedAt = p.frames().length;
  const denied = await call<{ id: string }>(p, "turn", { text: p.harness.prompt("Call the removed session echo tool once.",
    `TOOL:${nativeTool}:${JSON.stringify({ text: sentinel })}`) });
  if (!denied.ok) return result(29, name, "fail", `post-remove turn refused before the harness: ${denied.code}`);
  const deniedSettled = await settledItem(p, denied.data.id);
  await until(() => idle(p), ctx.turnMs);
  const deniedOutcome = toolOutcome(p, deniedAt, nativeTool);
  const callsAfter = existsSync(callMarker) ? readFileSync(callMarker, "utf8").trim().split("\n").filter(Boolean) : [];
  const stateRefused = deniedSettled?.state.kind === "refused" && ["not-found", "failed-precondition"].includes(deniedSettled.state.code);
  const blocked = callsAfter.length === 1 && (stateRefused ||
    (deniedOutcome.called && deniedOutcome.result && deniedOutcome.failed && deniedOutcome.refusal));
  return result(29, name, blocked ? "pass" : "fail",
    `session template enabled; create applied and listed; real echo called once; remove applied and absent; same call refused as unknown or removed ${blocked}; no relaunch or saved-persistence claim`);
}

async function extensions(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  if (route() !== "mock") return result(19, "native extensions", "no-evidence", "the operator route has no disposable skill fixture");
  const first = await read(p, "extensions", { limit: 1 });
  if (first.kind !== "extensions" || !first.nextCursor) return result(19, "native extensions", "fail", "fixture did not yield a second one-row page");
  const second = await read(p, "extensions", { cursor: first.nextCursor });
  const all = await read(p, "extensions");
  const ok = second.kind === "extensions" && second.items.length === 1 && second.revision === first.revision &&
    first.items[0]?.id !== second.items[0]?.id && all.kind === "extensions" &&
    all.items.some((r) => r.category === "skill" && r.title === "native-live-skill") && all.items.some((r) => r.category === "plugin") &&
    all.items.every((r) => !r.actions.length && r.origin !== "catalog");
  if (!ok) return result(19, "native extensions", "fail", "Extensions did not return stable read-only pages with the expected skill and plugin");
  return skillRefresh(p, ctx, first);
}

async function skillRefresh(p: SeatProbe, ctx: RunCtx, before: Extract<NativeControlsOutput, { kind: "extensions" }>): Promise<CellResult> {
  const initial = p.mesh.nativeCounter?.(p.seat);
  if (!initial) return result(19, "native extensions", "fail", "the owner did not receive a native counter");
  const started = Date.now();
  const name = "native-live-added-skill";
  const marker = token("PRIVATE-SKILL-BODY");
  const dir = join(ctx.cwd, ".opencode", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Disposable skill.\n---\n${marker}\n`);
  // 2.0.20 can notify before the row is readable, then notify again after discovery.
  // Read only after a new counter, rather than polling the inventory to make the cell pass.
  const deadline = started + 5_000;
  let seq = initial.seq;
  let after: NativeControlsOutput | undefined;
  while (Date.now() < deadline) {
    const counter = await until(() => {
      const next = p.mesh.nativeCounter?.(p.seat);
      return next?.runtime === initial.runtime && next.seq > seq ? next : undefined;
    }, deadline - Date.now());
    if (!counter) break;
    seq = counter.seq;
    const view = await read(p, "extensions").catch((error: unknown) => {
      if (!(error instanceof AgentCallFailed) || error.code !== "failed-precondition" || error.outcome !== "not-executed") throw error;
      return undefined;
    });
    if (view?.kind === "extensions" && view.items.some(r => r.category === "skill" && r.title === name && !r.actions.length)) {
      after = view;
      break;
    }
  }
  const stale = await refused(p, "native-controls", { kind: "extensions", cursor: before.nextCursor });
  const wire = JSON.stringify(after ?? null);
  const privateRows = !!after && !wire.includes(marker) && !wire.includes(dir);
  const quiet = p.providerSaw?.(started).length === 0;
  const ok = after && stale === "not-found/not-executed" && after.revision !== before.revision && privateRows && quiet;
  return result(19, "native extensions", ok ? "pass" : "fail",
    `new skill present ${!!after}; owner counter advanced ${seq > initial.seq}; older cursor ${stale}; private rows ${privateRows}; no inference ${quiet}`);
}

async function session(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const before = await read(p, "sessions");
  const second = await ctx.respawn({ name: "opencode_native_isolation" });
  try {
    const isolated = await read(second, "sessions");
    const owned = before.kind === "sessions" && isolated.kind === "sessions" && before.items.length === 1 && isolated.items.length === 1 &&
      before.items[0]?.current && isolated.items[0]?.current && before.items[0].id !== isolated.items[0].id &&
      before.items[0].actions.some(offer => offer.action === "session-rename");
    if (!owned) return result(20, "native sessions", "fail", "the two seats did not return distinct owned session rows");
    if (route() !== "mock") return result(20, "native sessions", "pass", "two distinct owned rows; history fixture not installed");
    const history = await ownHistory(p, ctx, before.items[0]!.id, isolated.items[0]!.id);
    const renamed = await renameOwnedSession(second, isolated);
    return result(20, "native sessions", history && renamed ? "pass" : "fail", `distinct owned rows; paged owner history and foreign row refusal ${history}; rename and stale revision refusal ${renamed}`);
  } finally { await second.mesh.despawn(second.seat); }
}

async function renameOwnedSession(p: SeatProbe, view: Extract<NativeControlsOutput, { kind: "sessions" }>): Promise<boolean> {
  const at = Date.now();
  const title = "Disposable OpenCode session";
  const request = { runtimeId: view.runtime.id, revision: view.revision, resourceId: view.items[0]!.id, action: "session-rename", args: { title } };
  const renamed = await call<NativeActionOutput>(p, "native-action", { ...request, key: key() });
  const stale = await refused(p, "native-action", { ...request, key: key() });
  const readBack = await read(p, "sessions");
  return renamed.ok && renamed.data.state.status === "applied" && stale === "failed-precondition/not-executed" &&
    readBack.kind === "sessions" && readBack.items[0]?.title === title && p.providerSaw?.(at).length === 0;
}

async function ownHistory(p: SeatProbe, ctx: RunCtx, resourceId: string, foreign: string): Promise<boolean> {
  const mark = token("OPENCODE-NATIVE-HISTORY");
  const turn = await turnFor(p, p.harness.prompt(`Reply with ${mark}.`, `ECHO:${mark}`), mark, ctx.turnMs);
  if (!turn.replied || !await until(() => idle(p), ctx.turnMs)) return false;
  const start = Date.now();
  const listed = await read(p, "sessions");
  if (listed.kind !== "sessions" || listed.items[0]?.id !== resourceId) return false;
  const first = await read(p, "history", { resourceId, limit: 1 });
  if (first.kind !== "history" || !first.nextCursor) return false;
  const next = await read(p, "history", { resourceId, cursor: first.nextCursor });
  const refusedForeign = await refused(p, "native-controls", { kind: "history", resourceId: foreign });
  const assistant = first.items[0];
  const user = next.kind === "history" ? next.items[0] : undefined;
  return Boolean(next.kind === "history" && first.revision === next.revision && assistant?.id !== user?.id &&
    assistant?.role === "assistant" && assistant.text.includes(mark) && user?.role === "user" && user.text.includes(mark) &&
    !assistant.actions.length && !user.actions.length && refusedForeign === "not-found/not-executed" && p.providerSaw?.(start).length === 0);
}

async function settings(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const [accounts, rules, settings] = await Promise.all([read(p, "accounts"), read(p, "rules"), read(p, "settings")]);
  const name = "native settings and permissions";
  if (route() !== "mock") return result(22, name, "no-evidence", "the operator route has no disposable settings or account fixture");
  const ok = accounts.kind === "accounts" && accounts.items.length === 0 && rules.kind === "rules" && rules.items.every((r) => !r.editable) &&
    settings.kind === "settings" && settings.items.some((r) => r.setting === "auto-update" && r.value === "disable" && !r.editable) &&
    !settings.items.some((r) => r.setting === "auto-compaction");
  if (!ok) return result(22, name, "fail", "read-only account, rules, auto-update, or omitted compaction did not match the fixture");
  const disabled = await compactionPreference(ctx, false);
  const enabled = await compactionPreference(ctx, true);
  const matched = disabled === false && enabled === true;
  return result(22, name, matched ? "pass" : "fail",
    `omitted compaction absent; explicit false ${disabled}; explicit true ${enabled}; read-only account, rules and auto-update preserved`);
}

async function compactionPreference(ctx: RunCtx, auto: boolean): Promise<boolean | string> {
  const path = join(ctx.cwd, "opencode.json");
  const original = readFileSync(path, "utf8");
  const keep = 41871;
  const config = (enabled: boolean) => JSON.stringify({ ...JSON.parse(original), compaction: { auto: enabled, keep: { tokens: keep } } });
  writeFileSync(path, config(auto));
  try {
    const p = await ctx.respawn({ name: `opencode_compaction_${auto ? "on" : "off"}` });
    try {
      const since = Date.now();
      const view = await read(p, "settings");
      if (view.kind !== "settings" || p.providerSaw?.(since).length !== 0 || JSON.stringify(view).includes(path) || JSON.stringify(view).includes(String(keep))) {
        return "wrong view, inference, or exposed configuration";
      }
      const row = view.items.find(r => r.setting === "auto-compaction");
      if (!row) return "absent";
      if (row.scope !== "session" || row.editable || row.actions.length || typeof row.value !== "boolean") return "invalid row";
      if (!auto && row.value === false) {
        const failed = await settingsRefresh(p, path, config(true));
        if (failed) return failed;
      }
      return row.value;
    } finally { await p.mesh.despawn(p.seat); }
  } finally { writeFileSync(path, original); }
}

async function settingsRefresh(p: SeatProbe, path: string, updated: string): Promise<string | undefined> {
  const first = await read(p, "settings", { limit: 1 });
  if (first.kind !== "settings" || !first.nextCursor) return "initial Settings cursor absent";
  const counter = p.mesh.nativeCounter?.(p.seat);
  if (!counter) return "initial Settings counter absent";
  const since = Date.now();
  writeFileSync(path, updated);
  const advanced = await until(() => {
    const next = p.mesh.nativeCounter?.(p.seat);
    return next?.runtime === counter.runtime && next.seq > counter.seq;
  }, 5_000);
  const now = await read(p, "settings");
  const applied = now.kind === "settings" && now.items.some(r => r.setting === "auto-compaction" && r.value === true && !r.actions.length);
  const old = await refused(p, "native-controls", { kind: "settings", cursor: first.nextCursor });
  const privacy = p.providerSaw?.(since).length === 0 && !JSON.stringify(now).includes(path);
  if (applied && advanced && now.revision !== first.revision && old === "not-found/not-executed" && privacy) return undefined;
  return `live edit applied ${applied}; owner counter advanced ${Boolean(advanced)}; previous cursor ${old}; quiet private read ${privacy}`;
}

type TaskPage = Extract<NativeControlsOutput, { kind: "tasks" }>;

async function observeTasks(p: SeatProbe, ms: number, accept: (page: TaskPage) => boolean): Promise<TaskPage | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    try {
      const page = await read(p, "tasks");
      if (page.kind !== "tasks") throw new Error("OpenCode did not return the task view");
      if (accept(page)) return page;
    } catch (error) {
      // A native transition can move the generation while the harness reads are in flight.
      if (!(error instanceof AgentCallFailed) || error.code !== "failed-precondition" ||
          error.message !== "the view changed while it was read; read from the first page") throw error;
    }
  }
  return undefined;
}

async function backgroundCommandTask(ctx: RunCtx): Promise<string | undefined> {
  const p = await ctx.respawn({ name: "opencode_native_shell_proof" });
  const marker = token("PRIVATE-SHELL");
  const release = () => writeFileSync(join(ctx.cwd, `${marker}.release`), "");
  const lock = () => spawnSync("flock", ["-n", "-E", "23", join(ctx.cwd, `${marker}.lock`), "/bin/true"], { stdio: "ignore" }).status;
  try {
    const command = `exec flock -n -F ${marker}.lock sh -c 'touch ${marker}.started; for i in $(seq 1 640); do if test -f ${marker}.release; then touch ${marker}.done; exit 0; fi; sleep 0.1; done; exit 42'`;
    await p.mesh.agentCall(p.seat, "turn", { text: p.harness.prompt("Start one disposable background command.", `TOOL:shell:${JSON.stringify({ command, background: true })}`) });
    if (!await until(() => ctx.fileExists(`${marker}.started`) && lock() === 23, ctx.turnMs)) return "the normal shell tool did not start a fixture holding its lock";
    if (!await until(() => idle(p), ctx.turnMs)) return "the foreground launch turn did not settle";
    const running = await observeTasks(p, 4_000, () => true);
    const row = running?.items[0];
    if (running?.items.length !== 1 || row?.taskType !== "terminal" || row.state !== "running" || row.scope !== "session" ||
        row.title !== "Background command" || JSON.stringify(running).includes(marker))
      return "an actual running background command was missing from the private owner Tasks view";
    if (row.actions.length !== 1 || row.actions[0]?.action !== "task-stop" || row.actions[0].availability !== "enabled")
      return "a real owned background command had no Stop offer";
    const request = { runtimeId: running.runtime.id, revision: running.revision, action: "task-stop", resourceId: row.id, key: key(), args: {} };
    await p.mesh.agentCall(p.seat, "native-action", request);
    if (!await stoppedOnSameKey(p, request, ctx.turnMs) || lock() !== 0 || ctx.fileExists(`${marker}.done`))
      return "the same action key did not confirm exact process exit";
    const retired = await observeTasks(p, ctx.turnMs, page => page.revision !== running.revision && page.items.every(task => !task.actions.length));
    if (!retired) return "the stopped job did not retire its offer";
    const stale = await refused(p, "native-action", { ...request, key: key() });
    return ["failed-precondition/not-executed", "not-found/not-executed"].includes(stale) ? undefined : `the stale stop returned ${stale}`;
  } finally { release(); await p.mesh.despawn(p.seat); }
}

async function stoppedOnSameKey(p: SeatProbe, request: { runtimeId: string; key: string }, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const reply = (await p.mesh.agentCall(p.seat, "native-action-state", { runtimeId: request.runtimeId, key: request.key })) as NativeActionOutput;
    if (!AGENT_CONTRACTS["native-action-state"].output.validate(reply) || reply.runtime.id !== request.runtimeId || reply.key !== request.key) return false;
    if (reply.state.status === "applied") return true;
    if (reply.state.status !== "unknown" && reply.state.status !== "applying") return false;
  }
  return false;
}

async function subagentTask(ctx: RunCtx): Promise<string | undefined> {
  const childSeat = await ctx.respawn({ name: "opencode_native_task_proof" });
  try { return await observeSubagentTask(childSeat, ctx); }
  finally { await childSeat.mesh.despawn(childSeat.seat); }
}

async function observeSubagentTask(p: SeatProbe, ctx: RunCtx): Promise<string | undefined> {
  const first = await observeTasks(p, ctx.turnMs, () => true);
  if (!first || first.items.length !== 0 || !p.providerSaw) return "a fresh task view was not empty or the provider fixture was absent";
  const marker = token("PRIVATE-SUBAGENT"), at = Date.now();
  const args = { agent: "general", description: marker, prompt: `SLOW:40 ECHO:${marker}` };
  await p.mesh.agentCall(p.seat, "turn", { text: p.harness.prompt("Start one disposable subagent.", `TOOL:subagent:${JSON.stringify(args)}`) });
  const childTurn = await until(() => p.providerSaw?.(at).some(req => req.includes(`ECHO:${marker}`) && !req.includes("TOOL:subagent:")) || undefined, ctx.turnMs);
  if (!childTurn) return "the normal subagent tool did not reach the fixture child provider";
  const running = await observeTasks(p, 4_000, () => true);
  const row = running?.items[0];
  if (running?.items.length !== 1 || row?.taskType !== "agent" || row.state !== "running" || row.scope !== "session" ||
      row.actions.length !== 0 || row.title !== "Background subagent" || JSON.stringify(running).includes(marker))
    return "an actual running subagent was missing from the private owner Tasks view";
  const done = await observeTasks(p, ctx.turnMs, page => page.revision !== running.revision &&
    page.items.every(item => item.id === row.id && item.state === "completed"));
  return done ? undefined : "the native child did not settle or retire from Tasks";
}

async function goal(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "native OpenCode goal";
  if (!ctx.openCode243) {
    const answer = await refused(p, "native-controls", { kind: "tasks" });
    return result(23, name, answer === absent ? "not-served" : "fail", `tasks ${answer}`);
  }
  if (route() !== "mock") return result(23, name, "no-evidence", "the operator route has no disposable task fixtures");
  const commandError = await backgroundCommandTask(ctx);
  if (commandError) return result(23, "native OpenCode Tasks", "fail", commandError);
  const subagentError = await subagentTask(ctx);
  if (subagentError) return result(23, "native OpenCode Tasks", "fail", subagentError);
  const before = await observeTasks(p, ctx.turnMs, () => true);
  if (!before || before.items.length !== 0) return result(23, name, "fail", "a fresh session did not report an empty goal");
  const marker = token("PRIVATE-OPENCODE-GOAL");
  const modelAt = Date.now();
  ctx.delayNextMockReply?.(10_000);
  await p.mesh.agentCall(p.seat, "command", { target: "command", name: "goal", args: `Report ${marker} without using tools.` });
  const page = await observeTasks(p, ctx.turnMs, page => page.items.length > 0);
  if (!page) return result(23, name, "fail", "the fixture command did not produce a readable goal");
  const row = page.items[0];
  const ok = page.items.length === 1 && row?.taskType === "goal" && row.state === "running" && row.scope === "session" &&
    row.title === "Goal" && !row.actions.length && !row.description && !JSON.stringify(page).includes(marker) && page.revision !== before.revision;
  if (!ok) return result(23, name, "fail", "the active row was not a private read-only goal");
  if (!p.providerSaw || !await until(() => (p.providerSaw?.(modelAt).length ?? 0) > 0, ctx.turnMs))
    return result(23, name, "fail", "the native goal never began a fixture model request");
  return clearedGoalRefresh(p, ctx, name, row.id);
}

async function clearedGoalRefresh(p: SeatProbe, ctx: RunCtx, name: string, goalId: string): Promise<CellResult> {
  const command = (args: string) => p.mesh.agentCall(p.seat, "command", { target: "command", name: "goal", args });
  await command("pause");
  if (!await until(() => idle(p), ctx.turnMs)) return result(23, name, "fail", "the paused goal did not settle to idle");
  const paused = await observeTasks(p, ctx.turnMs, page => page.items.length > 0);
  if (paused?.items[0]?.state !== "stopped" || paused.items[0].id !== goalId)
    return result(23, name, "fail", "the native pause did not retain the same goal in stopped state");
  const seq = p.mesh.nativeCounter?.(p.seat)?.seq;
  if (seq === undefined) return result(23, name, "fail", "the owner did not receive a native counter");
  const quietAt = Date.now();
  await command("clear");
  const changed = await until(() => (p.mesh.nativeCounter?.(p.seat)?.seq ?? -1) > seq ? true : undefined, 5_000);
  const after = await observeTasks(p, ctx.turnMs, () => true);
  const cleared = after !== undefined && after.items.length === 0 && after.revision !== paused.revision;
  const quiet = p.providerSaw?.(quietAt).length === 0;
  return result(23, name, cleared && changed && quiet ? "pass" : "fail", `selected background command stopped on the same key; stale Stop refused; private subagent settled; active then stopped goal; idle clear removed row ${cleared}; owner counter advanced ${Boolean(changed)}; no inference on clear ${quiet}`);
}

async function compact(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "OpenCode native Compact";
  const list = await call<{ commands: { name: string; target: string }[] }>(p, "commands");
  const count = list.ok ? list.data.commands.filter(c => c.target === "command" && c.name === "compact").length : -1;
  if (count !== 1) return result(21, name, "fail", `Compact count ${count}`);
  if (!p.providerSaw || !ctx.delayNextMockReply) return result(21, name, "no-evidence", "the Compact fixture requires the scripted provider");
  const seat = await ctx.respawn({ name: "opencode_native_compact_proof" });
  try { return await compactFixture(seat, ctx, name); }
  finally { await seat.mesh.despawn(seat.seat); }
}

async function compactFixture(p: SeatProbe, ctx: RunCtx, name: string): Promise<CellResult> {
  const run = async (args?: string) => {
    const sent = await call<{ id: string }>(p, "command", { target: "command", name: "compact", ...(args && { args }) });
    return sent.ok ? settledItem(p, sent.data.id) : undefined;
  };
  const start = Date.now(), emptyFrames = p.frames().length;
  const wrong = await run("unexpected argument");
  const empty = await run();
  const argsDenied = wrong?.state.kind === "refused" && wrong.state.code === "failed-precondition" && !wrong.output;
  const noEffect = empty?.state.kind === "started" && empty.output === "OpenCode did not compact this conversation." &&
    runStarts(p, emptyFrames).length === 0 && p.providerSaw?.(start).length === 0;
  if (!argsDenied || !noEffect) return result(21, name, "fail", `arguments refused ${argsDenied}; empty without effect ${noEffect}`);
  const seed = await compactTurn(p, ctx, "OPENCODE-BEFORE-COMPACT");
  if (!seed || !await until(() => idle(p), ctx.turnMs)) return result(21, name, "fail", "the fixture turn did not finish");
  const at = Date.now(), before = p.frames().length;
  ctx.delayNextMockReply?.(1800);
  const applied = await run();
  const elapsed = Date.now() - at;
  const confirmed = applied?.state.kind === "started" && applied.output === "Conversation compacted." && elapsed >= 1800;
  const sawSummary = p.providerSaw?.(at).some(text => text.includes("Do not include the <template> tags"));
  const noRun = runStarts(p, before).length === 0;
  const successor = await compactTurn(p, ctx, "OPENCODE-AFTER-COMPACT");
  return result(21, name, confirmed && sawSummary && noRun && successor ? "pass" : "fail",
    `empty without effect ${noEffect}; delayed Compact confirmed ${confirmed} (${elapsed} ms); native summary request ${sawSummary}; no event run ${noRun}; next turn replied ${successor}`);
}

async function compactTurn(p: SeatProbe, ctx: RunCtx, prefix: string): Promise<boolean> {
  const mark = token(prefix);
  return (await turnFor(p, p.harness.prompt(`Reply with ${mark}.`, `ECHO:${mark}`), mark, ctx.turnMs)).replied;
}

async function checkpoints(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "OpenCode conversation points";
  if (route() !== "mock") return result(27, name, "no-evidence", "the operator route has no disposable checkpoint fixture");
  const seat = await ctx.respawn({ name: "opencode_native_checkpoint_proof" });
  try { return await checkpointFixture(seat, ctx, name); }
  finally { await seat.mesh.despawn(seat.seat); }
}

async function checkpointFixture(p: SeatProbe, ctx: RunCtx, name: string): Promise<CellResult> {
  const blank = await call<NativeControlsOutput>(p, "native-controls", { runtimeId: runtime(p), kind: "checkpoints" });
  if (!blank.ok) return result(27, name, "fail", `checkpoint view ${blank.code ?? "unknown"}`);
  if (blank.data.kind !== "checkpoints" || blank.data.items.length) return result(27, name, "fail", "fresh session did not report an empty checkpoint list");
  for (const prefix of ["PRIVATE-CHECKPOINT-FIRST", "PRIVATE-CHECKPOINT-SECOND"]) {
    if (!await compactTurn(p, ctx, prefix) || !await until(() => idle(p), ctx.turnMs)) return result(27, name, "fail", "fixture turn did not finish");
  }
  const at = Date.now();
  const pages = await read(p, "checkpoints", { limit: 1 });
  if (pages.kind !== "checkpoints" || !pages.nextCursor) return result(27, name, "fail", "first checkpoint page did not offer a cursor");
  const next = await read(p, "checkpoints", { cursor: pages.nextCursor });
  const sessions = await read(p, "sessions");
  const rows = [...pages.items, ...(next.kind === "checkpoints" ? next.items : [])];
  const ids = new Set(rows.map(row => row.id));
  const closed = rows.length === 2 && ids.size === 2 && sessions.kind === "sessions" && rows.every(row =>
    row.checkpointType === "conversation" && row.title === "Conversation point" && row.scope === "session" &&
    row.sessionId === sessions.items[0]?.id && !row.actions.length && !row.description && row.filesAffected === undefined && Boolean(row.at));
  const paged = next.kind === "checkpoints" && next.revision === pages.revision && !next.nextCursor && pages.revision !== blank.data.revision;
  const quiet = p.providerSaw?.(at).length === 0;
  return result(27, name, closed && paged && quiet ? "pass" : "fail", `empty first; two private conversation points ${closed}; consistent pages ${paged}; no inference ${quiet}`);
}

async function races(p: SeatProbe): Promise<CellResult> {
  const id = key();
  const stale = await refused(p, "native-controls", { kind: "catalog", runtimeId: id });
  const action = await refused(p, "native-action", { revision: id, key: id, action: "session-rename", resourceId: id, args: { title: "Not applied" } });
  const state = await refused(p, "native-action-state", { key: id });
  const ok = stale === "failed-precondition/not-executed" && action === absent && state === "not-found/not-executed";
  return result(24, "native runtime and action fences", ok ? "pass" : "fail", `stale runtime ${stale}; unsupported write ${action}; unseen key ${state}`);
}

async function modelChoices(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "OpenCode live model choices";
  if (!ctx.nativeExpected) {
    const answer = await call(p, "model-choices", {});
    const denied = !answer.ok && answer.code === "unimplemented";
    return result(28, name, denied ? "not-served" : "fail", `unqualified or open mesh refused: ${denied}`);
  }
  if (route() !== "mock") return result(28, name, "no-evidence", "the operator route has no disposable model fixture");
  const mark = token("CATALOG-BOOT");
  const warm = await turnFor(p, p.harness.prompt(`Reply with ${mark}.`, `ECHO:${mark}`), mark, ctx.turnMs);
  if (!warm.replied || !await until(() => idle(p), 10_000)) return result(28, name, "fail", "the original seat did not finish its control turn");
  const original = runtime(p), since = Date.now(), frames = p.frames().length;
  const query = ` ${p.harness.model.toUpperCase()} `;
  const first = await call<ModelChoicesOutput>(p, "model-choices", { query });
  const missing = await call<ModelChoicesOutput>(p, "model-choices", { query: "no-such-fixture-model" });
  const other = await ctx.connectOwner();
  let agrees: boolean;
  try {
    const second = await call<ModelChoicesOutput>({ ...p, mesh: other }, "model-choices", { query });
    agrees = first.ok && second.ok && JSON.stringify(first.data) === JSON.stringify(second.data);
  } finally { await other.close(); }
  const selected = first.ok && first.data.items.length === 1 && first.data.items[0]?.model === p.harness.model &&
    first.data.items[0].variants.includes("proof-high") && first.data.runtime.id === original && !first.data.more;
  const closed = first.ok && AGENT_CONTRACTS["model-choices"].output.validate(first.data) &&
    !JSON.stringify(first.data).includes("fixture-live-model-provider-only") && !JSON.stringify(first.data).includes(ctx.cwd);
  const empty = missing.ok && missing.data.items.length === 0 && !missing.data.more;
  const denied = await ctx.nativeObserverRefused?.(p.seat, original, "model-choices");
  const quiet = p.providerSaw?.(since).length === 0 && runStarts(p, frames).length === 0 && runtime(p) === original;
  const passed = selected && closed && empty && agrees && quiet && denied !== false;
  return result(28, name, passed ? "pass" : "fail",
    `listed model and effort ${selected}; closed projection ${closed}; empty search ${empty}; second owner ${agrees}; observer refused ${denied ?? "not observed"}; same seat and no turn ${quiet}${first.ok ? "" : `; refusal ${first.code}`}`);
}

function runReadCell(n: number, name: string, run: NativeCell[2]): NativeCell {
  return [n, name, async (p, ctx) => {
    if (ctx.nativeExpected === undefined) return result(n, name, "no-evidence", "this harness has no cell implementation here");
    if (!ctx.nativeExpected) return result(n, name, "not-served", "the catalog refusal is checked in cell 16");
    return run(p, ctx);
  }];
}

export const OPENCODE_NATIVE_CELLS: readonly NativeCell[] = [
  [16, "native discovery", (p, ctx) => ctx.nativeExpected === undefined ? Promise.resolve(result(16, "native discovery", "no-evidence", "this harness has no cell implementation here")) : discovery(p, ctx)],
  runReadCell(17, "owned session title and observer denial", async (p, ctx) => {
    const name = "owned session title and observer denial";
    const r = await read(p, "sessions");
    const row = r.kind === "sessions" && r.items.length === 1 ? r.items[0] : undefined;
    const owned = row?.current === true && /^[^\p{C}\u2028\u2029]{1,120}$/u.test(row.title);
    if (!owned) return result(17, name, "fail", "the owner did not receive one current session row with a bounded single-line title");
    if (!ctx.nativeObserverRefused) return result(17, name, "no-evidence", "owner received a bounded session title; select static auth for a restricted observer");
    const denied = await ctx.nativeObserverRefused(p.seat, runtime(p), "native-controls", row.title);
    return result(17, name, denied ? "pass" : "fail", `owner received one current row with a bounded title; ordinary observer denied without title: ${denied}`);
  }),
  runReadCell(18, "native MCP", mcp),
  runReadCell(19, "native extensions", extensions),
  runReadCell(20, "native sessions", session),
  runReadCell(21, "OpenCode native Compact", compact),
  runReadCell(22, "native settings and permissions", settings),
  runReadCell(23, "native OpenCode goal", goal),
  runReadCell(24, "native runtime and action fences", races),
  runReadCell(26, "OpenCode native MCP status refresh", mcpRefresh),
  runReadCell(27, "OpenCode conversation points", checkpoints),
  [28, "OpenCode live model choices", modelChoices],
  runReadCell(29, "OpenCode session-only MCP create, call, revoke and denied call", sessionMcpLifecycle),
];
