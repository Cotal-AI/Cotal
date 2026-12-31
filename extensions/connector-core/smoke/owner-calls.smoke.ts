/**
 * The owner of an agent's connection keeps a record of every call its logic makes through the port,
 * from admission until the call settles, and settles each record once. A call admitted before its
 * port was retired still answers its own caller; a retirement that gives the open calls a deadline
 * answers each one still open at that deadline as unknown, and drops the reply that comes after. A
 * call on a retired port is refused before it reaches the endpoint.
 *
 * In one process a reply can only reach the promise of the call that asked for it, so a reply to the
 * wrong occurrence cannot be expressed here; it is tested when the logic runs in its own process.
 *
 * The endpoint is a stand-in whose `invokeService` answers only when the cell says so. No broker.
 *
 * Run: pnpm smoke:owner-calls
 */
import { EventEmitter } from "node:events";
import { EpEnvelopeError, type CotalEndpoint, type EpAttributedReply } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AgentOwner } from "../src/agent-owner.js";
import type { LogicPort } from "../src/agent-port.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The members this suite needs; an owner that lacks one fails the cell that uses it. */
type Owner = AgentOwner & {
  retire(port: LogicPort, opts?: { drainMs?: number }): void;
  inFlight?: (port: LogicPort) => number;
  drained?: (port: LogicPort) => Promise<void>;
};

const reply = (n: number): EpAttributedReply => ({ reply: { ok: true, data: { n } }, responder: { endpoint: "manager", instanceId: "i", epoch: 1 } } as EpAttributedReply);

function setup() {
  const answers: ((r: EpAttributedReply) => void)[] = [];
  const ep = Object.assign(new EventEmitter(), {
    invokeService: () => new Promise<EpAttributedReply>((resolve) => answers.push(resolve)),
  });
  const owner = new AgentOwner(ep as unknown as CotalEndpoint, { log: () => {} }) as Owner;
  return { owner, port: owner.port(), answers };
}

/** Run a call and record every way it settles, so a second settle is seen. */
function track<T>(call: Promise<T>) {
  const seen: ({ value: T } | { error: Error })[] = [];
  const done = call.then((value) => { seen.push({ value }); }, (error: Error) => { seen.push({ error }); });
  return { seen, done };
}

try {
  console.log("[1] a call is on record from admission until it settles");
  {
    const s = setup();
    const call = track(s.port.call.invokeService("manager", "ps"));
    await sleep(0);
    const open = s.owner.inFlight?.(s.port);
    s.answers[0]?.(reply(1));
    await call.done;
    check("1a the open call is on record", open === 1, { open });
    check("1b once it answers, its caller has the reply and the record is gone", call.seen.length === 1 && "value" in call.seen[0]! && s.owner.inFlight?.(s.port) === 0, { seen: call.seen.length, after: s.owner.inFlight?.(s.port) });
  }

  console.log("[1c] a pending mention lookup belongs to its original port");
  {
    const pointer = { channel: "ext.sample.thread", message: "m", seq: 4 };
    let answer!: () => void;
    const pending = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
    const ep = Object.assign(new EventEmitter(), {
      channelRoutingMode: () => "isolated",
      channelFrontier: async (channel: string) => channel === pointer.channel ? 4 : 0,
      readPluginMentionHistory: (p: typeof pointer) => {
        check("1c the endpoint receives the original pointer", p === pointer);
        return pending;
      },
    });
    const owner = new AgentOwner(ep as unknown as CotalEndpoint, { log: () => {} });
    const port = owner.port();
    check("1d routing and the scoped frontier come from the current endpoint",
      port.read.channelRoutingMode() === "isolated" && await port.read.channelFrontier(pointer.channel) === 4);
    const call = track(port.call.readPluginMentionHistory(pointer));
    check("1e the mention lookup is on record", owner.inFlight(port) === 1);
    owner.retire(port, { drainMs: 20 });
    await sleep(60);
    answer();
    await call.done;
    await owner.drained(port);
    const first = call.seen[0];
    check("1f the deadline settles the lookup once as unknown and drops the late answer",
      call.seen.length === 1 && first && "error" in first && first.error instanceof EpEnvelopeError &&
      first.error.outcome === "unknown" && owner.inFlight(port) === 0);
  }

  console.log("[2] a call admitted before its port was retired answers its own caller");
  {
    const s = setup();
    const call = track(s.port.call.invokeService("manager", "ps"));
    await sleep(0);
    s.owner.retire(s.port);
    let drained = false;
    const drain = s.owner.drained?.(s.port).then(() => { drained = true; });
    await sleep(10);
    const drainedEarly = drained;
    s.answers[0]?.(reply(2));
    await call.done;
    await drain;
    const late = await s.port.call.invokeService("manager", "ps").then(() => undefined, (e: Error) => e);
    check("2a the draining call still gets its reply", call.seen.length === 1 && "value" in call.seen[0]!, call.seen);
    check("2b the retired port drains only once that call has answered", drain !== undefined && !drainedEarly && drained, { drainedEarly, drained });
    check("2c a new call on the retired port is refused", late instanceof Error && /retired/.test(late.message), { late: String(late) });
    check("2d the refused call never reached the endpoint", s.answers.length === 1, { calls: s.answers.length });
  }

  console.log("[3] a draining call still open at the retirement's deadline is answered as unknown, once");
  {
    const s = setup();
    const call = track(s.port.call.invokeService("manager", "ps"));
    await sleep(0);
    s.owner.retire(s.port, { drainMs: 20 });
    const drain = s.owner.drained?.(s.port);
    await sleep(60);
    const first = call.seen[0];
    s.answers[0]?.(reply(3));
    await sleep(10);
    await drain;
    const unknown = first && "error" in first ? first.error : undefined;
    check("3a the open call is answered at the deadline with an unknown outcome",
      unknown instanceof EpEnvelopeError && unknown.outcome === "unknown", { first: first && ("error" in first ? String(first.error) : "a reply") });
    check("3b the reply that comes after is dropped: the caller's one answer is that unknown", call.seen.length === 1 && unknown !== undefined, { seen: call.seen.length });
    check("3c the record is gone and the port is drained", drain !== undefined && s.owner.inFlight?.(s.port) === 0, { inFlight: s.owner.inFlight?.(s.port) });
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
}
