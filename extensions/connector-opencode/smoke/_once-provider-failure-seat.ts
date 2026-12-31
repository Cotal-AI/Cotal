// A real plugin and mesh seat for the Manager's once smoke, hosted by a synthetic OpenCode server.
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { bootPlugin, bootPlugin2, deliverPrompt, disposeInProcess, fakeOpenCode2Context } from "./_boot-plugin.js";

const line = process.argv[2];
if (line !== "1x" && line !== "2x") throw new Error("expected 1x or 2x");
const sessionID = "ses_once_provider_failure";
const ctx = fakeOpenCode2Context();
const subscribe = ctx.event.subscribe.bind(ctx.event);
ctx.event.subscribe = ((opts?: { signal?: AbortSignal }) => {
  opts?.signal?.addEventListener("abort", () => ctx.end(), { once: true });
  return subscribe(opts as never);
}) as typeof ctx.event.subscribe;

let hooks: Awaited<ReturnType<typeof bootPlugin>> | undefined;
let dispose: Awaited<ReturnType<typeof bootPlugin2>>;
let submitted = false;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (req.method === "POST" && req.url === "/session") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: sessionID }));
  } else if (req.method === "POST" && req.url === "/api/session") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: sessionID } }));
  } else if (req.method === "POST" && req.url === `/session/${sessionID}/prompt_async`) {
    res.writeHead(204).end();
    submitted = true;
  } else if (req.method === "POST" && req.url === `/api/session/${sessionID}/prompt`) {
    res.writeHead(204).end();
    deliverPrompt(sessionID, JSON.parse(Buffer.concat(chunks).toString()));
    submitted = true;
  } else if (req.method === "GET" && req.url === `/session/${sessionID}/message`) {
    res.writeHead(200, { "content-type": "application/json" }).end("[]");
  } else res.writeHead(404).end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("fixture server needs a TCP port");
process.env.COTAL_OPENCODE_SERVER_URL = `http://127.0.0.1:${address.port}`;
process.env.OPENCODE_SERVER_PASSWORD = "test-secret";
if (line === "1x") hooks = await bootPlugin();
else dispose = await bootPlugin2(ctx);

const stop = () => {
  if (hooks) void disposeInProcess(hooks).finally(() => process.exit(0));
  else void Promise.resolve(dispose?.()).finally(() => server.close());
};
process.once("SIGTERM", stop);
process.once("SIGHUP", stop);

const registry = globalThis as Record<symbol, { handoffs: Map<string, { state: string }> }>;
const confirmed = () => [...(registry[Symbol.for("cotal.once-handoff")]?.handoffs ?? [])]
  .some(([id, handoff]) => id.startsWith(`${process.env.COTAL_LIFECYCLE_UID}:`) && handoff.state === "confirmed");
const deadline = Date.now() + 15_000;
while ((!submitted || !confirmed()) && Date.now() < deadline) await wait(25);
if (!submitted || !confirmed()) throw new Error("fixture never confirmed the once handoff");

const message = "credential concurrency limit reached";
const body = JSON.stringify({ error: { code: "credential_concurrency_limit", message, retryable: true } });
if (hooks) {
  const event = (type: string, properties: object) => hooks!.event!({ event: { type, properties: { sessionID, ...properties } } } as never);
  await event("session.status", { status: { type: "busy" } });
  await event("session.status", { status: { type: "idle" } });
  await event("session.error", { error: { name: "APIError", data: { statusCode: 429, message, isRetryable: true, responseBody: body } } });
  await event("session.idle", {});
} else {
  ctx.feed({ type: "session.execution.failed", data: { sessionID, error: { type: "provider.rate-limit", status: 429, message, response: { body } } }, durable: { aggregateID: sessionID, seq: 1 } });
}
