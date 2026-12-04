import { appendFileSync, existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { call, cell, nativeRead, nativeUnavailable, type CellResult, type RunCtx, type SeatProbe } from "./cells.js";

const NAME = "native extensions cursor";
const profiles = (root: string) => readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);

/** A stock app-server reads config edits without a skill-file change notification. */
export async function codexExtensionCursorProof(ctx: RunCtx): Promise<CellResult> {
  const root = join(dirname(ctx.cwd), ".cotal", "codex");
  const existing = new Set(profiles(root));
  const p = await ctx.respawn({ name: "codex-extensions-cursor-proof" });
  try {
    const added = profiles(root).filter(name => !existing.has(name));
    if (added.length !== 1) return cell(19, NAME, "fail", "could not identify the new disposable Codex profile");
    const profile = join(root, added[0]!);
    const config = join(profile, "config.toml");
    const skill = join(profile, "skills", ".system", "imagegen", "SKILL.md");
    const stat = lstatSync(config, { throwIfNoEntry: false });
    if ((stat && !stat.isFile()) || !existsSync(skill)) return cell(19, NAME, "fail", "the disposable built-in skill or config was not as expected");
    return await extensionPages(p, config, skill);
  } finally { await p.mesh.despawn(p.seat); }
}

async function extensionPages(p: SeatProbe, config: string, skill: string): Promise<CellResult> {
  const before = await nativeRead(p, "extensions");
  if (!before.ok) return nativeUnavailable(19, NAME, before);
  const target = before.data.items.find(row => row.title === "Image Gen" && row.origin === "builtin");
  const first = await nativeRead(p, "extensions", { limit: 1 });
  if (!first.ok) return nativeUnavailable(19, NAME, first);
  const cursor = first.data.nextCursor;
  if (!cursor || target?.enabled !== true) return cell(19, NAME, "fail", "the initial inventory did not have an enabled built-in skill and a page cursor");
  const next = await nativeRead(p, "extensions", { cursor });
  if (!next.ok || next.data.revision !== first.data.revision || next.data.items[0]?.id !== before.data.items[1]?.id)
    return cell(19, NAME, "fail", "the unchanged Extensions rows did not page under one revision");
  const seq = p.mesh.nativeCounter?.(p.seat);
  const inference = p.providerSaw?.(0).length;
  appendFileSync(config, `\n[[skills.config]]\npath = ${JSON.stringify(skill)}\nenabled = false\n`, { mode: 0o600 });
  // The existing command catalog asks Codex to reload the cache without starting a turn.
  const reloaded = await call<{ commands?: { name: string }[] }>(p, "commands");
  if (!reloaded.ok || !reloaded.data.commands || reloaded.data.commands.some(command => command.name === "imagegen"))
    return cell(19, NAME, "fail", "the existing skill catalog did not load the edited state");
  const now = await disabledView(p, target.id);
  if (!now) return cell(19, NAME, "fail", "Codex did not read the edited skill state");
  const old = await nativeRead(p, "extensions", { cursor });
  const current = p.mesh.nativeCounter?.(p.seat);
  const silent = !!seq && seq.runtime === current?.runtime && seq.seq === current.seq;
  const moved = now.revision !== first.data.revision;
  const refused = !old.ok && old.code === "failed-precondition";
  const quiet = inference !== undefined && inference === p.providerSaw?.(0).length;
  const privateRows = now.items.every(row => !row.actions.length) && !JSON.stringify(now).includes(skill);
  return cell(19, NAME, silent && moved && refused && quiet && privateRows ? "pass" : "fail",
    `skill state changed; presence counter unchanged ${silent}; revision moved ${moved}; previous cursor ${old.ok ? "answered" : old.code}; no new inference ${quiet}; closed rows ${privateRows}`);
}

async function disabledView(p: SeatProbe, target: string) {
  for (const end = Date.now() + 8_000; Date.now() < end; await sleep(250)) {
    const reply = await nativeRead(p, "extensions");
    if (reply.ok && reply.data.items.some(row => row.id === target && row.enabled === false)) return reply.data;
  }
  return undefined;
}
