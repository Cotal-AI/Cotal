/**
 * Jcode saved sessions against an installed Jcode and a local mock model, in a private home: the
 * operator's sessions are made with `jcode run`, listed, captured and forked into a seat's home, and
 * the fork is resumed by the real binary.
 *
 * Covered: the session recorded for the launch directory is listed at the digest of its export and
 * another directory's is not. The capture returns those bytes. The fork's next turn reaches the
 * model with the source's history, and the source session is unchanged. After the source takes
 * another turn, a capture at its old revision is refused.
 *
 * Run: COTAL_JCODE_FORK_BIN=/abs/path/to/jcode tsx extensions/connector-jcode/smoke/saved-sessions-live.smoke.ts
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { captureJcodeSavedSession, listJcodeSavedSessions } from "../src/saved-sessions.js";
import { forkJcodeSession } from "../src/session-fork.js";

const bin = process.env.COTAL_JCODE_FORK_BIN;
if (process.platform !== "linux") skipSuite("Jcode saved sessions are offered on Linux only");
if (!bin) skipSuite("set COTAL_JCODE_FORK_BIN to an installed jcode executable");
const { check, finish } = createSuite();
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

// Every request carries the session's whole history; ECHO:<token> answers with the token.
const requests: string[] = [];
const model = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (!req.url?.endsWith("/chat/completions")) return void res.writeHead(404).end();
    requests.push(raw);
    const body = JSON.parse(raw) as { model: string; stream?: boolean; messages: { role: string }[] };
    const text = /ECHO:(\w+)/.exec(JSON.stringify(body.messages.filter((m) => m.role === "user").at(-1) ?? {}))?.[1] ?? "ok";
    if (!body.stream) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "c", object: "chat.completion", created: 1,
      model: body.model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    const base = { id: "c", object: "chat.completion.chunk", created: 1, model: body.model };
    const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frame({ role: "assistant", content: text }, null) + frame({}, "stop") + "data: [DONE]\n\n");
  });
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
const port = (model.address() as { port: number }).port;

const root = realpathSync(mkdtempSync(join("/var/tmp", "jcode-saved-live-")));
const home = join(root, "home"), cwd = join(root, "project"), other = join(root, "other"), seat = join(root, "seat");
const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: root, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: join(root, "run"), JCODE_NO_AUTO_UPDATE: "1", JCODE_NO_TELEMETRY: "1" };
for (const d of [home, cwd, other, join(root, "config"), join(root, "data"), join(root, "state"), join(root, "cache"), join(root, "run")]) mkdirSync(d, { recursive: true, mode: 0o700 });
// Asynchronous, so the mock model in this process can answer while Jcode runs.
const jcode = async (args: string[], dir: string, extra: NodeJS.ProcessEnv = {}) =>
  (await promisify(execFile)(bin!, args, { cwd: dir, env: { ...env, ...extra }, encoding: "utf8", timeout: 120_000 })).stdout;
const operatorHome = join(home, ".jcode");
process.env.JCODE_HOME = operatorHome;

try {
  await jcode(["provider", "add", "fake", "--base-url", `http://127.0.0.1:${port}/v1`, "--model", "fakemodel", "--no-api-key", "--context-window", "32000", "--set-default"], cwd);
  check("a session in the project completes a turn", (await jcode(["run", "ECHO:alpha123"], cwd)).includes("alpha123"));
  await jcode(["run", "ECHO:elsewhere"], other);

  const list = await listJcodeSavedSessions({ cwd });
  const rows = list.supported ? list.sessions : [];
  const row = rows[0];
  check("only the project's session is listed", rows.length === 1 && row?.title === "Jcode session", list);
  const store = list.supported ? list.store : "";
  const bytes = Buffer.from(await captureJcodeSavedSession({ cwd, id: row!.id, store, revision: row!.revision! }));
  check("the capture returns the listed bytes", sha(bytes) === row?.revision && bytes.includes("alpha123"));
  const source = readFileSync(join(operatorHome, "sessions", `${row!.id}.json`));

  // The seat's home: the fork, and the provider configuration a seat would get.
  const fork = forkJcodeSession({ snapshot: { bytes, sessionId: row!.id }, sessionId: "jfr1_livesmokereference00000000", seatHome: seat, cwd });
  copyFileSync(join(operatorHome, "config.toml"), join(seat, "config.toml"));
  const seen = requests.length;
  const reply = await jcode(["--resume", fork.forkId, "run", "ECHO:beta456"], cwd, { JCODE_HOME: seat });
  const sent = requests.slice(seen).join("\n");
  check("the fork's next turn reaches the model with the source's history", reply.includes("beta456") && sent.includes("alpha123") && sent.includes("beta456"));
  check("the source session is unchanged", readFileSync(join(operatorHome, "sessions", `${row!.id}.json`)).equals(source));

  await jcode(["--resume", row!.id, "run", "ECHO:gamma789"], cwd);
  const stale = await captureJcodeSavedSession({ cwd, id: row!.id, store, revision: row!.revision! }).then(() => "accepted", (e: Error) => e.message);
  check("after the source takes another turn, a capture at its old revision is refused", stale === "changed since it was listed", stale);
} finally {
  delete process.env.JCODE_HOME;
  model.close();
  rmSync(root, { recursive: true, force: true });
}
finish();
