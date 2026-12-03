import { cell, idle, nativeRead, token, turnFor, until, type CellResult, type RunCtx, type SeatProbe } from "./cells.js";
import { CODEX_HELD_TEST_WORKER } from "./mock-provider.js";

const name = "native direct subagents";
const fail = (reason: string) => cell(23, name, "fail", reason);

export async function codexSubagentProof(peer: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const p = await ctx.respawn({ name: "codex-subagent-proof", launchOptions: { features: "{ multi_agent_v2 = true, goals = false }" } });
  const privateText = token("CODEX-DELEGATION");
  try {
    const first = await nativeRead(p, "tasks");
    if (!first.ok) return fail(`Tasks refused with Goals disabled (${first.code})`);
    if (first.data.items.length) return fail("the fresh fixture has no empty Tasks view");
    const initial = p.mesh.nativeCounter?.(p.seat);
    if (!initial) return fail("the fixture has no native presence counter");
    const child = { message: `Reply with ${privateText}`, task_name: CODEX_HELD_TEST_WORKER, fork_turns: "none" };
    if (!await toolTurn(p, ctx, "spawn_agent", JSON.stringify(child))) return fail("the parent did not finish the native spawn turn");
    if (!await until(() => p.nativeInput?.(CODEX_HELD_TEST_WORKER).some(request => request.last.startsWith("Message Type: NEW_TASK\n")) && idle(p), ctx.turnMs))
      return fail("the native child never reached the fixture provider while its parent was idle");
    if (!await until(() => advanced(p, initial), 5_000)) return fail("the parent turn did not publish its own native hint");
    return await ownedSubagentRow(p, peer, ctx, privateText, first.data.revision);
  } finally { await p.mesh.despawn(p.seat); }
}

async function ownedSubagentRow(p: SeatProbe, peer: SeatProbe, ctx: RunCtx, privateText: string, firstRevision: string): Promise<CellResult> {
  const before = p.providerSaw?.(0).length;
  const running = await nativeRead(p, "tasks");
  if (!running.ok) return fail(`Tasks did not answer (${running.code})`);
  const visible = running.data.items[0];
  if (running.data.items.length !== 1 || visible?.taskType !== "agent" || visible.state !== "running" ||
      visible.scope !== "session" || visible.title !== "Subagent" || visible.actions.length || visible.description !== undefined ||
      !/^[A-Za-z0-9_-]{32}$/.test(visible.id) || [privateText, CODEX_HELD_TEST_WORKER].some(text => JSON.stringify(running.data).includes(text)))
    return fail("an active native direct subagent did not appear as a private read-only task");
  const foreign = await nativeRead(peer, "tasks");
  const isolated = foreign.ok && foreign.data.items.every(row => row.taskType !== "agent");
  const quiet = before !== undefined && before === p.providerSaw?.(0).length;
  if (!isolated || !quiet || running.data.revision === firstRevision) return fail("the Tasks read started inference, mixed roots, or did not change revision");
  const counter = p.mesh.nativeCounter?.(p.seat);
  if (!counter) return fail("the owned worker view has no native presence counter");
  const peerCounter = peer.mesh.nativeCounter?.(peer.seat);
  const hint = await until(() => advanced(p, counter), ctx.turnMs);
  const retired = await nativeRead(p, "tasks");
  if (!retired.ok || retired.data.items.length || retired.data.revision === running.data.revision)
    return fail("the settled subagent stayed in Tasks after its native hint or deadline");
  if (!hint) return fail("the direct worker retired without a native presence hint");
  if (!peerCounter || advanced(peer, peerCounter) || before !== p.providerSaw?.(0).length)
    return fail("the worker retirement moved another seat or started inference");
  return cell(23, name, "pass", "with Goals disabled, the owned active worker had no native fields or actions; retirement advanced its presence hint before a new read, spared the other seat and needed no inference");
}

function advanced(p: SeatProbe, initial: { runtime: string; seq: number }): boolean {
  const now = p.mesh.nativeCounter?.(p.seat);
  return now?.runtime === initial.runtime && now.seq > initial.seq;
}

async function toolTurn(p: SeatProbe, ctx: RunCtx, tool: string, json: string): Promise<boolean> {
  const reply = await turnFor(p, p.harness.prompt("Use the native collaboration fixture tool.", `TOOL:collaboration.${tool}:${json}`), "TOOL-DONE", ctx.turnMs);
  return reply.replied && !!await until(() => idle(p), ctx.turnMs);
}
