import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { accessSync, constants, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { createCodexPersonalHost, inProcessGatewayTools, type CommandDispatcher } from "@cotal-ai/connector-core";
import { connectedStore } from "./connected-store.js";
import { hermesNative } from "./native.js";
import { startHermesEvents } from "./events.js";

const configuration = z.object({ home: z.string().refine(isAbsolute), journalDir: z.string().refine(isAbsolute), argv: z.array(z.string().min(1)).min(2), release: z.string().min(1) });
const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const call = z.object({ session: sessionId, tool: z.string(), args: z.unknown() });

/** Private stdio inherited by the plugin's child; mesh callers never see native coordinates. */
export async function serveConnected(input: unknown): Promise<void> {
  const config = configuration.parse(input);
  const { host, current, close } = connectedHermesHost(config);
  const tools = inProcessGatewayTools(host, "hermes-local", { space: true, selection: true, approvalResume: true });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const send = (body: unknown) => process.stdout.write(`${JSON.stringify(body)}\n`);
  try {
    send({ tools: tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: z.toJSONSchema(tool.input) })) });
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      try {
        if (Buffer.byteLength(line) > 256 * 1024) throw new Error("Hermes tool request is too large");
        const request = call.parse(JSON.parse(line));
        const tool = byName.get(request.tool);
        if (!tool) throw new Error("unknown Hermes tool");
        if (request.tool !== "cotal_disconnect") current(request.session);
        send(await tool.call(request.args, { session: request.session }));
      } catch (error) {
        send({ text: error instanceof Error ? error.message : "Hermes tool request failed", isError: true });
      }
    }
  } finally { await close(); }
}

export function connectedHermesHost(config: z.infer<typeof configuration>, env: NodeJS.ProcessEnv = process.env) {
  accessSync(config.journalDir, constants.W_OK | constants.X_OK);
  const store = connectedStore(config.home);
  const revoked = new Set<string>();
  const pinned = new Map<string, unknown>();
  function current(id: string) {
    if (revoked.has(id)) throw new Error("This Hermes connection lost its native session. Disconnect and reconnect the chat.");
    try {
      const row = store.current(id);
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
      const row = current(id);
      if (typeof row.cwd !== "string" || !isAbsolute(row.cwd)) throw new Error("Hermes did not report this chat's directory");
      return { id, cwd: row.cwd, path: id };
    },
    transcriptEnd: async () => "",
    commands(thread): CommandDispatcher {
      pinned.set(thread, current(thread).session_key);
      return {
        targets: new Set(), async list() { return []; }, async dispatch() { throw new Error("connected Hermes serves no typed commands"); },
        native: hermesNative(() => ({ ask: async (request, args) => {
          current(thread);
          try { return await store.ask(thread, request, args, pinned.get(thread)); }
          catch (error) { current(thread); throw error; }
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
      return { async stop() {
        clearInterval(wake);
        rmSync(marker, { force: true });
        try { await events.close(); } finally { rmSync(journal, { force: true }); }
      } };
    },
  });
  return { host, current, async close() { try { await host.closeAll(); } finally { store.close(); } } };
}
