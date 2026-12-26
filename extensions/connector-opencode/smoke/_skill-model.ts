import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

interface Request {
  model: string;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string; description?: string } }[];
}

export async function until<T>(read: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(50)) {
    const result = await read();
    if (result !== undefined) return result;
  }
  throw new Error(`Timed out: ${label}`);
}

/** Record each request from the real server, then finish the turn through the model protocol. */
export async function skillModel() {
  const requests: Request[] = [];
  const paths: string[] = [];
  let release = () => {};
  let held: Promise<void> | undefined;
  const server = createServer(async (req, res) => {
    paths.push(`${req.method} ${req.url}`);
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Request;
    requests.push(body);
    if (userText(body).includes("SKILL_PROOF_HELD")) await held;
    const base = { id: "chatcmpl_skills", object: "chat.completion.chunk", created: 1, model: body.model };
    const frame = (delta: unknown, finish_reason: string | null) =>
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frame({ role: "assistant", content: "done" }, null) + frame({}, "stop") + "data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    offer: (marker: string) => until(() => {
      const request = requests.findLast((body) => userText(body).includes(marker) && body.tools?.length);
      if (!request) return undefined;
      const messages = request.messages.flatMap(({ content }) => typeof content === "string" ? [content] : []);
      return messages.map((message) => message.replaceAll("&lt;", "<").replaceAll("&gt;", ">"));
    }, `the model request for ${marker}`).catch((error: unknown) => {
      console.error("Model requests:", paths, requests.map(({ model, messages, tools }) => ({ model, user: userText({ model, messages }).slice(0, 100), tools: tools?.length })));
      throw error;
    }),
    hold() { held = new Promise<void>((resolve) => { release = resolve; }); return release; },
    async close() {
      release();
      const gone = once(server, "close");
      server.close();
      server.closeAllConnections();
      await gone;
    },
  };
}

function userText(request: Request): string {
  return JSON.stringify(request.messages.findLast(({ role }) => role === "user") ?? "");
}
