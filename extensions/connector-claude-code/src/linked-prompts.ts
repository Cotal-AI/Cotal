/**
 * A linked conversation's tool permissions, offered to the owner who already answers a launched
 * one's.
 *
 * A conversation that joined with `cotal_connect` runs in Claude Code the person started, so its
 * hook has no launch material and nothing of it was ever relayed. While that conversation holds a
 * connection whose agent endpoint serves a prompt desk, this mints a control endpoint for that one
 * session, writes its key where only that session's hook reads it, and serves the same control
 * exchange a launched seat serves. The only thing accepted there is a held `PermissionRequest`.
 * The personal lifecycle pipe is untouched and still carries metadata alone.
 *
 * The permission goes on the prompt desk through the same module the launched path uses, so the
 * content bounds, the retention and the evidence rule are the ones already in place. Its desk serves
 * the prompt commands to the owner alone (`app-host.ts`). What crosses back is a closed decision
 * shape, not Claude's hook output: the hook builds that itself (`linked-permission.ts`), so nothing
 * written here can widen a permission, change a rule or alter an input of any tool but Claude's own
 * question. An approved plan hands `ExitPlanMode` the input its hook already holds.
 *
 * One tool is answered without the desk: this plugin's own turn-image read, for a reference this
 * connection is holding. An owner who sends an image to a conversation nobody is sitting at should
 * not wait at a dialog for bytes the owner just sent.
 */
import { rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { serverExchange, type SealedReply } from "@cotal-ai/core";
import { controlEndpoint, TURN_IMAGES_TOOL, writeControlReply, type HookEvent, type PromptDesk, type TurnImageStore } from "@cotal-ai/connector-core";
import { LOCAL_SERVERS } from "./one-path.js";
import { removePromptMaterial, writePromptMaterial } from "./native-binding.js";
import { callDigest, readCallFacts } from "./permission-wire.js";
import { createClaudePrompts, reportPromptEvidence, toolPermissionOf, type HeldAnswer } from "./prompts.js";

/** The id a hook mints for the request it holds, which the reply carries back. */
const HOLD_ID = /^[0-9a-f]{32}$/;
/** A reference the turn-image store minted. */
const TURN_IMAGE_REFERENCE = /^turn-images-[0-9a-f]{32}$/;
/** This plugin's own turn-image read, by the full name Claude Code gives it, to the server that
 *  serves it. The same short name on any other MCP server is another tool and is never in here. */
const TURN_IMAGE_READS: ReadonlyMap<string, string> = new Map(
  [...LOCAL_SERVERS].map((server): [string, string] => [`mcp__${server}__${TURN_IMAGES_TOOL}`, server]),
);

export interface LinkedPromptServer {
  /** One personal lifecycle event, for the evidence rule: a batch, a turn end, the session end. */
  observe(event: HookEvent): void;
  /** Stop serving, and drop this session's control material and the socket's directory. */
  close(): void;
}

/** The connection this session holds now: the id its own tool calls carry, and the desk its agent
 *  endpoint serves. */
export interface LiveConnection {
  /** The `GatewayConnection.id` the host holds for the bound session. */
  id: string;
  desk: PromptDesk;
}

export interface LinkedPromptOptions {
  /** The Claude Code session this endpoint serves, and nothing else. */
  session: string;
  /** The transcript that session's command hook reported. */
  transcript: string;
  space: string;
  name: string;
  /** The bound connection, or undefined when it is stopped, re-bound to another session, or serves
   *  no agent endpoint. Read when a permission opens and again when its answer arrives. */
  live(): LiveConnection | undefined;
  /** That connection's held turn images, which the image read is checked against. */
  images?: TurnImageStore;
  /** The running Claude Code's version, when its command mod reported one. */
  claudeVersion?(): string | undefined;
  warn(msg: string): void;
}

/** What a hook sends to hold one permission: the event, the id it minted for this hold, and the
 *  digest of the call, so a reply can name the call it answers. */
interface HeldRequest {
  event?: unknown;
  handoff?: unknown;
  prompt?: unknown;
  digest?: unknown;
}

/**
 * Whether `ev` reads images `connection` is holding for this turn: this plugin's own tool on its
 * own server, an input of nothing but the reference and this connection's own id, and a reference
 * that connection's store still holds.
 *
 * The gateway adds `connection_id` to every routed tool's schema, so a real call carries both keys
 * and only both. An input with any other key, a missing key or a value that is not a string goes to
 * the desk as any other tool does, and so does an id that is not the live connection's.
 */
function heldTurnImages(ev: HookEvent, tool: string, connection: LiveConnection, images: TurnImageStore | undefined): boolean {
  const server = TURN_IMAGE_READS.get(tool);
  if (!server || !images) return false;
  if ((ev.mcp_server as { name?: unknown } | null | undefined)?.name !== server) return false;
  const input = ev.tool_input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const keys = Object.keys(input as Record<string, unknown>);
  if (keys.length !== 2 || !keys.includes("reference") || !keys.includes("connection_id")) return false;
  const { reference, connection_id: id } = input as { reference?: unknown; connection_id?: unknown };
  if (typeof reference !== "string" || typeof id !== "string" || id !== connection.id) return false;
  return TURN_IMAGE_REFERENCE.test(reference) && images.read(reference) !== undefined;
}

/** The closed shape one decision crosses back in. Nothing else is ever written. */
function decisionBody(prompt: string, digest: string, answer: HeldAnswer): Record<string, unknown> {
  if (answer.decision === "deny") return { prompt, digest, decision: "deny", ...(answer.message !== undefined ? { message: answer.message } : {}) };
  return { prompt, digest, decision: "allow", ...(answer.values ? { values: answer.values } : {}), ...(answer.plan ? { plan: true } : {}) };
}

/** Serve one linked conversation's permissions. Resolves once the endpoint is listening and this
 *  session's hook can read its material. */
export async function serveLinkedPrompts(o: LinkedPromptOptions): Promise<LinkedPromptServer> {
  if (process.platform === "win32")
    throw new Error("a linked conversation's tool permissions are not served on Windows yet; its hook answers nothing and Claude's own dialog decides");
  const endpoint = controlEndpoint(o.space, o.name, []);
  const prompts = createClaudePrompts({ desk: () => o.live()?.desk, warn: (msg) => o.warn(msg), ...(o.claudeVersion ? { claudeVersion: o.claudeVersion } : {}) });
  const sockets = new Set<Socket>();
  const nothing = (sock: Socket, seal: (body: string) => SealedReply, handoff: boolean): void => {
    void writeControlReply(sock, seal("{}"), handoff);
  };

  const serve = (sock: Socket, request: string, seal: (body: string) => SealedReply): void => {
    let frame: HeldRequest;
    try {
      frame = JSON.parse(request) as HeldRequest;
    } catch {
      sock.destroy(); // a proven client that sends no JSON gets no reply
      return;
    }
    const handoff = frame.handoff === true;
    const ev = (frame.event ?? {}) as HookEvent;
    const permission = ev.hook_event_name === "PermissionRequest" ? toolPermissionOf(ev) : undefined;
    const { prompt, digest } = frame;
    // One session, one transcript, one kind of event. Everything else is answered with nothing.
    if (!permission || ev.session_id !== o.session || ev.transcript_path !== o.transcript ||
        typeof prompt !== "string" || !HOLD_ID.test(prompt) ||
        typeof digest !== "string" || digest !== callDigest(permission.tool, permission.input))
      return nothing(sock, seal, handoff);
    // The connection and its id are read here, when the request arrives, not captured at startup.
    const connection = o.live();
    if (!connection) return nothing(sock, seal, handoff);
    if (heldTurnImages(ev, permission.tool, connection, o.images))
      return void writeControlReply(sock, seal(JSON.stringify(decisionBody(prompt, digest, { decision: "allow" }))), handoff);
    const closed = new AbortController();
    sock.once("close", () => closed.abort());
    if (sock.destroyed) closed.abort();
    let written = false;
    try {
      prompts.hold(permission, {
        closed: closed.signal,
        write: (_output, answer) => {
          if (written) return Promise.resolve();
          written = true;
          // The connection and its desk are read again here: one revoked, stopped or re-bound while
          // the prompt was open answers nothing, whatever the desk accepted.
          const body = answer && o.live() ? decisionBody(prompt, digest, answer) : {};
          return writeControlReply(sock, seal(JSON.stringify(body)), handoff).then((delivered) => {
            // No receipt means the hook printed no decision, so nothing is known to have reached
            // Claude and the prompt stays sent, unconfirmed.
            if (answer && !delivered) return new Promise<void>(() => {});
          });
        },
      });
    } catch (e) {
      o.warn(`a tool permission was left to Claude's dialog: ${(e as Error).message}`);
      nothing(sock, seal, handoff);
    }
  };

  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => { /* ignore client errors */ });
    sock.on("close", () => sockets.delete(sock));
    serverExchange(sock, endpoint, ({ request, seal }) => serve(sock, request, seal));
  });
  const dir = dirname(endpoint.path);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint.path, () => resolve());
    });
    writePromptMaterial({ session: o.session, transcript: o.transcript, socket: endpoint.path, key: endpoint.token, version: endpoint.version });
  } catch (e) {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return {
    observe: (event) => reportPromptEvidence(prompts, event, readCallFacts(event.calls)),
    close() {
      prompts.sessionEnd(); // every open prompt closes and hands its dialog back to the terminal
      server.close();
      for (const sock of sockets) sock.destroy();
      removePromptMaterial(o.session);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
