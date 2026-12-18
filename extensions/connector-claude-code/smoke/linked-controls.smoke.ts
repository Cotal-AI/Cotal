/** A conversation that joined with `cotal_connect` advertises and serves the same controls as a seat
 * the Manager launched. It runs the connected Claude host, its command socket and a local broker.
 * Identity issuance and Claude Code are fixtures. The switch itself is covered where the dispatcher is
 * driven directly (`command-dispatcher.smoke.ts`); this suite proves the linked path builds that
 * dispatcher with the model switch in it, and with the store that makes a turn's images readable
 * through the conversation's own tool (`linked-turn-images.smoke.ts`). */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, isReachable, type Presence } from "@cotal-ai/core";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal, withDeadline } from "@cotal-ai/smoke-kit";
import { createAppHost } from "../src/app-host.js";
import { commandSocketPath, openCommandFeed } from "../src/command-feed.js";

if (process.platform === "win32") skipSuite("the Claude command feed uses Unix sockets");
const { check, finish } = createSuite();
const SESSION = "5c1f0f3e-0c5b-4f0e-9a51-2f6f2f1f9d10";
const ACTOR = "linked";
const SPACE = "linked-controls";

/** The command socket's reader, standing in for the plugin's mod: it says hello, which is what
 *  tells the connector a mod serves this conversation. */
function mod(route: string) {
  const socket = createConnection(route);
  socket.on("error", () => socket.destroy());
  socket.once("connect", () => socket.write(`${JSON.stringify({ op: "hello", mod: CONNECTOR_VERSION, claude: "2.1.333" })}\n`));
  socket.resume();
  return { close: () => socket.destroy() };
}

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const priorTmp = process.env.TMPDIR;
process.env.TMPDIR = dir;
const env = { HOME: dir, TMPDIR: dir, PATH: process.env.PATH };
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const cli = join(dir, "identity.cjs");
const transcript = join(dir, `${SESSION}.jsonl`);
const workspace = join(dir, "workspace");
mkdirSync(workspace);
writeFileSync(transcript, "");
const printed = { COTAL_ID: ACTOR, COTAL_NAME: ACTOR, COTAL_SPACE: SPACE, COTAL_SERVERS: servers, COTAL_ROLE: "generalist", COTAL_WORKSPACE_ROOT: workspace };
writeFileSync(cli, `console.log(JSON.stringify({ ok: true, env: ${JSON.stringify(printed)} }));\n`);

async function linked() {
  const feed = await openCommandFeed(process.pid, { warn: () => {} });
  const reader = mod(commandSocketPath(process.pid));
  const host = createAppHost({ cotal: () => [process.execPath, cli], cwd: dir, env, commands: feed });
  const observer = new CotalEndpoint({ space: SPACE, servers, card: { name: "Reader", kind: "agent", id: "reader" }, channels: [] });
  observer.on("error", () => {});
  const shown = (): Presence | undefined => observer.getRoster().find((p) => p.card.name === ACTOR);
  try {
    await observer.start();
    await host.nativeEvent({ hook_event_name: "SessionStart", session_id: SESSION, transcript_path: transcript, source: "startup" });
    const conn = await host.open("local", ACTOR, SESSION);
    const advertised = await withDeadline((async () => {
      for (;;) {
        const served = shown()?.agentEndpoint;
        if (served) return served;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })(), 15_000, "the linked conversation's advertised controls");
    assert(advertised, "the linked conversation advertised its controls");
    check("a linked conversation advertises turn and interrupt", advertised.turn === true && advertised.interrupt === true, advertised);
    check("a linked conversation advertises the model switch", advertised.setModel === true, advertised);
    check("a linked conversation with no image folder advertises images, which it holds for its own tool", advertised.images === true, advertised);
    check("...and is offered the tool that returns them", conn.tools?.has("cotal_turn_images") === true, [...(conn.tools ?? [])]);
  } finally {
    reader.close();
    feed.close();
    await Promise.all([host.closeAll(), observer.stop()]);
  }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await linked();
} catch (error) {
  check("the linked controls scenario ran to completion", false, error);
} finally {
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  if (priorTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = priorTmp;
  finish();
}
