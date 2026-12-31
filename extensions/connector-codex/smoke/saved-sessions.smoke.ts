/**
 * The Codex connector's saved-session listing and the launch that forks a listed row, over fixture
 * rollouts in a private Codex home. No binary is started.
 *
 * Covered: only interactive, paginated conversations recorded for exactly the launch directory are
 * listed, newest first, under a fixed title and the digest of the snapshot a fork carries. Another
 * directory, a non-interactive source, a mismatched id and an unreadable chain are left out. The
 * capture of a listed row returns those exact bytes, and a launch that carries them stages them. A
 * capture under a changed store or revision, or of a row changed since it was listed, is refused. A
 * launch without bytes, with another row, directory or revision, or without an approval is refused,
 * and so is a raw id. A live source still stages.
 *
 * Run: tsx extensions/connector-codex/smoke/saved-sessions.smoke.ts
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaunchOpts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { approvedCodexForkLaunch } from "../src/approved-fork.js";
import { readForkBundle } from "../src/fork-bundle.js";
import { captureCodexSavedSession, listCodexSavedSessions } from "../src/saved-sessions.js";
import { codexConnector } from "../src/extension.js";

if (process.platform !== "linux") skipSuite("Codex saved sessions are offered on Linux only");
const { check, finish } = createSuite();
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const INVALID = "codex connector: approved fork source does not match this launch";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-saved-")));
const home = join(root, "codex"), cwd = join(root, "project"), other = join(root, "other");
for (const d of [home, cwd, other]) mkdirSync(d, { recursive: true, mode: 0o700 });
const id = (n: number) => `0199aaaa-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** One rollout under the dated tree, with its session record and one message. */
function rollout(n: number, day: string, fields: Record<string, unknown>, mtime: number): string {
  const dir = join(home, "sessions", "2026", "12", day);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-12-${day}T10-00-${String(n).padStart(2, "0")}-${id(n)}.jsonl`);
  const meta = { id: id(n), cwd, source: "cli", history_mode: "paginated", ...fields };
  writeFileSync(path, `${JSON.stringify({ type: "session_meta", payload: meta })}\n${JSON.stringify({ type: "response_item", payload: { text: `secret prompt ${n}` } })}\n`);
  utimesSync(path, mtime, mtime);
  return path;
}

const previousHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = home;
try {
  rollout(1, "01", {}, 1_000);
  rollout(2, "02", { source: "vscode" }, 2_000);
  rollout(3, "03", { history_base: { thread_id: id(1) }, forked_from_id: id(1) }, 3_000);
  rollout(4, "03", { cwd: other }, 4_000);
  rollout(5, "03", { source: "exec" }, 5_000);
  rollout(6, "03", { source: { subagent: "review" } }, 6_000);
  rollout(7, "03", { id: id(70) }, 7_000);
  rollout(8, "03", { history_mode: "legacy" }, 8_000);
  rollout(9, "03", { history_base: { thread_id: id(99) }, forked_from_id: id(99) }, 9_000);

  const list = await listCodexSavedSessions({ cwd });
  const rows = list.supported ? list.sessions : [];
  check("the listing offers interactive paginated rows for this directory only, newest first",
    list.supported && JSON.stringify(rows.map((r) => r.id)) === JSON.stringify([id(3), id(2), id(1)]), list);
  check("each row has a fixed title, a saved state and its file time, and no transcript text",
    rows.every((r) => r.title === "Codex session" && r.state === "saved") && rows[0]?.updatedAt === new Date(3_000_000).toISOString() &&
    !JSON.stringify(list).includes("secret prompt"), rows);
  check("each revision is the digest of the snapshot a fork carries, ancestors included",
    rows.every((r) => r.revision === sha(readForkBundle(home, r.id, cwd))) && JSON.parse(readForkBundle(home, id(3), cwd).toString()).files.length === 2);
  check("the store is the same on a second read", list.supported && (await listCodexSavedSessions({ cwd })).supported &&
    (await listCodexSavedSessions({ cwd }) as { store: string }).store === (list as { store: string }).store);
  const otherList = await listCodexSavedSessions({ cwd: other });
  check("another directory lists only its own row", otherList.supported && otherList.sessions.map((r) => r.id).join() === id(4), otherList);

  const store = list.supported ? list.store : "";
  const row = rows[0]!;
  const capture = (o: Partial<{ id: string; store: string; revision: string }> = {}) =>
    captureCodexSavedSession({ cwd, id: row.id, store, revision: row.revision!, ...o }).then((b) => b, (e: Error) => e.message);
  const snapshot = await capture();
  check("the capture of a listed row returns the snapshot it was listed at",
    snapshot instanceof Uint8Array && sha(snapshot) === row.revision && codexConnector.sessions?.capture === captureCodexSavedSession);
  const captureRefusals = { store: await capture({ store: "0".repeat(64) }), revision: await capture({ revision: rows[1]!.revision! }) };
  check("a capture under another store or revision is refused", captureRefusals.store === "another store" &&
    captureRefusals.revision === "changed since it was listed", captureRefusals);
  const bytes = snapshot as Uint8Array;
  const launch = (o: Partial<LaunchOpts>): LaunchOpts => ({
    space: "s", name: "forked", cwd, workspaceRoot: root, lifecycleUid: "lc1", resume: row.id, resumeFromHandle: true,
    resumeSource: { cwd, store, revision: row.revision!, snapshot: bytes }, ...o,
  } as LaunchOpts);
  const staged = approvedCodexForkLaunch(launch({}));
  check("a listed row stages its exact snapshot", staged?.revision === row.revision && sha(staged?.text ?? "") === row.revision);
  let accepted = "accepted";
  try { codexConnector.buildLaunch({ ...launch({}), validateOnly: true }); } catch (e) { accepted = (e as Error).message; }
  check("the connector lists saved sessions and its launch takes a listed row",
    typeof codexConnector.sessions?.list === "function" && accepted === "accepted", accepted);

  const refuse = (o: LaunchOpts) => { try { approvedCodexForkLaunch(o); return "accepted"; } catch (e) { return (e as Error).message; } };
  const refusals = {
    noBytes: refuse(launch({ resumeSource: { cwd, store, revision: row.revision! } })),
    revision: refuse(launch({ resumeSource: { cwd, store, revision: rows[1]!.revision!, snapshot: bytes } })),
    otherRow: refuse(launch({ resume: rows[1]!.id })),
    directory: refuse(launch({ cwd: other, resumeSource: { cwd: other, store, revision: row.revision!, snapshot: bytes } })),
    store: refuse(launch({ resumeSource: { cwd, store: "other", revision: row.revision!, snapshot: bytes } })),
    unapproved: refuse(launch({ resumeFromHandle: undefined })),
  };
  check("a launch without bytes, with another revision, row, directory or store name, or unapproved is refused",
    Object.values(refusals).every((m) => m === INVALID), refusals);
  let raw = "accepted";
  try { codexConnector.buildLaunch({ space: "s", name: "raw", cwd, resume: row.id, validateOnly: true } as LaunchOpts); } catch (e) { raw = (e as Error).message; }
  check("a raw resume id keeps its refusal", raw.includes("requires forking, which is not supported"), raw);

  // A conversation written to since it was listed no longer forks under the old revision.
  rollout(3, "03", { history_base: { thread_id: id(1) }, forked_from_id: id(1), note: "changed" }, 3_000);
  check("a capture of a row changed since it was listed is refused", await capture() === "changed since it was listed");
  const live = readForkBundle(home, id(2), cwd);
  // Another sessions directory at the same path is another store.
  renameSync(join(home, "sessions"), join(home, "sessions-old"));
  mkdirSync(join(home, "sessions"));
  check("a replaced sessions directory is another store", (await listCodexSavedSessions({ cwd }) as { store?: string }).store !== store);

  check("a live source still stages", approvedCodexForkLaunch(launch({ resume: id(2), resumeSource: { cwd, store: "live:rt", revision: sha(live), snapshot: live } }))?.revision === sha(live));
} finally {
  if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
}
finish();
