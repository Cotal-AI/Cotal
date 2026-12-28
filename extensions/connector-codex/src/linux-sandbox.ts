import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { EP_LAUNCH_DEPENDENCY, EpEnvelopeError, hardenPrivate, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { codexChildEnv } from "./app-server-launch.js";
import { configOverrides } from "./codex-config.js";
import { codexProgram } from "./codex-program.js";
import { codexSeatHome } from "./session.js";

const NAMESPACE_FAILURE = /setting up uid map: permission denied|no permissions to create a new namespace/i;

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
  const reason = await sandboxRefusal(bin, args, cwd, codexChildEnv(env, home));
  if (reason) throw new EpEnvelopeError("unavailable", reason, [{ kind: EP_LAUNCH_DEPENDENCY }], "not-executed");
}

function sandboxRefusal(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise(resolve => {
    const child = spawn(bin, args, { cwd, env, detached: true, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let tail = "", namespaceFailure = false;
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      namespaceFailure ||= NAMESPACE_FAILURE.test(tail + text);
      tail = text.slice(-128);
    });
    const finish = (reason?: string) => { clearTimeout(timer); resolve(reason); };
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { child.kill("SIGKILL"); }
      }
      child.stderr.destroy();
      child.unref();
      finish();
    }, 10_000);
    child.once("error", (error: NodeJS.ErrnoException) => {
      // A missing executable never tested the sandbox; the launch reports it as usual.
      if (error.code === "ENOENT") return finish();
      finish(`Codex could not start its Linux sandbox check (${error.code ?? "process error"}).`);
    });
    child.once("close", (code, signal) => {
      if (code === 0) return finish();
      if (namespaceFailure) return finish("Codex cannot start commands in its Linux sandbox. Install your distribution's bubblewrap package. On Ubuntu 24.04, install and load the distribution's bwrap-userns-restrict AppArmor profile, then start the agent again.");
      finish(`Codex's Linux sandbox check ${signal ? `was stopped by ${signal}` : `exited with code ${code}`}. Run \`codex sandbox -- /usr/bin/true\` in the agent's folder to diagnose it.`);
    });
  });
}
