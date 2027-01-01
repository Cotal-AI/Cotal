/**
 * The agent's logic modules reach the mesh only through the port their owner hands out. They name no
 * endpoint, delivery handle, connection or JetStream message type, and they import none of the
 * modules that hold credentials or connections. This suite reads each logic module's source and
 * fails on the first such name, so a later change cannot hand the logic a way around its owner.
 *
 * The list of logic modules grows as each one is moved onto the port. A module still on the list
 * below that has not been moved yet fails here, which is the point.
 *
 * agent.ts is where the agent is put together, so it creates the endpoint and owns its lifecycle.
 * It may use the endpoint directly only on the lines listed in AGENT_OWNER_SIDE, each with the
 * reason it belongs to the owner. Any other direct use of `this.ep` there fails here with its text.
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
  "recall-walk.ts",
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

/** The direct endpoint uses agent.ts keeps, matched by the trimmed text of the line, and why each
 *  belongs to the owner rather than the logic. */
const AGENT_OWNER_SIDE: Record<string, string> = {
  "() => this.ep,": "credential side: the manager calls hold their own credential",
  "this.ep = new CotalEndpoint({": "lifecycle: the agent creates its endpoint",
  "await checkEventStartup(this.ep, {": "lifecycle: the event plane is checked inside the bind",
  "this.owner = new AgentOwner(this.ep, { log: (msg) => this.log(msg), bound: () => this._connected && this._transportConnected, endpoint: () => this.ep,": "lifecycle: the owner is given the endpoint",
  "const pauseRightsWatch = trackSessionCapabilities(this, this.ep, () => this.managerCalls.clear());": "credential side: track bearer and grant changes for this session",
  'trackChannelAccess(this, this.ep, signal => this.execBearerCmd([...argv, "--channel-access-material"], signal, 12_000), pauseRightsWatch);': "credential side: renew channel access for this session",
  'this.ep.on("error", (e: Error) => this.handleEndpointError(e));': "edge listener",
  'this.ep.on("warning", (e: Error) => this.handleEndpointWarning(e));': "edge listener",
  'this.ep.on("stored-copies-full", (full: { limit: number }) => { this._storedCopiesFull++; this._storedCopiesLimit = full.limit; });': "edge listener",
  'this.ep.on("transport", (e: TransportState) => {': "edge listener",
  'this.ep.on("connection", (e: { connected: boolean }) => {': "edge listener",
  "return this.ep.presenceWriteFailure();": "lifecycle: connection health",
  "return (live ? this.ep.acknowledgementRefusal() : undefined) ?? this.lastConnectionError;": "lifecycle: connection health",
  'if (!this._transportConnected || this.ep.acknowledgementRefusal() !== undefined) return "degraded";': "lifecycle: connection health",
  "const { owner, actor } = this.ep.principal;": "lifecycle: the local consumer claim",
  "if (!this._connected) await this.ep.start();": "lifecycle",
  "await this.ep.stop();": "lifecycle",
  "const presence = this._transportConnected ? this.ep.presenceWriteFailure() : undefined;": "lifecycle: connection health",
  "const served = await openAgentEndpoint(this.ep, this.agentEndpointOptions());": "principal serve: the agent endpoint",
  "const departure = this.inOrder(() => this.ep.stop({ publishOffline }), true);": "lifecycle: ordered shutdown",
  "await this.ep.stop({ publishOffline });": "lifecycle: stop even if the ordered shutdown is delayed",
  "await this.ep.reconnect();": "lifecycle",
  "this.ep.retryNow();": "lifecycle",
  "retryAfterManagerRecovery(): boolean { return wakesAfterManagerRecovery(this, this.settledTurns.values()) && this.ep.retryAfterManagerRecovery(); }": "lifecycle: dial again at once",
  'return awaitEdge(this.ep, "connection", (e) => e?.connected ?? this._connected, timeoutMs);': "edge listener",
};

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
  const agent = code(readFileSync(new URL("../src/agent.ts", import.meta.url), "utf8"));
  for (const line of agent.split("\n").map((l) => l.trim()).filter((l) => /\bthis\.ep\b/.test(l))) {
    check(`agent.ts uses the endpoint directly only on owner-side lines: ${line}`, line in AGENT_OWNER_SIDE, line);
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
}
