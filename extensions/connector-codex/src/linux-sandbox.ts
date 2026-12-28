import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { EP_LAUNCH_DEPENDENCY, EpEnvelopeError, hardenPrivate, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { codexChildEnv } from "./app-server-launch.js";
import { configOverrides } from "./codex-config.js";
import { codexProgram } from "./codex-program.js";
import { codexSeatHome } from "./session.js";

// What bubblewrap says with network access, on systems without user namespaces, and without network access.
const NAMESPACE_FAILURE = /setting up uid map: permission denied|no permissions to create a new namespace|loopback: failed rtm_newaddr: operation not permitted/i;

/** Ask the Codex of this launch to run one harmless command in its sandbox. Only its answer that this computer blocks user namespaces refuses
 *  the launch: then no command of the agent could run. Any other outcome says nothing for sure, so the launch goes on. */
export async function checkLinuxSandbox(opts: LaunchOpts, cwd: string, spec: LaunchSpec): Promise<void> {
  if (process.platform !== "linux" || opts.fullAccess || opts.askPermissions || !spec.env) return;
  const env = spec.env;
  const overrides = configOverrides(opts.model, opts.variant, false, env.COTAL_CODEX_SERVICE_TIER, env);
  const sandbox = overrides.find(([key]) => key === "sandbox_mode")?.[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  const approval = overrides.find(([key]) => key === "approval_policy")?.[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  if (approval !== "never" || (sandbox !== "workspace-write" && sandbox !== "read-only")) return;

  const home = codexSeatHome(env.COTAL_CODEX_HOME!, opts.space, opts.name);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  hardenPrivate(home, "dir");
  const bin = codexProgram(env.COTAL_CODEX_BIN?.trim() || env.COTAL_CODEX_RESOLVED_BIN?.trim() || "codex", env);
  const args = ["sandbox", ...overrides.flatMap(([key, value]) => ["-c", `${key}=${value}`]), "--", "/usr/bin/true"];
  if (await namespacesBlocked(bin, args, cwd, codexChildEnv(env, home)))
    throw new EpEnvelopeError("unavailable", "Codex can't run commands in its Linux sandbox because this computer doesn't allow the user namespaces it needs. Install your distribution's bubblewrap package. On Ubuntu 24.04, also install apparmor-profiles and load its bwrap-userns-restrict profile. Then start the agent again.",
      [{ kind: EP_LAUNCH_DEPENDENCY }], "not-executed");
}

function namespacesBlocked(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<boolean> {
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
    }, 10_000);
    // A Codex that can't be started never tested the sandbox; the launch reports it as usual.
    child.once("error", () => finish(false));
    child.once("close", code => finish(code !== 0 && blocked));
  });
}
