import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EP_LAUNCH_DEPENDENCY, EpEnvelopeError, type LaunchObstacle, type LaunchOpts } from "@cotal-ai/core";
import { launchEnv } from "@cotal-ai/connector-core";
import { codexChildEnv } from "./app-server-launch.js";
import { configOverrides } from "./codex-config.js";
import { codexProgram } from "./codex-program.js";
import { namespacesLimited, SANDBOX_PAGE, sandboxPermission } from "./sandbox-permission.js";

// What bubblewrap says with network access, on systems without user namespaces, and without network access.
const NAMESPACE_FAILURE = /setting up uid map: permission denied|no permissions to create a new namespace|loopback: failed rtm_newaddr: operation not permitted/i;

/** Ask the Codex of this launch to run one harmless command in its sandbox. Only its answer that this computer blocks user namespaces refuses
 *  the launch: then no command of the agent could run. Any other outcome says nothing for sure, so the launch goes on. The agent may still be
 *  refused, so the question runs under an empty private home and not under the agent's own. */
export async function checkLinuxSandbox(opts: LaunchOpts, cwd: string, envOf: () => Record<string, string>): Promise<void> {
  if (process.platform !== "linux" || opts.askPermissions) return;
  const env = envOf(), overrides = sandboxed(configOverrides(opts.model, opts.variant, false, env.COTAL_CODEX_SERVICE_TIER, env));
  if (overrides && await blocks(env, overrides, cwd, 10_000))
    throw new EpEnvelopeError("unavailable", `Codex can't run commands in its Linux sandbox because this computer doesn't allow the user namespaces it needs. ${wayOut(binOf(env))}`,
      [{ kind: EP_LAUNCH_DEPENDENCY }], "not-executed");
}

/** What a person can do about it, for a refusal in a terminal or on another computer. */
export function wayOut(bin: string, limited = namespacesLimited()): string {
  if (!limited) return `Install your distribution's bubblewrap package, then start the agent again. ${SANDBOX_PAGE} says more.`;
  const allowed = sandboxPermission(bin);
  return typeof allowed === "string" ? `${allowed} ${SANDBOX_PAGE} says what to do.`
    : `An administrator can allow them with one command in a terminal on this computer. ${allowed.effect} The command: \`${allowed.run}\`. This takes it back: \`${allowed.undo}\`. Once they are allowed, start the agent again.`;
}

/** What keeps Codex agents from starting here, for the desktop app. Only where AppArmor limits user namespaces does it put the question of
 *  {@link checkLinuxSandbox} to the Codex found here, and with less time, because a person waits for the list. */
export async function linuxSandboxObstacle({ resolvedBinaries, resolvedPath }: Pick<LaunchOpts, "resolvedBinaries" | "resolvedPath"> = {}, limited = namespacesLimited()): Promise<LaunchObstacle | undefined> {
  if (!limited) return undefined;
  const env: Record<string, string> = { ...launchEnv({ path: resolvedPath }), ...(resolvedBinaries?.codex ? { COTAL_CODEX_RESOLVED_BIN: resolvedBinaries.codex } : {}) };
  const overrides = sandboxed(configOverrides(undefined, undefined, false, env.COTAL_CODEX_SERVICE_TIER, env));
  if (!overrides || !await blocks(env, overrides, undefined, 3_000)) return undefined;
  const reason = "Codex agents can't start on this computer yet. Codex runs their commands in a sandbox, and this system doesn't let it make one.", allowed = sandboxPermission(binOf(env));
  return typeof allowed === "string" ? { reason: `${reason} ${allowed} ${SANDBOX_PAGE} says what to do.` } : { reason, command: allowed };
}

/** The Codex that a launch with this environment starts. */
const binOf = (env: NodeJS.ProcessEnv): string => codexProgram(env.COTAL_CODEX_BIN?.trim() || env.COTAL_CODEX_RESOLVED_BIN?.trim() || "codex", env);

/** The overrides again, where Codex runs every command in its sandbox and asks nobody. */
function sandboxed(overrides: [string, string][]): [string, string][] | undefined {
  const value = (name: string) => overrides.find(([key]) => key === name)?.[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  const sandbox = value("sandbox_mode");
  return value("approval_policy") === "never" && (sandbox === "workspace-write" || sandbox === "read-only") ? overrides : undefined;
}

/** Whether Codex says that this computer blocks user namespaces. It runs in `cwd`, or else in the empty home made for the question. */
async function blocks(env: Record<string, string>, overrides: [string, string][], cwd: string | undefined, timeoutMs: number): Promise<boolean> {
  const args = ["sandbox", ...overrides.flatMap(([key, value]) => ["-c", `${key}=${value}`]), "--", "/usr/bin/true"];
  const home = mkdtempSync(join(tmpdir(), "cotal-codex-sandbox-"));
  try { return await namespacesBlocked(binOf(env), args, cwd ?? home, codexChildEnv(env, home), timeoutMs); }
  finally { await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined); }
}

function namespacesBlocked(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(bin, args, { cwd, env, detached: true, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let tail = "", blocked = false;
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      tail += text;
      blocked ||= NAMESPACE_FAILURE.test(tail);
      tail = tail.slice(-128);
    });
    const finish = (answer: boolean) => { clearTimeout(timer); resolve(answer); };
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { child.kill("SIGKILL"); }
      }
      child.stderr.destroy();
      child.unref();
      finish(false);
    }, timeoutMs);
    // A Codex that can't be started never tested the sandbox; the launch reports it as usual.
    child.once("error", () => finish(false));
    child.once("close", code => finish(code !== 0 && blocked));
  });
}
