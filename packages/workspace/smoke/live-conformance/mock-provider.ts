/**
 * A scripted model provider for the live conformance suite (plan 8.2), so real harnesses can run on a
 * machine with no model credentials. It speaks the three wire formats the harnesses use:
 *
 *  - OpenAI Responses (`POST /v1/responses`, SSE): Codex, OpenCode.
 *  - OpenAI Chat Completions (`POST /v1/chat/completions`, SSE or JSON): Hermes, pi, OpenCode,
 *    Jcode's openai-compatible provider.
 *  - Anthropic Messages (`POST /v1/messages`, SSE): Claude Code, pi's anthropic provider.
 *
 * plus `GET /v1/models`. What it answers is decided by the LAST user text in the request, so a
 * cell steers it with directives in its own prompt:
 *
 *  - `ECHO:<token>` replies with the token (cells 3, 14).
 *  - `SLOW:<n>` streams n chunks 350 ms apart (cell 4), and holds the reply open while `HOLD` is in
 *    the text until the client goes away (cells 6, 7, 14).
 *  - `TOOL:<name>:<json>` asks once for that tool call; the follow-up request (which carries the tool
 *    result) is answered with `TOOL-DONE` and the echo token, if any (cells 10, 12, 15).
 *  - `THINK` adds a reasoning part before the text (cell 11).
 *  - `FAIL:<status>` answers the request with that HTTP status and an error body, so a harness's turn
 *    ends on a provider error. No cell of the live conformance checklist uses it.
 *  - An image in the current prompt or its tool results gets `IMAGE-SEEN red` when its first
 *    pixel is red, which the suite's red PNG is (cell 3). An image earlier in the history does not
 *    count, so a text turn after an image turn is not told it saw one (cell 30).
 *
 * Every request is recorded in `requests()` with the text the model saw and the model id, so a cell
 * can check what reached the provider, not only what the harness reported.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { inflateSync } from "node:zlib";

export interface SeenRequest {
  at: number;
  api: "responses" | "chat" | "messages";
  model: string;
  /** Every user-visible text in the request, joined. */
  text: string;
  /** The last user text, which decides the reply. */
  last: string;
  /** Whether the request carried a tool result (a follow-up after a tool call). */
  toolResult: boolean;
  /** Tool names the request offered. */
  tools: string[];
  images: number;
  /** Images attached to the last user message itself. */
  lastImages: number;
  /** Images in that message and the tool results that followed it. */
  turnImageUrls: string[];
  /** The request's own ask for reasoning, as it sent it, when it sent one. */
  asked?: string;
}

/** A failure answer the provider is holding: `arrived` once the request that earns it is in, and sent when `release` is called. */
export interface ErrorHold {
  arrived(): boolean;
  release(): void;
  /** What the sample the hold was given answered at the moment the request arrived, before any answer was sent. Undefined before the request, or with no sample. */
  sampled(): boolean | undefined;
}

/** `immediate` sends the failure the moment it arrives, with no wait for a release. `sample` runs once at that moment. */
export interface ErrorHoldOptions {
  readonly immediate?: true;
  readonly sample?: () => boolean;
}

export interface MockProvider {
  readonly url: string;
  requests(): SeenRequest[];
  delayNextReply(ms: number): void;
  /** Hold the answer to the next `FAIL:<status>` request until the returned handle releases it, or at most {@link MAX_HOLD_MS}. */
  holdNextFailure(options?: ErrorHoldOptions): ErrorHold;
  close(): Promise<void>;
}

export const CODEX_HELD_TEST_WORKER = "cotal_fixture_hold";

type Json = Record<string, unknown>;
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

/** Text and images out of any of the three request shapes. */
function contentParts(content: unknown): { texts: string[]; images: string[] } {
  const texts: string[] = [];
  const images: string[] = [];
  if (typeof content === "string") return { texts: [content], images };
  for (const p of asArray(content)) {
    if (typeof p === "string") {
      texts.push(p);
      continue;
    }
    const part = p as Json;
    // A tool result carries its own content (a Read of an image file answers with the image).
    if (part.type === "tool_result") {
      const inner = contentParts(part.content);
      images.push(...inner.images);
      texts.push(...inner.texts);
      continue;
    }
    if (typeof part.text === "string") texts.push(part.text);
    const url = (part.image_url as Json | string | undefined);
    const imageUrl = typeof url === "string" ? url : typeof (url as Json | undefined)?.url === "string" ? ((url as Json).url as string) : undefined;
    if (imageUrl) images.push(imageUrl);
    const src = part.source as Json | undefined;
    if (part.type === "image" && typeof src?.data === "string") images.push(`data:${src.media_type};base64,${src.data}`);
  }
  return { texts, images };
}

function read(api: SeenRequest["api"], body: Json): SeenRequest {
  const messages = api === "responses" ? asArray(body.input) : asArray(body.messages);
  const texts: string[] = [];
  const users: string[] = [];
  const images: string[] = [];
  let lastImages = 0;
  let turnImageUrls: string[] = [];
  let toolResult = false;
  if (api === "responses" && typeof body.instructions === "string") texts.push(body.instructions);
  if (api === "messages") texts.push(...contentParts(body.system).texts);
  for (const m of messages) {
    const msg = m as Json;
    const t = msg.type as string | undefined;
    // A tool result answers the current turn only when it comes after the turn's user text; one
    // earlier in the history belongs to a finished turn.
    if (t === "function_call_output" && typeof msg.output === "string") texts.push(msg.output);
    const content = asArray(msg.content);
    const parts = contentParts(content);
    texts.push(...parts.texts);
    images.push(...parts.images);
    if (t === "function_call_output" || msg.role === "tool" || content.some((p) => (p as Json).type === "tool_result")) {
      toolResult = true;
      turnImageUrls.push(...parts.images);
    } else if ((msg.role === "user" || t === "agent_message") && (parts.texts.length || parts.images.length)) {
      users.push(parts.texts.join("\n"));
      lastImages = parts.images.length;
      turnImageUrls = parts.images;
      toolResult = false;
    }
  }
  const tools = asArray(body.tools).map((t) => {
    const tool = t as Json;
    return String((tool.function as Json | undefined)?.name ?? tool.name ?? tool.type ?? "");
  }).filter(Boolean);
  return { at: Date.now(), api, model: String(body.model ?? ""), text: texts.join("\n"), last: users.at(-1) ?? "", toolResult, tools, images: images.length, lastImages, turnImageUrls, asked: reasoningAsked(body) };
}

/** Whether the request asked the model for its reasoning: Anthropic `thinking`, OpenAI `reasoning`. */
function reasoningAsked(body: Json): string | undefined {
  const v = body.thinking ?? body.reasoning ?? body.reasoning_effort;
  return v === undefined ? undefined : JSON.stringify(v).slice(0, 120);
}

/** Whether a PNG data URL's first pixel is red: decode just enough of the first IDAT. */
function firstPixelRed(dataUrl: string): boolean {
  try {
    const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    let off = 8;
    const idat: Buffer[] = [];
    while (off < bytes.length) {
      const len = bytes.readUInt32BE(off);
      const type = bytes.subarray(off + 4, off + 8).toString("latin1");
      if (type === "IDAT") idat.push(bytes.subarray(off + 8, off + 8 + len));
      off += 12 + len;
    }
    const raw = inflateSync(Buffer.concat(idat));
    return raw[1]! > 200 && raw[2]! < 60 && raw[3]! < 60;
  } catch {
    return false;
  }
}

interface Plan {
  chunks: string[];
  delayMs: number;
  hold: boolean;
  /** Answer with this HTTP status and an error body instead of a reply. */
  fail?: number;
  tool?: { name: string; args: string };
  think?: string;
}

/** A harness's own instruction to call one of its tools ("Call the cotal_orientation tool"), as a
 *  connector's readiness turn sends it: the mock does what a model would, when that tool is offered
 *  directly (`cotal_orientation`, `mcp__cotal__cotal_orientation`) or through a deferred MCP wrapper
 *  (`mcp_call` with `{ server, tool }`, or `mcp` with `action: "call"`). */
function namedTool(last: string, tools: string[]): RegExpExecArray | null {
  const named = /\bCall the ([A-Za-z0-9_.-]+) tool\b/.exec(last)?.[1];
  if (!named) return null;
  const as = (tool: string, args: string) => Object.assign([`TOOL:${tool}:${args}`, tool, args], { index: 0, input: last, groups: undefined }) as RegExpExecArray;
  const direct = tools.find((t) => t === named || t.endsWith(`__${named}`));
  if (direct) return as(direct, "{}");
  const server = /^([a-z0-9]+)_/.exec(named)?.[1] ?? "cotal";
  if (tools.includes("mcp_call")) return as("mcp_call", JSON.stringify({ server, tool: named, arguments: {} }));
  if (tools.includes("mcp")) return as("mcp", JSON.stringify({ action: "call", server, tool: named, arguments: {} }));
  return null;
}

/** A turn whose image arrives as a file the model must read (`[Image 1: /path.png]`, Claude Code's
 *  form): the mock reads it with the harness's Read tool, as a model would, and the image then comes
 *  back in the tool result. */
function imageRead(last: string, tools: string[]): RegExpExecArray | null {
  const path = /\[Image \d+: ([^\]]+\.(?:png|jpg|gif|webp))\]/.exec(last)?.[1];
  const read = tools.find((t) => t === "Read" || t === "read");
  if (!path || !read) return null;
  const args = JSON.stringify(read === "Read" ? { file_path: path } : { filePath: path });
  return Object.assign([`TOOL:${read}:${args}`, read, args], { index: 0, input: last, groups: undefined }) as RegExpExecArray;
}

/** `TOOL:shell:{"command":[...]}` names Codex's shell however this Codex offers it: `shell` with an
 *  argv, or `exec_command` with a command string. Any other name passes through unchanged. */
function shellAlias(name: string, args: string, offered: string[]): { name: string; args: string } {
  // OpenCode 2.x offers its shell as `shell` with the same `command` string `bash` takes.
  if (name === "bash" && !offered.includes("bash") && offered.includes("shell")) return { name: "shell", args };
  if (name !== "shell" || offered.includes("shell") || !offered.includes("exec_command")) return { name, args };
  const parsed = JSON.parse(args) as { command?: string[]; sandbox_permissions?: string; justification?: string };
  const { command: argv = [], ...rest } = parsed;
  return { name: "exec_command", args: JSON.stringify({ cmd: argv.at(-1) ?? "", ...rest }) };
}

function plan(seen: SeenRequest): Plan {
  if (seen.last.includes("Do not include the <template> tags") && seen.last.includes("Return only the structured summary")) {
    return { chunks: ["## Objective\n- Retain the disposable fixture context."], delayMs: 0, hold: false };
  }
  // A harness's side call (a title or a summary) quotes the transcript as "User: ... Assistant: ...".
  // The directives it quotes were for the turn that already ran, so it gets a plain answer.
  if (/^User: /.test(seen.last) && /\nAssistant: /.test(seen.last)) return { chunks: ["OK"], delayMs: 0, hold: false };
  const failure = /FAIL:(\d{3})/.exec(seen.last)?.[1];
  if (failure) return { chunks: [], delayMs: 0, hold: false, fail: Number(failure) };
  const last = seen.last;
  // The worker's payload can be wrapped separately from its visible task envelope.
  if (last.startsWith(`Message Type: NEW_TASK\nTask name: /root/${CODEX_HELD_TEST_WORKER}\n`))
    return { chunks: Array.from({ length: 40 }, () => "Worker reply. "), delayMs: 350, hold: false };
  const echo = /ECHO:([A-Za-z0-9_-]+)/.exec(last)?.[1];
  const slow = Number(/SLOW:(\d+)/.exec(last)?.[1] ?? 0);
  const toolMatch = /TOOL:([A-Za-z0-9_.-]+):(\{.*?\})(?:\s|$)/.exec(last) ?? namedTool(last, seen.tools) ?? imageRead(last, seen.tools);
  const think = /THINK/.test(last) ? "Weighing the request before answering." : undefined;
  if (toolMatch && !seen.toolResult) return { chunks: [], delayMs: 0, hold: false, tool: shellAlias(toolMatch[1]!, toolMatch[2]!, seen.tools), think };
  const words: string[] = [];
  if (seen.toolResult) words.push("TOOL-DONE");
  if (seen.turnImageUrls.length) words.push(seen.turnImageUrls.some(firstPixelRed) ? "IMAGE-SEEN red" : "IMAGE-SEEN other");
  // A harness that describes an image with its own vision call first (Hermes) hands the model that
  // description instead of the image; the model answers from it.
  else if (/IMAGE-SEEN red/.test(last)) words.push("IMAGE-SEEN red");
  if (echo) words.push(echo);
  if (!words.length) words.push("OK");
  const text = words.join(" ");
  // Each slow chunk is its own line: a harness that shows its reply line by line (Claude Code) then
  // has as many updates to stream as one that streams tokens.
  const chunks = slow > 1 ? Array.from({ length: slow }, (_, i) => (i === 0 ? text : `\npart-${i}`)) : [text];
  return { chunks, delayMs: slow > 1 ? 350 : 0, hold: /HOLD/.test(last), think };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sse = (res: ServerResponse, event: string | undefined, data: unknown) =>
  res.write(`${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);

/** Wait while the plan holds, until the client goes away, or at most {@link MAX_HOLD_MS}: a held reply
 *  stands in for a long one, and none should outlive the cell that asked for it. */
const MAX_HOLD_MS = 300_000;
async function holdOpen(res: ServerResponse, p: Plan): Promise<void> {
  if (!p.hold) return;
  for (const end = Date.now() + MAX_HOLD_MS; Date.now() < end && !res.destroyed && !res.writableEnded; ) await sleep(200);
}

async function responses(res: ServerResponse, body: Json, p: Plan): Promise<void> {
  const id = `resp_${Date.now()}`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  sse(res, "response.created", { type: "response.created", response: { id, status: "in_progress" } });
  let n = 0;
  if (p.think) {
    const rid = `rs_${n++}`;
    sse(res, "response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: rid, summary: [] } });
    sse(res, "response.reasoning_summary_text.delta", { type: "response.reasoning_summary_text.delta", item_id: rid, output_index: 0, summary_index: 0, delta: p.think });
    sse(res, "response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: rid, summary: [{ type: "summary_text", text: p.think }] } });
  }
  if (p.tool) {
    const [namespace, name] = p.tool.name.startsWith("collaboration.") ? p.tool.name.split(".") : [undefined, p.tool.name];
    const item = { type: "function_call", id: `fc_${n}`, call_id: `call_${Date.now()}`, name, ...(namespace ? { namespace } : {}), arguments: p.tool.args };
    sse(res, "response.output_item.done", { type: "response.output_item.done", output_index: n, item });
  } else {
    const mid = `msg_${Date.now()}`;
    sse(res, "response.output_item.added", { type: "response.output_item.added", output_index: n, item: { type: "message", id: mid, role: "assistant", content: [] } });
    for (const c of p.chunks) {
      sse(res, "response.output_text.delta", { type: "response.output_text.delta", item_id: mid, output_index: n, content_index: 0, delta: c });
      if (p.delayMs) await sleep(p.delayMs);
    }
    await holdOpen(res, p);
    if (res.destroyed) return;
    sse(res, "response.output_item.done", { type: "response.output_item.done", output_index: n, item: { type: "message", id: mid, role: "assistant", content: [{ type: "output_text", text: p.chunks.join("") }] } });
  }
  const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 110 };
  sse(res, "response.completed", { type: "response.completed", response: { id, status: "completed", usage, model: body.model } });
  res.end();
}

async function chat(res: ServerResponse, body: Json, p: Plan): Promise<void> {
  const id = `chatcmpl_${Date.now()}`;
  const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model };
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
  if (body.stream !== true) {
    const message: Json = p.tool
      ? { role: "assistant", content: null, tool_calls: [{ id: `call_${Date.now()}`, type: "function", function: { name: p.tool.name, arguments: p.tool.args } }] }
      : { role: "assistant", content: p.chunks.join(""), ...(p.think ? { reasoning_content: p.think } : {}) };
    await holdOpen(res, p);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: p.tool ? "tool_calls" : "stop" }], usage }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (p.think) sse(res, undefined, { ...base, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: p.think }, finish_reason: null }] });
  if (p.tool) {
    sse(res, undefined, { ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: p.tool.name, arguments: p.tool.args } }] }, finish_reason: null }] });
    sse(res, undefined, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage });
  } else {
    for (const c of p.chunks) {
      sse(res, undefined, { ...base, choices: [{ index: 0, delta: { role: "assistant", content: c }, finish_reason: null }] });
      if (p.delayMs) await sleep(p.delayMs);
    }
    await holdOpen(res, p);
    if (res.destroyed) return;
    sse(res, undefined, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
  }
  sse(res, undefined, "[DONE]");
  res.end();
}

async function messages(res: ServerResponse, body: Json, p: Plan): Promise<void> {
  const id = `msg_${Date.now()}`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  sse(res, "message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } });
  let idx = 0;
  if (p.think) {
    sse(res, "content_block_start", { type: "content_block_start", index: idx, content_block: { type: "thinking", thinking: "", signature: "" } });
    sse(res, "content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "thinking_delta", thinking: p.think } });
    sse(res, "content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "signature_delta", signature: "mock-signature" } });
    sse(res, "content_block_stop", { type: "content_block_stop", index: idx++ });
  }
  if (p.tool) {
    sse(res, "content_block_start", { type: "content_block_start", index: idx, content_block: { type: "tool_use", id: `toolu_${Date.now()}`, name: p.tool.name, input: {} } });
    sse(res, "content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: p.tool.args } });
    sse(res, "content_block_stop", { type: "content_block_stop", index: idx });
    sse(res, "message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } });
  } else {
    sse(res, "content_block_start", { type: "content_block_start", index: idx, content_block: { type: "text", text: "" } });
    for (const c of p.chunks) {
      sse(res, "content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "text_delta", text: c } });
      if (p.delayMs) await sleep(p.delayMs);
    }
    await holdOpen(res, p);
    if (res.destroyed) return;
    sse(res, "content_block_stop", { type: "content_block_stop", index: idx });
    sse(res, "message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } });
  }
  sse(res, "message_stop", { type: "message_stop" });
  res.end();
}

/** Start the provider on 127.0.0.1. `models` is what `GET /v1/models` lists. */
export async function startMockProvider(
  models: readonly string[],
  toolForTurn?: (request: Readonly<SeenRequest>) => Plan["tool"] | Promise<Plan["tool"]>,
  recordBody?: (body: Readonly<Json>) => void,
): Promise<MockProvider> {
  const seen: SeenRequest[] = [];
  let nextReplyDelay = 0;
  let armed: { arrived: boolean; sampled?: boolean; gate: Promise<void>; open: () => void; options: ErrorHoldOptions } | undefined;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => (raw += d));
    req.on("end", () => {
      void (async () => {
        const path = (req.url ?? "").replace(/\?.*$/, "").replace(/^\/v1/, "");
        if (req.method === "GET" && /\/models\/?$/.test(path)) {
          res.writeHead(200, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ object: "list", data: models.map((id) => ({ id, object: "model", owned_by: "mock", created: 0 })) }));
        }
        if (req.method !== "POST") return void res.writeHead(404).end();
        let body: Json;
        try {
          body = JSON.parse(raw || "{}") as Json;
        } catch {
          return void res.writeHead(400).end();
        }
        const api: SeenRequest["api"] | undefined = /\/responses$/.test(path) ? "responses" : /\/chat\/completions$/.test(path) ? "chat" : /\/messages$/.test(path) ? "messages" : undefined;
        if (!api) return void res.writeHead(404).end();
        recordBody?.(body);
        const r = read(api, body);
        seen.push(r);
        const delay = nextReplyDelay;
        nextReplyDelay = 0;
        if (delay > 0) {
          await sleep(delay);
          if (res.destroyed) return;
        }
        const tool = await toolForTurn?.(r);
        const p: Plan = tool ? { chunks: [], delayMs: 0, hold: false, tool } : plan(r);
        if (p.fail !== undefined) {
          const held = armed;
          armed = undefined;
          if (held) {
            if (held.options.sample) held.sampled = held.options.sample();
            held.arrived = true;
            if (!held.options.immediate) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([held.gate, new Promise<void>((done) => { timer = setTimeout(done, MAX_HOLD_MS); })]);
              clearTimeout(timer);
              if (res.destroyed) return;
            }
          }
          res.writeHead(p.fail, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "scripted provider error" } }));
        }
        if (api === "responses") await responses(res, body, p);
        else if (api === "chat") await chat(res, body, p);
        else await messages(res, body, p);
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests: () => [...seen],
    delayNextReply(ms) { nextReplyDelay = ms; },
    holdNextFailure(options = {}) {
      let open!: () => void;
      const hold: NonNullable<typeof armed> = { arrived: false, gate: new Promise<void>((done) => { open = done; }), open, options };
      armed = hold;
      return { arrived: () => hold.arrived, release: () => hold.open(), sampled: () => hold.sampled };
    },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
