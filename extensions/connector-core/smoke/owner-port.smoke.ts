/**
 * The owner of an agent's connection admits the agent's logic only through the port it handed out,
 * and only while that port is current. A port the owner retired reaches nothing: every member of it
 * is refused before the endpoint is touched, and the refusal is logged with the port's generation.
 *
 * The endpoint here is a recorder that notes every member read on it, so "refused" means the
 * endpoint saw nothing at all. No broker is needed.
 *
 * Run: pnpm smoke:owner-port
 */
import type { CotalEndpoint, Delivery } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AgentOwner } from "../src/agent-owner.js";
import type { LogicPort } from "../src/agent-port.js";

const { check, finish } = createSuite();

/** An endpoint stand-in that records each member read on it and answers every call. */
function recordingEndpoint(): { ep: CotalEndpoint; touched: string[] } {
  const touched: string[] = [];
  const ep = new Proxy({}, {
    get: (_target, name) => {
      touched.push(String(name));
      return (..._args: unknown[]) => Promise.resolve({ msg: { id: "m" }, ack: { seq: 1, duplicate: false } });
    },
  }) as unknown as CotalEndpoint;
  return { ep, touched };
}

type Owner = AgentOwner & { retire?: (port: LogicPort) => void };
type OwnerOptions = { log?: (message: string) => void };
const makeOwner = (ep: CotalEndpoint, opts: OwnerOptions) =>
  new (AgentOwner as unknown as new (ep: CotalEndpoint, opts: OwnerOptions) => Owner)(ep, opts);

const delivery: Delivery = { ack: () => {}, nak: () => {}, durable: true, redelivery: { deliveryCount: 1, ackWaitMs: 60_000, working: () => {} } };

/** Each member group of the port, called once. */
const uses: [string, (port: LogicPort, owner: Owner) => unknown][] = [
  ["publish.multicast", (p) => p.publish.multicast("hello", { channel: "general" })],
  ["publish.multicastWithAck", (p) => p.publish.multicastWithAck("hello", { channel: "general" })],
  ["publish.unicast", (p) => p.publish.unicast("peer", "hello")],
  ["presence.setStatus", (p) => p.presence.setStatus("working")],
  ["read.roster", (p) => p.read.roster()],
  ["read.principal", (p) => p.read.principal()],
  ["read.channelRoutingMode", (p) => p.read.channelRoutingMode()],
  ["read.channelFrontier", (p) => p.read.channelFrontier("ext.sample.thread")],
  ["call.readPluginMentionHistory", (p) => p.call.readPluginMentionHistory({ channel: "ext.sample.thread", message: "m", seq: 1 })],
  ["call.invokeService", (p) => p.call.invokeService("manager", "ps")],
  ["call.invokeLiveArtifact", (p) => p.call.invokeLiveArtifact("list", { channel: "general" })],
  ["call.displayLabels", (p) => p.call.displayLabels("label-add", { channel: "general", tag: "triage" })],
  ["call.tap", (p) => p.call.tap(() => {}, "x")],
  ["receipt", (p, o) => p.receipt(o.refer(delivery), "surfaced")],
];

async function outcome(use: () => unknown): Promise<"ok" | Error> {
  try {
    await use();
    return "ok";
  } catch (e) {
    return e as Error;
  }
}

try {
  console.log("[1] a current port reaches the endpoint");
  {
    const { ep, touched } = recordingEndpoint();
    const owner = makeOwner(ep, {});
    const port = owner.port();
    const result = await outcome(() => port.publish.multicast("hello", { channel: "general" }));
    check("1a a publish on the current port is admitted", result === "ok" && touched.includes("multicast"), { result: String(result), touched });
    touched.length = 0;
    const artifact = await outcome(() => port.call.invokeLiveArtifact("list", { channel: "general" }));
    check("1b a live file call uses only dedicated ingress", artifact === "ok" && touched.join() === "invokeLiveArtifact", { result: String(artifact), touched });
  }

  console.log("[2] a retired port reaches nothing, and each refusal is logged");
  for (const [name, use] of uses) {
    const { ep, touched } = recordingEndpoint();
    const logs: string[] = [];
    const owner = makeOwner(ep, { log: (m) => logs.push(m) });
    const retired = owner.port();
    owner.retire?.(retired);
    const before = touched.length;
    let answer: unknown;
    const result = await outcome(() => (answer = use(retired, owner)));
    if (name === "read.channelFrontier" || name === "call.readPluginMentionHistory" || name === "call.displayLabels" || name === "call.invokeLiveArtifact")
      check(`2 ${name} returns a rejected promise rather than throwing`, answer instanceof Promise);
    check(`2 ${name} on a retired port is refused`, result instanceof Error && /retired/.test(result.message), { result: String(result) });
    check(`2 ${name} on a retired port touches no endpoint member`, touched.length === before, { touched: touched.slice(before) });
    check(`2 ${name} refusal is logged once with the port's generation`, logs.length === 1 && /generation \d+/.test(logs[0] ?? ""), { logs });
  }

  console.log("[3] retiring one port leaves the port issued after it in service");
  {
    const { ep, touched } = recordingEndpoint();
    const owner = makeOwner(ep, {});
    const first = owner.port();
    owner.retire?.(first);
    const second = owner.port();
    const late = await outcome(() => first.publish.unicast("peer", "late"));
    const current = await outcome(() => second.publish.unicast("peer", "now"));
    check("3a the retired port stays refused after a new one is issued", late instanceof Error, { late: String(late) });
    check("3b the new port is admitted", current === "ok" && touched.filter((t) => t === "unicastAttributed").length === 1, { current: String(current), touched });
  }

  console.log("[4] issuing a new port retires the one before it");
  {
    const { ep } = recordingEndpoint();
    const owner = makeOwner(ep, {});
    const first = owner.port();
    owner.port();
    const late = await outcome(() => first.presence.setActivity("late"));
    check("4a a port superseded by a newer one is refused", late instanceof Error && /retired/.test(late.message), { late: String(late) });
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
}
