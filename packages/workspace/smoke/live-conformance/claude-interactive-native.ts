import type { NativeControlsOutput } from "@cotal-ai/core";
import { call, cell, idle, settledItem, steerKey, token, turnFor, until, type CellResult, type RunCtx, type SeatProbe } from "./cells.js";

/** The interactive Claude Code seat reads its settings, permission rules, hook events, MCP servers,
 *  plugins and conversation points through its command mod. Sessions and tasks are refused, and every
 *  write but a checkpoint's. On the fixture the owner sees the operator's preferences, the mode and
 *  policy effects without matchers, commands or private values, and the seat's own server and plugin. */
export async function claudeInteractiveNativeProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const runtimeId = await until(() => p.mesh.nativeCounter?.(p.seat)?.runtime, 20_000);
  const serves = p.mesh.served(p.seat);
  if (!runtimeId) return cell(16, "native discovery", "fail", `presence shows no native counter; nativeControls ${serves?.nativeControls}, nativeActions ${serves?.nativeActions}`);
  const started = Date.now();
  const read = (kind: string) => call<NativeControlsOutput>(p, "native-controls", { runtimeId, kind });
  const catalog = await read("catalog");
  if (!catalog.ok || catalog.data.kind !== "catalog") return cell(16, "native discovery", "fail", `native catalog: ${catalog.ok ? "wrong kind" : catalog.code}`);
  const kinds = catalog.data.items.map((i) => `${i.kind}${i.writable ? "+" : ""}`).join(",");
  const [settings, rules, hooks, mcp, extensions, ...refused] = await Promise.all(["settings", "rules", "hooks", "mcp", "extensions", "sessions", "tasks"].map(read));
  const notServed = refused.every((r) => !r.ok && r.code === "unimplemented");
  const rows = (r: typeof settings) => (r.ok ? (r.data.items as unknown as Record<string, unknown>[]) : []);
  const fixture = Boolean(p.providerSaw);
  const prefs = !fixture || [["auto-memory", false], ["show-turn-duration", true], ["spinner-tips", false], ["update-channel", "stable"]]
    .every(([id, value]) => rows(settings).some((r) => r.setting === id && r.value === value && r.editable === false));
  const policy = !fixture || (rows(rules).some((r) => r.subject === "Read" && r.effect === "deny" && r.scope === "profile") &&
    rows(hooks).some((r) => r.event === "PreCompact" && r.scope === "profile"));
  const engine = rows(mcp).some((r) => r.title === "cotal" && r.connection === "connected") &&
    rows(extensions).some((r) => r.title === "cotal" && r.category === "plugin") && rows(settings).some((r) => r.setting === "permission-mode");
  const all = [settings, rules, hooks, mcp, extensions];
  const closed = all.every((r) => r.ok) && all.flatMap(rows).every((r) => (r.actions as unknown[]).length === 0);
  const points = await read("checkpoints");
  const pointsOk = points.ok && points.data.kind === "checkpoints" && !JSON.stringify(points).includes("Reply with");
  const leaked = /private-claude-(settings|policy|hook)-fixture/.test(JSON.stringify([...all, p.mesh.presence(p.seat)]));
  const firstRule = rows(rules)[0];
  const write = rules.ok && firstRule ? await call(p, "native-action", { runtimeId, revision: rules.data.revision, key: steerKey(), action: "rule-remove", resourceId: firstRule.id, args: {} }) : undefined;
  const writeRefused = !write || (!write.ok && write.code === "unimplemented");
  const second = await ctx.connectOwner();
  let agrees = false;
  try {
    const pinned = await until(() => second.nativeCounter?.(p.seat)?.runtime, 5_000);
    const again = pinned === runtimeId && await call<NativeControlsOutput>({ ...p, mesh: second }, "native-controls", { runtimeId, kind: "catalog" });
    agrees = Boolean(again && again.ok && JSON.stringify(again.data.items) === JSON.stringify(catalog.data.items));
  } finally { await second.close(); }
  const quiet = !fixture || p.providerSaw!(started).length === 0;
  // Cloud offers a Manager live fork only on a seat whose presence publishes native controls with a counter.
  const forkVisible = serves?.nativeControls === true && p.mesh.nativeCounter?.(p.seat)?.runtime === runtimeId;
  const ok = kinds === "mcp,extensions,checkpoints+,rules,hooks,settings" && serves?.nativeControls === true && serves.nativeActions === true &&
    forkVisible && notServed && engine && closed && pointsOk && prefs && policy && !leaked && writeRefused && agrees && quiet;
  return cell(16, "native discovery", ok ? "pass" : "fail",
    `catalog ${kinds}; presence ${serves?.nativeControls}/${serves?.nativeActions}, counter under this runtime (live fork shown) ${forkVisible}; sessions, tasks unimplemented ${notServed}; Cotal server, plugin and mode ${engine}; checkpoints read ${pointsOk}; ` +
    `rows closed ${closed}; preferences ${fixture ? prefs : "not observed"}; policy ${fixture ? policy : "not observed"}; private values hidden ${!leaked}; ` +
    `write refused ${writeRefused}; second owner ${agrees}; no model request ${fixture ? quiet : "not observed"}`);
}

/** The interactive seat runs `/compact` through its command lane: listed, started, and a later turn
 *  still replies. The interactive terminal prints the result, so the cell does not read its text. */
export async function claudeInteractiveCompactProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "Claude interactive Compact";
  const list = await call<{ commands?: { name: string; target: string }[] }>(p, "commands");
  const offered = list.ok && Boolean(list.data.commands?.some((c) => c.name === "compact" && c.target === "command"));
  for (let i = 0; i < 2; i++) {
    const t = token(`CLAUDE-ICOMPACT-${i}`);
    if (!(await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs)).replied) return cell(21, name, "fail", "fixture turn did not reply");
  }
  const sent = await call<{ id: string }>(p, "command", { target: "command", name: "compact" });
  const item = sent.ok ? await settledItem(p, sent.data.id) : undefined;
  const started = item?.state.kind === "started";
  await until(() => idle(p), 60_000);
  const t = token("CLAUDE-AFTER-ICOMPACT");
  const after = await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
  return cell(21, name, offered && started && after.replied ? "pass" : "fail",
    `listed ${offered}; /compact ${sent.ok ? item?.state.kind ?? "unsettled" : sent.code}; next turn replied ${after.replied}`);
}
