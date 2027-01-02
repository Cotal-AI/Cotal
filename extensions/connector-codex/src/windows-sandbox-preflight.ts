import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EP_LAUNCH_DEPENDENCY, EpEnvelopeError, type LaunchOpts } from "@cotal-ai/core";
import { codexChildEnv } from "./app-server-launch.js";
import { askAppServer } from "./app-server-once.js";
import { configOverrides } from "./codex-config.js";
import { codexProgram } from "./codex-program.js";
import { selectedWindowsSandbox, usesWindowsSandboxDefault, windowsLaunch, windowsSandboxPolicyRefusal } from "./windows-sandbox.js";

/** Refuse a launch in a folder where the default sandbox can't work, and one whose sandbox the organization's Codex policy forbids. The agent may
 *  still be refused, so the policy question runs under an empty private home and not under the agent's own. The seat works out the same settings
 *  as it starts (`seatOverrides`). */
export async function checkWindowsSandbox(opts: LaunchOpts, cwd: string, launchEnv: () => Record<string, string>): Promise<void> {
  if (process.platform !== "win32" || opts.askPermissions) return;
  const env = launchEnv(), launch = windowsLaunch(cwd);
  const overrides = configOverrides(opts.model, opts.variant, false, env.COTAL_CODEX_SERVICE_TIER, env, launch);
  const backend = usesWindowsSandboxDefault(overrides, launch) ? selectedWindowsSandbox(overrides) : undefined;
  if (backend === undefined) return;
  const bin = codexProgram(env.COTAL_CODEX_BIN?.trim() || env.COTAL_CODEX_RESOLVED_BIN?.trim() || "codex", env);
  const home = mkdtempSync(join(tmpdir(), "cotal-codex-sandbox-"));
  let refusal: string | undefined;
  try { ({ refusal } = await checkWindowsSandboxPolicy({ bin, cwd, env: codexChildEnv(env, home), configOverrides: overrides }, backend)); }
  finally { await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined); }
  if (refusal) throw new EpEnvelopeError("unavailable", refusal, [{ kind: EP_LAUNCH_DEPENDENCY }], "not-executed");
}

export async function checkWindowsSandboxPolicy(options: Pick<Parameters<typeof askAppServer>[0], "bin" | "cwd" | "env" | "configOverrides">,
  backend: string, boundMs = 10_000): Promise<{ answered: boolean; refusal?: string }> {
  const answer = await askAppServer({ ...options, method: "configRequirements/read", params: {},
    experimentalApi: true, boundMs }).catch(() => undefined);
  return { answered: answer !== undefined, refusal: windowsSandboxPolicyRefusal(answer, backend) };
}
