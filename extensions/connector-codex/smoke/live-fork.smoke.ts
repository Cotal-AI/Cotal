/**
 * A live Codex seat's conversation forked into a new seat, with the installed `codex` pointed at a
 * local mock Responses endpoint: no login, and the cells check what reached the model.
 *
 * Covered: the seat's fork-source handler answers a revision without bytes, then the exact bytes
 * for that revision, and `{ ok: false }` for another directory, an extra field, a busy or unconfirmed
 * seat, no thread yet, and a stale revision. The connector offers live forks, and its launch accepts
 * only a Manager-approved snapshot that matches its directory, revision and source thread; a raw
 * resume id keeps its old refusal. The host consumes its one-shot artifact once and refuses one with the wrong mode or
 * revision. The fork lands in a fresh home under a new id, and its next turn reaches the model with
 * the source's whole history; the source rollout is unchanged. A home that already holds the thread
 * is refused and keeps nothing new, and so is one whose sessions folder is a link. After the source
 * takes another turn, its old revision no longer captures. A fork of that fork carries both
 * rollouts and keeps all three turns. The source conversation is also listed as a saved session of
 * its home, and a fork from that listed row keeps its history.
 *
 * Run: COTAL_CODEX_FORK_BIN=/abs/path/to/codex tsx extensions/connector-codex/smoke/live-fork.smoke.ts
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { LaunchOpts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { findRollout } from "../src/agui-rollout.js";
import { approvedCodexForkLaunch, forkApprovedCodexBundle, takeApprovedCodexFork } from "../src/approved-fork.js";
import { CODEX_FORK_FILE_ENV, FORK_FILE_NAME, CODEX_FORK_REVISION_ENV, parseForkBundle, readForkBundle } from "../src/fork-bundle.js";
import { codexForkSource } from "../src/fork-source.js";
import { captureCodexSavedSession, listCodexSavedSessions } from "../src/saved-sessions.js";
import { codexConnector } from "../src/extension.js";

const bin = process.env.COTAL_CODEX_FORK_BIN;
if (process.platform !== "linux") skipSuite("Codex live forks are offered on Linux only");
if (!bin) skipSuite("set COTAL_CODEX_FORK_BIN to an installed codex executable");
const { check, finish } = createSuite();
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

// Every request carries the thread's whole history; ECHO:<token> answers with the token.
const requests: string[] = [];
const mock = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (!req.url?.endsWith("/responses")) return void res.writeHead(404).end();
    requests.push(raw);
    const input = (JSON.parse(raw) as { input?: { role?: string; content?: { text?: string }[] }[] }).input ?? [];
    const last = input.filter((i) => i.role === "user").at(-1)?.content?.map((c) => c.text ?? "").join("") ?? "";
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("response.created", { response: { id: "resp" } });
    ev("response.output_item.done", { item: { type: "message", role: "assistant", id: `msg_${requests.length}`, content: [{ type: "output_text", text: /ECHO:(\S+)/.exec(last)?.[1] ?? "OK" }] } });
    ev("response.completed", { response: { id: "resp", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
    res.end();
  });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const port = (mock.address() as { port: number }).port;

const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-live-fork-")));
const cwd = join(root, "workspace"), home = join(root, "home");
const homes = { a: join(root, "a"), b: join(root, "b"), c: join(root, "c"), d: join(root, "d") };
for (const d of [cwd, home, ...Object.values(homes)]) mkdirSync(d, { mode: 0o700 });
const config = `model_provider="mock"\nmodel="mock"\n[model_providers.mock]\nname="mock"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nenv_key="MOCK_KEY"\nsupports_websockets=false\n[analytics]\nenabled=false\n`;
for (const h of Object.values(homes)) writeFileSync(join(h, "config.toml"), config);
const baseEnv = { HOME: home, PATH: process.env.PATH ?? "", TMPDIR: root, MOCK_KEY: "mock", NO_PROXY: "127.0.0.1,localhost" };
// forkApprovedCodexBundle hands the seat's own process env to its one-shot app-server.
Object.assign(process.env, { MOCK_KEY: "mock", HOME: home });

/** A stdio app-server client that also waits for a turn to complete. */
async function open(codexHome: string) {
  const child = spawn(bin!, ["app-server"], { cwd, env: { ...baseEnv, CODEX_HOME: codexHome }, stdio: ["pipe", "pipe", "ignore"], detached: true });
  const pending = new Map<number, (m: { result?: any; error?: any }) => void>();
  const done = new Map<string, string>();
  createInterface({ input: child.stdout! }).on("line", (line) => {
    const m = JSON.parse(line) as { id?: number; method?: string; params?: { turn?: { id?: string; status?: string } }; result?: unknown; error?: unknown };
    if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); }
    else if (m.method === "turn/completed" && m.params?.turn?.id) done.set(m.params.turn.id, m.params.turn.status ?? "");
  });
  let next = 0;
  const call = (method: string, params: unknown) => new Promise<{ result?: any; error?: any }>((resolve) => {
    const id = ++next;
    pending.set(id, resolve);
    child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  await call("initialize", { clientInfo: { name: "cotal-smoke", version: "1" } });
  child.stdin!.write('{"method":"initialized"}\n');
  return {
    call,
    async turn(threadId: string, text: string): Promise<string> {
      const r = await call("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] });
      const id = r.result?.turn?.id as string | undefined;
      for (let i = 0; id && i < 600 && !done.has(id); i++) await new Promise((t) => setTimeout(t, 50));
      return id ? done.get(id) ?? "timeout" : `refused ${JSON.stringify(r.error)}`;
    },
    async close() {
      const closed = once(child, "close");
      child.stdin!.end();
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
      await closed;
    },
  };
}

/** Every file under a home's sessions tree, with its size. */
function sessionFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p); else out.push(`${p}:${statSync(p).size}`);
    }
  };
  if (existsSync(join(dir, "sessions"))) walk(join(dir, "sessions"));
  return out.sort();
}

try {
  // The source seat's conversation: two real turns in home A.
  const a = await open(homes.a);
  const source = (await a.call("thread/start", { cwd, sandbox: "read-only", approvalPolicy: "never" })).result.thread.id as string;
  check("the source seat completed two turns", await a.turn(source, "ECHO:alpha-123") === "completed" && await a.turn(source, "ECHO:beta-456") === "completed");
  const sourceFile = findRollout(homes.a, source)!;
  const sourceSha = sha(readFileSync(sourceFile));

  let busy = false, idle = true, session: string | undefined = source;
  const handler = codexForkSource({ codexHome: homes.a, directory: cwd, session: () => session, busy: () => busy, confirmIdle: async (id) => idle && id === source, runtimeId: () => "rt-source" });
  const signal = new AbortController().signal;
  const read = (extra: Record<string, unknown> = {}) => handler({ op: "fork-source", directory: cwd, ...extra }, signal);
  const proof = await read();
  check("a listing read answers the revision with no bytes", proof.ok === true && /^[a-f0-9]{64}$/.test(String(proof.revision)) && proof.sessionId === source &&
    proof.runtimeId === "rt-source" && proof.snapshot === undefined, proof);
  const captured = await read({ revision: proof.revision });
  const snapshot = Buffer.from(String(captured.snapshot ?? ""), "base64");
  check("a capture answers the exact bytes for that revision", captured.ok === true && snapshot.length > 0 && sha(snapshot) === proof.revision);
  const refusals = [
    await read({ directory: root }), await read({ extra: 1 }), await read({ revision: "0".repeat(64) }),
    await (async () => { busy = true; try { return await read(); } finally { busy = false; } })(),
    await (async () => { idle = false; try { return await read(); } finally { idle = true; } })(),
    await (async () => { session = undefined; try { return await read(); } finally { session = source; } })(),
  ];
  check("another directory, an extra field, a stale revision, a busy, unconfirmed or unready seat are refused",
    refusals.every((r) => JSON.stringify(r) === '{"ok":false}'), refusals);

  // Launch staging: only an approved snapshot for this directory and source thread.
  const launch = (o: Partial<LaunchOpts>): LaunchOpts => ({
    space: "s", name: "forked", cwd, workspaceRoot: root, lifecycleUid: "lc1", resume: source, resumeFromHandle: true,
    resumeSource: { cwd, store: "live:rt-source", revision: String(proof.revision), snapshot }, ...o,
  } as LaunchOpts);
  const staged = approvedCodexForkLaunch(launch({}));
  check("an approved snapshot stages its exact bytes", staged?.revision === proof.revision && sha(staged?.text ?? "") === proof.revision);
  let accepted = "accepted";
  try { codexConnector.buildLaunch({ ...launch({}), validateOnly: true }); } catch (e) { accepted = (e as Error).message; }
  check("the connector offers live forks and its launch takes an approved one", codexConnector.supportsSnapshotFork === true && accepted === "accepted", accepted);
  const tampered = Buffer.from(snapshot);
  tampered[tampered.length - 2] ^= 1;
  const refusedLaunches = [
    launch({ resumeSource: { cwd, store: "x", revision: String(proof.revision), snapshot: tampered } }),
    launch({ cwd: root, resumeSource: { cwd: root, store: "x", revision: String(proof.revision), snapshot } }),
    launch({ resume: "01a24206-0000-7000-8000-000000000000" }),
    launch({ continueSession: source }),
    launch({ resumeSource: { cwd, store: "x", revision: String(proof.revision) } }),
  ].map((o) => { try { approvedCodexForkLaunch(o); return "accepted"; } catch (e) { return (e as Error).message; } });
  check("a tampered, misplaced, mismatched, continued or closed-store fork is refused",
    refusedLaunches.every((m) => m === "codex connector: approved fork source does not match this launch"), refusedLaunches);
  let raw = "accepted";
  try { codexConnector.buildLaunch({ space: "s", name: "raw", cwd, resume: source, validateOnly: true } as LaunchOpts); } catch (e) { raw = (e as Error).message; }
  check("a raw resume id keeps its refusal", raw.includes("requires forking, which is not supported"), raw);

  // The same conversation as a saved session of home A: listed, approved, forked into home D.
  process.env.CODEX_HOME = homes.a;
  const savedList = await listCodexSavedSessions({ cwd });
  delete process.env.CODEX_HOME;
  const savedRow = savedList.supported ? savedList.sessions.find((r) => r.id === source) : undefined;
  check("the conversation is listed as a saved session at its snapshot's digest", savedRow?.revision === sha(readForkBundle(homes.a, source, cwd)), savedList);
  process.env.CODEX_HOME = homes.a;
  let savedStaged: ReturnType<typeof approvedCodexForkLaunch>;
  try {
    const savedStore = savedList.supported ? savedList.store : "", savedRevision = savedRow?.revision ?? "";
    const savedBytes = await captureCodexSavedSession({ cwd, id: source, store: savedStore, revision: savedRevision });
    savedStaged = approvedCodexForkLaunch(launch({ resumeSource: { cwd, store: savedStore, revision: savedRevision, snapshot: savedBytes } }));
  } finally { delete process.env.CODEX_HOME; }
  const savedFork = await forkApprovedCodexBundle({ codexHome: homes.d, bundle: parseForkBundle(Buffer.from(savedStaged!.text), savedStaged!.revision, cwd), bin: bin!, cwd, configOverrides: [] });
  const d = await open(homes.d);
  const seenSaved = requests.length;
  await d.call("thread/resume", { threadId: savedFork, cwd, excludeTurns: true });
  check("a fork of the saved session completes a turn with its whole history",
    await d.turn(savedFork, "ECHO:zeta-678") === "completed" && ["alpha-123", "beta-456", "zeta-678"].every((t) => requests.slice(seenSaved).join("\n").includes(t)));
  await d.close();

  // The host's one-shot artifact.
  const stage = (mode: number, revision = String(proof.revision)) => {
    const file = join(mkdtempSync(join(root, "artifact-")), FORK_FILE_NAME);
    writeFileSync(file, staged!.text, { mode });
    Object.assign(process.env, { [CODEX_FORK_FILE_ENV]: file, [CODEX_FORK_REVISION_ENV]: revision });
    return file;
  };
  const here = process.cwd();
  process.chdir(cwd);
  let taken: ReturnType<typeof takeApprovedCodexFork>;
  let badMode = "accepted", badRevision = "accepted";
  try {
    const file = stage(0o600);
    taken = takeApprovedCodexFork();
    check("the host consumes its artifact once", taken?.sourceId === source && !existsSync(file) && process.env[CODEX_FORK_FILE_ENV] === undefined && takeApprovedCodexFork() === undefined);
    stage(0o644);
    try { takeApprovedCodexFork(); } catch (e) { badMode = (e as Error).message; }
    stage(0o600, "f".repeat(64));
    try { takeApprovedCodexFork(); } catch (e) { badRevision = (e as Error).message; }
  } finally { process.chdir(here); }
  check("an artifact with the wrong mode or revision is refused", badMode.includes("does not match") && badRevision.includes("does not match"), [badMode, badRevision]);

  // The destination: fork in a fresh home, then a turn that must see the source's history.
  const forkId = await forkApprovedCodexBundle({ codexHome: homes.b, bundle: taken!, bin: bin!, cwd, configOverrides: [] });
  check("the fork has a new id in the new home", forkId !== source && findRollout(homes.b, forkId)?.startsWith(join(homes.b, "sessions")) === true);
  const b = await open(homes.b);
  const seen = requests.length;
  const resumed = await b.call("thread/resume", { threadId: forkId, cwd, excludeTurns: true });
  check("the fork's next turn completes", !resumed.error && await b.turn(forkId, "ECHO:gamma-789") === "completed", resumed.error);
  const sent = requests.slice(seen).join("\n");
  check("the model receives the source's whole history", ["alpha-123", "beta-456", "gamma-789"].every((t) => sent.includes(t)));
  await b.close();
  check("the source rollout is unchanged", sha(readFileSync(sourceFile)) === sourceSha);

  const before = JSON.stringify(sessionFiles(homes.b));
  let again = "accepted";
  try { await forkApprovedCodexBundle({ codexHome: homes.b, bundle: taken!, bin: bin!, cwd, configOverrides: [] }); } catch (e) { again = (e as Error).message; }
  check("a home that already holds the thread is refused and keeps nothing new", again.includes("could not be forked") && JSON.stringify(sessionFiles(homes.b)) === before, again);

  const linked = join(root, "linked"), outside = join(root, "outside");
  mkdirSync(linked, { mode: 0o700 });
  mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, join(linked, "sessions"));
  let viaLink = "accepted";
  try { await forkApprovedCodexBundle({ codexHome: linked, bundle: taken!, bin: bin!, cwd, configOverrides: [] }); } catch (e) { viaLink = (e as Error).message; }
  check("a home whose sessions folder is a link is refused and nothing lands outside it", viaLink.includes("could not be forked") && readdirSync(outside).length === 0, viaLink);

  // After the source changes, its old revision no longer captures.
  check("the source's next turn completes", await a.turn(source, "ECHO:delta-012") === "completed");
  check("a revision from before the change is refused", JSON.stringify(await read({ revision: proof.revision })) === '{"ok":false}');
  await a.close();

  // A fork of the fork carries both rollouts.
  const chainBytes = readForkBundle(homes.b, forkId, cwd);
  const chain = parseForkBundle(chainBytes, sha(chainBytes), cwd);
  check("a fork's snapshot carries its ancestor", chain.sourceId === forkId && chain.files.length === 2);
  const grandchild = await forkApprovedCodexBundle({ codexHome: homes.c, bundle: chain, bin: bin!, cwd, configOverrides: [] });
  const c = await open(homes.c);
  const seen2 = requests.length;
  await c.call("thread/resume", { threadId: grandchild, cwd, excludeTurns: true });
  check("the fork of the fork completes a turn", await c.turn(grandchild, "ECHO:epsilon-345") === "completed");
  const sent2 = requests.slice(seen2).join("\n");
  check("the fork of the fork keeps all three earlier turns", ["alpha-123", "beta-456", "gamma-789"].every((t) => sent2.includes(t)) && !sent2.includes("delta-012"));
  await c.close();
} finally {
  mock.close();
  rmSync(root, { recursive: true, force: true });
}
finish();
