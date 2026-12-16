import type { ModelChoicesOutput, NativeActionOutput, NativeControlsOutput } from "@cotal-ai/core";
import { call, cell, idle, settledItem, steerKey, token, turnFor, until, type CellResult, type RunCtx, type SeatProbe } from "./cells.js";

/** The interactive Claude Code seat reads its settings, permission rules, hook events, MCP servers,
 *  plugins, its own session and conversation points through its command mod. Tasks are refused, and
 *  every write but a checkpoint's and a rename. On the fixture the owner sees the operator's preferences, the mode and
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
  const [settings, rules, hooks, mcp, extensions, ...refused] = await Promise.all(["settings", "rules", "hooks", "mcp", "extensions", "tasks"].map(read));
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
  // The session row is writable only where the installed Claude Code lists /rename (cell 24).
  const ok = /^mcp,extensions,sessions\+?,checkpoints\+,rules,hooks,settings$/.test(kinds) && serves?.nativeControls === true && serves.nativeActions === true &&
    forkVisible && notServed && engine && closed && pointsOk && prefs && policy && !leaked && writeRefused && agrees && quiet;
  return cell(16, "native discovery", ok ? "pass" : "fail",
    `catalog ${kinds}; presence ${serves?.nativeControls}/${serves?.nativeActions}, counter under this runtime (live fork shown) ${forkVisible}; tasks unimplemented ${notServed}; Cotal server, plugin and mode ${engine}; checkpoints read ${pointsOk}; ` +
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

/** The interactive seat renames its own session with Claude Code's own /rename, through the native
 *  `session-rename` action, which applies once the session's transcript carries the title. A command
 *  title is refused. */
export async function claudeInteractiveRenameProof(p: SeatProbe): Promise<CellResult> {
  const name = "Claude interactive rename";
  const runtimeId = p.mesh.nativeCounter?.(p.seat)?.runtime;
  if (!runtimeId) return cell(24, name, "fail", "presence shows no native counter");
  const sessions = async () => {
    const r = await call<NativeControlsOutput>(p, "native-controls", { runtimeId, kind: "sessions" });
    return r.ok && r.data.kind === "sessions" ? r.data : undefined;
  };
  const rename = (revision: string, resourceId: string, title: string) => call<NativeActionOutput>(p, "native-action",
    { runtimeId, revision, key: steerKey(), action: "session-rename", resourceId, args: { title } });
  const view = await sessions();
  const own = view?.items[0];
  if (!view || !own) return cell(24, name, "fail", "no session row");
  const offered = own.actions.some((a) => a.action === "session-rename" && a.availability === "enabled");
  if (!offered) return cell(24, name, "fail", "the session row offers no rename: the installed Claude Code's command list has no /rename, or the seat cannot read its transcript");
  const command = await rename(view.revision, own.id, "/clear");
  const commandRefused = command.ok && command.data.state.status === "refused";
  await until(() => idle(p), 10_000);
  const fresh = (await sessions()) ?? view;
  const title = token("Conformance name");
  const applied = await rename(fresh.revision, fresh.items[0]!.id, title);
  const state = async () => {
    if (!applied.ok) return applied.code;
    if (applied.data.state.status !== "applying") return applied.data.state.status;
    for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) {
      const s = await call<NativeActionOutput>(p, "native-action-state", { runtimeId, key: applied.data.key });
      if (s.ok && s.data.state.status !== "applying") return s.data.state.status;
    }
    return "applying";
  };
  const landed = await state();
  const withheld = !JSON.stringify(await sessions()).includes(title);
  return cell(24, name, offered && commandRefused && landed === "applied" && withheld ? "pass" : "fail",
    `rename offered ${offered}; command title refused ${commandRefused}; title applied ${landed}; title withheld from the view ${withheld}`);
}

/** The interactive seat lists the models and efforts `claude` lists for its login, the choices
 *  /model and /effort offer, with a search, the same on a second owner connection. */
export async function claudeInteractiveModelChoicesProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "Claude interactive model choices";
  const all = await call<ModelChoicesOutput>(p, "model-choices", {});
  if (!all.ok) return cell(22, name, "fail", `model-choices refused: ${all.code}: ${all.error}`);
  const first = all.data.items[0];
  const listed = all.data.items.length > 0 && all.data.items.every((c) => typeof c.model === "string");
  const efforts = all.data.items.some((c) => c.variants.length > 0);
  const query = first ? first.model.slice(0, 3).toUpperCase() : "";
  const search = await call<ModelChoicesOutput>(p, "model-choices", { query: ` ${query} ` });
  const searched = search.ok && search.data.items.length > 0 && search.data.items.every((c) => c.model.toLowerCase().includes(query.toLowerCase()));
  const empty = await call<ModelChoicesOutput>(p, "model-choices", { query: "no-such-fixture-model" });
  const noMatch = empty.ok && empty.data.items.length === 0;
  const other = await ctx.connectOwner();
  let same = false;
  try {
    const again = await call<ModelChoicesOutput>({ ...p, mesh: other }, "model-choices", {});
    same = again.ok && JSON.stringify(again.data.items) === JSON.stringify(all.data.items);
  } finally { await other.close(); }
  return cell(22, name, listed && efforts && searched && noMatch && same ? "pass" : "fail",
    `listed ${all.data.items.length} models; efforts listed ${efforts}; search ${searched}; empty search ${noMatch}; second owner ${same}`);
}
