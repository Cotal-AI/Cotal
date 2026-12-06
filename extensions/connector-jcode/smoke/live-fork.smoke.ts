/**
 * The Jcode seat's side of a live fork, without a Jcode instance: the export of a seat's session with
 * its journal folded in, the fork-source exchange over host state, the launch of an approved export,
 * and the fork the host writes from it. Two real Jcode seats run it in live-fork-host.smoke.ts.
 */
import nodeAssert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, type LaunchOpts } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { jcodeConnector } from "../src/extension.js";
import { jcodeForkSource, type JcodeForkState } from "../src/fork-source.js";
import { forkJcodeSession, jcodeForkRecordPath, jcodeLiveSnapshot, jcodeSeatHome } from "../src/session-fork.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const root = realpathSync(mkdtempSync(join(tmpdir(), "jcode-live-fork-")));
const owned: string[] = [];
process.once("exit", () => { discardLaunchArtifacts(owned); rmSync(root, { recursive: true, force: true }); });
const cwd = join(root, "work");
const seat = join(root, "seat");
mkdirSync(cwd);
mkdirSync(join(seat, "sessions"), { recursive: true });
const session = "session_otter_1764882000000_0123456789abcdef";
const message = (id: string, role: "user" | "assistant", text: string) => ({ id, role, content: [{ type: "text", text }], timestamp: "2026-12-04T21:00:00.123456789Z" });
writeFileSync(join(seat, "sessions", `${session}.json`), JSON.stringify({
  id: session, title: "Otter", created_at: "2026-12-04T21:00:00Z", updated_at: "2026-12-04T21:00:01.000000001Z",
  messages: [message("m1", "user", "alpha-123"), message("m2", "assistant", "alpha-123")], model: "mock-model", working_dir: cwd, status: "Active",
}));
// One journal save after the snapshot, with a count above 2^53 that a double would round.
writeFileSync(join(seat, "sessions", `${session}.journal.jsonl`), `${JSON.stringify({
  meta: { title: "Otter", updated_at: "2026-12-04T21:00:02.000000002Z", model: "mock-model" },
  append_messages: [message("m3", "user", "beta"), message("m4", "assistant", "beta")],
}).replace('"beta"}],"timestamp"', '"beta"}],"tool_duration_ms":9007199254740993,"timestamp"')}\n`);

// ── the export ───────────────────────────────────────────────────────────────────────────────────
const text = jcodeLiveSnapshot(seat, session, cwd);
assert.equal(jcodeLiveSnapshot(seat, session, cwd), text, "the same session exports the same bytes");
const exported = JSON.parse(text) as Record<string, unknown> & { messages: { id: string }[] };
assert.deepEqual(exported.messages.map((m) => m.id), ["m1", "m2", "m3", "m4"], "the journal is folded in");
assert.equal(exported.updated_at, "2026-12-04T21:00:02.000000002Z", "the last save's time, as Jcode wrote it");
assert.equal(exported.working_dir, cwd);
assert.equal(exported.id, session);
assert.ok(text.includes('"tool_duration_ms":9007199254740993'), "a count is kept as it is spelled");
const revision = sha(text);

// ── fork-source ──────────────────────────────────────────────────────────────────────────────────
{
  let state: JcodeForkState = { busy: false, viewer: false, sessionId: session };
  const serve = jcodeForkSource({ directory: cwd, home: seat, state: () => state, runtimeId: () => "rt-1" });
  const refused = { ok: false };
  assert.deepEqual(await serve({ op: "fork-source", directory: cwd }), { ok: true, revision, sessionId: session, runtimeId: "rt-1" });
  assert.equal((await serve({ op: "fork-source", directory: cwd, revision })).snapshot, Buffer.from(text).toString("base64"));
  assert.deepEqual(await serve({ op: "fork-source", directory: cwd, revision: "0".repeat(64) }), refused, "another revision gets no bytes");
  assert.deepEqual(await serve({ op: "fork-source", directory: root }), refused, "another directory");
  assert.deepEqual(await serve({ op: "fork-source", directory: cwd, revision: "x" }), refused, "a malformed revision");
  assert.deepEqual(await serve({ op: "fork-source", directory: cwd, extra: 1 }), refused, "an unknown key");
  state = { busy: true, viewer: false, sessionId: session };
  assert.deepEqual(await serve({ op: "fork-source", directory: cwd }), refused, "a turn is running");
  state = { busy: false, viewer: true, sessionId: session };
  assert.deepEqual(await serve({ op: "fork-source", directory: cwd }), refused, "an operator TUI is attached");
  state = { busy: false, viewer: false, sessionId: undefined };
  assert.deepEqual(await serve({ op: "fork-source", directory: cwd }), refused, "no session yet");
  state = { busy: false, viewer: false, sessionId: "session_missing_1_00" };
  assert.deepEqual(await serve({ op: "fork-source", directory: cwd }), refused, "a session the home does not hold, and the reader's text stays local");
}

// ── launch ───────────────────────────────────────────────────────────────────────────────────────
if (process.platform === "linux") {
  assert.equal(jcodeConnector.supportsSnapshotFork, true);
  const workspaceRoot = join(root, "workspace");
  const launch = (opts: Partial<LaunchOpts>) => {
    const spec = jcodeConnector.buildLaunch({ space: "smoke", name: "jcode-live-fork", events: false, cwd, workspaceRoot, ...opts });
    owned.push(...spec.artifacts ?? []);
    return spec;
  };
  const source = { cwd, store: "live:rt-1", revision, snapshot: Buffer.from(text) };
  const spec = launch({ resume: session, resumeFromHandle: true, resumeSource: source });
  const reference = spec.resumeRecordSource!;
  assert.match(reference, /^jfr1_[A-Za-z0-9_-]{24}$/);
  assert.equal(spec.env!.COTAL_JCODE_RESUME, reference, "the seat records the opaque reference");
  assert.equal(spec.env!.COTAL_JCODE_RESUME_SESSION, session);
  assert.equal(spec.env!.COTAL_JCODE_RESUME_HOME, undefined, "a live fork names no source home");
  assert.equal(readFileSync(spec.env!.COTAL_JCODE_RESUME_SNAPSHOT!, "utf8"), text, "the export rides a private launch file");
  assert.ok(spec.artifacts!.some((dir) => spec.env!.COTAL_JCODE_RESUME_SNAPSHOT!.startsWith(`${dir}/`)), "the export file is removed with the launch");
  const mismatch = /approved live session does not match/;
  assert.throws(() => launch({ resume: session, resumeFromHandle: true, resumeSource: { ...source, revision: "0".repeat(64) } }), mismatch);
  assert.throws(() => launch({ resume: "session_otter_1_ffff", resumeFromHandle: true, resumeSource: source }), mismatch, "another session");
  const elsewhere = Buffer.from(text.replace(JSON.stringify(cwd), JSON.stringify(root)));
  assert.throws(() => launch({ resume: session, resumeFromHandle: true, resumeSource: { ...source, snapshot: elsewhere, revision: sha(elsewhere) } }), mismatch, "another directory");
  const saved = Buffer.from(readFileSync(join(seat, "sessions", `${session}.json`)));
  assert.throws(() => launch({ resume: session, resumeFromHandle: true, resumeSource: { ...source, snapshot: saved, revision: sha(saved) } }), mismatch, "a raw save, not a live export");
  const invalid = Buffer.from([0xff, 0xfe]);
  assert.throws(() => launch({ resume: session, resumeFromHandle: true, resumeSource: { ...source, snapshot: invalid, revision: sha(invalid) } }), mismatch, "not UTF-8");
  const needs = /needs the approved local directory, store, revision and session/;
  assert.throws(() => launch({ resume: session, resumeFromHandle: true, resumeSource: { ...source, store: "neither-kind" } }), needs, "a store of neither kind");
  assert.throws(() => launch({ resume: session, resumeFromHandle: true, resumeSource: { cwd, store: "live:rt-1", revision } }), needs, "no export");
  assert.throws(() => launch({ resume: session, resumeSource: source }), needs, "no redeemed handle");
  assert.throws(() => launch({ resume: session, resumeFromHandle: true, resumeSource: { ...source, cwd: root } }), needs, "another launch directory");

  // The host's fork from that export, then a relaunch under the same name by its reference.
  const home = jcodeSeatHome(workspaceRoot, "smoke", "jcode-live-fork");
  assert.throws(() => launch({ resume: reference }), /live fork is missing/, "a reference with no fork in the seat's home");
  const fork = forkJcodeSession({ snapshot: { bytes: Buffer.from(text), sessionId: session }, sessionId: reference, seatHome: home, cwd });
  assert.equal(fork.created, true);
  assert.equal(fork.transcriptSha256, revision, "the fork's transcript hash is the approved revision");
  const written = JSON.parse(readFileSync(join(home, "sessions", `${fork.forkId}.json`), "utf8")) as Record<string, unknown> & { messages: unknown[] };
  assert.equal(written.parent_id, session);
  assert.equal(written.working_dir, cwd);
  assert.equal(written.messages.length, 4);
  const record = JSON.parse(readFileSync(jcodeForkRecordPath(home), "utf8")) as Record<string, unknown>;
  assert.equal(record.source, reference, "the record names the reference, never the source session");
  assert.equal(record.title, "Otter");
  const again = forkJcodeSession({ snapshot: { bytes: Buffer.from(text), sessionId: session }, sessionId: reference, seatHome: home, cwd });
  assert.deepEqual([again.created, again.forkId], [false, fork.forkId], "the seat keeps its own fork");
  const relaunch = launch({ resume: reference });
  assert.equal(relaunch.env!.COTAL_JCODE_RESUME, reference, "a relaunch continues the seat's fork by its reference");
  assert.equal(relaunch.env!.COTAL_JCODE_RESUME_SNAPSHOT, undefined);
}
console.log("jcode live fork: folded export, fork-source exchange, approved export launch and retained fork passed");
emitSentinel({ passed: counted.cells(), failed: 0 });
