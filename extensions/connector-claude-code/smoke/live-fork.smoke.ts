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
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES, type LaunchOpts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { claudeConnector } from "../src/extension.js";
import { claudeForkSource, type ClaudeTurnState } from "../src/fork-source.js";
import { retainClaudePickerFork } from "../src/retained-picker-fork.js";
import { captureClaudeSavedSessionFork } from "../src/saved-session-fork.js";
import { claudeLocalStore } from "../src/saved-session-record.js";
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

try {
  writeFileSync(transcript(session), body);
  let states: (ClaudeTurnState | undefined)[] = [];
  let between: (() => void) | undefined;
  const idle = (turns = 3, id = session): ClaudeTurnState => ({ running: false, turns, session: id });
  const reply = claudeForkSource({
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
    return reply({ op: "fork-source", ...frame }, signal);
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
  check("a transcript larger than a fork snapshot is refused", refused(await ask({ directory: cwd }, [idle(3, other), idle(3, other)])));
  writeFileSync(transcript(other), row("user", cwd, other, "open").trimEnd());
  check("a transcript that does not end a line is refused", refused(await ask({ directory: cwd }, [idle(3, other), idle(3, other)])));

  check("the connector offers a live fork on Linux", claudeConnector.supportsSnapshotFork === true);
  const snapshot = Buffer.from(body);
  const base: LaunchOpts = { space: "claudefork", name: "forked", cwd, resume: session, resumeFromHandle: true,
    resumeSource: { cwd, store: "live:rt-1", revision: sha(snapshot), snapshot } };
  const refusal = (opts: LaunchOpts) => { try { captureClaudeSavedSessionFork(opts, env); return ""; } catch (e) { return (e as Error).message; } };
  check("the launch takes the exact live snapshot", captureClaudeSavedSessionFork(base, env) === body);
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
