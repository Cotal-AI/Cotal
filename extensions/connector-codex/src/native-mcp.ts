/**
 * `mcp-sign-in` of one MCP server the seat's thread runs, as Codex's own `codex mcp login` does:
 * `mcpServer/oauth/login` for that server and the seat's thread. Codex answers with the
 * authorization link and a login id, then reports `mcpServer/oauthLogin/completed` with that login
 * id once the owner finished or the attempt ended (codex-cli 0.173.0, mcp_processor
 * `mcp_server_oauth_login_response`). Codex waits 300 s by default (`perform_oauth_login.rs`
 * `DEFAULT_OAUTH_TIMEOUT_SECS`), which is the longest a sign-in link may stay shown, so the link
 * expires when Codex stops waiting. The callback lands on the seat's host, so the owner signs in on
 * that machine.
 *
 * It is served only while the seat's Codex keeps MCP tokens in its file store, inside the seat's
 * private CODEX_HOME. Codex's default store is the OS keyring, keyed by server name and URL alone,
 * which every Codex home of the same OS user reads (see `privateMcpCredentials`). A Manager-started
 * seat sets the file store at launch and keeps the tokens for its own lifecycle only
 * (mcp-credentials.ts); when it could not clear another lifecycle's tokens, it starts no sign-in.
 */
import { NativeRefused, type NativeActRequest, type NativeActResult, type NativeSettlement } from "@cotal-ai/connector-core";
import { AGENT_NATIVE_SIGN_IN_TTL_MS, type NativeMcpRow } from "@cotal-ai/core";
import { AppServerRpcError } from "./app-server.js";
import type { NativeWriteMethod, NativeWriteParams } from "./native.js";
import { privateMcpCredentials } from "./native-rows.js";

/** What the sign-in needs from the seat's app-server client. */
export interface McpSignInHost {
  readonly thread: string | undefined;
  /** The seat keeps MCP sign-ins in its own home for this lifecycle only. */
  readonly mcpSignIn?: boolean;
  readonly cwd: string;
  nativeRequest(method: string, params: Record<string, unknown>): Promise<unknown>;
  nativeWrite(method: NativeWriteMethod, params: NativeWriteParams): Promise<unknown>;
}

/** Sign-ins Codex is waiting on, by login id. */
type Waiting = Map<string, { name: string; settle: (o: NativeSettlement) => void; timer: ReturnType<typeof setTimeout> }>;

export function mcpSignIn(host: () => McpSignInHost) {
  /** The server name Codex listed behind each MCP row id, and whether that row offered a sign-in. */
  const servers = new Map<string, { name: string; signIn: boolean }>();
  const waiting: Waiting = new Map();
  /** Settled refused without a reason from Codex: its error text stays with the connector. */
  const failed = (settle: (o: NativeSettlement) => void) => settle({ status: "refused", code: "failed-precondition", reason: "the MCP server sign-in did not complete" });

  async function act(req: NativeActRequest, settle: (o: NativeSettlement) => void): Promise<NativeActResult> {
    const server = servers.get(req.resourceId);
    if (!server) throw new NativeRefused("the MCP server is not one this seat listed", "not-found");
    if (!server.signIn) throw new NativeRefused("Codex does not report this MCP server needing a sign-in", "failed-precondition");
    if (host().mcpSignIn !== true) throw new NativeRefused("this seat could not clear MCP sign-ins left by another seat, so it starts none", "failed-precondition");
    const threadId = host().thread;
    if (!threadId) throw new NativeRefused("the Codex thread has not started", "failed-precondition");
    if ([...waiting.values()].some((w) => w.name === server.name)) throw new NativeRefused("a sign-in to this MCP server is already open", "failed-precondition");
    // The store is read again at use: a token in the OS keyring would reach every Codex of this OS user.
    const config = await host().nativeRequest("config/read", { includeLayers: false, cwd: host().cwd });
    if (!privateMcpCredentials(config)) throw new NativeRefused("this seat's Codex keeps MCP sign-ins in the OS keyring, which other Codex homes of the same OS user read", "failed-precondition");
    const timeoutSecs = AGENT_NATIVE_SIGN_IN_TTL_MS / 1000;
    let answer: unknown;
    try {
      answer = await host().nativeWrite("mcpServer/oauth/login", { name: server.name, threadId, timeoutSecs });
    } catch (e) {
      if (e instanceof AppServerRpcError) throw new NativeRefused("Codex refused to start the sign-in", "failed-precondition");
      throw e;
    }
    const url = (answer as { authorizationUrl?: unknown } | undefined)?.authorizationUrl;
    const loginId = (answer as { loginId?: unknown } | undefined)?.loginId;
    // Without a login id the completion cannot be told apart from another attempt's.
    if (typeof url !== "string" || typeof loginId !== "string" || !loginId) throw new Error("Codex answered the sign-in without a link and a login id");
    const timer = setTimeout(() => waiting.delete(loginId), AGENT_NATIVE_SIGN_IN_TTL_MS + 5_000);
    timer.unref?.();
    waiting.set(loginId, { name: server.name, settle, timer });
    return { status: "authorizing", url, expiresAt: Date.now() + AGENT_NATIVE_SIGN_IN_TTL_MS };
  }

  return {
    act,
    /** What one MCP read listed: `listed` is Codex's own server list, `rows` what it read as. The rows'
     *  offers change now; the server lookup changes only through the returned commit, which runs once
     *  the lane admits the page. */
    listed(listed: readonly unknown[], rows: NativeMcpRow[], idOf: (name: string) => string): () => void {
      // A seat that could not clear another lifecycle's sign-ins offers none.
      if (host().mcpSignIn !== true) for (const r of rows) r.actions = r.actions.filter((a) => a.action !== "mcp-sign-in");
      const next = new Map<string, { name: string; signIn: boolean }>();
      for (const s of listed as ({ name?: unknown } | null)[]) {
        if (typeof s?.name !== "string") continue;
        const id = idOf(s.name);
        next.set(id, { name: s.name, signIn: rows.some((r) => r.id === id && r.actions.some((a) => a.action === "mcp-sign-in")) });
      }
      return () => { for (const [id, server] of next) servers.set(id, server); };
    },
    /** `mcpServer/oauthLogin/completed` for a login this seat started settles it. */
    observe(method: string, params?: Record<string, unknown>): void {
      if (method !== "mcpServer/oauthLogin/completed" || typeof params?.loginId !== "string") return;
      const w = waiting.get(params.loginId);
      if (!w || params.name !== w.name) return;
      waiting.delete(params.loginId);
      clearTimeout(w.timer);
      if (params.success === true) w.settle({ status: "applied" });
      else failed(w.settle);
    },
  };
}
