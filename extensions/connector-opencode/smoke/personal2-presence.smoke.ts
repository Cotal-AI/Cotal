/** A connected OpenCode chat's turns in the roster, read by another peer on a real open broker. The
 *  messages carry the fields a 2.6.7 server lists for a turn that answers, one a refused key ends and
 *  one a second prompt joins. */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, isReachable } from "@cotal-ai/core";
import { awaitBrokerReady, createSuite, freePort, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { OpenCode2Message } from "../src/agui-source2.js";
import type { OpenCode2SessionCalls } from "../src/opencode2-types.js";
import { createOpenCodePersonalHost } from "../src/personal2.js";

const { check, finish } = createSuite();
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

const SESSION = "ses_personal_presence";
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const home = join(dir, "home"), project = join(dir, "project"), cli = join(dir, "cli.cjs");
for (const path of [home, project]) mkdirSync(path);
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`, space = "personal-presence";
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);

const messages: OpenCode2Message[] = [];
const add = (message: Omit<OpenCode2Message, "id" | "time">): void => {
  messages.push({ id: `msg_${String(messages.length).padStart(4, "0")}`, time: { created: Date.now() }, ...message });
};
const env = { COTAL_ID: "chat", COTAL_NAME: "chat", COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_WORKSPACE_ROOT: home, COTAL_EVENTS: "1" };
writeFileSync(cli, `console.log(JSON.stringify({ ok: true, env: ${JSON.stringify(env)} }));\n`);
const session: OpenCode2SessionCalls = {
  async get({ sessionID }) { return { id: sessionID, location: { directory: project } }; },
  async prompt() { return {}; },
  async context() { return [...messages]; },
};
const host = createOpenCodePersonalHost({ session, cotal: () => [process.execPath, cli], env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH } });
const observer = new CotalEndpoint({ space, servers, channels: [], consume: false, registerPresence: false, watchPresence: true, card: { name: "observer", kind: "endpoint" } });
observer.on("error", () => {});

/** Wait for the roster to read `status` with the failure `code`, or with none. */
async function shows(name: string, status: string, code?: string): Promise<void> {
  const seen = () => observer.getRoster().find((p) => p.card.name === "chat");
  const same = () => seen()?.status === status && seen()?.condition?.code === code;
  for (let i = 0; i < 100 && !same(); i++) await new Promise((r) => setTimeout(r, 100));
  check(name, same(), { status: seen()?.status, code: seen()?.condition?.code });
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await observer.start();
  add({ type: "user", text: "an earlier turn" });
  add({ type: "idle", outcome: "failed", error: { type: "provider.auth", message: "from before the connection" } });
  // The failure is the last message, so a publisher that read it would leave it standing.
  await host.open(SESSION, "chat");
  await shows("the turn that connects a chat shows as working", "working");
  add({ type: "idle", outcome: "succeeded" });
  await shows("it is idle when that turn ends, and a failure from before the connection is not shown", "idle");
  add({ type: "user", text: "a question" });
  await shows("a turn shows as working", "working");
  add({ type: "user", text: "a prompt that joins it" });
  await new Promise((r) => setTimeout(r, 2_500));
  await shows("it stays working when a second prompt joins it", "working");
  add({ type: "idle", outcome: "failed", error: { type: "provider.auth", message: "made-up-words" } });
  await shows("a turn a refused key ended says so", "idle", "auth");
  check("the error's own text is not in presence", !JSON.stringify(observer.getRoster()).includes("made-up-words"), observer.getRoster());
  add({ type: "user", text: "again" });
  await shows("the next turn clears it", "working");
  add({ type: "idle", outcome: "interrupted" });
  await shows("a turn the person stopped is idle with no failure", "idle");
} catch (error) {
  check("the connected chat ran to completion", false, (error as Error).stack ?? String(error));
} finally {
  await host.closeAll().catch(() => {});
  await observer.stop().catch(() => {});
  await release();
}
finish();
