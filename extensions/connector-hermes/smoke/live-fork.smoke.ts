/**
 * The Hermes seat's side of a live fork, without a gateway: the fork-source exchange over a stubbed
 * plugin export, and the launch of an approved export. The plugin and resume.py halves run against
 * installed Hermes in live-fork.probe.py, and two real gateways in live-fork-host.smoke.ts.
 */
import nodeAssert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { discardLaunchArtifacts, LOCAL_FORK_SNAPSHOT_MAX_BYTES, type LaunchOpts } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { hermesConnector } from "../src/extension.js";
import { hermesForkSource } from "../src/fork-source.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const directory = "/srv/smoke-root";
const session = "20261204_210000_abcdef";
const exportOf = (extra: Record<string, unknown> = {}) => JSON.stringify({
  cwd: directory, format: "cotal-hermes-live-session/1", messages: [{ content: "alpha", role: "user" }, { content: "alpha", role: "assistant" }],
  model: "mock-model", session, title: null, ...extra,
});
const text = exportOf();
const revision = sha(text);
const signal = new AbortController().signal;

// ── fork-source ──────────────────────────────────────────────────────────────────────────────────
{
  const answers: (Record<string, unknown> | undefined | Error)[] = [];
  const asked: string[] = [];
  const serve = hermesForkSource({
    directory,
    exportSession: async (dir) => {
      asked.push(dir);
      const next = answers.length ? answers.shift() : { session, snapshot: text };
      if (next instanceof Error) throw next;
      return next;
    },
    runtimeId: () => "rt-1",
  });
  const refused = { ok: false };
  assert.deepEqual(await serve({ op: "fork-source", directory }, signal), { ok: true, revision, sessionId: session, runtimeId: "rt-1" });
  assert.deepEqual(asked, [directory, directory], "the export is read twice, with the seat's directory");
  const captured = await serve({ op: "fork-source", directory, revision }, signal);
  assert.equal(captured.snapshot, Buffer.from(text).toString("base64"));
  assert.deepEqual(await serve({ op: "fork-source", directory, revision: "0".repeat(64) }, signal), refused, "another revision gets no bytes");
  assert.deepEqual(await serve({ op: "fork-source", directory: "/srv/other" }, signal), refused, "another directory");
  assert.deepEqual(await serve({ op: "fork-source", directory, revision: "x" }, signal), refused, "a malformed revision");
  assert.deepEqual(await serve({ op: "fork-source", directory, extra: 1 }, signal), refused, "an unknown key");
  answers.push(undefined);
  assert.deepEqual(await serve({ op: "fork-source", directory }, signal), refused, "no plugin answers");
  answers.push(new Error("wait for the Hermes turn to finish"));
  assert.deepEqual(await serve({ op: "fork-source", directory }, signal), refused, "the plugin refuses while a turn runs, and its text stays local");
  answers.push({ session, snapshot: text }, { session, snapshot: exportOf({ title: "renamed" }) });
  assert.deepEqual(await serve({ op: "fork-source", directory }, signal), refused, "the export changed between the two reads");
  answers.push({ session: "--flag", snapshot: text });
  assert.deepEqual(await serve({ op: "fork-source", directory }, signal), refused, "a session that is not a Hermes id");
  answers.push({ session, snapshot: "" });
  assert.deepEqual(await serve({ op: "fork-source", directory }, signal), refused, "an empty export");
  answers.push({ session, snapshot: "x".repeat(LOCAL_FORK_SNAPSHOT_MAX_BYTES + 1) });
  assert.deepEqual(await serve({ op: "fork-source", directory }, signal), refused, "an export larger than a fork snapshot");
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await serve({ op: "fork-source", directory }, aborted.signal), refused, "an abandoned read");
}

// ── launch ───────────────────────────────────────────────────────────────────────────────────────
if (process.platform === "linux") {
  assert.equal(hermesConnector.supportsSnapshotFork, true);
  const owned: string[] = [];
  process.once("exit", () => discardLaunchArtifacts(owned));
  const launch = (opts: Partial<LaunchOpts>) => {
    const spec = hermesConnector.buildLaunch({ space: "smoke", name: "hermes-live-fork", events: false, cwd: directory, resume: session, ...opts });
    owned.push(...spec.artifacts ?? []);
    return spec;
  };
  const source = { cwd: directory, store: "live:rt-1", revision, snapshot: Buffer.from(text) };
  const spec = launch({ resumeFromHandle: true, resumeSource: source });
  const approval = JSON.parse(spec.env!.COTAL_HERMES_RESUME_SOURCE!) as Record<string, string>;
  assert.deepEqual(Object.keys(approval).sort(), ["cwd", "reference", "revision", "snapshot", "store"]);
  assert.equal(approval.store, "live:rt-1");
  assert.equal(approval.reference, spec.resumeRecordSource);
  assert.equal(readFileSync(approval.snapshot, "utf8"), text, "the export rides a private launch file");
  assert.ok(spec.artifacts!.some((dir) => approval.snapshot.startsWith(`${dir}/`)), "the export file is removed with the launch");
  assert.equal(spec.env!.COTAL_HERMES_RESUME_HOME, undefined, "a live fork names no source profile");
  assert.equal(spec.env!.COTAL_HERMES_RESUME, session);
  assert.equal(spec.control?.path, spec.env!.COTAL_CONTROL_SOCKET, "the Manager keeps the seat's control endpoint");
  const mismatch = /approved live Hermes session does not match/;
  assert.throws(() => launch({ resumeFromHandle: true, resumeSource: { ...source, revision: "0".repeat(64) } }), mismatch);
  assert.throws(() => launch({ resumeFromHandle: true, resumeSource: { ...source, snapshot: Buffer.from(exportOf({ cwd: "/srv/other" })), revision: sha(exportOf({ cwd: "/srv/other" })) } }), mismatch);
  assert.throws(() => launch({ resumeFromHandle: true, resumeSource: { ...source, snapshot: Buffer.from(exportOf({ session: "20261204_210000_ffffff" })), revision: sha(exportOf({ session: "20261204_210000_ffffff" })) } }), mismatch);
  assert.throws(() => launch({ resumeFromHandle: true, resumeSource: { ...source, snapshot: Buffer.from(exportOf({ format: "other" })), revision: sha(exportOf({ format: "other" })) } }), mismatch);
  assert.throws(() => launch({ resumeFromHandle: true, resumeSource: { ...source, snapshot: Buffer.from(exportOf({ messages: [] })), revision: sha(exportOf({ messages: [] })) } }), mismatch);
  const invalid = Buffer.from([0xff, 0xfe]);
  assert.throws(() => launch({ resumeFromHandle: true, resumeSource: { ...source, snapshot: invalid, revision: sha(invalid) } }), mismatch);
  const needs = /approved local directory, store and revision/;
  assert.throws(() => launch({ resumeFromHandle: true, resumeSource: { ...source, store: "a".repeat(64) } }), needs, "a snapshot needs a live store");
  assert.throws(() => launch({ resumeFromHandle: true, resumeSource: { cwd: directory, store: "live:rt-1", revision } }), needs, "a live store needs a snapshot");
  assert.throws(() => launch({ resumeSource: source }), needs, "a snapshot needs a redeemed handle");
}
console.log("hermes live fork: fork-source exchange and approved export launch passed");
emitSentinel({ passed: counted.cells(), failed: 0 });
