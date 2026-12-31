/**
 * The sealed `mcp-change` path through the real principal-route pipeline (SPEC 13.22, revision 17),
 * over a fake broker: a refusal, a cast, a reply that cannot be published and a caller's own schema
 * refusal each carry only the fixed detail, and the canary in the request reaches no reply and no log.
 * Each case runs beside its control: the same path for an ordinary command keeps its own text.
 *
 * Run: pnpm smoke:mcp-change-sealed
 */
import { isIP } from "node:net";
import type { Msg, NatsConnection } from "@nats-io/transport-node";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AGENT_CLUSTER, AGENT_CONTRACTS, AGENT_ENDPOINT, AGENT_MCP_CHANGE_DETAIL } from "../src/agent-endpoint.js";
import { protectedBroker, protectedConnection } from "../src/broker-protected.js";
import { buildPrincipalRequest, epPrincipalCall } from "../src/endpoint-call.js";
import { EpEnvelopeError, parseEndpointReply, type EndpointReply } from "../src/endpoint-envelope.js";
import { servePrincipalRoute } from "../src/endpoint-serve.js";

const { check, finish } = createSuite();
const CANARY = "canary-7f3c1e9a-not-a-secret";
const principal = { owner: "u_alice", actor: "coder", uid: "a".repeat(26), runtimeId: "runtime-fixture" };
const caller = { owner: principal.owner, actor: "web", uid: "b".repeat(26) };
const mcpArgs = {
  runtimeId: principal.runtimeId, key: "k".repeat(16), templates: "t".repeat(16), op: "create", persistence: "session",
  definition: { name: "docs", server: { transport: "http", url: "https://mcp.example.test/x", headers: { Authorization: { value: `Bearer ${CANARY}` } } } },
};

let receive!: (err: null, msg: Pick<Msg, "subject" | "data">) => void;
let answers: EndpointReply[] = [];
let refusePublish = false;
const logged: string[] = [];
const origError = console.error;
console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
let liveServer = "127.0.0.1:4222";
let liveInfo: { max_payload: number; tls_required?: boolean } = { max_payload: 1024 * 1024 };
let liveEncrypted: boolean | undefined = false;
const broker = {
  get info() { return liveInfo; },
  getServer() { return liveServer; },
  get protocol() { return { transport: liveEncrypted === undefined ? {} : { isEncrypted: () => liveEncrypted } }; },
  subscribe(_filter: string, opts: { callback: typeof receive }) { receive = opts.callback; return { async drain() {} }; },
  status() { return { stop() {}, async *[Symbol.asyncIterator]() {} }; },
  async flush() {},
  async closed() {},
  publish(_subject: string, data: Uint8Array) {
    const reply = parseEndpointReply(JSON.parse(new TextDecoder().decode(data)));
    if (refusePublish && reply.ok) throw new Error(`publish refused ${CANARY}`);
    answers.push(reply);
  },
} as unknown as NatsConnection;
let handlerThrows = true;
const serving = servePrincipalRoute(broker, "fixture", principal, { endpoint: AGENT_ENDPOINT, cluster: AGENT_CLUSTER,
  handlers: AGENT_CLUSTER.commands.map(({ name }) => ({ command: name, contract: AGENT_CONTRACTS[name]!, handler: () => {
    if (handlerThrows) throw new Error(`handler failed on ${CANARY}`);
    return name === "mcp-change" ? { runtime: { id: principal.runtimeId, startedAt: 1 }, key: "k".repeat(16), state: { status: "applied" } } : { runtime: { id: principal.runtimeId, startedAt: 1 }, seq: 0, open: [], closed: [] };
  } })),
});
await serving.ready;
const flush = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
async function send(command: string, args: unknown, mutate?: (body: Record<string, unknown>) => void): Promise<EndpointReply | undefined> {
  const request = buildPrincipalRequest("fixture", { principal, authority: "owner" }, {
    endpoint: AGENT_ENDPOINT, command, contract: AGENT_CONTRACTS[command]!, caller, name: "Web", args: args as Record<string, unknown>,
  }, { deadlineMs: 2000 });
  const body = JSON.parse(new TextDecoder().decode(request.body)) as Record<string, unknown>;
  mutate?.(body);
  answers = [];
  receive(null, { subject: request.subject, data: new TextEncoder().encode(JSON.stringify(body)) });
  await flush();
  return answers[0];
}
const sealed = (r: EndpointReply | undefined, reason: string) =>
  !!r && !r.ok && r.error.message === `refused (${reason})` && r.error.details?.length === 1 && r.error.details[0]!.kind === AGENT_MCP_CHANGE_DETAIL
  && r.error.details[0]!.reason === reason && !JSON.stringify(r).includes(CANARY);

const thrown = await send("mcp-change", mcpArgs);
const control = await send("prompts", {});
check("a handler's own error on mcp-change is sealed (control: the same error on prompts keeps its text)",
  sealed(thrown, "internal") && !!control && !control.ok && control.error.message.includes("handler failed"), { thrown, control });

const cast = await send("mcp-change", mcpArgs, (b) => { b.replyExpected = false; });
const castControl = await send("prompts", {}, (b) => { b.replyExpected = false; });
check("a cast to mcp-change is refused and answered with the fixed detail, and the log names no value (control: a cast to prompts stays silent)",
  sealed(cast, "envelope") && cast?.error?.outcome === "not-executed" && castControl === undefined
  && logged.some((l) => l.includes("sealed command agent.mcp-change")) && !logged.some((l) => l.includes(CANARY)), { cast, castControl, logged });

handlerThrows = false;
refusePublish = true;
const unpublished = await send("mcp-change", mcpArgs);
refusePublish = false;
check("a reply the broker refuses to publish is replaced by a sealed refusal with no broker text",
  sealed(unpublished, "internal") && unpublished?.error?.code === "resource-exhausted", unpublished);

// The undeclared property is added to the built envelope only, so the caller's own schema check never
// sees it and the cell measures the agent's seal.
const extra = await send("mcp-change", mcpArgs, (b) => { (b.args as Record<string, unknown>)[`y${CANARY}`] = 1; });
check("an undeclared property is refused schema, and its name is not echoed", sealed(extra, "schema"), extra);

let local: unknown;
try {
  buildPrincipalRequest("fixture", { principal, authority: "owner" }, {
    endpoint: AGENT_ENDPOINT, command: "mcp-change", contract: AGENT_CONTRACTS["mcp-change"]!, caller, name: "Web", args: { ...mcpArgs, [`z${CANARY}`]: 1 },
  }, { deadlineMs: 2000 });
} catch (e) { local = e; }
let localControl: unknown;
try {
  buildPrincipalRequest("fixture", { principal, authority: "owner" }, {
    endpoint: AGENT_ENDPOINT, command: "prompt", contract: AGENT_CONTRACTS.prompt!, caller, name: "Web", args: { id: "a".repeat(26), zextra: 1 },
  }, { deadlineMs: 2000 });
} catch (e) { localControl = e; }
check("the caller's own schema refusal of mcp-change names the rule only (control: an ordinary command still names the property)",
  local instanceof EpEnvelopeError && local.message === "refused (schema)" && !JSON.stringify({ m: local.message, d: local.details }).includes(CANARY)
  && localControl instanceof EpEnvelopeError && JSON.stringify(localControl.details ?? []).includes("zextra"), { local, localControl });

check("the configured-list rule: a remote plaintext broker is not protected, the same broker over TLS and a loopback one are",
  !protectedBroker("nats://broker.example.test:4222", false) && protectedBroker("nats://broker.example.test:4222", true) && protectedBroker("nats://127.0.0.1:4222", false));
const hosts = ["127.0.0.0", "127.9.8.7", "127.255.255.255", "127.0.0.256", "127.0.0.01", "127.0.0", "127.0.0.1.2", "127.0.0.1.example.test", "127.evil.test", "128.0.0.1", "10.127.0.1", "0177.0.0.1"];
const wrong = hosts.filter(host => protectedBroker(`nats://${host}:4222`, false) !== (isIP(host) === 4 && host.startsWith("127.")));
check("an IPv4 host counts as loopback only as a full address in 127.0.0.0/8, as Node reads it", wrong.length === 0, wrong);

// The live connection decides, not the configured list: NATS can reconnect to an advertised peer.
// The agent's configured list here is loopback, so the remote server below stands for a gossiped one.
liveServer = "10.1.2.3:4222";
const remote = await send("mcp-change", mcpArgs);
liveInfo = { ...liveInfo, tls_required: true };
const infoOnly = await send("mcp-change", mcpArgs);
liveInfo = { max_payload: 1024 * 1024 };
liveEncrypted = true;
const remoteTls = await send("mcp-change", mcpArgs);
liveEncrypted = undefined;
const unreadable = await send("mcp-change", mcpArgs);
liveEncrypted = false;
liveServer = "127.0.0.1:4222";
const loopPlain = await send("mcp-change", mcpArgs);
check("the agent refuses mcp-change on a remote plaintext server reached by reconnect, on INFO tls_required alone, and when the transport cannot be read (control: an encrypted transport to that server, and loopback plaintext, reach the handler)",
  sealed(remote, "transport") && remote?.error?.outcome === "not-executed" && sealed(infoOnly, "transport") && sealed(unreadable, "transport")
  && !!remoteTls && remoteTls.ok && !!loopPlain && loopPlain.ok, { remote, infoOnly, unreadable, remoteTls: remoteTls?.ok, loopPlain: loopPlain?.ok });
/** A live connection as the vendored client shows it: `host:port` with no scheme, and the transport behind its protocol handler. */
const live = (server: string, transport?: unknown) => ({ getServer: () => server, ...(transport === undefined ? {} : { protocol: { transport } }) });
check("protectedConnection: a wss WebSocket or a TLSSocket to a remote with no tls_required is protected; loopback plaintext is protected",
  protectedConnection(live("broker.example.test:443", { isEncrypted: () => true }))
  && protectedConnection(live("10.1.2.3:4222", { isEncrypted: () => true }))
  && protectedConnection(live("127.0.0.1:4222", { isEncrypted: () => false })) && protectedConnection(live("[::1]:4222")));
check("protectedConnection refuses a plaintext remote, INFO alone, an unreadable transport, a throwing one and a closed connection",
  !protectedConnection(live("10.1.2.3:4222", { isEncrypted: () => false }))
  && !protectedConnection({ ...live("10.1.2.3:4222", { isEncrypted: () => false }), info: { tls_required: true } } as never)
  && !protectedConnection(live("10.1.2.3:4222", {})) && !protectedConnection(live("10.1.2.3:4222", { isEncrypted: () => { throw new Error("gone"); } }))
  && !protectedConnection(live("10.1.2.3:4222", { isEncrypted: () => "yes" })) && !protectedConnection(undefined)
  && !protectedConnection({ getServer: () => { throw new Error("closed"); } }) && !protectedConnection(live("wss://127.0.0.1.example.test:443")));

// The caller's check sits in epPrincipalCall, which every caller passes through.
const callerNc = (server: string, encryptedSocket?: boolean) => ({
  getServer: () => server, info: { max_payload: 1024 * 1024 },
  ...(encryptedSocket === undefined ? {} : { protocol: { transport: { isEncrypted: () => encryptedSocket } } }),
  subscribe: () => { throw new Error("subscribed"); }, publish: () => { throw new Error(`published ${CANARY}`); },
} as unknown as NatsConnection);
const sendFrom = async (nc: NatsConnection, args: unknown) => epPrincipalCall(nc, "fixture", { principal, authority: "owner" },
  { endpoint: AGENT_ENDPOINT, command: "mcp-change", contract: AGENT_CONTRACTS["mcp-change"]!, caller, name: "Web", args: args as Record<string, unknown> },
  { deadlineMs: 2000 }).then(() => "sent", (e: unknown) => e);
const plain = await sendFrom(callerNc("10.1.2.3:4222", false), mcpArgs);
const blind = await sendFrom(callerNc("10.1.2.3:4222"), mcpArgs);
const loop = await sendFrom(callerNc("127.0.0.1:4222", false), mcpArgs);
const wss = await sendFrom(callerNc("broker.example.test:443", true), mcpArgs);
check("the caller refuses before it sends on a remote plaintext connection and on one whose transport cannot be read; control: loopback plaintext and an encrypted remote go on to send (and the fake refuses the publish)",
  plain instanceof EpEnvelopeError && plain.message === "refused (transport)" && plain.outcome === "not-executed"
  && blind instanceof EpEnvelopeError && blind.message === "refused (transport)"
  && loop instanceof EpEnvelopeError && loop.message === "refused (internal)" && !JSON.stringify({ m: loop.message, d: loop.details }).includes(CANARY)
  && wss instanceof EpEnvelopeError && wss.message === "refused (internal)", { plain, blind, loop, wss });
const big = await sendFrom(callerNc("127.0.0.1:4222"), { ...mcpArgs, definition: { ...mcpArgs.definition, server: { transport: "stdio", command: "srv", args: Array.from({ length: 60 }, () => "x".repeat(450)) } } });
check("the caller measures the 24 KiB limit before it sends, with fixed text", big instanceof EpEnvelopeError && big.message === "refused (envelope)", big);

console.error = origError;
await serving.stop();
finish();
