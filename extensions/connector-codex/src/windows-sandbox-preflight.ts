import { closeSync, mkdirSync, writeSync } from "node:fs";
import { join } from "node:path";
import { EP_LAUNCH_DEPENDENCY, EpEnvelopeError, hardenPrivate, openPrivateAppend, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { codexChildEnv } from "./app-server-launch.js";
import { askAppServer } from "./app-server-once.js";
import { configOverrides } from "./codex-config.js";
import { codexProgram } from "./codex-program.js";
import { codexSeatHome } from "./session.js";
import {
  selectedWindowsSandbox, setWindowsSeatTemp, usesWindowsSandboxDefault, windowsLaunch, windowsSandboxPolicyRefusal,
  WINDOWS_LAUNCH_CHECKED,
} from "./windows-sandbox.js";

export async function checkWindowsSandbox(opts: LaunchOpts, cwd: string, spec: LaunchSpec): Promise<void> {
  if (opts.askPermissions || !spec.env) return;
  const env = spec.env;
  const context = windowsLaunch(cwd, opts.fullAccess);
  const tier = env.COTAL_CODEX_SERVICE_TIER;
  const supplied = configOverrides(opts.model, opts.variant, false, tier, env);
  if (!usesWindowsSandboxDefault(supplied, context)) return;
  let defaulted = false;
  const effective = configOverrides(opts.model, opts.variant, false, tier, env, { ...context, onDefault: () => { defaulted = true; } });
  const backend = selectedWindowsSandbox(effective);
  if (backend === undefined) return;
  const home = codexSeatHome(env.COTAL_CODEX_HOME!, opts.space, opts.name);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  hardenPrivate(home, "dir");
  if (defaulted) setWindowsSeatTemp(env, home);
  const bin = codexProgram(env.COTAL_CODEX_BIN?.trim() || env.COTAL_CODEX_RESOLVED_BIN?.trim() || "codex", env);
  const from = performance.now();
  const policy = await checkWindowsSandboxPolicy({ bin, cwd, env: codexChildEnv(env, home), configOverrides: effective }, backend);
  const timing = `Windows sandbox policy check: ${Math.round(performance.now() - from)} ms, ${policy.answered ? "answered" : "no answer"}`;
  try {
    const fd = openPrivateAppend(join(home, "host.log"));
    try { writeSync(fd, `${timing}\n`); } finally { closeSync(fd); }
  } catch { /* Logging a duration does not decide whether a launch can proceed. */ }
  if (policy.refusal) throw new EpEnvelopeError("unavailable", policy.refusal, [{ kind: EP_LAUNCH_DEPENDENCY }], "not-executed");

  // Carry the checked setting to the host without rereading the personal config after admission.
  env.COTAL_CODEX_CONFIG = JSON.stringify(Object.fromEntries(effective));
  env[WINDOWS_LAUNCH_CHECKED] = "1";
}

export async function checkWindowsSandboxPolicy(options: Pick<Parameters<typeof askAppServer>[0], "bin" | "cwd" | "env" | "configOverrides">,
  backend: string, boundMs = 10_000): Promise<{ answered: boolean; refusal?: string }> {
  const answer = await askAppServer({ ...options, method: "configRequirements/read", params: {},
    experimentalApi: true, boundMs }).catch(() => undefined);
  return { answered: answer !== undefined, refusal: windowsSandboxPolicyRefusal(answer, backend) };
}
