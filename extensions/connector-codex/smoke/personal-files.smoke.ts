/** The shared personal host, which Codex and OpenCode chats use, gives a chat approved for `artifacts` the
 *  file tools and the two folders they work in. The broker is real and open; the approved identity is a
 *  fixture. The transfer itself is covered where a real daemon serves it (`smoke:artifact-send-tool`).
 *
 *  Run: pnpm smoke:codex-personal-files */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isReachable } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { GATEWAY_FILE_TOOLS } from "@cotal-ai/connector-core";
import { createCodexPersonalHost } from "../src/personal-host.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const { check, finish } = createSuite();
const THREAD = "personal-files-thread";
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const home = join(dir, "home"), project = join(dir, "project");
for (const path of [home, project]) mkdirSync(path);
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);

async function connected(actor: string, scope: string[]) {
  const cli = join(dir, `${actor}.cjs`);
  const env = { COTAL_ID: actor, COTAL_NAME: actor, COTAL_SPACE: "personal-files", COTAL_SERVERS: servers, COTAL_WORKSPACE_ROOT: home };
  const grant = { scope, role: null, subscribe: [], allowSubscribe: [], allowPublish: [] };
  writeFileSync(cli, `console.log(JSON.stringify({ ok: true, env: ${JSON.stringify(env)}, grant: ${JSON.stringify(grant)} }));\n`);
  const host = createCodexPersonalHost({
    cotal: () => [process.execPath, cli], env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH },
    thread: async (id) => ({ id, cwd: project }),
  });
  host.account(undefined, { threadId: THREAD });
  try { return await host.open(THREAD, actor); } finally { await host.closeAll(); }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  const approved = await connected("approved", ["artifacts"]);
  check("a chat approved for artifacts is given the file tools", [...GATEWAY_FILE_TOOLS].every((name) => approved.tools?.has(name)), [...(approved.tools ?? [])]);
  check("...which save under the Cotal home and send from the chat's own folder",
    approved.files?.save === home && approved.files.send === project, approved.files);
  const plain = await connected("plain", ["run"]);
  check("a chat without it is not", plain.tools !== undefined && ![...GATEWAY_FILE_TOOLS].some((name) => plain.tools!.has(name)), [...(plain.tools ?? [])]);
} catch (error) {
  check("the personal files flow ran to completion", false, (error as Error).stack ?? String(error));
} finally {
  await release();
}
finish();
