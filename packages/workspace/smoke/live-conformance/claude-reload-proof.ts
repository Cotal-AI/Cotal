import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, cell, idle, nativeRead, runStarts, settledItem, token, turnFor, until, type Cell } from "./cells.js";

export const claudeReloadProof: Cell = async (p, ctx) => {
  const name = "Claude reloads active plugins";
  if (!p.providerSaw || !process.env.HOME) return cell(19, name, "no-evidence", "requires the isolated loopback fixture");
  const seed = async (tag: string) => {
    const marker = token(tag);
    const turn = await turnFor(p, p.harness.prompt(`Reply with ${marker}.`, `ECHO:${marker}`), marker, ctx.turnMs);
    const settled = turn.replied ? Boolean(await until(() => idle(p), 10_000)) : undefined;
    const saw = Boolean(p.providerSaw?.(0).some(s => s.includes(marker)));
    return turn.replied && settled && saw ? undefined : `replied ${turn.replied}; idle ${settled ?? "not checked"}; provider saw marker ${saw}`;
  };
  const seeded = await seed("BEFORE-RELOAD");
  if (seeded) return cell(19, name, "fail", `positive-control turn did not finish: ${seeded}`);
  const listed = await call<{ commands: { name: string; target: string }[] }>(p, "commands");
  const before = await nativeRead(p, "extensions", { limit: 32 });
  const mcp = await nativeRead(p, "mcp");
  const bridge = mcp.ok && mcp.data.items.find(row => row.title === "cotal" && row.connection === "connected");
  const plugin = "live-claude-init-plugin";
  if (!listed.ok || !before.ok || !bridge || !before.data.items.some(row => row.category === "skill" && row.title === `${plugin}:proof`))
    return cell(19, name, "fail", "positive control failed: commands, skill and connected Cotal tool bridge required");
  const copy = join(process.env.HOME, "private-plugin-fixture-market", "plugin");
  renameSync(join(copy, "skills", "proof"), join(copy, "skills", "updated"));
  writeFileSync(join(copy, "skills", "updated", "SKILL.md"), "---\nname: updated\ndescription: Inert fixture skill\n---\nFixture only.\n");
  const quietAt = p.providerSaw(0).length, framesAt = p.frames().length;
  const send = async (args?: string) => {
    const response = await call<{ id: string }>(p, "command", { target: "command", name: "reload-plugins", ...(args && { args }) });
    if (!response.ok) return { state: "refused", code: response.code };
    const detail = await settledItem(p, response.data.id);
    return { state: detail?.state.kind, code: detail?.state.kind === "refused" ? detail.state.code : undefined, output: detail?.output };
  };
  const offered = listed.data.commands.some(c => c.target === "command" && c.name === "reload-plugins");
  const forced = await send("--force");
  const applied = await send();
  const after = await nativeRead(p, "extensions", { limit: 32 });
  const afterMcp = await nativeRead(p, "mcp");
  const bridgeUnchanged = afterMcp.ok && afterMcp.data.runtime.id === before.data.runtime.id &&
    afterMcp.data.items.some(row => row.id === bridge.id && row.connection === "connected");
  const quiet = p.providerSaw(0).length === quietAt && runStarts(p, framesAt).length === 0;
  if (!offered || applied.state !== "started")
    return cell(19, name, "fail", `listed ${offered}; reload ${applied.state}/${applied.code}; force ${forced.state}/${forced.code}; old snapshot ${after.ok && after.data.revision === before.data.revision}; unchanged bridge ${bridgeUnchanged}; no inference ${quiet}`);
  const afterCatalog = await nativeRead(p, "catalog");
  const hidden = afterCatalog.ok && !afterCatalog.data.items.some(row => row.kind === "extensions");
  const followUp = await seed("AFTER-RELOAD");
  if (followUp) return cell(19, name, "fail", `same-seat follow-up did not finish: ${followUp}`);
  const fresh = await nativeRead(p, "extensions", { limit: 32 });
  const refreshed = fresh.ok && fresh.data.runtime.id === before.data.runtime.id && fresh.data.revision !== before.data.revision &&
    fresh.data.items.some(row => row.category === "skill" && row.title === `${plugin}:updated`) && !fresh.data.items.some(row => row.title === `${plugin}:proof`);
  writeFileSync(join(copy, ".mcp.json"), JSON.stringify({ mcpServers: { "live-reload-inert": { command: process.execPath, args: ["-e", "process.exit(0)"] } } }));
  const heldAt = p.providerSaw(0).length;
  const held = await send();
  const heldRows = await nativeRead(p, "extensions", { limit: 32 });
  const heldMcp = await nativeRead(p, "mcp");
  const heldUnchanged = held.state === "started" && held.output === "Claude Code held plugin reload to preserve the prompt cache." &&
    heldRows.ok && fresh.ok && JSON.stringify(heldRows.data.items) === JSON.stringify(fresh.data.items) && heldMcp.ok &&
    !heldMcp.data.items.some(row => row.title.includes("live-reload-inert")) && p.providerSaw(0).length === heldAt;
  const confirmed = applied.output === "Claude Code reloaded its active plugins.";
  const safe = confirmed && forced.state === "refused" && forced.code === "failed-precondition" && quiet && bridgeUnchanged && hidden && refreshed && heldUnchanged;
  return cell(19, name, safe ? "pass" : "fail", `confirmed ${confirmed}; force ${forced.code}; same bridge ${bridgeUnchanged}; no inference ${quiet}; old inventory withdrawn ${hidden}; fresh same-seat skill ${refreshed}; cache hold unchanged ${heldUnchanged}`);
};
