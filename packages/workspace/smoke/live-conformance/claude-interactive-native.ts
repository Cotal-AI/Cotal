import type { NativeControlsOutput } from "@cotal-ai/core";
import { call, cell, steerKey, until, type CellResult, type RunCtx, type SeatProbe } from "./cells.js";

/** The interactive Claude Code seat reads its settings, permission rules and hook events through its
 *  command mod. MCP, extensions, sessions and tasks are refused, as is every write. On the fixture the
 *  owner sees the operator's preferences and policy effects without matchers, commands or private values. */
export async function claudeInteractiveNativeProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const runtimeId = await until(() => p.mesh.nativeCounter?.(p.seat)?.runtime, 20_000);
  const serves = p.mesh.served(p.seat);
  if (!runtimeId) return cell(16, "native discovery", "fail", `presence shows no native counter; nativeControls ${serves?.nativeControls}, nativeActions ${serves?.nativeActions}`);
  const started = Date.now();
  const read = (kind: string) => call<NativeControlsOutput>(p, "native-controls", { runtimeId, kind });
  const catalog = await read("catalog");
  if (!catalog.ok || catalog.data.kind !== "catalog") return cell(16, "native discovery", "fail", `native catalog: ${catalog.ok ? "wrong kind" : catalog.code}`);
  const kinds = catalog.data.items.map((i) => `${i.kind}${i.writable ? "+" : ""}`).join(",");
  const [settings, rules, hooks, ...refused] = await Promise.all(["settings", "rules", "hooks", "mcp", "extensions", "sessions", "tasks"].map(read));
  const notServed = refused.every((r) => !r.ok && r.code === "unimplemented");
  const rows = (r: typeof settings) => (r.ok ? (r.data.items as unknown as Record<string, unknown>[]) : []);
  const fixture = Boolean(p.providerSaw);
  const prefs = !fixture || [["auto-memory", false], ["show-turn-duration", true], ["spinner-tips", false], ["update-channel", "stable"]]
    .every(([id, value]) => rows(settings).some((r) => r.setting === id && r.value === value && r.editable === false));
  const policy = !fixture || (rows(rules).some((r) => r.subject === "Read" && r.effect === "deny" && r.scope === "profile") &&
    rows(hooks).some((r) => r.event === "PreCompact" && r.scope === "profile"));
  const closed = [settings, rules, hooks].every((r) => r.ok) && [...rows(settings), ...rows(rules), ...rows(hooks)].every((r) => (r.actions as unknown[]).length === 0);
  const leaked = /private-claude-(settings|policy|hook)-fixture/.test(JSON.stringify([settings, rules, hooks, p.mesh.presence(p.seat)]));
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
  const ok = kinds === "rules,hooks,settings" && serves?.nativeControls === true && serves.nativeActions === false &&
    notServed && closed && prefs && policy && !leaked && writeRefused && agrees && quiet;
  return cell(16, "native discovery", ok ? "pass" : "fail",
    `catalog ${kinds}; presence ${serves?.nativeControls}/${serves?.nativeActions}; mcp, extensions, sessions, tasks unimplemented ${notServed}; ` +
    `rows closed ${closed}; preferences ${fixture ? prefs : "not observed"}; policy ${fixture ? policy : "not observed"}; private values hidden ${!leaked}; ` +
    `write refused ${writeRefused}; second owner ${agrees}; no model request ${fixture ? quiet : "not observed"}`);
}
