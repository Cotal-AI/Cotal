/** A connected Hermes chat shows its own turns to the space: working while one runs, idle after it, and why the
 *  model provider refused it. The broker is real and open. The shipped host process runs, and the suite takes the
 *  plugin's place on its private pipe with what the plugin's own hooks told it (connected-turns.probe.py).
 *  `attach-qualification.smoke.ts` runs those hooks in a real Hermes 0.19.0.
 *
 *  Run: pnpm smoke:hermes-connected-presence */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, isReachable } from "@cotal-ai/core";
import { DOCS_VERSION } from "@cotal-ai/connector-core/docs";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const { check, finish } = createSuite();
const CHAT = "chat-1";
const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));

const python = ["python3", "python"].find((bin) => spawnSync(bin, ["-c", ""], { stdio: "ignore" }).status === 0);
if (!python) throw new Error("python is not on PATH, so what the plugin tells its host cannot be verified");
const probe = spawnSync(python, ["-I", path("./connected-turns.probe.py"), path("../plugin/cotal/connected_plugin.py"), CHAT], { encoding: "utf8", timeout: 60_000 });
if (probe.status !== 0) throw new Error(`the plugin probe failed: ${probe.stderr}`);
const lines = probe.stdout.trim().split("\n").map((line) => JSON.parse(line) as { step: string; told: object[]; raised: string | null });
const steps = new Map(lines.map(({ step, told }) => [step, told]));

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const home = join(dir, "home"), project = join(dir, "project"), journals = join(dir, "journals"), cli = join(dir, "cli.cjs"), setup = join(dir, "setup.json");
for (const folder of [home, project, journals]) mkdirSync(folder, { mode: 0o700 });
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`, space = "connected-hermes";
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
const env = { COTAL_ID: "coder", COTAL_NAME: "coder", COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_WORKSPACE_ROOT: home, COTAL_EVENTS: "1" };
writeFileSync(cli, `console.log(JSON.stringify({ ok: true, env: ${JSON.stringify(env)} }));\n`);
writeFileSync(setup, JSON.stringify({ argv: [process.execPath, cli], release: DOCS_VERSION }));

const observer = new CotalEndpoint({ space, servers, channels: [], consume: false, registerPresence: false, watchPresence: true, card: { name: "observer", kind: "endpoint" } });
observer.on("error", () => {});
const seen = () => {
  const row = observer.getRoster().find((p) => p.card.name === "coder");
  return row && { status: row.status, code: row.condition?.code, source: row.condition?.source };
};
/** Tell the host what the plugin did at `step`, and wait for the roster to read `want`. */
const shows = async (name: string, step: string | undefined, want: { status: string; code?: string; source?: string }) => {
  for (const frame of step === undefined ? [] : steps.get(step)!) host!.stdin.write(`${JSON.stringify(frame)}\n`);
  const same = () => { const now = seen(); return now?.status === want.status && now.code === want.code && now.source === want.source; };
  for (let i = 0; i < 100 && !same(); i++) await new Promise((r) => setTimeout(r, 100));
  check(name, same(), { now: seen(), told: step && steps.get(step) });
};

let host: ReturnType<typeof spawnHost> | undefined;
const spawnHost = () => spawn(process.execPath, [path("../dist/connected.mjs"), setup, home, journals],
  { env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, stdio: ["pipe", "pipe", "inherit"] });
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await observer.start();
  host = spawnHost();
  const connected = new Promise<string>((resolve) => {
    createInterface({ input: host!.stdout }).on("line", (line) => {
      const frame = JSON.parse(line) as { tools?: unknown; read?: string; toolResult?: { text: string } };
      if (frame.tools) host!.stdin.write(`${JSON.stringify({ session: CHAT, tool: "cotal_connect", args: { name: "coder" } })}\n`);
      if (frame.read) host!.stdin.write(`${JSON.stringify({ reply: frame.read, data: { session_key: "route", cwd: project } })}\n`);
      if (frame.toolResult) resolve(frame.toolResult.text);
    });
  });
  const answer = await Promise.race([connected, new Promise<string>((r) => setTimeout(() => r("no answer"), 60_000))]);
  await shows("the turn that connects a chat shows as working", undefined, { status: "working" });
  if (!seen()) throw new Error(`the chat did not connect: ${answer}`);
  await shows("it is idle when that turn ends", "connected", { status: "idle" });
  await shows("a turn shows as working", "start", { status: "working" });
  check("a request Hermes sends again by itself changes nothing", steps.get("tries again")!.length === 0 && steps.get("answered")!.length === 0, probe.stdout);
  await shows("a finished turn shows as idle", "end", { status: "idle" });
  await shows("the next turn shows as working", "start before the refusal", { status: "working" });
  await shows("a turn the provider refused is over and says why", "refused", { status: "idle", code: "auth", source: "auth" });
  check("the provider's own text is not in presence", !JSON.stringify(observer.getRoster()).includes("made-up-words"), observer.getRoster());
  await shows("the next turn clears it", "next start", { status: "working" });
  await shows("a request that failed at its last try ends the turn", "last try", { status: "idle", code: "server", source: "server_error" });
  await shows("the turn shows as working again when Hermes goes on after all", "goes on", { status: "working" });
  await shows("and as idle when it ends", "last end", { status: "idle" });
  check("Hermes's own review of the chat, refused or not, is no turn of the chat",
    ["own review starts", "own review is refused", "own review ends"].every((step) => steps.get(step)!.length === 0), probe.stdout);
  check("a chat that is not connected tells the host nothing", steps.get("another chat")!.length === 0, probe.stdout);
  await shows("a turn shows as working before its chat is archived", "start before archiving", { status: "working" });
  await shows("it is idle when that turn ends in the archived chat", "end after archiving", { status: "idle" });
  check("later turns of the archived chat tell the host nothing", ["start after archiving", "end of that one"].every((step) => steps.get(step)!.length === 0), probe.stdout);
  await shows("a turn shows as working also when Hermes's mark of its own review can't be read", "start without the review mark", { status: "working" });
  await shows("and as idle when it ends", "end without the review mark", { status: "idle" });
  check("no hook raises an error into Hermes", lines.every(({ raised }) => raised === null), lines.filter(({ raised }) => raised !== null));
} catch (error) {
  check("the connected chat ran to completion", false, (error as Error).stack ?? String(error));
} finally {
  host?.stdin.end();
  if (host && host.exitCode === null) await Promise.race([new Promise((r) => host!.once("exit", r)), new Promise((r) => setTimeout(r, 10_000))]);
  host?.kill("SIGKILL");
  await observer.stop().catch(() => {});
  await release();
}
finish();
