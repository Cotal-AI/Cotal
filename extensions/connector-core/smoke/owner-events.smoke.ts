/**
 * The agent's connectors reach the event plane and three endpoint reads through the logic port, never
 * through the endpoint itself. `port.events()` hands out only the surface the event emitter uses; each
 * member passes through to the endpoint when it is called, and none of them leads back to the
 * endpoint. A port the owner retired refuses all of it, the emitter's members included, before the
 * endpoint is touched. `read.maxPayload`, `call.listEndpoints` and `call.describeService` pass through
 * the same way and return data only.
 *
 * The endpoint is a recorder that notes every member read on it. No broker is needed.
 *
 * Run: pnpm smoke:owner-events
 */
import type { CotalEndpoint } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AgentOwner } from "../src/agent-owner.js";
import type { LogicPort } from "../src/agent-port.js";

const { check, finish } = createSuite();

const ack = { ack: { seq: 7, duplicate: false } };
/** An endpoint stand-in that records each member read on it. `on` answers the owner's constructor,
 *  which subscribes to the endpoint's events. */
function recordingEndpoint(): { ep: CotalEndpoint; touched: string[] } {
  const touched: string[] = [];
  const answers: Record<string, unknown> = {
    on: () => {},
    principal: { owner: "o", actor: "a" },
    actorIsEphemeral: false,
    maxPayload: 1_048_576,
    encodedSize: () => 123,
    multicastExpecting: async () => ack,
    assertExpectationSemantics: async () => {},
    eventPayloadLimit: async () => 4096,
    publishEventPayload: async () => ack,
    channelHistoryPage: async () => ({ items: [{ id: "x" }] }),
    listEndpoints: async () => ({ unbound: true }),
    describeService: async () => ({ endpoint: "e", owner: "o", caller: { owner: "o", actor: "a", uid: "u" }, responder: { instanceId: "i", epoch: 1 }, commands: new Map() }),
  };
  const ep = new Proxy({}, {
    get: (_target, name) => {
      touched.push(String(name));
      return answers[String(name)];
    },
  }) as unknown as CotalEndpoint;
  return { ep, touched };
}

/** The members this suite needs; a port that lacks one fails the cell that uses it. */
type EventsPort = LogicPort & {
  events?: () => Record<string, unknown>;
  read: LogicPort["read"] & { maxPayload?: () => number };
  call: LogicPort["call"] & { listEndpoints?: (input: object) => Promise<unknown>; describeService?: (endpoint: string, opts?: object) => Promise<unknown> };
};
type Owner = AgentOwner & { retire: (port: LogicPort) => void };

const EMITTER_MEMBERS = ["principal", "actorIsEphemeral", "maxPayload", "assertExpectationSemantics", "encodedSize", "multicastExpecting", "eventPayloadLimit", "publishEventPayload", "channelHistoryPage"];

async function outcome(use: () => unknown): Promise<{ value?: unknown; error?: Error }> {
  try {
    return { value: await use() };
  } catch (e) {
    return { error: e as Error };
  }
}

function setup() {
  const { ep, touched } = recordingEndpoint();
  const owner = new AgentOwner(ep, { log: () => {} }) as Owner;
  return { owner, port: owner.port() as EventsPort, touched, ep };
}

try {
  console.log("[1] events() hands out the emitter's surface, passing through at call time");
  {
    const s = setup();
    const events = s.port.events?.();
    check("1a events() returns an object", typeof events === "object" && events !== null, events);
    const surface = events ? Object.keys(events).sort() : [];
    check("1b it carries exactly the emitter's members", surface.join() === [...EMITTER_MEMBERS].sort().join(), surface);
    const before = s.touched.length;
    const sent = events ? await outcome(() => (events.multicastExpecting as (o: object) => Promise<unknown>)({ channel: "c", parts: [], id: "m", expectedLastSubjectSeq: 0 })) : { error: new Error("no events()") };
    check("1c multicastExpecting reaches the endpoint when it is called", sent.value === ack && s.touched.slice(before).includes("multicastExpecting"), { sent: String(sent.error ?? "ok"), touched: s.touched.slice(before) });
    check("1d maxPayload and encodedSize answer what the endpoint answers",
      events !== undefined && events.maxPayload === 1_048_576 && (events.encodedSize as (o: object) => number)({}) === 123, events && { maxPayload: events.maxPayload });
    check("1e principal and actorIsEphemeral answer what the endpoint answers",
      events !== undefined && JSON.stringify(events.principal) === JSON.stringify({ owner: "o", actor: "a" }) && events.actorIsEphemeral === false);
  }

  console.log("[2] nothing in events() leads back to the endpoint");
  {
    const s = setup();
    const events = s.port.events?.() ?? {};
    const reached = new Set<unknown>();
    const walk = (value: unknown, depth: number): void => {
      if (value === null || typeof value !== "object" || depth > 3 || reached.has(value)) return;
      reached.add(value);
      for (const key of Reflect.ownKeys(value)) {
        try { walk((value as Record<PropertyKey, unknown>)[key], depth + 1); } catch { /* a refusing getter */ }
      }
    };
    walk(events, 0);
    check("2a the endpoint is not reachable from the events object or its values", Object.keys(events).length > 0 && !reached.has(s.ep), [...reached].length);
    check("2b the events object is frozen", Object.isFrozen(events) && Object.keys(events).length > 0);
  }

  console.log("[3] a retired port refuses events() and every member of an emitter it handed out");
  {
    const s = setup();
    const events = s.port.events?.();
    s.owner.retire(s.port);
    const before = s.touched.length;
    const again = await outcome(() => s.port.events?.());
    check("3a events() on a retired port is refused", again.error !== undefined && /retired/.test(again.error.message), { again: String(again.error ?? "handed out") });
    const send = events ? await outcome(() => (events.multicastExpecting as (o: object) => Promise<unknown>)({ channel: "c", parts: [], id: "m", expectedLastSubjectSeq: 0 })) : { error: undefined };
    check("3b multicastExpecting on an emitter handed out before retirement is refused", events !== undefined && send.error !== undefined && /retired/.test(send.error.message), { send: String(send.error ?? "sent") });
    const size = events ? await outcome(() => events.maxPayload) : { error: undefined };
    check("3c reading maxPayload from that emitter is refused", events !== undefined && size.error !== undefined && /retired/.test(size.error.message), { size: String(size.error ?? size.value) });
    check("3d no refused use touched the endpoint", s.touched.length === before, s.touched.slice(before));
  }

  console.log("[4] read.maxPayload, call.listEndpoints and call.describeService pass through and are gated");
  {
    const s = setup();
    const max = await outcome(() => s.port.read.maxPayload?.());
    const listed = await outcome(() => s.port.call.listEndpoints?.({}));
    const described = await outcome(() => s.port.call.describeService?.("e", { refresh: true }));
    check("4a read.maxPayload answers the endpoint's value", max.value === 1_048_576, { max: String(max.error ?? max.value) });
    check("4b call.listEndpoints answers the endpoint's reply", JSON.stringify(listed.value) === JSON.stringify({ unbound: true }), { listed: String(listed.error ?? "ok") });
    check("4c call.describeService answers the endpoint's resolved surface", (described.value as { endpoint?: string } | undefined)?.endpoint === "e", { described: String(described.error ?? "ok") });
    s.owner.retire(s.port);
    const before = s.touched.length;
    const late = await Promise.all([
      outcome(() => s.port.read.maxPayload?.()),
      outcome(() => s.port.call.listEndpoints?.({})),
      outcome(() => s.port.call.describeService?.("e")),
    ]);
    check("4d all three are refused on a retired port", late.every((o) => o.error !== undefined && /retired/.test(o.error.message)), late.map((o) => String(o.error ?? "answered")));
    check("4e and touch no endpoint member", s.touched.length === before, s.touched.slice(before));
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
}
