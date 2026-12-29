/** What a session offers, and how often it asks, while nobody answers its question about its live rights.
 *  The agents are real and never connect: the suite stands in for the endpoint's connection events and the delivery service's answers. */
import { setTimeout as delay } from "node:timers/promises";
import { mintLifecycleUid, type CotalEndpoint } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { cotalToolSpecs, currentToolConfig, MeshAgent } from "../src/index.js";
import { sessionLiveRights } from "../src/session-capabilities.js";
import { deriveOwnerToken } from "../../../implementations/auth/dist/index.js";

const { check, finish } = createSuite();
const owner = deriveOwnerToken("s".repeat(32), "test|owner");
type Reply = Awaited<ReturnType<CotalEndpoint["invokeService"]>>;

function open(name: string, checkedLive: boolean) {
  const agent = new MeshAgent({ space: "rights-gaps", name, servers: "nats://127.0.0.1:1", tls: false, kind: "agent", lifecycleUid: mintLifecycleUid(),
    subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: ["spawn", "tags"],
    userAuth: { owner, actor: name, bearer: async () => { throw new Error("this suite has no sign-in"); }, sentinelCreds: "unused" } }, {}, checkedLive ? { mediatedArtifacts: true } : {});
  const asked: number[] = [];
  let scope: string[] | undefined;
  let revision = 0;
  let release: (() => void) | undefined;
  agent.ep.invokeService = async (endpoint, command, args, opts) => {
    if (endpoint !== "delivery" || command !== "list" || !args?.rights) throw new Error(`unexpected call ${endpoint}.${command}`);
    asked.push(Date.now());
    if (scope && (args.rights as { afterRevision?: number }).afterRevision === revision) {
      await new Promise<void>((resolve, reject) => {
        const signal = opts?.signal;
        const abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
        release = () => { signal?.removeEventListener("abort", abort); resolve(); };
      });
    }
    if (!scope) throw new Error("no answer");
    return { reply: { ok: true, data: { rights: { revision, scope, allowSubscribe: [], allowPublish: [], ownAsks: [] } } } } as unknown as Reply;
  };
  /** The delivery service answers with this scope from now on, or not at all. */
  const answer = (next: string[] | undefined) => { scope = next; revision++; release?.(); release = undefined; };
  const transport = (connected: boolean) => agent.ep.emit("transport", { connected });
  agent.ep.emit("bearer-scope", ["spawn", "tags"]);
  transport(true);
  agent.ep.emit("connection", { connected: true });
  const offered = () => {
    const names = cotalToolSpecs(currentToolConfig(agent, agent.config), "smoke", {}).map(tool => tool.name);
    return [names.includes("cotal_spawn"), names.includes("cotal_tags")];
  };
  return { agent, asked, answer, transport, offered };
}

const until = async (reached: () => boolean, ms: number) => {
  const deadline = Date.now() + ms;
  while (!reached() && Date.now() < deadline) await delay(20);
  return reached();
};

for (const checkedLive of [false, true]) {
  const session = open(checkedLive ? "checked" : "standing", checkedLive);
  const rights = () => sessionLiveRights(session.agent);
  const expect = (label: string, reached: boolean, tagsTool: boolean) => {
    const [starts, tagged] = session.offered();
    check(`A session that is ${checkedLive ? "" : "not "}checked live: ${label}`, reached && starts === true && tagged === tagsTool, { reached, starts, tagged });
  };
  expect(`before any answer the tags tool is ${checkedLive ? "not offered" : "offered"}`, await until(() => session.asked.length > 1, 3_000), !checkedLive);
  session.answer(["spawn", "tags"]);
  expect("an answer with tags offers the tags tool", await until(() => typeof rights() === "object", 6_000), true);
  session.answer(undefined);
  expect(`a gap after it ${checkedLive ? "removes" : "keeps"} the tags tool`, await until(() => rights() === "unavailable", 3_000), !checkedLive);
  session.answer(["spawn"]);
  expect("an answer without tags removes the tags tool", await until(() => typeof rights() === "object", 6_000), false);
  session.answer(undefined);
  expect("a gap after that does not bring it back", await until(() => rights() === "unavailable", 3_000), false);
  session.transport(false);
}

const idle = open("idle", false);
const checked = open("busy", true);
const gaps = (asked: number[]) => asked.slice(1).map((at, i) => at - asked[i]!);
const seven = await until(() => idle.asked.length >= 7 && checked.asked.length >= 7, 25_000);
const last = [idle, checked].map(({ asked }) => gaps(asked)[5]!);
check("Without an answer an idle session waits longer each time, and a session that is checked live at most five seconds",
  seven && last[0]! >= 7_500 && last[1]! >= 4_500 && last[1]! < 7_000, { idle: gaps(idle.asked), checked: gaps(checked.asked) });

async function reconnect(session: typeof idle) {
  session.transport(false);
  await delay(50);
  const before = session.asked.length;
  session.transport(true);
  await delay(1_500);
  return session.asked.length - before;
}
const again = await Promise.all([idle, checked].map(reconnect));
check("After a reconnect an idle session asks once and keeps its long pause; a session that is checked live starts over", again[0] === 1 && again[1]! >= 3, again);
idle.answer(["spawn", "tags"]);
await reconnect(idle);
const answered = typeof sessionLiveRights(idle.agent) === "object";
const before = idle.asked.length;
idle.answer(undefined);
await delay(1_500);
check("Once it had an answer, an idle session asks quickly again", answered && idle.asked.length - before >= 2, { answered, asked: idle.asked.length - before });
for (const session of [idle, checked]) session.transport(false);
finish();
