import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  ApprovalRequired, createCodexPersonalHost, DOCS_VERSION, eventPlaneStopped, GATEWAY_CONNECTING, inProcessGatewayTools,
  type CodexPersonalHostOptions, type GatewayHost, type MeshAgent,
} from "@cotal-ai/connector-core";
import type { TSchema } from "typebox";
import { z } from "zod";
import { stopped, type PiSessionEntry } from "./agui-map.js";
import { PiSessionSource } from "./agui-source.js";
import { PiEvents } from "./events.js";
import { piPackages } from "./pi-packages.js";

const SETUP = "Run `cotal setup --harness pi`, then reopen Pi.";
const STALE = "This Cotal extension no longer serves the active Pi session.";
const PERSIST = "This connection needs a persistent Pi session file. Finish a local turn in a saved session, then retry.";
const CONNECT = `${GATEWAY_CONNECTING} Use space for a registered mesh, or omit it to use Cotal's default. ` +
  "You may propose channels, a role, and capabilities. Open or static local meshes don't need browser approval. " +
  "When enabled, event sharing covers assistant output and tool activity after connection, subject to the approved permissions. " +
  "Earlier history and user prompts aren't shared.";

function trusted(stat: Stats, uid: number): boolean {
  return stat.uid === uid && (stat.mode & 0o022) === 0;
}

function readSetting(path: string, uid: number): string {
  if (!lstatSync(path).isFile()) throw new Error(SETUP);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !trusted(stat, uid) || stat.size > 64 * 1024) throw new Error(SETUP);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function installedCommand(dir: string): { argv: string[]; release: string } {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Personal Cotal connections in Pi are not supported on this platform because file ownership cannot be verified.");
  try {
    for (const path of [dir, dirname(dir), dirname(dirname(dir))]) {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || !trusted(stat, uid)) throw new Error(SETUP);
    }
    const entry = lstatSync(join(dir, "index.js"));
    const program = lstatSync(join(dir, "cotal.mjs"), { throwIfNoEntry: false });
    if (![entry, program ?? entry].every((file) => file.isFile() && trusted(file, uid))) throw new Error(SETUP);
    const { argv } = JSON.parse(readSetting(join(dir, "cli.json"), uid)) as { argv?: unknown };
    if (!Array.isArray(argv) || argv.length < 2 || !argv.every((arg) => typeof arg === "string" && arg.length > 0 && !arg.includes("\0")) ||
        !isAbsolute(argv[0]) || !isAbsolute(argv.at(-1))) throw new Error(SETUP);
    const release = readSetting(join(dir, "release"), uid).trim();
    if (release !== DOCS_VERSION) throw new Error(SETUP);
    return { argv, release };
  } catch {
    throw new Error(`Pi's Cotal installation is missing, untrusted, or out of date. ${SETUP}`);
  }
}

function nativeRoute(context: ExtensionContext | undefined) {
  if (!context?.sessionManager) throw new Error("This tool call has no native Pi session context.");
  const manager = context.sessionManager;
  const id = manager.getSessionId();
  const cwd = manager.getCwd();
  const path = manager.getSessionFile();
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || typeof cwd !== "string" || !isAbsolute(cwd))
    throw new Error("This tool call has no valid native Pi session identity.");
  return { manager, id, cwd, path };
}

type Route = ReturnType<typeof nativeRoute>;
type Binding = Route & { path: string; key: string; file: string };
interface Call { context: ExtensionContext; route: Binding; signal?: AbortSignal; opened?: string }

function identity(path: string): string {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isFile()) return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(PERSIST);
  }
  throw new Error(PERSIST);
}

function sameNative(a: Route, b: Route): boolean {
  return a.manager === b.manager && a.id === b.id && a.cwd === b.cwd && a.path === b.path;
}

function configuredEntry(url: string): string | undefined {
  if (!url.startsWith("file:")) return undefined;
  const path = fileURLToPath(url);
  try { lstatSync(join(dirname(path), "cli.json")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; }
  return path;
}

/** Whether the turn these messages belong to ended in an error rather than a reply or a person's stop. */
function turnFailed(messages: readonly unknown[]): boolean {
  const last = (messages as NonNullable<PiSessionEntry["message"]>[]).findLast((message) => message?.role === "assistant");
  return last?.stopReason === "error" && !stopped(last);
}

export async function registerPiPersonal(pi: ExtensionAPI, url: string): Promise<void> {
  const entry = configuredEntry(url);
  if (!entry) return;
  const { getAgentDir } = await piPackages().codingAgent();
  const dir = resolve(getAgentDir(), "extensions", "cotal");
  const expected = join(dir, "index.js");
  if (entry !== expected) {
    console.error(`Pi Cotal skipped ${JSON.stringify(entry)}; expected ${JSON.stringify(expected)}.`);
    return;
  }
  if (typeof pi.registerTool !== "function" || typeof pi.on !== "function")
    throw new Error("Pi lacks the tool and session hooks needed for a personal Cotal connection.");
  new PiPersonal(dir).register(pi);
}

class PiPersonal {
  private native?: Route;
  private binding?: Binding;
  private approvals = new Set<string>();
  private readonly call = new AsyncLocalStorage<Call>();
  private host?: ReturnType<typeof createCodexPersonalHost>;
  private events?: PiEvents;
  private agent?: MeshAgent;
  private starting?: { events: PiEvents; ready: Promise<void> };
  private held?: string;
  private closingConnection = false;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private shutdown?: Promise<void>;
  private readonly report = eventPlaneStopped({ log: (line) => console.error(`Pi ${line}`) });

  constructor(private readonly dir: string) {}

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const step = this.tail.then(work);
    this.tail = step.catch(() => {});
    return step;
  }

  private route(context: ExtensionContext): Binding {
    if (this.lifetime.signal.aborted) throw new Error(STALE);
    const route = nativeRoute(context);
    if (this.native && !sameNative(this.native, route) &&
        !(this.native.path === undefined && sameNative(this.native, { ...route, path: undefined }))) {
      void this.stop();
      throw new Error(STALE);
    }
    this.native = route;
    if (typeof route.path !== "string" || !isAbsolute(route.path)) throw new Error(PERSIST);
    let file: string;
    try { file = identity(route.path); }
    catch (error) {
      if (this.binding) void this.stop();
      throw error;
    }
    if (this.binding && this.binding.file !== file) {
      void this.stop();
      throw new Error(STALE);
    }
    if (this.binding) return this.binding;
    // The CLI's saved proof must not follow a replaced transcript across process restarts.
    const key = `pi_${createHash("sha256").update(JSON.stringify([route.id, route.cwd, route.path, file])).digest("hex")}`;
    return (this.binding = { ...route, path: route.path, key, file });
  }

  private current(account?: unknown): Call {
    const call = this.call.getStore();
    if (!call || call.route !== this.route(call.context) || account !== call.route.key) throw new Error(STALE);
    if (call.signal?.aborted || call.context.signal?.aborted) throw new Error("This Pi tool call was aborted.");
    return call;
  }

  private assertFile(route: Binding): void {
    if (identity(route.path) !== route.file) throw new Error(STALE);
  }

  private liveReply(account: string): void {
    const call = this.current(account);
    if (call.opened && (this.held !== call.opened || this.closingConnection)) throw new Error("This Pi connection has already been closed.");
  }

  private personalHost(route: Binding) {
    if (this.host) return this.host;
    const { argv, release } = installedCommand(this.dir);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") || key === "COTAL_HOME"));
    return (this.host = createCodexPersonalHost({
      cotal: () => argv, env, cwd: route.cwd, pluginRelease: release,
      harness: { connector: "pi", label: "Pi" },
      thread: async (account) => this.current(account).route,
      transcriptEnd: async (path) => {
        const bound = this.current(route.key).route;
        if (bound.path !== path) throw new Error(STALE);
        const cut = await new PiSessionSource(path).end();
        this.current(route.key);
        return cut;
      },
      events: (...args) => this.startEvents(route, ...args),
    }));
  }

  private startEvents(route: Binding, ...[agent, config, env, key, path, cut]: Parameters<CodexPersonalHostOptions["events"]>) {
    if (this.current(key).route !== route || route.path !== path) throw new Error(STALE);
    const events = new PiEvents(agent, config.space, this.report, config.eventPayloadsWithheld, config.reasoningEvents, env);
    const ready = events.startPersonal(route.id, path, cut, () => { this.current(key); }, () => this.assertFile(route));
    this.starting = { events, ready };
    // The host records the connection before the gateway awaits this result.
    void ready.catch(() => {});
    return { stop: async () => {
      if (this.events === events) this.events = undefined;
      if (this.starting?.events === events) this.starting = undefined;
      await events.shutdown().catch(() => console.error("Pi could not release its personal event writer."));
    } };
  }

  private gateway(): GatewayHost {
    return {
      account: (_auth, meta) => this.current(meta?.session).route.key,
      savedApproval: account => this.serialize(async () => {
        const { route } = this.current(account);
        const saved = await this.personalHost(route).savedApproval?.(account);
        this.current(account);
        return saved;
      }),
      open: (account, name, context, selection, approval, space) => this.serialize(async () => {
        const call = this.current(account);
        if (approval !== undefined && !this.approvals.has(approval)) throw new Error("approval_id does not name this Pi session's pending request.");
        const host = this.personalHost(call.route);
        try {
          const connection = await host.open(account, name, context, selection, approval, space);
          this.held = call.opened = connection.id;
          this.agent = connection.agent;
          // The call that connects is part of a turn, which ends like any other.
          this.show(call.context, "working");
          this.approvals.clear();
          const starting = this.starting;
          await starting?.ready;
          this.current(account);
          this.events = starting?.events;
          this.starting = undefined;
          return connection;
        } catch (error) {
          if (call.opened) await this.closeHeld(account, call.opened);
          this.current(account);
          if (error instanceof ApprovalRequired) this.approvals = new Set([error.pending.approval.id]);
          throw error;
        }
      }),
      find: async (account, id) => {
        this.current(account);
        if (this.closingConnection || this.starting) throw new Error("This Pi session's Cotal connection is changing.");
        const found = await this.host?.find(account, id);
        this.current(account);
        if (this.closingConnection || this.starting) throw new Error("This Pi session's Cotal connection is changing.");
        return found;
      },
      close: (account, id) => this.serialize(async () => {
        this.current(account);
        return this.closeHeld(account, id);
      }),
    };
  }

  private async closeHeld(account: string, id: string): Promise<boolean> {
    if (!this.host || id !== this.held) return false;
    this.closingConnection = true;
    this.agent = undefined;
    try {
      const closed = await this.host.close(account, id);
      if (closed) this.held = undefined;
      return closed;
    } finally {
      this.closingConnection = false;
    }
  }

  private stop(release = false): Promise<void> {
    this.lifetime.abort();
    return (this.shutdown ??= this.serialize(async () => {
      try {
        // closeAll releases a signed-in chat for resume. Explicit disconnect and session replacement retire it.
        if (!release && this.binding && this.held) await this.closeHeld(this.binding.key, this.held);
      } finally {
        await this.host?.closeAll();
      }
    }).catch((error: unknown) => console.error(`Pi personal Cotal cleanup: ${error instanceof Error ? error.message : String(error)}`)));
  }

  private writer(context: ExtensionContext): PiEvents | undefined {
    if (this.lifetime.signal.aborted || !this.events || this.closingConnection) return undefined;
    try { this.route(context); return this.events; }
    catch { return undefined; }
  }

  /** The chat's turn in its presence. Pi's error text stays out: the whole space reads presence. */
  private show(context: ExtensionContext, status: "working" | "idle", failed = false): void {
    const { agent } = this;
    if (!agent || this.lifetime.signal.aborted) return;
    try { this.route(context); } catch { return; }
    if (failed) void agent.setCondition({ code: "failed", source: "error", since: Date.now() }).catch(() => {});
    void agent.setStatus(status).catch(() => {});
  }

  register(pi: ExtensionAPI): void {
    for (const tool of inProcessGatewayTools(this.gateway(), "pi-local", {
      space: true, selection: true, approvalResume: true, connectDescription: CONNECT,
    })) {
      pi.registerTool({
        name: tool.name, label: tool.name, description: tool.description,
        parameters: z.toJSONSchema(tool.input, { io: "input" }) as TSchema,
        execute: async (_id, params, signal, _update, context) => {
          let text: string;
          let isError = false;
          let call: Call | undefined;
          try {
            const route = this.route(context);
            const signals = [signal, context.signal, this.lifetime.signal].filter((s): s is AbortSignal => s !== undefined);
            const active = AbortSignal.any(signals);
            call = { context, route, signal: active };
            const result = await this.call.run(call, async () => {
              this.current(route.key);
              return tool.call(params, { session: route.key }, active);
            });
            this.call.run(call, () => this.liveReply(route.key));
            ({ text, isError } = result);
          } catch (error) {
            text = error instanceof Error ? error.message : String(error);
            if (call?.opened) {
              const { route, opened } = call;
              try { await this.serialize(() => this.closeHeld(route.key, opened)); }
              catch (cleanup) { text = cleanup instanceof Error ? cleanup.message : String(cleanup); }
            }
            isError = true;
          }
          return { content: [{ type: "text" as const, text: isError ? `⚠ ${text}` : text }], details: undefined };
        },
      });
    }
    this.bindHooks(pi);
  }

  private bindHooks(pi: ExtensionAPI): void {
    pi.on("session_start", async (_event, context) => {
      if (this.lifetime.signal.aborted) return;
      const native = nativeRoute(context);
      if (this.native && !sameNative(this.native, native)) await this.stop();
      else this.native = native;
    });
    pi.on("session_shutdown", (event, context) => {
      if (this.binding && (event.reason === "quit" || event.reason === "reload")) {
        try { return this.stop(this.route(context) === this.binding); }
        catch { /* A missing or replaced file is not the same chat. */ }
      }
      return this.stop();
    });
    pi.on("message_update", (event, context) => this.writer(context)?.delta(event.assistantMessageEvent));
    pi.on("message_end", (_event, context) => this.writer(context)?.settle());
    pi.on("tool_execution_start", (event, context) => {
      // A successful disconnect stops the writer before Pi can record the matching result.
      if (event.toolName !== "cotal_disconnect") this.writer(context)?.flush(this.binding!.id, this.binding!.path);
    });
    pi.on("turn_end", (_event, context) => this.writer(context)?.flush(this.binding!.id, this.binding!.path));
    pi.on("agent_start", (_event, context) => this.show(context, "working"));
    pi.on("agent_end", (event, context) => {
      this.show(context, "idle", turnFailed(event.messages));
      return this.writer(context)?.finishTurn(this.binding!.id, this.binding!.path);
    });
  }
}
