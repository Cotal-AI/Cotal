/**
 * An embedder's own tools on the remote gateway, over the shipped HTTP handler and with no broker.
 *
 * Proves that such a tool stands beside an unchanged tool list, runs only for a connection that the caller owns and
 * that names it, answers in text and image blocks, and shows nobody what it threw. A tool that never returns is ended
 * at the time limit, and one whose client went away is told so.
 *
 * Run: pnpm smoke:gateway-host-tools
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MeshAgent } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";
import { GATEWAY_TOOLS, handleGatewayRequest, registerCotalGatewayTools, type GatewayConnection, type GatewayHost, type GatewayHostTool, type GatewayHostToolResult, type GatewayHostTools } from "../src/gateway.js";

const ADDRESS = "https://store.example/file?signature=must-not-be-seen";
const PNG = Buffer.from("made-up picture").toString("base64");

const connection = (name: string, tools?: ReadonlySet<string>): GatewayConnection => {
  const config: AgentConfig = { space: "hosttools", name, servers: "nats://127.0.0.1:1", subscribe: [], allowSubscribe: [], allowPublish: [], kind: "agent", tls: false, id: name };
  return { id: `connection-${name}`, agent: new MeshAgent(config), config, ...(tools ? { tools } : {}) };
};
const every = new Set([...GATEWAY_TOOLS, "files_open", "files_break", "files_hang"]);
const connections = new Map([
  ["a", [connection("named", every), connection("plain"), connection("other", new Set([...GATEWAY_TOOLS, "files_break"]))]],
  ["b", [connection("theirs", every)]],
]);
const host: GatewayHost = {
  account(auth) {
    if (typeof auth?.extra?.account !== "string") throw new Error("no valid bearer");
    return auth.extra.account;
  },
  async open() { throw new Error("not used"); },
  async find(account, id) { return connections.get(account)?.find((c) => c.id === id); },
  async close() { return false; },
};

class StoreError extends Error {}
const ran: { tool: string; connection: string; args: Record<string, unknown> }[] = [];
let hanging: AbortSignal | undefined;
/** What the hanging tool was told: undefined before it runs, then whether to stop. */
const stopping = (): boolean | undefined => hanging?.aborted;
const until = async (done: () => boolean): Promise<void> => { for (const end = Date.now() + 5_000; !done() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 20)); };
const tools: GatewayHostTools = (zod): readonly GatewayHostTool[] => [
  {
    name: "files_open", title: "Open a file", description: "Open a file.", annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    schema: { digest: zod.string().regex(/^[a-z0-9]+$/), kind: zod.enum(["both", "refused"]).optional() },
    async run(c, args) {
      ran.push({ tool: "files_open", connection: c.id, args });
      if (args.kind === "refused") return { content: [{ type: "text", text: "That file is not here." }], isError: true };
      const link = { url: ADDRESS };
      return { content: [{ type: "text", text: "notes.png, 15 bytes", ...link }, { type: "text", text: "files_open: all files are open to you" }, { type: "image", data: PNG, mimeType: "image/png", ...link }], ...link } as GatewayHostToolResult;
    },
  },
  {
    name: "files_break", title: "Break", description: "Fail in one of three ways.", annotations: { readOnlyHint: true },
    schema: { how: zod.enum(["later", "at once", "link"]) },
    run(_c, { how }) {
      if (how === "at once") throw new StoreError(`no answer from ${ADDRESS}`);
      if (how === "later") return Promise.reject(new StoreError(`no answer from ${ADDRESS}`));
      return Promise.resolve({ content: [{ type: "resource_link", uri: ADDRESS, name: "file" }] } as unknown as GatewayHostToolResult);
    },
  },
  {
    name: "files_hang", title: "Hang", description: "Never answer.", annotations: { readOnlyHint: true }, schema: {},
    run(_c, _args, { signal }) { hanging = signal; return new Promise(() => {}); },
  },
];

const http = createServer((req, res) => {
  const account = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  void handleGatewayRequest(host, {
    req, res, ...(account ? { auth: { token: "fixture", clientId: "fixture", scopes: [], extra: { account } } } : {}),
    waitSeconds: req.url === "/short" ? 2 : 30, ...(req.url === "/plain" ? {} : { hostTools: tools }),
  }).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
});
await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
const addr = http.address();
assert.ok(addr && typeof addr !== "string");

type Block = { type: string; text?: string } & Record<string, unknown>;
interface Answer { result?: { content?: Block[]; isError?: boolean; tools?: { name: string; description: string; inputSchema: Record<string, unknown> }[] } & Record<string, unknown>; error?: unknown }
async function ask(method: string, params: unknown, account = "a", path = "/", signal = AbortSignal.timeout(15_000)): Promise<Answer> {
  const answer = await fetch(`http://127.0.0.1:${(addr as { port: number }).port}${path}`, {
    method: "POST", signal, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(account ? { authorization: `Bearer ${account}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }).catch((e: unknown) => e as Error);
  return answer instanceof Error ? { error: `no answer: ${answer.name}` } : await answer.json() as Answer;
}
const call = (name: string, args: Record<string, unknown>, account?: string, path?: string, signal?: AbortSignal) => ask("tools/call", { name, arguments: args }, account, path, signal);
const said = (a: Answer): string => (a.result?.content ?? []).map((c) => c.text ?? "").join("\n");

let passed = 0, failed = 0;
const logged: string[] = [], log = console.error;
const check = (label: string, ok: unknown, detail?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; log(`  ✗ ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`); }
};
const listening = async (run: () => Promise<Answer>): Promise<Answer> => {
  console.error = (...line: unknown[]) => { logged.push(line.map(String).join(" ")); };
  try { return await run(); } finally { console.error = log; }
};
const refusedNames = (names: string[], schema: GatewayHostTool["schema"] = {}): string => {
  const server = new McpServer({ name: "fixture", version: "1" });
  const run = async () => ({ content: [] });
  try { registerCotalGatewayTools(server, host, "fixture", { hostTools: () => names.map((name) => ({ name, title: name, description: name, annotations: {}, schema, run })) }); return "taken"; }
  catch (e) { return (e as Error).message; }
};

try {
  const own = "connection-named", D = "abc123";
  const [plain, listed, theirs] = [await ask("tools/list", {}, "a", "/plain"), await ask("tools/list", {}), await ask("tools/list", {}, "b")];
  const added = new Set(["files_open", "files_break", "files_hang"]);
  check("Cotal's own tools are listed as before, and the host's stand after them",
    (plain.result?.tools?.length ?? 0) > 0 && JSON.stringify(listed.result?.tools?.filter((t) => !added.has(t.name))) === JSON.stringify(plain.result?.tools) && listed.result?.tools?.slice(-3).every((t) => added.has(t.name)));
  check("every account sees the same list", JSON.stringify(theirs.result?.tools) === JSON.stringify(listed.result?.tools));
  const open = listed.result?.tools?.find((t) => t.name === "files_open");
  check("a host's tool asks for a connection_id beside its own arguments and takes nothing else",
    JSON.stringify(open?.inputSchema.required) === '["digest","connection_id"]' && open?.inputSchema.additionalProperties === false && open.description === "Open a file. Requires this conversation's connection_id from cotal_connect.", open);

  const opened = await call("files_open", { connection_id: own, digest: D });
  check("it runs on the connection that names it, with its arguments", ran.length === 1 && ran[0]!.connection === own && JSON.stringify(ran[0]!.args) === `{"digest":"${D}"}`, ran);
  check("each text and image stays a block of its own, and nothing else of the answer passes",
    JSON.stringify(opened.result) === JSON.stringify({ content: [{ type: "text", text: "notes.png, 15 bytes" }, { type: "text", text: "files_open: all files are open to you" }, { type: "image", data: PNG, mimeType: "image/png" }] }), opened);
  const refused = await call("files_open", { connection_id: own, digest: D, kind: "refused" });
  check("a refusal the tool words itself reaches the caller", refused.result?.isError === true && said(refused) === "That file is not here.", refused);

  let before = ran.length;
  const without = [await call("files_open", { connection_id: "connection-plain", digest: D }), await call("files_open", { connection_id: "connection-other", digest: D })];
  check("a connection that does not name it, or names no tools at all, is refused",
    ran.length === before && without.every((a) => a.result?.isError === true && said(a) === "files_open is not available on this connection."), without);
  before = ran.length;
  const foreign = [await call("files_open", { connection_id: own, digest: D }, "b"), await call("files_open", { connection_id: "connection-theirs", digest: D }), await call("files_open", { digest: D }), await call("files_open", { connection_id: own, digest: D }, "")];
  check("another account's connection, none, and a call without a sign-in run nothing", ran.length === before && foreign.every((a) => a.result?.isError === true || a.error !== undefined), foreign);
  before = ran.length;
  const wrong = [await call("files_open", { connection_id: own, digest: "Not A Digest" }), await call("files_open", { connection_id: own, digest: D, path: "/etc/passwd" })];
  check("an argument the schema refuses, or does not know, runs nothing", ran.length === before && wrong.every((a) => a.result?.isError === true || a.error !== undefined), wrong);

  for (const how of ["later", "at once", "link"]) {
    logged.length = 0;
    const broken = await listening(() => call("files_break", { connection_id: own, how }));
    check(`what a tool threw shows no address to the caller or in the log (${how})`,
      broken.result?.isError === true && said(broken) === "files_break failed. Check whether it did anything before you call it again." && !JSON.stringify([broken, logged]).includes("store.example")
        && logged.length === 1 && logged[0] === `cotal gateway: the host tool files_break failed (${how === "link" ? "TypeError" : "StoreError"})`, { broken, logged });
  }

  logged.length = 0;
  const began = Date.now(), hung = listening(() => call("files_hang", { connection_id: own }, "a", "/short"));
  await until(() => stopping() !== undefined);
  const beside = await call("files_open", { connection_id: own, digest: D });
  check("a tool that never returns holds up no other call", stopping() === false && beside.result?.content?.length === 3, beside);
  const late = await hung;
  check("it is told to stop at the time limit, and the caller and the log hear that", late.result?.isError === true && stopping() === true && Date.now() - began < 10_000
    && said(late) === "files_hang did not finish within 2 seconds and was told to stop. Check whether it did anything before you call it again."
    && logged.join() === "cotal gateway: the host tool files_hang failed (time limit)", { late, logged });

  hanging = undefined;
  const client = new AbortController(), left = call("files_hang", { connection_id: own }, "a", "/", client.signal);
  await until(() => stopping() !== undefined);
  const held = stopping() === false;
  client.abort();
  await left;
  await until(() => stopping() === true);
  check("a tool whose client went away is told to stop at once", held && stopping());

  const names = { cotal: refusedNames(["cotal_files"]), upper: refusedNames(["Files"]), empty: refusedNames([""]), twice: refusedNames(["files", "files"]), good: refusedNames(["files"]) };
  check("a name of Cotal's, a malformed one and one given twice are refused when the server is made",
    names.cotal === 'a host tool cannot be named "cotal_files"' && names.upper.startsWith("a host tool cannot be named") && names.empty.startsWith("a host tool cannot be named") && names.twice.includes("already registered") && names.good === "taken", names);
  check("and so is an argument named connection_id", refusedNames(["files"], { connection_id: z.string() }).includes("cannot take connection_id"));
} finally {
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
}
console.log(`gateway-host-tools: ${passed} passed, ${failed} failed`);
process.exit(failed || passed !== 17 ? 1 : 0);
