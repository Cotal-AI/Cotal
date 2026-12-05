/**
 * The two halves of a live Claude Code fork, without Claude:
 *  - the seat's fork-source reply (fork-source.ts) reads its transcript only between two command mod
 *    answers that agree no main turn runs and none started; it answers a revision, and the bytes only
 *    at that revision. It refuses another directory, an unknown key, a malformed or stale revision, no
 *    mod answer, a running or newly started turn, a changed session, a linked, oversized, unterminated
 *    or foreign transcript, and one that changed between its two reads;
 *  - the launch (saved-session-fork.ts) takes a live snapshot only from a live store, and refuses one
 *    whose revision, session or folder does not match;
 *  - the project store check accepts a store only its user can write, or one writable by that user's
 *    private group read from local account files, and refuses every other group or others-writable store.
 *
 * Run: tsx extensions/connector-claude-code/smoke/live-fork.smoke.ts
 */
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES, type LaunchOpts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { claudeConnector } from "../src/extension.js";
import { claudeForkSource, type ClaudeTurnState } from "../src/fork-source.js";
import { captureClaudeSavedSessionFork } from "../src/saved-session-fork.js";
import { claudeLocalStore, ownsClaudeProject } from "../src/saved-session-record.js";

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

  const uid = process.getuid!(), gid = process.getgid!();
  const store = join(dir, "store");
  mkdirSync(store);
  const accounts = (passwd: string, group: string, nsswitch = "passwd: files systemd\ngroup: files systemd\n") => {
    const at = mkdtempSync(join(dir, "accounts-"));
    const files = { passwd: join(at, "passwd"), group: join(at, "group"), nsswitch: join(at, "nsswitch.conf") };
    writeFileSync(files.passwd, passwd); writeFileSync(files.group, group); writeFileSync(files.nsswitch, nsswitch);
    return files;
  };
  const me = `seat:x:${uid}:${gid}::/home/seat:/bin/sh\n`;
  const own = `seat:x:${gid}:\n`;
  const owns = (mode: number, files: ReturnType<typeof accounts>) => {
    chmodSync(store, mode);
    return ownsClaudeProject(statSync(store, { bigint: true }), files);
  };
  check("a project store only its user can write is accepted", owns(0o755, accounts("", "")));
  check("a group-writable store in the user's private group is accepted", owns(0o775, accounts(me, own)));
  check("a group-writable store whose group lists a member is refused", !owns(0o775, accounts(me, `seat:x:${gid}:other\n`)));
  check("a group-writable store whose group is another account's primary group is refused",
    !owns(0o775, accounts(`${me}other:x:${uid + 1}:${gid}::/home/other:/bin/sh\n`, own)));
  check("a group-writable store whose group is not listed is refused", !owns(0o775, accounts(me, "")));
  check("a group-writable store is refused when accounts also come from a network source",
    !owns(0o775, accounts(me, own, "passwd: files ldap\ngroup: files\n")));
  check("a group-writable store is refused when the account files carry a compat entry",
    !owns(0o775, accounts(me, `${own}+:::\n`)));
  check("a store others can write is refused even in the user's private group", !owns(0o777, accounts(me, own)));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
finish();
