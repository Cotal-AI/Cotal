import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { ExtensionVersionSkew, OFFICIAL_COMMANDS } from "../ext-loader.js";
import { selfArgv } from "./self-exec.js";
import { cliVersion } from "./version.js";

/**
 * Reach the person when `cotal acp` cannot load its extension, as after `npm i -g cotal-ai` left
 * `@cotal-ai/acp` at an older version. ACP clients do not show an agent's stderr, so the refusal
 * alone reaches nobody and the agent just never starts.
 *
 * Started by a client (stdin is not a terminal), it answers as a minimal agent whose every session
 * asks for the terminal sign-in, with `why` as the reason, the way the `npx @cotal-ai/acp` launcher
 * answers when the extension is missing. The client runs that sign-in as `cotal acp --auth` in a
 * terminal: there, when this installation can bring the extension to its version, it runs that
 * command and then the sign-in. Returns the exit status when it handled the failure, or undefined
 * when the caller's refusal stands.
 */
export async function acpLoadFailure(pkg: string | undefined, error: unknown, words: readonly string[], why: string): Promise<number | undefined> {
  if (pkg !== OFFICIAL_COMMANDS.acp) return undefined;
  const fix = error instanceof ExtensionVersionSkew ? error.fix : undefined;
  if (!words.includes("--auth")) {
    if (process.stdin.isTTY) return undefined;
    await serveAcpRefusal(why, fix !== undefined);
    return 1;
  }
  if (!fix) return undefined;
  process.stderr.write(`Bringing ${pkg} to this Cotal's version with \`cotal ${fix.join(" ")}\`, then signing in.\n`);
  const [node, ...entry] = selfArgv();
  const fixed = spawnSync(node!, [...entry, ...fix], { stdio: "inherit", windowsHide: true });
  if (fixed.error) throw fixed.error;
  if (fixed.status !== 0) return fixed.status ?? 1;
  const signedIn = spawnSync(node!, [...entry, "acp", ...words], { stdio: "inherit", windowsHide: true });
  if (signedIn.error) throw signedIn.error;
  return signedIn.status ?? 1;
}

/** A minimal ACP agent on stdio that offers only the terminal sign-in and refuses every other
 *  request with `why`. It writes JSON-RPC lines directly, so the binary does not depend on the ACP
 *  SDK. Resolves when the client closes stdin. */
async function serveAcpRefusal(why: string, canFix: boolean): Promise<void> {
  const send = (message: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let request: { id?: unknown; method?: unknown } | null;
    try {
      request = JSON.parse(line) as { id?: unknown; method?: unknown } | null;
    } catch {
      continue;
    }
    // A line that is no request, a notification, or a response to nothing this agent asked: there is nothing to answer.
    if (request === null || request.id === undefined || request.id === null || typeof request.method !== "string") continue;
    if (request.method === "initialize") {
      send({ id: request.id, result: {
        protocolVersion: 1,
        agentInfo: { name: "cotal", title: "Cotal", version: cliVersion() },
        agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
        authMethods: [{
          type: "terminal",
          id: "cotal-sign-in",
          name: "Sign in to Cotal",
          description: canFix ? "Updates Cotal's ACP extension on this computer, then signs in." : "Shows why Cotal's ACP extension cannot start.",
          args: ["--auth"],
        }],
      } });
    } else {
      send({ id: request.id, error: { code: -32000, message: `Authentication required: ${why}` } });
    }
  }
}
