import type { Msg, NatsConnection } from "@nats-io/transport-node";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AGENT_CLUSTER, AGENT_CONTRACTS, AGENT_ENDPOINT, AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA } from "../src/agent-endpoint.js";
import { buildPrincipalRequest } from "../src/endpoint-call.js";
import { parseEndpointReply, type EndpointReply } from "../src/endpoint-envelope.js";
import { servePrincipalRoute } from "../src/endpoint-serve.js";
import { compileContract } from "../src/schema-profile.js";

const { check, finish } = createSuite();
const command = "native-controls";
const current = AGENT_CONTRACTS[command]!;
const legacy = { input: current.input, output: compileContract({ root: AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA }) };
const principal = { owner: "u_alice", actor: "coder", uid: "a".repeat(26), runtimeId: "runtime-fixture" };
const caller = { owner: principal.owner, actor: "web", uid: "b".repeat(26) };
const row = { id: "f".repeat(16), title: "Fixture server", scope: "profile", origin: "configured", transport: "http", connection: "disabled" };
const page = (actions: unknown[]) => ({ runtime: { id: principal.runtimeId, startedAt: 1 }, kind: "mcp", revision: "x".repeat(16), items: [{ ...row, actions }] });
const plain = { action: "mcp-remove", availability: "enabled" };
const annotated = { ...plain, persistence: "session" };
const plainEnable = { action: "mcp-enable", availability: "locked", reason: "Managed server" };
const saved = { ...plainEnable, persistence: "saved" };
check("the old closed schema rejects persistence and the new one accepts both values or omission",
  legacy.output.closureDigest !== current.output.closureDigest && legacy.output.validate(page([plain])) &&
  !legacy.output.validate(page([annotated])) && current.output.validate(page([plain])) &&
  current.output.validate(page([annotated, saved])));
check("the new closed schema refuses unknown metadata and persistence on another action",
  !current.output.validate(page([{ ...annotated, persistence: "unknown" }])) &&
  !current.output.validate(page([{ ...annotated, action: "mcp-reconnect" }])));

let receive!: (err: null, msg: Pick<Msg, "subject" | "data">) => void;
let answer!: (value: EndpointReply) => void;
let reads = 0;
const broker = {
  subscribe(_filter: string, opts: { callback: typeof receive }) { receive = opts.callback; return { async drain() {} }; },
  async flush() {},
  async closed() {},
  publish(_subject: string, bytes: Uint8Array) { answer(parseEndpointReply(JSON.parse(new TextDecoder().decode(bytes)))); },
} as unknown as NatsConnection;
const serving = servePrincipalRoute(broker, "fixture", principal, { endpoint: AGENT_ENDPOINT, cluster: AGENT_CLUSTER,
  handlers: AGENT_CLUSTER.commands.map(({ name }) => ({ command: name, contract: AGENT_CONTRACTS[name]!, handler: () => { reads++; return page([annotated, saved]); } })),
});
await serving.ready;
async function call(contract: typeof legacy, outputDigest?: string): Promise<EndpointReply> {
  const request = buildPrincipalRequest("fixture", { principal, authority: "owner" }, {
    endpoint: AGENT_ENDPOINT, command, contract, caller, name: "Web", args: { runtimeId: principal.runtimeId, kind: "mcp" },
  }, { deadlineMs: 2000 });
  const body = JSON.parse(new TextDecoder().decode(request.body));
  if (outputDigest !== undefined) body.op.outputDigest = outputDigest;
  return new Promise(resolve => {
    answer = resolve;
    receive(null, { subject: request.subject, data: new TextEncoder().encode(JSON.stringify(body)) });
  });
}
const oldReply = await call(legacy);
check("a legacy pin receives the same output bytes as the unannotated page on the old contract",
  oldReply.ok && legacy.output.validate(oldReply.data) && JSON.stringify(oldReply.data) === JSON.stringify(page([plain, plainEnable])));
const newReply = await call(current);
check("the current pin receives the annotated offers",
  newReply.ok && current.output.validate(newReply.data) && JSON.stringify(newReply.data).includes('"persistence":"saved"'));
const mismatch = await call(current, `sha256:${"c".repeat(64)}`);
check("an unknown output pin is refused before dispatch", !mismatch.ok && mismatch.error.code === "contract-mismatch" && reads === 2);
await serving.stop();
finish();
