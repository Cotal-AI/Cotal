/**
 * The agent's logic modules reach the mesh only through the port their owner hands out. They name no
 * endpoint, delivery handle, connection or JetStream message type, and they import none of the
 * modules that hold credentials or connections. This suite reads each logic module's source and
 * fails on the first such name, so a later change cannot hand the logic a way around its owner.
 *
 * The list of logic modules grows as each one is moved onto the port. A module still on the list
 * below that has not been moved yet fails here, which is the point.
 *
 * Run: pnpm smoke:logic-port-boundary
 */
import { readFileSync } from "node:fs";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();

const LOGIC_MODULES = [
  "agent-inbox.ts",
  "agent-inbox-model.ts",
  "agent-inbox-commits.ts",
  "agent-presence.ts",
  "agent-quiesce.ts",
  "agent-channels.ts",
  "agent-messaging.ts",
  "agent-turns.ts",
  "agent-supervision.ts",
];

/** Types that carry an endpoint, a broker handle or a connection. A `Delivery` the logic holds is
 *  the receipt-backed view its owner builds, so the core type name alone is not one of them. */
const HANDLE_NAMES = /\b(CotalEndpoint|NatsConnection|JsMsg|JetStreamClient|JetStreamManager|AgentManagerCalls)\b|MeshAgent\["(ep|managerCalls)"\]/;
/** Modules that hold credentials or connections. The manager-call module runs the bearer command and
 *  opens its own connection on the credential that returns, so it is one of them. */
const CREDENTIAL_MODULES = /from\s+"[^"]*(@nats-io\/|endpoint-credentials|renewal-overlap|launch-material|agent-bearer|bearer|manager-call)[^"]*"/;

/** Source with comments removed, so a sentence that mentions a type is not a use of it. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

try {
  for (const name of LOGIC_MODULES) {
    const source = code(readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8"));
    const handle = source.match(HANDLE_NAMES);
    const credential = source.match(CREDENTIAL_MODULES);
    check(`${name} names no endpoint, connection or broker handle type`, handle === null, handle?.[0]);
    check(`${name} imports no credential or connection module`, credential === null, credential?.[0]);
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
}
