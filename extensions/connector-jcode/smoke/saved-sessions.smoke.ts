/**
 * The Jcode connector's saved-session listing, capture and launch over fixture sessions in a private
 * Jcode home. No binary is started.
 *
 * Covered: sessions recorded for exactly the launch directory are listed newest first under a fixed
 * title, at the digest of the export a fork carries, with a journal's later save applied. Another
 * directory, a debug session, an empty session, an import, a backup file and a session running in a
 * live process are left out. The capture returns the listed bytes and refuses another store and a
 * session changed since it was listed. A launch carrying them is accepted and one carrying a store of
 * neither kind is refused. A fork from the captured export writes the source's messages into the
 * seat's home and leaves the source unchanged.
 *
 * Run: tsx extensions/connector-jcode/smoke/saved-sessions.smoke.ts
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaunchOpts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { jcodeConnector } from "../src/extension.js";
import { captureJcodeSavedSession, listJcodeSavedSessions } from "../src/saved-sessions.js";
import { forkJcodeSession } from "../src/session-fork.js";

if (process.platform !== "linux") skipSuite("Jcode saved sessions are offered on Linux only");
const { check, finish } = createSuite();
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

const root = realpathSync(mkdtempSync(join(tmpdir(), "jcode-saved-")));
const home = join(root, "jcode"), cwd = join(root, "project"), other = join(root, "other"), seat = join(root, "seat");
const sessions = join(home, "sessions");
for (const d of [sessions, cwd, other]) mkdirSync(d, { recursive: true, mode: 0o700 });

const message = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] });
/** One session snapshot, as Jcode 1.3.2 writes it after `jcode run`. */
function session(id: string, fields: Record<string, unknown>, at: number, messages = [message(`m-${id}`, `secret prompt ${id}`)]) {
  const path = join(sessions, `${id}.json`);
  writeFileSync(path, JSON.stringify({ id, parent_id: null, title: `secret prompt ${id}`, created_at: "2026-12-05T04:00:00Z",
    updated_at: new Date(at).toISOString(), messages, model: "fakemodel", is_canary: false, working_dir: cwd, status: "Closed",
    last_pid: 1, is_debug: false, saved: false, env_snapshots: [{ secret: "env" }], ...fields }));
  utimesSync(path, at / 1000, at / 1000);
  return path;
}

const previousHome = process.env.JCODE_HOME;
process.env.JCODE_HOME = home;
try {
  session("session_a_1", {}, 1_000_000);
  session("session_b_2", {}, 2_000_000);
  // A later save in the journal: newer metadata and one more message.
  writeFileSync(join(sessions, "session_b_2.journal.jsonl"), `${JSON.stringify({ meta: { title: "secret prompt b", updated_at: new Date(2_500_000).toISOString(),
    working_dir: cwd, status: "Closed", is_debug: false }, append_messages: [message("m-b-2", "secret follow-up")] })}\n`);
  session("session_c_3", { working_dir: other }, 3_000_000);
  session("session_d_4", { is_debug: true }, 4_000_000);
  session("session_e_5", {}, 5_000_000, []);
  session("session_f_6", { status: "Active", last_pid: process.pid }, 6_000_000);
  session("imported_g_7", {}, 7_000_000);
  writeFileSync(join(sessions, "session_h_8.bak"), "{}");

  const list = await listJcodeSavedSessions({ cwd });
  const rows = list.supported ? list.sessions : [];
  check("the listing offers this directory's sessions with history, newest first, and nothing else",
    JSON.stringify(rows.map((r) => r.id)) === JSON.stringify(["session_b_2", "session_a_1"]), list);
  check("each row has a fixed title and its last save's time, and no transcript or environment text",
    rows.every((r) => r.title === "Jcode session" && r.state === "saved") && rows[0]?.updatedAt === new Date(2_500_000).toISOString() &&
    !JSON.stringify(list).includes("secret"), rows);
  const store = list.supported ? list.store : "";
  const row = rows[0]!;
  const capture = (o: Partial<{ id: string; store: string; revision: string }> = {}) =>
    captureJcodeSavedSession({ cwd, id: row.id, store, revision: row.revision!, ...o }).then((b) => Buffer.from(b), (e: Error) => e.message);
  const bytes = await capture();
  check("the capture returns the listed bytes: one save with the journal applied and no environment snapshots",
    bytes instanceof Buffer && sha(bytes) === row.revision && bytes.includes("secret follow-up") && !bytes.includes("env_snapshots") &&
    jcodeConnector.sessions?.capture === captureJcodeSavedSession);
  check("a capture under another store is refused", await capture({ store: "0".repeat(64) }) === "another store");
  check("the other directory lists only its own session", (await listJcodeSavedSessions({ cwd: other }) as { sessions?: { id: string }[] }).sessions?.map((r) => r.id).join() === "session_c_3");

  const snapshot = bytes as Buffer;
  const launch = (o: Partial<LaunchOpts>): LaunchOpts => ({ space: "s", name: "forked", cwd, workspaceRoot: root, lifecycleUid: "lc1", resume: row.id,
    resumeFromHandle: true, resumeSource: { cwd, store, revision: row.revision!, snapshot }, validateOnly: true, ...o } as LaunchOpts);
  let accepted = "accepted", neither = "accepted";
  try { jcodeConnector.buildLaunch(launch({})); } catch (e) { accepted = (e as Error).message; }
  try { jcodeConnector.buildLaunch(launch({ resumeSource: { cwd, store: "neither-kind", revision: row.revision!, snapshot } })); } catch (e) { neither = (e as Error).message; }
  check("a launch carrying the captured export is accepted and one with a store of neither kind is refused",
    accepted === "accepted" && neither.includes("needs the approved local directory, store, revision and session"), [accepted, neither]);

  const sourceBefore = readFileSync(join(sessions, "session_b_2.json"));
  const fork = forkJcodeSession({ snapshot: { bytes: snapshot, sessionId: row.id }, sessionId: "jfr1_fixturereference000000000", seatHome: seat, cwd });
  const written = JSON.parse(readFileSync(join(seat, "sessions", `${fork.forkId}.json`), "utf8")) as { messages: unknown[]; working_dir: string };
  check("a fork from the export writes the source's messages into the seat's home and leaves the source unchanged",
    fork.created && written.messages.length === 2 && written.working_dir === cwd && readFileSync(join(sessions, "session_b_2.json")).equals(sourceBefore));

  writeFileSync(join(sessions, "session_b_2.journal.jsonl"), `${readFileSync(join(sessions, "session_b_2.journal.jsonl"), "utf8")}${JSON.stringify({ meta: {
    title: "secret prompt b", updated_at: new Date(2_600_000).toISOString(), working_dir: cwd, status: "Closed", is_debug: false }, append_messages: [message("m-b-3", "later")] })}\n`);
  check("a capture of a session changed since it was listed is refused", await capture() === "changed since it was listed");
} finally {
  if (previousHome === undefined) delete process.env.JCODE_HOME; else process.env.JCODE_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
}
finish();
