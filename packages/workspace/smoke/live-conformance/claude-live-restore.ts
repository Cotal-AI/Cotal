import type { NativeActionOutput, NativeControlsOutput } from "@cotal-ai/core";
import { call, cell, idle, steerKey, token, turnFor, until, type CellResult, type RunCtx, type SeatProbe } from "./cells.js";

const NAME = "native checkpoint restore";

type Checkpoints = Extract<NativeControlsOutput, { kind: "checkpoints" }>;
type Acted = { ok: true; data: NativeActionOutput } | { ok: false; code?: string; error: string };

/** Interactive Claude Code restores a conversation point on a real seat. On its own seat, after two
 *  fixture turns, the owner previews the point before the newest prompt. An unknown preview key and a
 *  restore while a turn runs are refused; the restore applies; the spent preview at the old revision
 *  is refused. The next request the scripted provider receives lacks prompt 2 and its reply and still
 *  carries prompt 1. */
export async function claudeLiveRestoreProof(parent: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  if (!parent.providerSaw) return cell(31, NAME, "no-evidence", "the operator route has no scripted provider to read the requests from");
  const p = await ctx.respawn({ name: "claude_native_restore_proof" });
  try { return await restoreFixture(p, ctx); }
  finally { await p.mesh.despawn(p.seat).catch(() => {}); }
}

/** One fixture turn: a note token in the prompt, and a reply token the scripted provider echoes. */
async function fixtureTurn(p: SeatProbe, ctx: RunCtx, tag: string): Promise<{ prompt: string; reply: string; ok: boolean }> {
  const prompt = token(`${tag}-NOTE`), reply = token(`${tag}-REPLY`);
  const turn = await turnFor(p, p.harness.prompt(`Note ${prompt}. Reply with ${reply}.`, `ECHO:${reply}`), reply, ctx.turnMs);
  return { prompt, reply, ok: turn.replied && Boolean(await until(() => idle(p), 20_000)) };
}

/** The first checkpoints view that lists a point, read again until one does or 20 s pass. */
async function checkpoints(p: SeatProbe, runtimeId: string): Promise<Checkpoints | undefined> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) {
    const read = await call<NativeControlsOutput>(p, "native-controls", { runtimeId, kind: "checkpoints" });
    if (read.ok && read.data.kind === "checkpoints" && read.data.items.length > 0) return read.data;
  }
  return undefined;
}

/** Holds a turn open at the provider, tries `restore` while it runs, then interrupts it. The held
 *  request also shows that the history carried prompt 2 before any restore. Undefined when the held
 *  turn does not end. */
async function whileRunning(p: SeatProbe, two: { prompt: string; reply: string }, restore: () => Promise<Acted>) {
  const saw = p.providerSaw!;
  const heldAt = Date.now();
  const held = token("RESTORE-HELD");
  await call(p, "turn", { text: p.harness.prompt(`Wait ${held}.`, "SLOW:40 HOLD") });
  const running = Boolean(await until(() => saw(heldAt).some((s) => s.includes(held)), 30_000));
  const carried = saw(heldAt).some((s) => s.includes(held) && s.includes(two.prompt) && s.includes(two.reply));
  const busy = running ? await restore() : undefined;
  const busyRefused = Boolean(busy?.ok && busy.data.state.status === "refused" && "code" in busy.data.state && busy.data.state.code === "failed-precondition");
  await call(p, "interrupt");
  if (!(await until(() => idle(p), 30_000))) return undefined;
  return { running, carried, held, busyRefused };
}

async function restoreFixture(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const saw = p.providerSaw!;
  const runtimeId = await until(() => p.mesh.nativeCounter?.(p.seat)?.runtime, 20_000);
  if (!runtimeId) return cell(31, NAME, "fail", "the restore seat shows no native counter");
  const act = (action: string, revision: string, resourceId: string, args: Record<string, unknown> = {}) =>
    call<NativeActionOutput>(p, "native-action", { runtimeId, revision, key: steerKey(), action, resourceId, args });

  const one = await fixtureTurn(p, ctx, "RESTORE-ONE");
  const two = await fixtureTurn(p, ctx, "RESTORE-TWO");
  if (!one.ok || !two.ok) return cell(31, NAME, "fail", `fixture turns replied: first ${one.ok}, second ${two.ok}`);
  const view = await checkpoints(p, runtimeId);
  if (!view) return cell(31, NAME, "fail", "the seat lists no conversation point after two turns");
  // Points are oldest first; the newest is the one before prompt 2.
  const point = view.items[view.items.length - 1]!;
  const offered = point.actions.some((a) => a.action === "checkpoint-preview") && point.actions.some((a) => a.action === "checkpoint-restore");
  const preview = await act("checkpoint-preview", view.revision, point.id);
  const previewKey = preview.ok && preview.data.state.status === "preview" && preview.data.state.restorable ? preview.data.key : undefined;
  if (!offered || !previewKey) return cell(31, NAME, "fail", `preview and restore offered ${offered}; preview ${preview.ok ? preview.data.state.status : preview.code}`);

  const unknown = await act("checkpoint-restore", view.revision, point.id, { previewKey: steerKey() });
  const unknownRefused = !unknown.ok && unknown.code === "failed-precondition";

  const busy = await whileRunning(p, two, () => act("checkpoint-restore", view.revision, point.id, { previewKey }));
  if (!busy) return cell(31, NAME, "fail", "the held turn did not end after the interrupt");
  const { running, carried, held, busyRefused } = busy;

  // A fresh preview, so the held turn's wait cannot outlast the first one's lifetime.
  const again = await act("checkpoint-preview", view.revision, point.id);
  const liveKey = again.ok && again.data.state.status === "preview" && again.data.state.restorable ? again.data.key : previewKey;
  const restoreAt = Date.now();
  const restore = await act("checkpoint-restore", view.revision, point.id, { previewKey: liveKey });
  const applied = restore.ok && restore.data.state.status === "applied";
  const spent = await act("checkpoint-restore", view.revision, point.id, { previewKey: liveKey });
  const spentRefused = !spent.ok && spent.code === "failed-precondition";

  const after = await fixtureTurn(p, ctx, "RESTORE-AFTER");
  const carriers = saw(restoreAt).filter((s) => s.includes(after.prompt));
  const dropped = carriers.length > 0 && carriers.every((s) => !s.includes(two.prompt) && !s.includes(two.reply) && !s.includes(held));
  const kept = carriers.some((s) => s.includes(one.prompt) && s.includes(one.reply));

  const ok = unknownRefused && running && carried && busyRefused && applied && spentRefused && after.ok && dropped && kept;
  const rewound = applied && after.ok && carriers.length > 0;
  return cell(31, NAME, ok ? "pass" : "fail",
    `points ${view.items.length}; unknown preview key refused ${unknownRefused}; history carried prompt 2 before ${carried}; restore during a turn refused ${busyRefused}; ` +
    `restore ${restore.ok ? restore.data.state.status : restore.code}; spent preview refused ${spentRefused}; next turn replied ${after.ok}; ` +
    `requests after ${carriers.length}, prompt 2 and its reply gone ${dropped}, prompt 1 kept ${kept}` +
    (rewound && !dropped ? "; Claude Code did not rewind the conversation" : ""));
}
