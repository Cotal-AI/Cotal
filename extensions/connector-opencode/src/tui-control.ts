/**
 * The foreground TUI a non-headless OpenCode launch attaches, owned so a sleep can take it off
 * the session and put it back. The launcher process holds the child. The plugin, inside
 * `opencode serve`, asks it to detach and attach over an authenticated socket that uses the same
 * control exchange as the manager's control plane (`@cotal-ai/core`'s `control-exchange`).
 *
 * A detach must finish before quiesce trusts the server's idle answer: the TUI is the one native
 * writer this connector starts, and a prompt it has already typed stays in flight until the
 * process is gone. An unexpected exit still tears the server down. A detach's exit does not.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import {
  CONTROL_PROTOCOL_VERSION,
  controlCall,
  serverExchange,
  type ControlEndpoint,
} from "@cotal-ai/core/control-exchange";
import { mkSecretDir } from "@cotal-ai/core/secret-fs";

/** How long a detach waits after SIGTERM before SIGKILL. Matches `terminate` in launch.ts. */
const TUI_TERM_GRACE_MS = 3_000;

/** What the launcher tells the plugin, and what the plugin sends back. */
export const TUI_SOCKET_ENV = "COTAL_OPENCODE_TUI_SOCKET";
export const TUI_TOKEN_ENV = "COTAL_OPENCODE_TUI_TOKEN";

/** One line both ends agree on. `detach` reaps the child. `attach` starts it on `session`. */
export type TuiControlOp = "detach" | "attach";

/** The socket the launcher binds and the plugin dials. Undefined in headless mode. */
export function mintTuiEndpoint(): ControlEndpoint {
  const token = randomBytes(32).toString("base64url");
  if (process.platform === "win32") {
    return { path: `\\\\.\\pipe\\cotal-tui-${randomBytes(12).toString("hex")}`, token, version: CONTROL_PROTOCOL_VERSION };
  }
  // mkSecretDir, never a bare mkdirSync: the socket dir holds the control token's exchange, so it
  // must be born private (and hardened on win32, which POSIX never reaches here) rather than be
  // created world-readable under the shared /tmp and hardened later, if ever.
  const dir = join(tmpdir(), `cotal-tui-${randomBytes(8).toString("hex")}`);
  mkSecretDir(dir);
  return { path: join(dir, "tui.sock"), token, version: CONTROL_PROTOCOL_VERSION };
}

/** Put the endpoint on the server's env and drop it from a viewer env. The token never reaches argv. */
export function publishTuiEndpoint(env: NodeJS.ProcessEnv, endpoint: ControlEndpoint): void {
  env[TUI_SOCKET_ENV] = endpoint.path;
  env[TUI_TOKEN_ENV] = endpoint.token;
}

/** Remove the endpoint from an env once the plugin has read it. The launcher keeps its own copy. */
export function scrubTuiEndpoint(env: NodeJS.ProcessEnv = process.env): void {
  delete env[TUI_SOCKET_ENV];
  delete env[TUI_TOKEN_ENV];
}

/** The endpoint the plugin inherited, or undefined when this launch attached no TUI. */
export function tuiEndpointFromEnv(env: NodeJS.ProcessEnv = process.env): ControlEndpoint | undefined {
  const path = env[TUI_SOCKET_ENV]?.trim();
  const token = env[TUI_TOKEN_ENV];
  if (!path && !token) return undefined;
  if (!path || !token || token !== token.trim()) {
    throw new Error("opencode connector: the TUI control socket and its token travel together. Half a pair is refused.");
  }
  return { path, token, version: CONTROL_PROTOCOL_VERSION };
}

/** Ask the launcher to detach or reattach. Throws when the launcher refuses or does not answer. */
export async function callTuiControl(endpoint: ControlEndpoint, op: TuiControlOp, session?: string): Promise<void> {
  const reply = JSON.parse(await controlCall(endpoint, { op, ...(session ? { session } : {}) }, { timeoutMs: TUI_TERM_GRACE_MS + 2_000, maxReplyBytes: 4_096 })) as { ok?: boolean; reason?: string };
  if (reply.ok !== true) throw new Error(reply.reason || `opencode connector: the TUI ${op} was refused`);
}

/** SIGTERM, then SIGKILL, resolving once the child has exited. A child that has already exited resolves at once. */
export async function reapChild(child: ChildProcess, graceMs = TUI_TERM_GRACE_MS): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const dead = await Promise.race([
    once(child, "exit").then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), graceMs)),
  ]);
  if (!dead) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

/** What the launcher uses to start the viewer and to notice it leave. */
export interface TuiControlHost {
  endpoint: ControlEndpoint;
  /** Build the viewer's argv for the session it should open. */
  argv(session: string): [command: string, ...args: string[]];
  env: NodeJS.ProcessEnv;
  /** An exit the operator caused (not a sleep detach) tears the seat down. */
  onUnexpectedExit(code: number | null, signal: NodeJS.Signals | null): void;
  stopping(): boolean;
}

/**
 * Own the one TUI this launch starts. `start` attaches the first viewer. Later attaches replace
 * it. `detach` reaps it and remembers that the exit was asked for, so the seat stays up.
 */
export function startTuiControl(host: TuiControlHost): { server: Server; attach(session: string): void; detach(): Promise<boolean>; close(): void } {
  let child: ChildProcess | undefined;
  let session: string | undefined;
  let detaching = false;

  function attach(next: string): void {
    if (host.stopping() || child) return;
    session = next;
    const [command, ...args] = host.argv(next);
    const tui = spawn(command, args, { env: host.env, stdio: "inherit", windowsHide: true });
    child = tui;
    tui.on("exit", (code, signal) => {
      if (child !== tui) return;
      child = undefined;
      const asked = detaching;
      detaching = false;
      if (!asked && !host.stopping()) host.onUnexpectedExit(code, signal);
    });
  }

  async function detach(): Promise<boolean> {
    const tui = child;
    if (!tui) return true;
    detaching = true;
    try {
      await reapChild(tui);
      return true;
    } catch {
      if (child === tui) detaching = false;
      return false;
    }
  }

  const server = createServer((sock: Socket) => {
    sock.on("error", () => undefined);
    serverExchange(sock, host.endpoint, ({ request, seal }) => {
      // A malformed frame answers as a refusal rather than throwing: the exchange has already
      // proven both ends, so a body that is not JSON is a client bug to name, not a launcher crash.
      let frame: { op?: string; session?: string };
      try {
        frame = JSON.parse(request) as { op?: string; session?: string };
      } catch {
        try { sock.end(seal(JSON.stringify({ ok: false, reason: "malformed TUI control frame" })).line); } catch { /* client gone */ }
        return;
      }
      const answer = (body: { ok: boolean; reason?: string }): void => {
        try { sock.end(seal(JSON.stringify(body)).line); } catch { /* client gone */ }
      };
      if (frame.op === "detach") {
        void detach().then((ok) => answer(ok ? { ok: true } : { ok: false, reason: "the OpenCode TUI did not exit" }));
        return;
      }
      if (frame.op === "attach") {
        const id = frame.session || session;
        if (!id) return answer({ ok: false, reason: "there is no OpenCode session to attach" });
        if (host.stopping()) return answer({ ok: false, reason: "this opencode seat is shutting down" });
        attach(id);
        return answer({ ok: true });
      }
      answer({ ok: false, reason: "unknown TUI control op" });
    });
  });
  server.listen(host.endpoint.path);
  return {
    server,
    attach,
    detach,
    close(): void {
      server.close();
      if (process.platform !== "win32") rmSync(join(host.endpoint.path, ".."), { recursive: true, force: true });
    },
  };
}
