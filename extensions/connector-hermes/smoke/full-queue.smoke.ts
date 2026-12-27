/**
 * More messages for a busy Hermes agent than its gateway keeps. Hermes keeps 32 for each chat and drops
 * the next one without an error, and after four turns in a row it writes the message it is about to run
 * over the one behind it. With the connector none is lost, each chat keeps its order, and a full chat
 * holds no other chat back.
 *
 * It runs the real bridge server, and in the probe (full-queue.probe.py) the real bridge client and
 * adapter over a stand-in for the gateway's queue, with room for three.
 *
 * Run: pnpm smoke:hermes-full-queue   (in-process unix socket, no broker)
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { AgentConfig, InboxItem, MeshAgent } from "@cotal-ai/connector-core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { startBridgeServer } from "../src/bridge.js";
import { bridgeKey } from "./bridge-open.js";

if (process.platform === "win32") skipSuite("the Hermes connector is Unix-only");
const python = ["python3", "python"].find((bin) => spawnSync(bin, ["-c", ""], { stdio: "ignore" }).status === 0);
if (!python) throw new Error("python is not on PATH, so the adapter cannot be run");

const { check, finish } = createSuite();
const CAP = 3, TOKEN = "full-queue-bridge-token";
const dir = mkdtempSync(join(tmpdir(), "hermes-full-queue-")), socketPath = join(dir, "bridge.sock");

/** The agent's inbox as the bridge uses it. */
const inbox: InboxItem[] = [];
const acked: string[] = [];
const wakes: (() => void)[] = [];
const agent = {
  inboxPreview: () => [...inbox],
  takeChosen: async (_scope: string, choose: (preview: InboxItem[]) => InboxItem[]) => choose([...inbox]),
  drainInboxDeliveries(keys: string[]) {
    acked.push(...keys);
    for (const key of keys) inbox.splice(inbox.findIndex((i) => i.recvKey === key), 1);
  },
  answersQuestion: () => false,
  on: (event: string, wake: () => void) => { if (event === "incoming") wakes.push(wake); },
};
const arrive = (from: string, text: string, channel?: string): void => {
  inbox.push({ id: `m-${text}`, recvKey: `r-${text}`, ts: Date.now(), fromId: from, fromName: from, kind: channel ? "channel" : "dm", channel, mentionsMe: channel !== undefined, historical: false, text } as InboxItem);
  for (const wake of wakes) wake();
};

const config = { space: "hermes-full-queue", name: "Hermes", role: "worker", servers: "nats://127.0.0.1:1", subscribe: [], allowSubscribe: [], allowPublish: [], kind: "agent", tls: false } as unknown as AgentConfig;
const bridge = startBridgeServer(agent as unknown as MeshAgent, config, socketPath, bridgeKey(socketPath, TOKEN));
const env: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
type Seen = { connected?: boolean; chat?: string; turn?: string; dropped?: string };
const seen: Seen[] = [];
const startGateway = () => {
  const child = spawn(python, [fileURLToPath(new URL("./full-queue.probe.py", import.meta.url)), fileURLToPath(new URL("../plugin", import.meta.url)), String(CAP)], {
    env: { ...env, COTAL_BRIDGE_SOCKET: socketPath, COTAL_CONTROL_KEY: TOKEN, COTAL_CONTROL_VERSION: "1" }, stdio: ["pipe", "pipe", "inherit"],
  });
  createInterface({ input: child.stdout }).on("line", (line) => { if (line.startsWith("EVENT ")) seen.push(JSON.parse(line.slice(6)) as Seen); });
  return child;
};
let gateway = startGateway();
const until = async (probe: () => boolean, ms = 5_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) if (probe()) return true;
  return probe();
};
/** The messages the chat's turns started with, by the word each carries. */
const turns = (chat: string): string[] => seen.flatMap((s) => (s.chat === chat && s.turn ? [/\b(ada|bob|eng)-\d+\b/.exec(s.turn)?.[0] ?? s.turn] : []));
const endTurn = async (chat: string): Promise<void> => {
  const count = turns(chat).length;
  gateway.stdin.write(`${chat}\n`);
  await until(() => turns(chat).length > count, 1_000);
};
const numbered = (who: string, n: number): string[] => Array.from({ length: n }, (_, k) => `${who}-${k + 1}`);

try {
  check("the adapter connects", await until(() => seen.some((s) => s.connected === true), 15_000), seen);
  for (const text of numbered("ada", 8)) arrive("ada", text);
  await until(() => acked.length >= 1 + CAP);
  await new Promise((r) => setTimeout(r, 200));
  check("the gateway gets the turn it works on and as many more as it keeps", acked.length === 1 + CAP, acked);
  check("the rest stays in the agent's inbox, not acknowledged", inbox.length === 8 - 1 - CAP, inbox.map((i) => i.text));

  arrive("bob", "bob-1");
  check("another peer's message is handed over at once", await until(() => turns("dm:bob").length === 1), seen);
  for (const text of numbered("eng", 6)) arrive("eve", text, "eng");
  check("so is a channel's", await until(() => turns("channel:eng").length === 1), seen);

  for (let n = 1; n < 8; n++) await endTurn("dm:ada");
  check("every message of the full chat gets its turn, in order", JSON.stringify(turns("dm:ada")) === JSON.stringify(numbered("ada", 8)), turns("dm:ada"));
  for (let n = 1; n < 6; n++) await endTurn("channel:eng");
  check("and so does every one of a full channel", JSON.stringify(turns("channel:eng")) === JSON.stringify(numbered("eng", 6)), turns("channel:eng"));
  check("the gateway drops none", !seen.some((s) => s.dropped !== undefined), seen);
  check("all are acknowledged in the end", inbox.length === 0 && acked.length === 8 + 1 + 6, { left: inbox.length, acked });

  for (const text of numbered("ada", 12).slice(8)) arrive("cy", text);
  await until(() => inbox.length === 0);
  arrive("cy", "ada-13");
  await new Promise((r) => setTimeout(r, 200));
  check("a message for a chat that is full again waits", inbox.length === 1, inbox.map((i) => i.text));
  gateway.kill("SIGKILL");
  gateway = startGateway();
  check("a new gateway gets it at once", await until(() => turns("dm:cy").includes("ada-13"), 15_000), turns("dm:cy"));
} finally {
  gateway.kill("SIGKILL");
  await bridge.close();
  rmSync(dir, { recursive: true, force: true });
}
finish();
