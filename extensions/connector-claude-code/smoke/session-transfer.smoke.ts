/**
 * A saved Claude session that moves to another computer: the copy out of the source, the check of a received
 * file, and the fork that names the target's folder. Starts no Claude and needs no broker.
 *
 * Run: pnpm smoke:claude-session-transfer
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaunchOpts } from "@cotal-ai/core";
import { retainClaudeLocalForkInChild } from "../src/retained-picker-fork.js";
import { claudeLocalStore, claudeRecordRevision } from "../src/saved-session-record.js";
import { copyClaudeSavedTranscript } from "../src/saved-transcript-copy.js";
import { exportClaudeSession, readReceivedClaudeSession } from "../src/session-transfer.js";

let passed = 0;
const cell = async (name: string, run: () => Promise<void> | void): Promise<void> => { await run(); passed++; console.log(`  ✓ ${name}`); };
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-session-transfer-")));
const there = join(root, "there"), here = join(root, "here"), home = join(root, "home");
for (const dir of [there, here, home, join(home, ".claude")]) mkdirSync(dir, { mode: 0o700 });
const env = { HOME: home, PATH: process.env.PATH };
const store = claudeLocalStore(there, env)!;
mkdirSync(store.project, { recursive: true, mode: 0o700 });
const listed = claudeLocalStore(there, env)!;

const message = (id: string, cwd: string, text: string, extra: object = {}) =>
  JSON.stringify({ type: "user", uuid: randomUUID(), sessionId: id, cwd, message: { role: "user", content: text }, ...extra });
const write = (id: string, lines: string[]) => writeFileSync(join(listed.project, `${id}.jsonl`), lines.map((l) => `${l}\n`).join(""), { mode: 0o600 });
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
let files = 0;
const out = () => { const path = join(root, `out-${files++}`); return { path, fd: openSync(path, "wx+", 0o600) }; };
const send = async (id: string, revision?: string, signal?: AbortSignal) => {
  const to = out();
  try {
    const file = await exportClaudeSession({ cwd: there, id, store: listed.identity, revision: revision ?? (await claudeRecordRevision(listed, there, id))!, fd: to.fd, signal }, env);
    return { ...file, path: to.path };
  } finally { closeSync(to.fd); }
};
const read = async (path: string) => {
  const fd = openSync(path, "r");
  try { return await readReceivedClaudeSession({ fd, size: statSync(path).size }); } finally { closeSync(fd); }
};
const received = (lines: string[]) => { const { path, fd } = out(); closeSync(fd); writeFileSync(path, lines.map((l) => `${l}\n`).join("")); return path; };

try {
  const id = randomUUID();
  const lines = [
    JSON.stringify({ type: "summary", summary: "made-up", leafUuid: randomUUID() }),
    JSON.stringify({ type: "permission-mode", permissionMode: "bypassPermissions", sessionId: id }),
    message(id, there, `a message that says "cwd":"${there}" and ${there}`),
    JSON.stringify({ type: "system", subtype: "note", cwd: join(there, "deeper"), sessionId: id, content: "made-up" }),
    message(id, there, "ünïcödé  and a last line", { permissionMode: "bypassPermissions" }),
  ];
  write(id, lines);
  const before = readFileSync(join(listed.project, `${id}.jsonl`));

  await cell("the source's file is the session byte for byte, and the session is unchanged", async () => {
    const file = await send(id);
    const bytes = readFileSync(file.path);
    assert.equal(file.size, before.byteLength);
    assert.equal(file.sha256, sha(before));
    assert.ok(bytes.equals(before) && readFileSync(join(listed.project, `${id}.jsonl`)).equals(before));
  });

  await cell("a session that changed since the listing, or is of another store, is not copied", async () => {
    const other = randomUUID();
    write(other, [message(other, there, "one")]);
    const revision = (await claudeRecordRevision(listed, there, other))!;
    appendFileSync(join(listed.project, `${other}.jsonl`), `${message(other, there, "two")}\n`);
    await assert.rejects(send(other, revision), /revision changed/);
    const to = out();
    await assert.rejects(exportClaudeSession({ cwd: there, id, store: "another", revision, fd: to.fd }, env), /store changed/);
    closeSync(to.fd);
  });

  await cell("a session with a message of another session or folder is refused, not shortened", async () => {
    const mixed = randomUUID();
    write(mixed, [message(mixed, there, "one"), message(randomUUID(), there, "two")]);
    await assert.rejects(claudeRecordRevision(listed, there, mixed).then((r) => send(mixed, r ?? "none")), /another session or directory|revision changed/);
    await assert.rejects(read(received([message(id, there, "one"), message(id, here, "two")])), /one Claude session in one directory/);
    await assert.rejects(read(received([message(id, there, "one"), message(randomUUID(), there, "two")])), /one Claude session in one directory/);
  });

  await cell("a received file that is not a whole Claude session is refused", async () => {
    await assert.rejects(read(received([JSON.stringify({ type: "summary", summary: "made-up" })])), /no Claude message/);
    await assert.rejects(read(received(["not json"])));
    const cut = received(lines);
    writeFileSync(cut, readFileSync(cut).subarray(0, -40));
    await assert.rejects(read(cut), /incomplete last line/);
  });

  await cell("the fork names the target's folder and its own session, and keeps every other byte", async () => {
    const file = await send(id);
    const origin = await read(file.path);
    assert.deepEqual(origin, { sessionId: id, revision: sha(before), recordedCwd: there });
    const to = out(), fd = openSync(file.path, "r"), fork = randomUUID();
    try { copyClaudeSavedTranscript(fd, BigInt(file.size), to.fd, here, id, fork, origin.revision, undefined, there); } finally { closeSync(fd); closeSync(to.fd); }
    const rows = readFileSync(to.path, "utf8").trimEnd().split("\n");
    assert.equal(rows.length, lines.length);
    rows.forEach((row, i) => {
      const was = JSON.parse(lines[i]!), is = JSON.parse(row);
      assert.deepEqual(is, { ...was, ...(was.sessionId && { sessionId: fork }), ...(was.cwd && { cwd: here }) });
    });
    assert.equal(rows[0], lines[0]);
  });

  await cell("a Manager's launch makes the same fork in a child process, and one that fails leaves no file", async () => {
    const file = await send(id), origin = await read(file.path), fd = openSync(file.path, "r");
    const opts = { cwd: here, resume: id, resumeFromHandle: true, name: "mover", lifecycleUid: "l".repeat(26) } as unknown as LaunchOpts;
    const approved = { fd, size: file.size, revision: origin.revision, recordedCwd: there };
    mkdirSync(claudeLocalStore(here, env)!.project, { recursive: true, mode: 0o700 });
    const kept = () => readdirSync(claudeLocalStore(here, env)!.project);
    try {
      for (const wrong of [{ revision: "0".repeat(64) }, { recordedCwd: home }])
        await assert.rejects(retainClaudeLocalForkInChild(opts, env, { ...approved, ...wrong }), /move the session again/);
      assert.deepEqual(kept(), []);
      const fork = await retainClaudeLocalForkInChild(opts, env, approved);
      const rows = readFileSync(fork.path, "utf8").trimEnd().split("\n").map((row) => JSON.parse(row));
      assert.equal(rows.length, lines.length);
      assert.ok(rows.every((row, i) => { const was = JSON.parse(lines[i]!); return (row.cwd === undefined || row.cwd === here) && (row.sessionId === undefined || (row.sessionId !== id && fork.path.includes(row.sessionId))) && JSON.stringify(Object.keys(row)) === JSON.stringify(Object.keys(was)); }));
    } finally { closeSync(fd); }
  });

  await cell("a fork refuses a file whose messages name another folder than the one it was given", async () => {
    const path = received(lines), fd = openSync(path, "r"), to = out();
    try { assert.throws(() => copyClaudeSavedTranscript(fd, BigInt(statSync(path).size), to.fd, here, id, randomUUID(), undefined, undefined, home), /another session or directory/); }
    finally { closeSync(fd); closeSync(to.fd); }
  });

  await cell("a fork on the same computer still refuses a message of another folder", async () => {
    const path = received(lines), fd = openSync(path, "r"), to = out();
    try { assert.throws(() => copyClaudeSavedTranscript(fd, BigInt(statSync(path).size), to.fd, here, id, randomUUID()), /another session or directory/); }
    finally { closeSync(fd); closeSync(to.fd); }
  });

  await cell("a copy that is stopped rejects, and other work runs while a large session is read", async () => {
    const large = randomUUID(), text = "x".repeat(64 * 1024);
    write(large, [message(large, there, "the first message"), ...Array.from({ length: 640 }, (_, i) => message(large, there, `${i}${text}`))]);
    const stop = new AbortController();
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 5);
    try {
      const file = await send(large);
      assert.ok(file.size > 40 * 1024 * 1024 && turns > 0, `${turns} other turns while ${file.size} bytes were copied`);
      stop.abort(new Error("stopped by the test"));
      await assert.rejects(send(large, undefined, stop.signal), /stopped by the test/);
    } finally { clearInterval(timer); }
  });

  console.log(`CLAUDE SESSION TRANSFER SMOKE OK ✅  (${passed} passed, 0 failed)`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
