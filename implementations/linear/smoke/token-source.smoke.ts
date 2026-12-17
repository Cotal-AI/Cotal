/**
 * A Linear upstream whose bearer comes from a caller-supplied token source, against a loopback
 * stand-in for the Linear MCP server (no network, no account record, no token file for the source).
 * The account is `{ name, mode, auth: "source", tokenSource }`, where `tokenSource` returns the token
 * or a promise of it:
 *
 *  - the stand-in sees exactly the source's bearer, on the mode's own path;
 *  - the source is asked again for every call, so a rotated value is used by the next call;
 *  - a source that throws, rejects, returns nothing, an empty or blank string, a string with
 *    whitespace inside, or a value that is not a string fails that call closed before dispatch with one
 *    fixed sentence: the stand-in receives no request and the reply holds no text from the source;
 *  - a source that fails after a good call refuses only that call, and the next call goes through;
 *  - the bearer is scrubbed from an upstream error that echoes it;
 *  - a token-file account behaves as it did, and `linearCommandDefs` answers over either kind.
 *
 * Run: pnpm smoke:linear-token-source   (needs `pnpm build` of core and workspace first)
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mock } from "node:test";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { LinearAccount } from "../src/account.js";
import type { LinearUpstream as Upstream } from "../src/upstream.js";

// Every file this run touches lives under a throwaway home.
const home = mkdtempSync(join(tmpdir(), "linear-token-source-"));
process.env.COTAL_HOME = join(home, "cotal");
process.env.HOME = home;
const { LinearUpstream, DEFAULT_LIMITS } = await import("../src/upstream.js");
const { linearCommandDefs } = await import("../src/contract.js");
const { LINEAR_MCP_ORIGIN } = await import("../src/origin.js");

const { check, finish, passed, failed } = createSuite();

const requests: Array<{ path: string; method: string; authorization: string | undefined }> = [];
let resume: (() => Promise<void>) | undefined;
let resumeRequests = 0;
let refusedResume = false;
const server = createServer(async (req, res) => {
  if (req.headers["last-event-id"] === "after-discovery") resumeRequests++;
  const path = new URL(req.url ?? "/", "http://local").pathname;
  requests.push({ path, method: req.method ?? "", authorization: req.headers.authorization });
  if (req.method !== "POST") { res.writeHead(req.method === "DELETE" ? 200 : 405).end(); return; }
  let body = "";
  for await (const part of req) body += part;
  const m = JSON.parse(body) as { id?: number; method: string; params?: { name?: string; protocolVersion?: string } };
  if (m.id === undefined) { res.writeHead(202).end(); return; }
  const json = (data: unknown): void => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
  const rpc = (result: unknown): void => json({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") return rpc({ protocolVersion: m.params?.protocolVersion, serverInfo: { name: "local-stand-in", version: "1" }, capabilities: { tools: {} } });
  if (m.method === "tools/list" && req.headers.authorization === "Bearer discovery-fixture") {
    return rpc({ tools: [{ name: "echo", description: "description: discovery-fixture", inputSchema: { type: "object" } }] });
  }
  if (m.method === "tools/list") return rpc({ tools: ["echo", "leak"].map((name) => ({ name, inputSchema: { type: "object" } })) });
  if (m.method === "tools/call" && resume && req.headers.authorization === "Bearer next-fixture") {
    try { await resume(); } catch (e) { refusedResume = e instanceof Error && e.message === SENTENCE; }
  }
  if (m.method === "tools/call" && m.params?.name === "echo" && req.headers.authorization === "Bearer x-77") {
    return rpc({ content: [{ type: "text", text: "echo: x-77" }] });
  }
  if (m.method === "tools/call" && m.params?.name === "leak") {
    // A server echoing the bearer it received as an error-data key, not a value.
    const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    return json({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "failed", data: { [bearer]: "diagnostic" } } });
  }
  if (m.method === "tools/call") return rpc({ content: [{ type: "text", text: "positive-control" }] });
  res.writeHead(400).end();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("no listening address");
const local = `http://127.0.0.1:${address.port}`;

// The client only ever dials the pinned origin; this run maps that origin onto the stand-in.
const nativeFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const logical = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
  if (logical.origin !== LINEAR_MCP_ORIGIN) throw new Error(`unexpected origin ${logical.origin}`);
  return nativeFetch(local + logical.pathname + logical.search, init);
};

const SENTENCE = "the Linear token source did not supply one usable token";
const limits = { ...DEFAULT_LIMITS, maxTimeoutMs: 2000, defaultTimeoutMs: 2000 };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const settle = <T>(p: Promise<T>): Promise<{ value: T } | { error: string }> =>
  p.then((value) => ({ value }), (error: unknown) => ({ error: error instanceof Error ? error.name : "error" }));
type Account = ConstructorParameters<typeof LinearUpstream>[0];
const sourceAccount = (mode: "write" | "readonly", tokenSource: () => string | Promise<string>): Account =>
  ({ name: "source-fixture", mode, auth: "source", tokenSource });
const posts = () => requests.filter((r) => r.method === "POST");

async function withUpstream<T>(account: Account, fn: (u: Upstream) => Promise<T>): Promise<T> {
  const u = new LinearUpstream(account, limits);
  try { return await fn(u); } finally { await u.close(1000); }
}

const tokenFile = join(home, "file.token");
writeFileSync(tokenFile, "tok-file-1\n", { mode: 0o600 });
const fileAccount = { name: "file-control", mode: "write", auth: "token", tokenFile } as LinearAccount;

try {
  // A source upstream reaches the stand-in with that bearer, on the mode's own path.
  requests.length = 0;
  await withUpstream(sourceAccount("write", () => "tok-one"), async (u) => {
    const reply = await u.callTool({ name: "echo" });
    check("a source upstream's call reaches the stand-in and returns its result", reply.kind === "result", reply);
    check("every request the stand-in saw carried the source's bearer", requests.length > 0 && requests.every((r) => r.authorization === "Bearer tok-one"), requests);
    check("write mode keeps its own path", requests.length > 0 && requests.every((r) => r.path === "/mcp"), requests);
  });
  requests.length = 0;
  await withUpstream(sourceAccount("readonly", () => "tok-one"), async (u) => {
    await u.callTool({ name: "echo" });
    check("readonly mode keeps its own path with a source", requests.length > 0 && requests.every((r) => r.path === "/mcp/readonly" && r.authorization === "Bearer tok-one"), requests);
  });

  // The source is asked for every call, so a rotated value is used by the next call.
  let value = "tok-rot-1";
  let uses = 0;
  await withUpstream(sourceAccount("write", async () => { uses++; return value; }), async (u) => {
    const first = await u.callTool({ name: "echo" });
    check("rotation: the first call returns its result", first.kind === "result", first);
    await sleep(100);
    const usesAfterFirst = uses;
    value = "tok-rot-2";
    requests.length = 0;
    const second = await u.callTool({ name: "echo" });
    check("a rotated source value is used by the next call", second.kind === "result" && posts().length > 0 && posts().every((r) => r.authorization === "Bearer tok-rot-2"), requests);
    check("the source was asked again for that call", uses > usesAfterFirst, { uses, usesAfterFirst });
  });

  // Keep the opening SDK context alive past discovery. Resume a stream in that context
  // while a different operation is waiting for its own HTTP response.
  const start = StreamableHTTPClientTransport.prototype.start;
  const hook = mock.method(StreamableHTTPClientTransport.prototype, "start", function (this: StreamableHTTPClientTransport) {
    resume = AsyncLocalStorage.bind(() => this.resumeStream("after-discovery"));
    return start.call(this);
  });
  try {
    let reads = 0;
    await withUpstream(sourceAccount("readonly", () => ++reads === 1 ? "discovery-fixture" : "next-fixture"), async (u) => {
      const fresh = await u.inventory();
      const cached = await u.inventory();
      check("discovery scrubs descriptions before caching", reads === 1 && cached === fresh &&
        cached.tools[0]?.description === "description: [redacted]" && !JSON.stringify(cached).includes("discovery-fixture"));
      const reply = await u.callTool({ name: "echo" });
      check("an expired SDK context cannot borrow an active call's token for a background GET",
        reply.kind === "result" && refusedResume && resumeRequests === 0 && reads === 2);
    });
  } finally {
    hook.mock.restore();
    resume = undefined;
  }

  // A bad source fails the call closed before dispatch, with one fixed sentence and none of its own text.
  const failsClosed = async (label: string, tokenSource: unknown, leak?: string) => {
    requests.length = 0;
    const reply = await withUpstream(sourceAccount("write", tokenSource as () => string), (u) => u.callTool({ name: "echo" }));
    check(`${label}: the call is refused before dispatch with the fixed sentence`, reply.kind === "refused" && reply.outcome === "not-executed" && reply.detail.includes(SENTENCE), reply);
    check(`${label}: the stand-in received 0 requests`, requests.length === 0, requests);
    if (leak !== undefined) check(`${label}: the reply holds none of the source's text`, !JSON.stringify(reply).includes(leak), reply);
  };
  await failsClosed("a throwing source", () => { throw new Error("LEAK-sync-throw-text"); }, "LEAK-sync-throw-text");
  await failsClosed("a rejecting source", async () => { throw new Error("LEAK-async-throw-text"); }, "LEAK-async-throw-text");
  await failsClosed("an empty value", () => "");
  await failsClosed("a blank value", () => "   ");
  await failsClosed("a value with whitespace inside", () => "tok-part1 part2", "tok-part1");
  await failsClosed("an undefined value", () => undefined);
  await failsClosed("a number", () => 42);
  await failsClosed("an object", () => ({ token: "LEAK-object-field" }), "LEAK-object-field");

  await failsClosed("a source with an embedded NUL", () => "invalid\0fixture", "invalid");
  await failsClosed("a source outside visible ASCII", () => "fixture-Ā", "fixture-");
  writeFileSync(tokenFile, "invalid\0fixture", { mode: 0o600 });
  requests.length = 0;
  const invalidFile = await withUpstream(fileAccount, (u) => u.callTool({ name: "echo" }));
  check("invalid file input is rejected by the account reader before dispatch", invalidFile.kind === "refused"
    && invalidFile.outcome === "not-executed" && invalidFile.detail.includes("one non-empty token line")
    && requests.length === 0 && !JSON.stringify(invalidFile).includes("invalid\\u0000fixture"));
  writeFileSync(tokenFile, "tok-file-1\n", { mode: 0o600 });

  // An earlier source read cannot replace a later request's value or its error scrubber.
  let reads = 0;
  const pair = sourceAccount("readonly", () => (++reads === 1 ? "first-fixture" : "second-fixture"));
  await withUpstream(pair, async (u) => {
    const discovery = await settle(u.inventory());
    check("the concurrent control has a warm inventory", "value" in discovery);
    reads = 0;
    requests.length = 0;
    const replies = await Promise.all([u.callTool({ name: "leak" }), u.callTool({ name: "leak" })]);
    const sent = posts().map((r) => r.authorization).sort();
    check("concurrent requests use their own source values", sent.length === 2
      && sent[0] === "Bearer first-fixture" && sent[1] === "Bearer second-fixture");
    check("each concurrent error redacts its own value", replies.every((reply) => reply.kind === "protocol-error"
      && JSON.stringify(reply).includes("[redacted]") && !JSON.stringify(reply).includes("-fixture")));
  });

  await withUpstream({ ...sourceAccount("readonly", () => "  read-fixture\n"), allowedTools: ["echo"] }, async (u) => {
    const ok = await u.callTool({ name: "echo" });
    const before = posts().length;
    const denied = await u.callTool({ name: "leak" });
    check("the read instance permits the selected tool", ok.kind === "result" && before > 0);
    check("an unlisted tool never reaches the provider", denied.kind === "refused" && denied.outcome === "not-executed" && posts().length === before);
  });

  // A source that fails after a good call refuses that call only.
  let broken = false;
  await withUpstream(sourceAccount("write", () => { if (broken) throw new Error("LEAK-late-throw"); return "tok-late"; }), async (u) => {
    const good = await u.callTool({ name: "echo" });
    check("a source that later fails: the earlier call returns its result", good.kind === "result", good);
    await sleep(100);
    requests.length = 0;
    broken = true;
    const bad = await u.callTool({ name: "echo" });
    check("...its failing call is refused with the fixed sentence", bad.kind === "refused" && bad.detail.includes(SENTENCE) && !JSON.stringify(bad).includes("LEAK-late-throw"), bad);
    check("...and the stand-in received 0 requests for it", requests.length === 0, requests);
    broken = false;
    const again = await u.callTool({ name: "echo" });
    check("...and the next call, with the source working again, goes through", again.kind === "result", again);
  });

  // The bearer is scrubbed from an upstream error that echoes it.
  const SECRET = "tok-SECRET-9f3a7c1d";
  await withUpstream(sourceAccount("write", () => SECRET), async (u) => {
    const echo = await u.callTool({ name: "echo" });
    const leak = await u.callTool({ name: "leak" });
    const printed = JSON.stringify([echo, leak]);
    check("a protocol error whose data key is the source's bearer comes back as a protocol error", leak.kind === "protocol-error", leak);
    check("...with the bearer scrubbed", printed.includes("[redacted]"), printed);
    check("...and 0 substrings of the token in any reply", !printed.includes(SECRET), printed);
  });

  await withUpstream(sourceAccount("readonly", () => "x-77"), async (u) => {
    const echo = await u.callTool({ name: "echo" });
    const failure = await u.callTool({ name: "leak" });
    check("a successful response cannot return a source value", echo.kind === "result"
      && JSON.stringify(echo).includes("echo: [redacted]") && !JSON.stringify(echo).includes("x-77"));
    check("short source values are removed from protocol errors", failure.kind === "protocol-error"
      && JSON.stringify(failure).includes("[redacted]") && !JSON.stringify(failure).includes("x-77"));
  });

  // Control: a token-file account behaves as it did, and a rotated file is read on the next call.
  requests.length = 0;
  await withUpstream(fileAccount, async (u) => {
    const first = await u.callTool({ name: "echo" });
    check("control: a file account's call returns its result", first.kind === "result", first);
    check("control: the stand-in saw the file's bearer", requests.length > 0 && requests.every((r) => r.authorization === "Bearer tok-file-1"), requests);
    await sleep(100);
    writeFileSync(tokenFile, "tok-file-2\n", { mode: 0o600 });
    requests.length = 0;
    await u.callTool({ name: "echo" });
    check("control: a rotated file is read by the next call", posts().length > 0 && posts().every((r) => r.authorization === "Bearer tok-file-2"), requests);
  });

  // The five command definitions answer over either kind of account.
  const answers = async (label: string, account: Account) => {
    await withUpstream(account, async (u) => {
      const defs = linearCommandDefs(u);
      const run = (command: string, args: Record<string, unknown>) => {
        const def = defs.find((d) => d.command === command);
        return settle(Promise.resolve().then(() => def!.handler({ request: { args } } as never)));
      };
      const page = await run("inventory", {});
      const inv = "value" in page ? page.value as { digest?: string; items?: unknown[]; summary?: { mode?: string } } : undefined;
      check(`linearCommandDefs over a ${label}: inventory answers with the tools and the mode`, typeof inv?.digest === "string" && inv.items?.length === 2 && inv.summary?.mode === "write", page);
      const called = await run("call-tool", { name: "echo", inventoryDigest: inv?.digest ?? "none" });
      const result = "value" in called ? called.value as { result?: { content?: Array<{ text?: string }> } } : undefined;
      check(`linearCommandDefs over a ${label}: call-tool answers with the tool's result`, result?.result?.content?.[0]?.text === "positive-control", called);
    });
  };
  writeFileSync(tokenFile, "tok-file-3\n", { mode: 0o600 });
  await answers("file account", fileAccount);
  await answers("source account", sourceAccount("write", () => "tok-defs"));
} catch (e) {
  check(`suite ran without throwing: ${e instanceof Error ? e.message : String(e)}`, false, e instanceof Error ? e.stack : e);
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  globalThis.fetch = nativeFetch;
  rmSync(home, { recursive: true, force: true });
}

console.log(`\n${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() ? 1 : 0);
