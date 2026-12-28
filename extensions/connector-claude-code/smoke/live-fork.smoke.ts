/**
 * The two halves of a live Claude Code fork, without Claude:
 *  - the seat's fork-source reply (fork-source.ts) reads its transcript only between two command mod
 *    answers that agree no main turn runs and none started; it answers a revision, and the bytes only
 *    at that revision. It refuses another directory, an unknown key, a malformed or stale revision, no
 *    mod answer, a running or newly started turn, a changed session, a linked, oversized, unterminated
 *    or foreign transcript, and one that changed between its two reads;
 *  - the launch (saved-session-fork.ts) takes a live snapshot only from a live store, and refuses one
 *    whose revision, session or folder does not match.
 *
 * Run: tsx extensions/connector-claude-code/smoke/live-fork.smoke.ts
 */
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
import { mock } from "node:test";
import { CONTROL_PROTOCOL_VERSION, controlCall, LOCAL_FORK_FILE_DIR, LOCAL_FORK_FILE_MAX_BYTES, LOCAL_FORK_ROW_MAX_BYTES, LOCAL_FORK_SNAPSHOT_MAX_BYTES, serverExchange, type LaunchOpts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { listLocalForkSource, readLocalForkSource } from "../../../implementations/manager/src/control-fork-source.js";
import { startClaudeControlServer } from "../src/claude-control-server.js";
import { claudeConnector } from "../src/extension.js";
import { claudeForkSource, type ClaudeTurnState } from "../src/fork-source.js";
import { retainClaudePickerFork } from "../src/retained-picker-fork.js";
import { captureClaudeSavedSessionFork } from "../src/saved-session-fork.js";
import { claudeLocalStore } from "../src/saved-session-record.js";
import type { ClaudeWorkerHandle } from "../src/seat-surface.js";
import { assertForkPackage, hasSessionPackage } from "../src/session-package.js";

if (process.platform !== "linux") skipSuite("Claude Code live forks are offered on Linux only");
const { check, finish } = createSuite();
const dir = realpathSync(mkdtempSync(join(tmpdir(), "claude-live-fork-")));
const cwd = join(dir, "work");
mkdirSync(cwd);
const env = { CLAUDE_CONFIG_DIR: join(dir, "config") };
const session = "0f8fad5b-d9cb-469f-a165-70867728950e";
const other = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const project = join(env.CLAUDE_CONFIG_DIR, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(project, { recursive: true });
const row = (type: string, at: string, id: string, text: string) => `${JSON.stringify({ type, sessionId: id, cwd: at, message: { role: type, content: text } })}\n`;
const body = row("user", cwd, session, "LIVE-CLAUDE-SOURCE") + row("assistant", cwd, session, "done");
const transcript = (id: string) => join(project, `${id}.jsonl`);
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const refused = (reply: Record<string, unknown>) => JSON.stringify(reply) === '{"ok":false}';
const signal = new AbortController().signal;

async function checkQuiescedForkSource() {
  const endpoint = { path: join(dir, "quiesced.sock"), token: "q".repeat(43), version: CONTROL_PROTOCOL_VERSION };
  const runtimeId = "rt-1";
  let probes = 0;
  let reads = 0;
  const fork = claudeForkSource({ directory: cwd, runtimeId: () => runtimeId, state: async () => { reads++; return undefined; }, store: () => undefined });
  const worker = {
    agent: { quiesced: true },
    ...fork,
  };
  const { server } = startClaudeControlServer(endpoint, {
    guards: {} as never,
    getWorker: () => { probes++; return worker as unknown as ClaudeWorkerHandle; },
    onShutdown() {}, onHookSettled() {}, async onUpgradeConnector() { return { ok: false }; },
  });
  try {
    await once(server, "listening");
    const reply = await listLocalForkSource(endpoint, cwd, runtimeId, true);
    check("a quiesced file-capable seat advises retry without an inline probe", "refusal" in reply && /retry/.test(reply.refusal) && probes === 1, { reply, probes });
    const ask = async (fields: Record<string, unknown>) =>
      JSON.parse(await controlCall(endpoint, { op: "fork-source", ...fields }, { timeoutMs: 2000, maxReplyBytes: 2048 })) as Record<string, unknown>;
    for (const [name, fields] of Object.entries({
      "another directory": { directory: dir },
      "no directory": {},
      "a non-string directory": { directory: 123 },
      "an unknown key": { directory: cwd, extra: 1 },
    })) {
      const invalid = await ask({ file: true, ...fields });
      check(`a quiesced file probe with ${name} is refused without retry metadata`, refused(invalid), invalid);
    }
    const inline = await ask({ directory: cwd });
    check("a quiesced seat retains the inline refusal and never reads the transcript", refused(inline) && reads === 0, { inline, reads });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

async function checkManagerForkSource(forkRoot: string) {
  const endpoint = { path: join(dir, "fork-source.sock"), token: "a".repeat(43), version: CONTROL_PROTOCOL_VERSION };
  const runtimeId = "rt-1";
  const bytes = Buffer.from(body);
  const proof = { ok: true, runtimeId, sessionId: session, revision: sha(bytes) };
  const requests: Record<string, unknown>[] = [];
  let respond: (frame: Record<string, unknown>) => Record<string, unknown> = () => ({ ok: false });
  const server = createServer(socket => serverExchange(socket, endpoint, ({ request, seal }) => {
    const frame = JSON.parse(request) as Record<string, unknown>;
    requests.push(frame);
    socket.end(seal(JSON.stringify(respond(frame))).line);
  }));
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(endpoint.path, resolve));
  try {
    const list = () => listLocalForkSource(endpoint, cwd, runtimeId, true);
    respond = frame => frame.file === true ? { ok: false } : { ok: false, runtimeId, tooLarge: 10 * 1024 * 1024 };
    const transient = await list();
    check("a transient file probe advises retry when the inline reply supplies a size",
      "refusal" in transient && /retry/.test(transient.refusal) && !transient.refusal.includes(String(LOCAL_FORK_SNAPSHOT_MAX_BYTES)), transient);

    requests.length = 0;
    respond = frame => frame.file === true ? { ok: false, runtimeId, fileUnavailable: true } : proof;
    const busy = await list();
    check("an explicit file refusal avoids probing inline", "refusal" in busy && /retry/.test(busy.refusal) && requests.length === 1, busy);

    requests.length = 0;
    respond = frame => frame.file === true ? { ok: false } : proof;
    const legacy = await list();
    check("an old seat can still offer its inline proof", !("refusal" in legacy) && legacy.revision === proof.revision && requests.length === 2, legacy);

    const rowTooLarge = LOCAL_FORK_ROW_MAX_BYTES + 1;
    respond = () => ({ ok: false, runtimeId, rowTooLarge });
    const oversized = await list();
    check("oversized records report a lower bound in bytes", "refusal" in oversized && oversized.refusal.includes(`at least ${rowTooLarge} bytes`), oversized);

    requests.length = 0;
    respond = () => proof;
    const noRevision = await readLocalForkSource(endpoint, cwd, runtimeId, undefined, bytes.length);
    const extraRevision = await readLocalForkSource(endpoint, cwd, runtimeId, proof.revision, true);
    check("mismatched file request arguments never reach the socket", noRevision === undefined && extraRevision === undefined && requests.length === 0, requests);

    respond = frame => {
      writeFileSync(join(forkRoot, String(frame.file), "snapshot"), bytes, { flag: "wx", mode: 0o600 });
      return { ...proof, fileBytes: bytes.length };
    };
    const space = mock.method(fs, "statfsSync", () => ({ bavail: BigInt(bytes.length * 2), bsize: 1n }));
    syncBuiltinESMExports();
    try {
      const capture = await readLocalForkSource(endpoint, cwd, runtimeId, proof.revision, bytes.length);
      const file = capture && !("refusal" in capture) ? capture.snapshotFile : undefined;
      try {
        check("a staged copy succeeds with room for two copies but not three", file?.size === bytes.length, capture);
      } finally { file?.close(); }
    } finally { space.mock.restore(); syncBuiltinESMExports(); }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

try {
  writeFileSync(transcript(session), body);
  let states: (ClaudeTurnState | undefined)[] = [];
  let between: (() => void) | undefined;
  const idle = (turns = 3, id = session): ClaudeTurnState => ({ running: false, turns, session: id });
  const { onForkSource } = claudeForkSource({
    directory: cwd, store: () => claudeLocalStore(cwd, env), runtimeId: () => "rt-1",
    // The second answer comes after the first read; a change made then lands between the two reads.
    state: async () => {
      const next = states.shift();
      if (states.length === 0 && between) { const change = between; between = undefined; change(); }
      return next;
    },
  });
  const ask = (frame: Record<string, unknown>, answers: (ClaudeTurnState | undefined)[], change?: () => void) => {
    states = answers;
    between = change;
    return onForkSource({ op: "fork-source", ...frame }, signal);
  };

  check("another directory is refused", refused(await ask({ directory: dir }, [idle(), idle()])));
  check("an unknown key is refused", refused(await ask({ directory: cwd, path: transcript(session) }, [idle(), idle()])));
  check("a malformed revision is refused", refused(await ask({ directory: cwd, revision: "abc" }, [idle(), idle()])));
  const proof = await ask({ directory: cwd }, [idle(), idle()]);
  check("an idle seat answers the revision of its own transcript and no bytes",
    proof.ok === true && proof.revision === sha(body) && proof.sessionId === session && proof.runtimeId === "rt-1" && proof.snapshot === undefined, proof);
  const captured = await ask({ directory: cwd, revision: proof.revision }, [idle(), idle()]);
  check("the capture answers the exact bytes at that revision", Buffer.from(String(captured.snapshot), "base64").toString("utf8") === body);
  check("no command mod answer is refused", refused(await ask({ directory: cwd }, [undefined, idle()])));
  check("a running main turn is refused", refused(await ask({ directory: cwd }, [{ ...idle(), running: true }, idle()])));
  const busyFile = await ask({ directory: cwd, file: true }, [{ ...idle(), running: true }]);
  check("a busy seat reports its file probe as unavailable", busyFile.ok === false && busyFile.runtimeId === "rt-1" && busyFile.fileUnavailable === true, busyFile);
  check("a turn running at the second answer is refused", refused(await ask({ directory: cwd }, [idle(), { ...idle(), running: true }])));
  check("a turn that started and ended between the answers is refused", refused(await ask({ directory: cwd }, [idle(3), idle(4)])));
  check("a session that changed between the answers is refused", refused(await ask({ directory: cwd }, [idle(), idle(3, other)])));
  check("a transcript written between the two reads is refused",
    refused(await ask({ directory: cwd }, [idle(), idle()], () => appendFileSync(transcript(session), row("user", cwd, session, "late")))));
  writeFileSync(transcript(session), body);
  check("a revision the transcript no longer has is refused", refused(await ask({ directory: cwd, revision: sha("old") }, [idle(), idle()])));
  symlinkSync(transcript(session), transcript(other));
  check("a linked transcript is refused", refused(await ask({ directory: cwd }, [idle(3, other), idle(3, other)])));
  rmSync(transcript(other));
  writeFileSync(transcript(other), row("user", dir, other, "elsewhere"));
  check("a transcript recorded in another folder is refused", refused(await ask({ directory: cwd }, [idle(3, other), idle(3, other)])));
  writeFileSync(transcript(other), row("user", cwd, other, "x".repeat(LOCAL_FORK_SNAPSHOT_MAX_BYTES)));
  const oversized = await ask({ directory: cwd }, [idle(3, other), idle(3, other)]);
  check("a transcript larger than the legacy inline snapshot is refused with its size", oversized.ok === false &&
    oversized.tooLarge === Buffer.byteLength(row("user", cwd, other, "x".repeat(LOCAL_FORK_SNAPSHOT_MAX_BYTES))) && oversized.snapshot === undefined);
  writeFileSync(transcript(other), row("user", cwd, other, "open").trimEnd());
  check("a transcript that does not end a line is refused", refused(await ask({ directory: cwd }, [idle(3, other), idle(3, other)])));

  const forkRoot = join(realpathSync(userInfo().homedir), LOCAL_FORK_FILE_DIR);
  mkdirSync(forkRoot, { recursive: true, mode: 0o700 });
  await checkQuiescedForkSource();
  await checkManagerForkSource(forkRoot);
  const token = `fork-${createHash("sha256").update(dir).digest("hex").slice(0, 32)}`;
  const staged = join(forkRoot, token);
  mkdirSync(staged, { mode: 0o700 });
  try {
    const file = join(staged, "snapshot");
    check("a cancelled export leaves no partial or published snapshot", refused(await ask({ directory: cwd, revision: sha(body), file: token }, [idle(), idle(4)])) && readdirSync(staged).length === 0);
    check("a wrong revision leaves the staging folder empty", refused(await ask({ directory: cwd, revision: sha("old"), file: token }, [idle(), idle()])) && readdirSync(staged).length === 0);
    check("relative traversal into an existing private directory is refused",
      refused(await ask({ directory: cwd, revision: sha(body), file: relative(forkRoot, dir) }, [idle(), idle(), idle()])) &&
      !existsSync(join(dir, "snapshot")));
    const stagedReply = await ask({ directory: cwd, revision: sha(body), file: token }, [idle(), idle(), idle()]);
    check("the file arm publishes exact private bytes and returns only proof and size", stagedReply.ok === true && stagedReply.snapshot === undefined &&
      stagedReply.fileBytes === Buffer.byteLength(body) && readFileSync(file, "utf8") === body && (statSync(file).mode & 0o777) === 0o600 &&
      (statSync(staged).mode & 0o777) === 0o700 && readFileSync(transcript(session), "utf8") === body);
    truncateSync(transcript(other), LOCAL_FORK_FILE_MAX_BYTES + 1);
    const capped = await ask({ directory: cwd, file: true }, [idle(3, other), idle(3, other)]);
    check("the file arm refuses an over-limit transcript and reports its size", capped.ok === false && capped.tooLarge === LOCAL_FORK_FILE_MAX_BYTES + 1);
    const wide = row("user", cwd, other, "中".repeat(25_000_000));
    writeFileSync(transcript(other), wide);
    const multibyte = await ask({ directory: cwd, file: true }, [idle(3, other), idle(3, other), idle(3, other)]);
    check("multibyte record is refused before a handle can be issued", multibyte.ok === false &&
      typeof multibyte.rowTooLarge === "number" && multibyte.rowTooLarge > LOCAL_FORK_ROW_MAX_BYTES &&
      multibyte.rowTooLarge <= Buffer.byteLength(wide) - 1, multibyte);
  } finally { rmSync(staged, { recursive: true, force: true }); }

  const getuid = process.getuid!;
  const actualUid = getuid();
  // A non-root smoke cannot chown the fixture; make the real descriptor's owner differ from the seat UID.
  process.getuid = () => actualUid + 1;
  try {
    check("an inline transcript owned by a different account is refused", refused(await ask({ directory: cwd }, [idle(), idle()])));
  } finally { process.getuid = getuid; }

  check("the connector offers a live fork on Linux", claudeConnector.supportsSnapshotFork === true);
  const snapshot = Buffer.from(body);
  const base: LaunchOpts = { space: "claudefork", name: "forked", cwd, resume: session, resumeFromHandle: true,
    resumeSource: { cwd, store: "live:rt-1", revision: sha(snapshot), snapshot } };
  const refusal = (opts: LaunchOpts) => { try { captureClaudeSavedSessionFork(opts); return ""; } catch (e) { return (e as Error).message; } };
  check("the launch takes the exact live snapshot", captureClaudeSavedSessionFork(base) === body);
  const missingCwd = join(cwd, "does-not-exist");
  check("a missing launch directory refuses without local path diagnostics", refusal({ ...base, cwd: missingCwd,
    resumeSource: { ...base.resumeSource!, cwd: missingCwd } }) === "The approved live Claude session does not match this launch; open the source session again.");
  check("a snapshot from a store that is not live is refused", /no approved local source/.test(
    refusal({ ...base, resumeSource: { ...base.resumeSource!, store: "a".repeat(64) } })));
  check("a snapshot whose bytes do not have the approved revision is refused", /does not match this launch/.test(
    refusal({ ...base, resumeSource: { ...base.resumeSource!, revision: sha("other") } })));
  check("a snapshot of another session is refused", /does not match this launch/.test(refusal({ ...base, resume: other })));
  const foreign = Buffer.from(row("user", dir, session, "elsewhere"));
  check("a snapshot recorded in another folder is refused", /does not match this launch/.test(
    refusal({ ...base, resumeSource: { cwd, store: "live:rt-1", revision: sha(foreign), snapshot: foreign } })));

  // The reader as npm leaves it where it can't get the package that the reader loads. It writes down that it was started.
  const alone = join(dir, "alone"), reader = join(alone, "dist", "reader.mjs"), started = join(alone, "started");
  mkdirSync(join(alone, "dist"), { recursive: true });
  writeFileSync(reader, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(started)}, ""); await import("claude-agent-sdk-files");\n`);
  const fork = () => { try { assertForkPackage(reader); retainClaudePickerFork({ ...base, lifecycleUid: "a".repeat(26) }, env, reader, body); return ""; } catch (e) { return (e as Error).message; } };
  const missing = fork();
  check("a fork without the package that reads Claude's sessions names it and the repair, and starts nothing",
    /package that Cotal could not get from the npm registry.*`cotal ext seed --repair`/.test(missing) && !existsSync(started), missing);
  const put = (folder: string) => {
    mkdirSync(join(folder, "node_modules", "claude-agent-sdk-files"), { recursive: true });
    writeFileSync(join(folder, "node_modules", "claude-agent-sdk-files", "package.json"), JSON.stringify({ name: "claude-agent-sdk-files", version: "0.0.1", exports: "./index.mjs" }));
  };
  put(dir);
  const outside = fork();
  check("a copy in a folder above the connector doesn't count, and the reader isn't started for it", outside === missing && !existsSync(started), outside);
  put(alone);
  const broken = fork();
  check("with the package in place the reader is started", existsSync(started) && /could not retain/.test(broken), broken);
  // Where the connector lies below the folder `installed`, and whether a copy in the `node_modules` there is the one that npm put there for it.
  for (const [name, place, counts] of [
    ["where npm puts it", ["node_modules", "@cotal-ai", "connector-claude-code"], true],
    ["there under another name", ["node_modules", "@cotal-ai", "connector"], false],
    ["there without its scope", ["node_modules", "connector-claude-code"], false],
    ["in a folder that npm didn't fill", ["@cotal-ai", "connector-claude-code"], false],
  ] as const) {
    const installed = join(dir, "installed"), beside = join(installed, ...place, "dist", "reader.mjs");
    mkdirSync(dirname(beside), { recursive: true });
    writeFileSync(beside, "");
    const without = hasSessionPackage(beside);
    put(installed);
    const withCopy = hasSessionPackage(beside), own = join(dirname(dirname(beside)), "node_modules", "claude-agent-sdk-files");
    mkdirSync(own, { recursive: true });
    const torn = hasSessionPackage(beside);
    rmSync(own, { recursive: true });
    writeFileSync(own, "");
    const file = hasSessionPackage(beside);
    check(`a copy beside the connector ${counts ? "counts" : "doesn't count"}: the connector lies ${name}`, !without && withCopy === counts && !torn && file === counts, { without, withCopy, torn, file });
    rmSync(installed, { recursive: true });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
finish();
