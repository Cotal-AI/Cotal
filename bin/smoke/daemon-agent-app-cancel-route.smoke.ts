/** A Codex sign-in cancel reaches the worker that holds the attempt, also when that worker is retiring.
 *  The route is the owner's `routeRequests` over fake peers; no process, no broker, no sign-in. */
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { DAEMON_PROTOCOL_VERSION } from "../daemon/endpoint.js";
import { routeRequests } from "../daemon/worker-owner.js";

const OP = "agent-app-sign-in-cancel";
const ATTEMPT = "R".repeat(22);

type Frame = { id?: string; ok?: boolean; result?: { outcome?: string; attempt?: string } };

function fakePeer(holds?: string) {
  const calls: { method: string; args: readonly unknown[] }[] = [];
  const sent: { kind?: string; request?: { op?: string } }[] = [];
  const pending = new Map<number, unknown>();
  if (holds !== undefined) pending.set(1_000_000, { requestId: "sign", connection: {}, resolve() {}, timer: undefined, login: holds });
  const peer = {
    version: 1,
    pending,
    generation: {},
    calls: { call: async (method: string, args: readonly unknown[]) => { calls.push({ method, args }); return { outcome: "cancelled", attempt: args[0] }; } },
    channel: { send: (frame: object) => { sent.push(frame); return true; }, close() {} },
  };
  return { peer: peer as never, calls, sent };
}

async function cancelThrough(active: ReturnType<typeof fakePeer>, retiring: ReturnType<typeof fakePeer>[], attempt: string) {
  const replies: Frame[] = [];
  const tasks: Promise<unknown>[] = [];
  const route = routeRequests({
    active: () => active.peer, fenced: () => false, ready: () => true,
    retiring: new Set(retiring.map(r => r.peer)), services: {} as never, status: () => ({}) as never,
  });
  route({ v: DAEMON_PROTOCOL_VERSION, id: "cancel-1", op: OP, name: "codex", attempt } as never, {
    async write(frame: Frame) { replies.push(frame); }, replyTask: (task: Promise<unknown>) => { tasks.push(task); },
    loginStarted() {}, loginFinished() {}, restartOwner: () => "",
  } as never);
  await Promise.race([Promise.allSettled(tasks), new Promise(done => setTimeout(done, 200))]);
  for (const peer of [active, ...retiring]) for (const entry of (peer.peer as unknown as { pending: Map<number, { timer?: ReturnType<typeof setTimeout> }> }).pending.values()) clearTimeout(entry.timer);
  return replies;
}

let passed = 0, failed = 0;
const cell = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) { passed++; console.log(`daemon-agent-app-cancel-route: ${name} passed`); }
  else { failed++; console.log(`daemon-agent-app-cancel-route: ${name} failed: ${JSON.stringify(detail)}`); }
};

{
  const active = fakePeer(), retiring = fakePeer(ATTEMPT);
  const replies = await cancelThrough(active, [retiring], ATTEMPT);
  cell("a cancel for an attempt a retiring worker holds is called on that worker, with the attempt",
    retiring.calls.length === 1 && retiring.calls[0]?.method === OP && retiring.calls[0].args[0] === ATTEMPT, retiring.calls);
  cell("and it is not sent to the active worker as a new request", !active.sent.some(frame => frame.kind === "request"), active.sent);
  cell("and the retiring worker's answer is the reply to the cancel, on the cancel's own id",
    replies.length === 1 && replies[0]?.id === "cancel-1" && replies[0].ok === true && replies[0].result?.outcome === "cancelled" && replies[0].result.attempt === ATTEMPT, replies);
}
{
  const active = fakePeer(ATTEMPT), retiring = fakePeer();
  await cancelThrough(active, [retiring], ATTEMPT);
  cell("guard: a cancel for an attempt the active worker holds goes to the active worker and calls no retiring one",
    active.sent.filter(frame => frame.kind === "request").length === 1 && retiring.calls.length === 0, { sent: active.sent, retiring: retiring.calls });
}
{
  const active = fakePeer(), retiring = fakePeer(ATTEMPT);
  await cancelThrough(active, [retiring], "Z".repeat(22));
  cell("guard: a cancel naming an attempt no retiring worker holds calls no retiring worker", retiring.calls.length === 0, retiring.calls);
}

console.log(`daemon-agent-app-cancel-route: ${passed + failed} run, ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exit(failed === 0 ? 0 : 1);
