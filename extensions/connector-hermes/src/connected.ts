import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { accessSync, constants, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { createCodexPersonalHost, inProcessGatewayTools, showConnectedTurns, type CommandDispatcher } from "@cotal-ai/connector-core";
import { hermesNative } from "./native.js";
import { startHermesEvents } from "./events.js";
import { requestFailure } from "./hermes-hooks.js";
import type { BridgeRequest } from "./bridge.js";

const configuration = z.object({ home: z.string().refine(isAbsolute), journalDir: z.string().refine(isAbsolute), argv: z.array(z.string().min(1)).min(2), release: z.string().min(1) });
const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const call = z.object({ session: sessionId, tool: z.string(), args: z.unknown() });
const answer = z.object({ reply: z.string(), data: z.record(z.string(), z.unknown()).optional() });
const turnEdge = z.object({ turn: sessionId, at: z.number(), ended: z.boolean(), reason: z.string().optional(), status: z.number().nullish() });
type Row = Record<string, unknown>;
type ReadNative = (session: string, request: Row) => Promise<Row>;

/** Private stdio inherited by the plugin's child; mesh callers never see native coordinates. */
export async function serveConnected(input: unknown): Promise<void> {
  const config = configuration.parse(input);
  const pending = new Map<string, (data?: Row) => void>();
  const send = (body: unknown) => process.stdout.write(`${JSON.stringify(body)}\n`);
  const readNative: ReadNative = (session, request) => new Promise((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("the Hermes native read expired")); }, 3000);
    pending.set(id, (data) => {
      clearTimeout(timer);
      if (data) resolve(data);
      else reject(new Error("Hermes could not confirm the connected session"));
    });
    send({ read: id, session, request });
  });
  const { host, current, showTurn, close } = connectedHermesHost(config, readNative);
  const tools = inProcessGatewayTools(host, "hermes-local", { space: true, selection: true, approvalResume: true });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  async function toolCall(request: z.infer<typeof call>) {
    const tool = byName.get(request.tool);
    if (!tool) throw new Error("unknown Hermes tool");
    if (request.tool !== "cotal_disconnect") await current(request.session);
    send({ toolResult: await tool.call(request.args, { session: request.session }) });
  }
  try {
    send({ tools: tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: z.toJSONSchema(tool.input) })) });
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      try {
        if (Buffer.byteLength(line) > 256 * 1024) throw new Error("Hermes tool request is too large");
        const frame: unknown = JSON.parse(line);
        const reply = answer.safeParse(frame);
        const edge = turnEdge.safeParse(frame);
        if (edge.success) showTurn(edge.data);
        else if (reply.success) {
          const settle = pending.get(reply.data.reply);
          pending.delete(reply.data.reply);
          settle?.(reply.data.data);
        } else {
          void toolCall(call.parse(frame)).catch(() => send({ toolResult: { text: "Hermes could not serve the connected chat", isError: true } }));
        }
      } catch (error) {
        send({ toolResult: { text: error instanceof Error ? error.message : "Hermes tool request failed", isError: true } });
      }
    }
  } finally {
    for (const settle of pending.values()) settle();
    pending.clear();
    await close();
  }
}

export function connectedHermesHost(config: z.infer<typeof configuration>, readNative: ReadNative, env: NodeJS.ProcessEnv = process.env) {
  accessSync(config.journalDir, constants.W_OK | constants.X_OK);
  const revoked = new Set<string>();
  const pinned = new Map<string, unknown>();
  const turns = new Map<string, ReturnType<typeof showConnectedTurns>>();
  async function current(id: string) {
    if (revoked.has(id)) throw new Error("This Hermes connection lost its native session. Disconnect and reconnect the chat.");
    try {
      const row = await readNative(id, { kind: "binding" });
      if (pinned.has(id) && pinned.get(id) !== row.session_key) throw new Error("the native Hermes route changed");
      return row;
    } catch (error) {
      if (pinned.has(id)) revoked.add(id);
      throw error;
    }
  }
  const host = createCodexPersonalHost({
    cotal: () => config.argv, env, pluginRelease: config.release,
    harness: { connector: "hermes", label: "Hermes" },
    account(meta) {
      return sessionId.parse(meta?.session);
    },
    async thread(id) {
      accessSync(config.journalDir, constants.W_OK | constants.X_OK);
      const row = await current(id);
      // Hermes stores a null cwd for chats with no workspace. Resolve their space from the gateway profile.
      const cwd = row.cwd === null ? config.home : row.cwd;
      if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("Hermes did not report this chat's directory");
      if (typeof row.session_key !== "string" || !row.session_key) throw new Error("Hermes did not report this chat's route");
      pinned.set(id, row.session_key);
      return { id, cwd, path: id };
    },
    transcriptEnd: async () => "",
    commands(thread): CommandDispatcher {
      return {
        targets: new Set(), async list() { return []; }, async dispatch() { throw new Error("connected Hermes serves no typed commands"); },
        native: hermesNative(() => ({ ask: async (request: BridgeRequest, args?: Row) => {
          if (request !== "native") throw new Error("connected Hermes serves no native writes");
          await current(thread);
          try { return await readNative(thread, { ...args, route: pinned.get(thread) }); }
          catch (error) { await current(thread); throw error; }
        } }), { connected: true }),
      };
    },
    released(thread) { pinned.delete(thread); revoked.delete(thread); },
    events(agent, agentConfig, env, thread) {
      const journal = join(config.journalDir, `${randomUUID()}.jsonl`);
      const binding = createHash("sha256").update(thread).digest("hex");
      const marker = join(config.journalDir, `${binding}.json`);
      writeFileSync(journal, "", { flag: "wx", mode: 0o600 });
      try { writeFileSync(marker, JSON.stringify({ journal, route: pinned.get(thread), withholdText: agentConfig.eventPayloadsWithheld === true }), { flag: "wx", mode: 0o600 }); }
      catch (error) { unlinkSync(journal); throw error; }
      const events = startHermesEvents(agent, agentConfig, journal, env, agentConfig.eventPayloadsWithheld === true);
      const wake = setInterval(() => events.holder.flush(journal), 250);
      wake.unref();
      turns.set(thread, showConnectedTurns(agent));
      return { async stop() {
        clearInterval(wake);
        turns.delete(thread);
        rmSync(marker, { force: true });
        try { await events.close(); } finally { rmSync(journal, { force: true }); }
      } };
    },
  });
  /** A turn the plugin saw start or end in a chat. One of a chat that is not connected changes nothing. */
  const showTurn = ({ turn, at, ended, reason, status }: z.infer<typeof turnEdge>) =>
    turns.get(turn)?.({ at, ended, ...(reason !== undefined && { failure: requestFailure({ source: reason, status, since: at }) }) });
  return { host, current, showTurn, close: () => host.closeAll() };
}
