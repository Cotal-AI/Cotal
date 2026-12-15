/**
 * The two halves of a live Pi fork, without Pi:
 *  - the seat's fork-source reply (fork-source.ts) answers a revision for its own session file, and
 *    the bytes only at that revision; it refuses another directory, an unknown key, a malformed or
 *    stale revision, a busy seat, a missing, linked, oversized or foreign session file;
 *  - the launch (connector.ts) accepts a live store only with a snapshot, refuses a snapshot whose
 *    revision or recorded directory does not match, and forks a private copy of the exact bytes.
 *
 * Run: tsx extensions/pi/smoke/live-fork.smoke.ts
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES, type LaunchOpts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { piConnector } from "../src/connector.js";
import { piForkSource } from "../src/fork-source.js";

if (process.platform !== "linux") skipSuite("Pi live forks are offered on Linux only");
const { check, finish } = createSuite();
const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-live-fork-")));
const cwd = join(dir, "work");
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const session = (at: string, text: string) => `${JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-04T00:00:00.000Z", cwd: at })}\n${text}\n`;
const refused = (reply: Record<string, unknown>) => JSON.stringify(reply) === '{"ok":false}';

try {
  const file = join(dir, "current.jsonl");
  const body = session(cwd, JSON.stringify({ type: "message", message: { role: "user", content: "LIVE-PI-SOURCE" } }));
  writeFileSync(file, body);
  let idle = true;
  let current: string | undefined = file;
  const reply = piForkSource({ directory: cwd, sessionFile: () => current, idle: () => idle, runtimeId: () => "rt-1" });

  check("another directory is refused", refused(await reply({ op: "fork-source", directory: dir })));
  check("an unknown key is refused", refused(await reply({ op: "fork-source", directory: cwd, path: file })));
  check("a malformed revision is refused", refused(await reply({ op: "fork-source", directory: cwd, revision: "abc" })));
  const proof = await reply({ op: "fork-source", directory: cwd });
  check("an idle seat answers the revision of its own session file and no bytes",
    proof.ok === true && proof.revision === sha(body) && proof.sessionId === file && proof.runtimeId === "rt-1" && proof.snapshot === undefined, proof);
  const captured = await reply({ op: "fork-source", directory: cwd, revision: proof.revision });
  check("the capture answers the exact bytes at that revision", Buffer.from(String(captured.snapshot), "base64").toString("utf8") === body);
  writeFileSync(file, `${body}${JSON.stringify({ type: "message" })}\n`);
  check("a revision the file no longer has is refused", refused(await reply({ op: "fork-source", directory: cwd, revision: proof.revision })));
  idle = false;
  check("a busy seat is refused", refused(await reply({ op: "fork-source", directory: cwd })));
  idle = true;
  current = undefined;
  check("a seat with no session file yet is refused", refused(await reply({ op: "fork-source", directory: cwd })));
  current = join(dir, "absent.jsonl");
  check("a session file Pi has not written yet is refused", refused(await reply({ op: "fork-source", directory: cwd })));
  current = join(dir, "link.jsonl");
  symlinkSync(file, current);
  check("a linked session file is refused", refused(await reply({ op: "fork-source", directory: cwd })));
  current = join(dir, "foreign.jsonl");
  writeFileSync(current, session(dir, "{}"));
  check("a session recorded in another directory is refused", refused(await reply({ op: "fork-source", directory: cwd })));
  current = join(dir, "large.jsonl");
  writeFileSync(current, session(cwd, "x".repeat(LOCAL_FORK_SNAPSHOT_MAX_BYTES)));
  check("a session larger than a fork snapshot is refused", refused(await reply({ op: "fork-source", directory: cwd })));

  check("the connector offers a live fork on Linux", piConnector.supportsSnapshotFork === true);
  const snapshot = Buffer.from(body);
  const base: LaunchOpts = { space: "pifork", name: "forked", id: "forked", servers: "nats://127.0.0.1:1", workspaceRoot: dir, cwd, events: false,
    resume: file, resumeFromHandle: true, resumeSource: { cwd, store: "live:rt-1", revision: sha(snapshot), snapshot } };
  const refusal = (opts: LaunchOpts) => { try { piConnector.buildLaunch(opts); return ""; } catch (e) { return (e as Error).message; } };
  check("a live store without a snapshot is refused", /needs the approved local directory, store and revision/.test(
    refusal({ ...base, resumeSource: { cwd, store: "live:rt-1", revision: sha(snapshot) } })));
  check("a snapshot whose bytes do not have the approved revision is refused", /approved live session does not match/.test(
    refusal({ ...base, resumeSource: { ...base.resumeSource!, revision: sha("other") } })));
  const foreign = Buffer.from(session(dir, "{}"));
  check("a snapshot recorded in another directory is refused", /approved live session does not match/.test(
    refusal({ ...base, resumeSource: { cwd, store: "live:rt-1", revision: sha(foreign), snapshot: foreign } })));
  const spec = piConnector.buildLaunch(base);
  try {
    const at = spec.args.indexOf("--fork");
    const copy = spec.args[at + 1] ?? "";
    check("the launch forks a private copy of the exact snapshot, never the source path",
      at >= 0 && copy !== file && readFileSync(copy, "utf8") === body && !spec.args.includes(file), spec.args);
  } finally {
    for (const artifact of spec.artifacts ?? []) rmSync(artifact, { recursive: true, force: true });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
finish();
