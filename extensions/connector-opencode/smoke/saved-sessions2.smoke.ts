/**
 * The OpenCode connector's saved-session listing, capture and launch against a qualified OpenCode
 * CLI and a local mock model, in a private home. Operator sessions are made with `opencode run`
 * and read through the operator's background service, as an operator who runs it would have them.
 *
 * Covered: with no service running the listing is unsupported and starts none. With the service
 * running, a session recorded for exactly the launch directory is listed under a fixed title at the
 * digest of its export, and another directory's session is not. The store is stable across reads.
 * The capture returns those exact bytes and refuses another store. A launch carrying them stages
 * them, and a raw ID needs an authorized capture. A second, standalone server forks the snapshot into its own
 * store, and the fork holds the source's history while the source is unchanged. After the source
 * takes another turn, a capture at its old revision is refused. A state file that names another
 * address or is readable by others is refused. After the service stops, the listing is unsupported.
 *
 * Run: COTAL_OPENCODE_BIN=/abs/path/to/opencode pnpm smoke:opencode2-saved-sessions
 * Set COTAL_OPENCODE_VERSION when testing a build other than 2.4.3.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import type { LaunchOpts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { approvedForkLaunch, forkApprovedOpenCodeSession } from "../src/approved-fork2.js";
import { privateOpenCodeApi } from "../src/opencode2-http.js";
import { captureOpenCodeResume, captureOpenCodeSavedSession, listOpenCodeSavedSessions } from "../src/saved-sessions2.js";
import { opencodeConnector } from "../src/extension.js";

if (process.platform !== "linux") skipSuite("OpenCode saved sessions are offered on Linux only");
const configuredBin = process.env.COTAL_OPENCODE_BIN || process.env.OPENCODE_BIN;
if (!configuredBin) skipSuite("set COTAL_OPENCODE_BIN to a qualified OpenCode executable");
const bin = resolve(configuredBin!);
const expectedVersion = process.env.COTAL_OPENCODE_VERSION || "2.4.3";
const { check, finish } = createSuite();
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

// Every request carries the session's whole history; ECHO:<token> answers with the token.
const requests: string[] = [];
const model = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
    requests.push(raw);
    const body = JSON.parse(raw) as { model: string; messages: { role: string; content: unknown }[] };
    const user = JSON.stringify(body.messages.filter((m) => m.role === "user").at(-1) ?? {});
    const base = { id: "c", object: "chat.completion.chunk", created: 1, model: body.model };
    const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frame({ role: "assistant", content: /ECHO:(\w+)/.exec(user)?.[1] ?? "ok" }, null) + frame({}, "stop") + "data: [DONE]\n\n");
  });
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
const port = (model.address() as { port: number }).port;

const root = realpathSync(mkdtempSync(join("/var/tmp", "oc2-saved-")));
const home = (name: string) => {
  const h = join(root, name);
  const env = { HOME: h, XDG_CONFIG_HOME: join(h, "config"), XDG_DATA_HOME: join(h, "data"), XDG_STATE_HOME: join(h, "state"),
    XDG_CACHE_HOME: join(h, "cache"), XDG_RUNTIME_DIR: join(h, "run") };
  for (const d of Object.values(env)) mkdirSync(d, { recursive: true, mode: 0o700 });
  return env;
};
const operator = home("operator"), destination = home("destination");
const cwd = join(root, "project"), other = join(root, "other");
const config = JSON.stringify({ provider: { smoke: { npm: "@ai-sdk/openai-compatible", name: "Smoke", options: { baseURL: `http://127.0.0.1:${port}/v1` },
  models: { echo: { name: "Echo", limit: { context: 16384, output: 2048 } } } } }, small_model: "smoke/echo", model: "smoke/echo" });
for (const d of [cwd, other]) { mkdirSync(d); writeFileSync(join(d, "opencode.json"), config); }
const base = { PATH: process.env.PATH ?? "", TMPDIR: root, DO_NOT_TRACK: "1", OPENCODE_DISABLE_MODELS_FETCH: "1" };
// Asynchronous, so the mock model in this process can answer while OpenCode runs.
const oc = async (args: string[], dir: string) => (await promisify(execFile)(bin, args, { cwd: dir, env: { ...base, ...operator }, encoding: "utf8", timeout: 120_000 })).stdout;
// The listing reads the operator's state the way the Manager would, from this process's environment.
Object.assign(process.env, { HOME: operator.HOME, XDG_STATE_HOME: operator.XDG_STATE_HOME });
const stateFile = join(operator.XDG_STATE_HOME, "opencode", "service.json");

let dest: ReturnType<typeof spawn> | undefined;
try {
  const version = (await oc(["--version"], cwd)).trim();
  check("the installed OpenCode matches the requested version", version.replace(/^(?:opencode\s+)?v?/i, "") === expectedVersion, version);
  const none = await listOpenCodeSavedSessions({ cwd });
  check("with no service running the listing is unsupported and starts none",
    !none.supported && !existsSync(stateFile) && (await oc(["service", "status"], cwd)).trim() === "stopped", none);

  await oc(["service", "start"], cwd);
  check("a session in the project completes a turn", (await oc(["run", "ECHO:alpha123"], cwd)).includes("alpha123"));
  await oc(["run", "ECHO:elsewhere"], other);
  const list = await listOpenCodeSavedSessions({ cwd });
  const rows = list.supported ? list.sessions : [];
  const row = rows[0];
  const state = JSON.parse(readFileSync(stateFile, "utf8")) as { url: string; password: string };
  const auth = `Basic ${Buffer.from(`opencode:${state.password}`).toString("base64")}`;
  const exportOf = async (id: string) => Buffer.from(await (await fetch(`${state.url}/api/experimental/session/${id}/export`, { headers: { authorization: auth } })).arrayBuffer());
  const sourceExport = row ? await exportOf(row.id) : Buffer.alloc(0);
  check("the project's session is listed under a fixed title at its export's digest, and only it",
    rows.length === 1 && row?.title === "OpenCode session" && row.state === "saved" && typeof row.updatedAt === "string" &&
    row.revision === sha(sourceExport) && !JSON.stringify(list).includes("alpha123"), list);
  const again = await listOpenCodeSavedSessions({ cwd });
  check("the store is the same on a second read", list.supported && again.supported && again.store === list.store);

  const store = list.supported ? list.store : "";
  const capture = (o: Partial<{ store: string; revision: string }> = {}) =>
    captureOpenCodeSavedSession({ cwd, id: row!.id, store, revision: row!.revision!, ...o }).then((b) => b, (e: Error) => e.message);
  const snapshot = await capture();
  check("the capture returns the listed bytes", snapshot instanceof Uint8Array && sha(snapshot) === row?.revision &&
    opencodeConnector.sessions?.capture === captureOpenCodeSavedSession);
  check("a capture under another store is refused", await capture({ store: "0".repeat(64) }) === "another store");

  const bytes = snapshot as Uint8Array;
  const launch: LaunchOpts = { space: "s", name: "forked", cwd, workspaceRoot: root, lifecycleUid: "lc1", resume: row!.id, resumeFromHandle: true,
    resumeSource: { cwd, store, revision: row!.revision!, snapshot: bytes } } as LaunchOpts;
  const staged = approvedForkLaunch(launch);
  check("a launch carrying the snapshot stages its exact bytes", staged?.revision === row?.revision && sha(staged?.text ?? "") === row?.revision);
  let raw = "accepted";
  try { approvedForkLaunch({ space: "s", name: "raw", cwd, workspaceRoot: root, lifecycleUid: "lc1", resume: row!.id } as LaunchOpts); } catch (e) { raw = (e as Error).message; }
  check("a raw session id without a capture is refused", raw.includes("does not match this launch"), raw);
  const resumeSource = await captureOpenCodeResume({ cwd, id: row!.id });
  const resumed = approvedForkLaunch({ ...launch, resumeFromHandle: undefined, resumeSource });
  check("a named local session stages the same fork export as the saved-session picker",
    resumed?.revision === staged?.revision && resumed?.text === staged?.text);
  check("a named local session cannot be read from another launch folder",
    await captureOpenCodeResume({ cwd: root, id: row!.id }).then(() => false, () => true));

  // The destination: a standalone server with its own store, as a new seat runs.
  const password = "destination-smoke-password";
  dest = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd, env: { ...base, ...destination,
    OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: password }, stdio: ["ignore", "pipe", "ignore"], detached: true });
  let seen = "";
  const url = await new Promise<string>((ok, fail) => {
    dest!.stdout!.on("data", (d) => { seen += d; const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(seen); if (m) ok(m[1]!); });
    dest!.on("close", () => fail(new Error("the destination server exited")));
  });
  const api = privateOpenCodeApi(url, `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`);
  const data = (JSON.parse(staged!.text) as { data: Record<string, unknown> }).data;
  const fork = await forkApprovedOpenCodeSession(api, { id: row!.id, directory: cwd, data });
  const history = JSON.stringify(await api(`/api/session/${fork.id}/message`));
  check("the destination forks the snapshot into its own store under a new id with the source's history",
    fork.id !== row?.id && fork.directory === cwd && history.includes("alpha123"));
  check("the source's export is unchanged", sha(await exportOf(row!.id)) === row?.revision);

  await oc(["run", "--session", row!.id, "ECHO:beta456"], cwd);
  check("after another turn, a capture at the old revision is refused", await capture() === "changed since it was listed");
  const moved = await listOpenCodeSavedSessions({ cwd });
  check("a new listing offers the new revision", moved.supported && moved.sessions[0]?.id === row?.id && moved.sessions[0]?.revision !== row?.revision);

  // The state file decides where the password goes.
  const original = readFileSync(stateFile, "utf8");
  writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(original), url: "http://192.0.2.1:4096" }), { mode: 0o600 });
  const remote = await listOpenCodeSavedSessions({ cwd });
  writeFileSync(stateFile, original, { mode: 0o600 });
  chmodSync(stateFile, 0o644);
  const shared = await listOpenCodeSavedSessions({ cwd });
  chmodSync(stateFile, 0o600);
  check("a state file that names another address or is readable by others is refused", !remote.supported && !shared.supported, [remote, shared]);

  await oc(["service", "stop"], cwd);
  check("after the service stops the listing is unsupported", !(await listOpenCodeSavedSessions({ cwd })).supported);
} finally {
  try { execFileSync(bin, ["service", "stop"], { cwd, env: { ...base, ...operator }, stdio: "ignore", timeout: 20_000 }); } catch { /* already stopped */ }
  if (dest?.pid) try { process.kill(-dest.pid, "SIGKILL"); } catch { /* gone */ }
  model.close();
  rmSync(root, { recursive: true, force: true });
}
finish();
