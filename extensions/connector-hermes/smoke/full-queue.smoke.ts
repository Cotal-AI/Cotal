/**
 * More messages for a busy Hermes agent than its gateway keeps. Hermes keeps 32 for each chat and drops
 * the next one without an error, and after four turns in a row it writes the message it is about to run
 * over the one behind it. The connector gives it one message to wait and leaves the later ones in the
 * agent's inbox: none is lost, each chat keeps its order, and a busy chat holds no other chat back.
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
import { chatRoom } from "../src/chat-room.js";
import { bridgeKey } from "./bridge-open.js";

if (process.platform === "win32") skipSuite("the Hermes connector is Unix-only");
const python = ["python3", "python"].find((bin) => spawnSync(bin, ["-c", ""], { stdio: "ignore" }).status === 0);
if (!python) throw new Error("python is not on PATH, so the adapter cannot be run");

const { check, finish } = createSuite();
const CAP = 3, TOKEN = "full-queue-bridge-token";
const dir = mkdtempSync(join(tmpdir(), "hermes-full-queue-")), socketPath = join(dir, "bridge.sock");

/** The agent's inbox as the bridge uses it. */
const inbox: InboxItem[] = [];
const acked: string[] = [], taken: string[] = [];
const wakes: (() => void)[] = [];
const agent = {
  inboxPreview: () => [...inbox],
  takeChosen: async (_scope: string, choose: (preview: InboxItem[]) => InboxItem[]) => {
    const chosen = choose([...inbox]);
    taken.push(...chosen.map((i) => i.recvKey));
    return chosen;
  },
  drainInboxDeliveries(keys: string[]) {
    acked.push(...keys);
    inbox.splice(0, inbox.length, ...inbox.filter((i) => !keys.includes(i.recvKey)));
  },
  answersQuestion: (i: InboxItem) => i.contextId !== undefined,
  on: (event: string, wake: () => void) => { if (event === "incoming") wakes.push(wake); },
};
const arrive = (from: string, text: string, channel?: string, more: Partial<InboxItem> = {}): void => {
  inbox.push({ id: `m-${text}`, recvKey: `r-${text}`, ts: Date.now(), fromId: from, fromName: from, kind: channel ? "channel" : "dm", channel, mentionsMe: channel !== undefined, historical: false, text, ...more } as InboxItem);
  for (const wake of wakes) wake();
};

const config = { space: "hermes-full-queue", name: "Hermes", role: "worker", servers: "nats://127.0.0.1:1", subscribe: [], allowSubscribe: [], allowPublish: [], kind: "agent", tls: false } as unknown as AgentConfig;
const bridge = startBridgeServer(agent as unknown as MeshAgent, config, socketPath, bridgeKey(socketPath, TOKEN));
const env: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
type Seen = { connected?: boolean; question?: string; chat?: string; turn?: string; interrupts?: string; dropped?: string };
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
const word = (text: string): string => /\b(ada|bob|eng|answer|cy|dan|flo|note)-\d+\b/.exec(text)?.[0] ?? text;
/** The messages the chat's turns started with, by the word each carries. */
const turns = (chat: string): string[] => seen.flatMap((s) => (s.chat === chat && s.turn ? [word(s.turn)] : []));
const interrupted = (chat: string): string[] => seen.flatMap((s) => (s.chat === chat && s.interrupts ? [word(s.interrupts)] : []));
const endTurn = async (chat: string): Promise<void> => {
  const count = turns(chat).length;
  gateway.stdin.write(`${chat}\n`);
  await until(() => turns(chat).length > count, 1_000);
};
const settled = () => new Promise((r) => setTimeout(r, 300));
const numbered = (who: string, n: number): string[] => Array.from({ length: n }, (_, k) => `${who}-${k + 1}`);
const same = (a: string[], b: string[]): boolean => JSON.stringify(a) === JSON.stringify(b);

try {
  check("the adapter connects", await until(() => seen.some((s) => s.question !== undefined), 15_000), seen);
  for (const text of numbered("ada", 8)) arrive("ada", text);
  await until(() => acked.length >= 2);
  await settled();
  check("the gateway gets the turn it works on and the next message", same(acked, ["r-ada-1", "r-ada-2"]), acked);
  check("the later ones stay in the agent's inbox, not acknowledged", same(inbox.map((i) => i.text), numbered("ada", 8).slice(2)), inbox.map((i) => i.text));
  check("nor taken, so their sender can still withdraw one", same(taken, acked), taken);

  arrive("bob", "bob-1");
  check("another peer's message is handed over at once", await until(() => turns("dm:bob").length === 1), seen);
  for (const text of numbered("eng", 4)) arrive("eve", text, "eng");
  check("so is a channel's", await until(() => turns("channel:eng").length === 1), seen);

  arrive("bob", "answer-1", undefined, { contextId: seen.find((s) => s.question)!.question });
  arrive("eve", "eng-5", "eng");
  arrive("bob", "bob-2");
  check("an answer for the channel's session holds nothing else of its sender back", await until(() => interrupted("dm:bob").includes("bob-2")), seen);
  arrive("delivery", "note-1", undefined, { notice: "anycast" } as Partial<InboxItem>);
  arrive("delivery", "note-2", undefined, { notice: "anycast" } as Partial<InboxItem>);
  arrive("delivery", "note-3", undefined, { notice: "anycast" } as Partial<InboxItem>);
  arrive("delivery", "note-4", undefined, { notice: "mention" } as Partial<InboxItem>);
  check("nor does one kind of notice hold back the other", await until(() => turns("notice:mention").length === 1), seen);

  for (let n = 1; n < 8; n++) await endTurn("dm:ada");
  check("every message of the busy chat gets its turn, in order", same(turns("dm:ada"), numbered("ada", 8)), turns("dm:ada"));
  check("and only the one that came during the first turn interrupts a turn", same(interrupted("dm:ada"), ["ada-2"]), interrupted("dm:ada"));
  for (let n = 1; n < 6; n++) await endTurn("channel:eng");
  check("so does every one of a busy channel, the answer in its place", same(turns("channel:eng"), [...numbered("eng", 4), "answer-1", "eng-5"]), turns("channel:eng"));
  for (const chat of ["dm:bob", "notice:anycast", "notice:anycast"]) await endTurn(chat);
  check("the gateway drops none", !seen.some((s) => s.dropped !== undefined), seen);
  check("all are acknowledged in the end", inbox.length === 0 && acked.length === 8 + 2 + 6 + 4, { left: inbox.length, acked });

  for (const text of numbered("flo", 4)) arrive("flo", text);
  await until(() => inbox.length === 2);
  await settled();
  gateway.stdin.write("stop dm:flo\n");
  await until(() => turns("dm:flo").length === 2);
  await settled();
  check("after a stop the next message starts, and the one behind it waits for that turn", same(turns("dm:flo"), numbered("flo", 2)) && inbox.length === 2, turns("dm:flo"));
  for (let n = 2; n < 5; n++) await endTurn("dm:flo");
  check("and none of them is lost", same(turns("dm:flo"), numbered("flo", 4)) && inbox.length === 0, turns("dm:flo"));
  for (const text of ["flo-5", "flo-6"]) arrive("flo", text);
  await until(() => inbox.length === 0);
  gateway.stdin.write("stop dm:flo\n");
  await until(() => turns("dm:flo").length === 6);
  arrive("flo", "flo-7");
  await settled();
  check("one that arrives after the stop starts no second turn beside it", same(turns("dm:flo"), numbered("flo", 6)) && inbox.length === 1, turns("dm:flo"));
  await endTurn("dm:flo");
  check("it runs when that turn has ended", same(turns("dm:flo"), numbered("flo", 7)) && inbox.length === 0, turns("dm:flo"));
  await endTurn("dm:flo");

  for (const text of numbered("cy", 5)) arrive("cy", text);
  await until(() => inbox.length === 3);
  await settled();
  // The first turn ends while the connection is down.
  gateway.stdin.write("! dm:cy\n");
  await until(() => turns("dm:cy").length === 2);
  await settled();
  check("a connection that breaks and comes back hands over nothing early", same(turns("dm:cy"), numbered("cy", 2)) && inbox.length === 3, { turns: turns("dm:cy"), left: inbox.length });
  for (let n = 2; n < 5; n++) await endTurn("dm:cy");
  await settled();
  check("it repeats none and loses none", same(turns("dm:cy"), numbered("cy", 5)) && inbox.length === 0, { turns: turns("dm:cy"), left: inbox.length });

  for (const text of numbered("dan", 5)) arrive("dan", text);
  await until(() => inbox.length === 3);
  await settled();
  gateway.kill("SIGKILL");
  gateway = startGateway();
  check("a new gateway gets the messages that waited", await until(() => turns("dm:dan").includes("dan-3"), 15_000), turns("dm:dan"));
  for (let n = 1; n < 3; n++) await endTurn("dm:dan");
  check("all of them, in order", same(turns("dm:dan"), ["dan-1", "dan-3", "dan-4", "dan-5"]) && inbox.length === 0, { turns: turns("dm:dan"), left: inbox.length });

  // A turn that ends between two questions about its chat, and answers that take their time.
  const says = { chat: "dm:gus", turn: true, next: true };
  let looks = 0, takes = 0;
  const room = chatRoom(async () => {
    const answer = { ...says };
    await new Promise((r) => setTimeout(r, takes));
    return answer;
  }, () => { looks++; });
  let box = ["gus-3", "gus-4", "gus-5"].map((recvKey) => ({ recvKey }));
  const next = () => room.next(box, () => false);
  const has = (key: string) => room.has({ recvKey: key }, box, {});
  check("a message finds no room behind the one that waits", !(await has("gus-3")) && next()?.recvKey === "gus-4");
  Object.assign(says, { turn: false, next: false });
  takes = 400;
  check("nor does a later one before it, when the turn ends and the next look comes while it is asked about", !(await has("gus-4")) && looks === 1);
  takes = 0;
  check("at the next look the older one goes first", await until(() => looks === 2) && next()?.recvKey === "gus-3" && await has("gus-3"));
  box = box.slice(1);
  says.turn = true;
  check("and the later one waits for its turn", !(await has("gus-4")) && next()?.recvKey === "gus-5");
  const all = box;
  box = all.slice(1);
  next();
  box = all;
  check("also when it was missing from the inbox for a moment", await until(() => next()?.recvKey === "gus-4") && !(await has("gus-4")));
  says.turn = false;
  box = all.slice(1);
  check("one that has left the inbox holds nothing back", next()?.recvKey === "gus-5" && await has("gus-5"));
  const unnamed = chatRoom(async () => ({ chat: "", turn: true, next: true }), () => {});
  check("a chat without a name holds only its own messages back", !(await unnamed.has(box[0]!, box, {})) && unnamed.next([...box, { recvKey: "hal-1" }], () => false)?.recvKey === "hal-1");
} finally {
  gateway.kill("SIGKILL");
  await bridge.close();
  rmSync(dir, { recursive: true, force: true });
}
finish();
