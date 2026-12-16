/**
 * A connector's event plane reaches the agent through `MeshAgent.eventPlane`: the agent's principal
 * and the event emitter's surface, nothing more. The agent exposes no `port`, and nothing reachable
 * from `eventPlane` leads to the endpoint or to the agent's full logic port. Both members are gated
 * by the port's generation, so a retired port's event plane refuses them.
 *
 * The agent is built and never connected. No broker is needed.
 *
 * Run: pnpm smoke:agent-event-plane
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { MeshAgent } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";
import * as pkg from "../src/index.js";

const { check, finish } = createSuite();

const cfg: AgentConfig = {
  space: "eventplane", name: "Otto", role: "generalist", servers: "nats://127.0.0.1:1",
  subscribe: [], allowSubscribe: [], allowPublish: [], kind: "agent", tls: false, id: "otto_agent",
};

type Plane = { principal?: () => unknown; events?: () => Record<string, unknown> };
type Inside = { ep: unknown; logicPort: unknown; owner: { retire(port: unknown): void } };

/** Every object reachable from `root` through own keys, getters read and zero-argument members called. */
function reachable(root: unknown): Set<unknown> {
  const seen = new Set<unknown>();
  const walk = (value: unknown, depth: number): void => {
    if (value === null || (typeof value !== "object" && typeof value !== "function") || depth > 4 || seen.has(value)) return;
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      let next: unknown;
      try { next = (value as Record<PropertyKey, unknown>)[key]; } catch { continue; }
      walk(next, depth + 1);
      if (typeof next === "function" && next.length === 0) {
        try {
          const out = (next as () => unknown).call(value);
          if (out instanceof Promise) out.catch(() => {});
          else walk(out, depth + 1);
        } catch { /* a member that needs a connection */ }
      }
    }
  };
  walk(root, 0);
  return seen;
}

const agent = new MeshAgent(cfg);
agent.on("error", () => {});
const inside = agent as unknown as Inside;

try {
  console.log("[1] the agent exposes its event plane and no port");
  const plane = (agent as unknown as { eventPlane?: Plane }).eventPlane;
  check("1a MeshAgent has no port member", !("port" in agent));
  check("1b eventPlane is an object", typeof plane === "object" && plane !== null);
  const members = plane ? Object.keys(plane).sort() : [];
  check("1c eventPlane has exactly principal and events", members.join() === "events,principal", members);

  console.log("[2] its members answer through the port");
  const principal = plane?.principal?.();
  check("2a principal() is the endpoint's principal", JSON.stringify(principal) === JSON.stringify((inside.ep as { principal: unknown }).principal), principal);
  const surface = plane?.events?.();
  check("2b events() hands out the emitter's surface", surface !== undefined && typeof surface.multicastExpecting === "function" && typeof surface.encodedSize === "function");

  console.log("[3] nothing reachable from eventPlane is the endpoint or the full port");
  const seen = reachable(plane);
  check("3a the walk reached the plane's members", plane !== undefined && seen.size > 3, seen.size);
  check("3b the endpoint is not reachable", !seen.has(inside.ep));
  check("3c the full logic port is not reachable", !seen.has(inside.logicPort));

  console.log("[4] the package does not export a way to the full port");
  check("4a index exports no logicPortOf", !("logicPortOf" in pkg));

  console.log("[5] a retired port's event plane refuses both members");
  inside.owner.retire(inside.logicPort);
  const refused = (use: (() => unknown) | undefined): boolean => {
    if (!use) return false;
    try { use(); return false; } catch (e) { return /retired/.test((e as Error).message); }
  };
  check("5a principal() is refused", refused(plane?.principal));
  check("5b events() is refused", refused(plane?.events));
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
  process.exit();
}
