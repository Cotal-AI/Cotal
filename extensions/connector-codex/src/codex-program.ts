import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { npmProgram } from "@cotal-ai/connector-core";

/** The program that Codex's npm package starts from its script `file`: the one in its package for this system. */
export function npmCodex(file: string, platform = process.platform): string | undefined {
  const [arch, cpu] = process.arch === "arm64" ? ["arm64", "aarch64"] : ["x64", "x86_64"];
  const [system, target, program] = platform === "win32" ? ["win32", "pc-windows-msvc", "codex.exe"] : ["linux", "unknown-linux-musl", "codex"];
  try { return join(dirname(createRequire(realpathSync(file)).resolve(`@openai/codex-${system}-${arch}/package.json`)), "vendor", `${cpu}-${target}`, "bin", program!); }
  catch { return undefined; }
}

/** The Codex a child process can start. Codex's npm package runs a script that starts the `codex.exe` of its Windows package. */
export function codexProgram(named: string, env: NodeJS.ProcessEnv, platform = process.platform): string {
  return npmProgram(named, env, file => /\.js$/i.test(file) ? npmCodex(file, platform) : file, platform);
}

/** The environment of a Codex that no agent runs: the operator's own (their CODEX_HOME/auth), with the
 *  mesh identity scrubbed so a catalog probe can never look like a managed session. */
export function discoveryEnv(path?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("COTAL_")) delete env[k];
  // The PATH Codex was found on, under the name this process already uses for it, when the Manager names one.
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path");
  if (path !== undefined && pathKey !== undefined) env[pathKey] = path;
  return env;
}

/** The file a launch runs: the operator pin, then the path boot resolved, then the bare name. The
 *  pin is read here because discoveryEnv strips every COTAL_* key, which is what keeps a catalog
 *  probe from looking like a managed seat. A later PATH change cannot pick a different file. */
export function codexBin(resolved: Readonly<Record<string, string>> | undefined, env: NodeJS.ProcessEnv): string {
  return codexProgram(process.env.COTAL_CODEX_BIN?.trim() || resolved?.codex || "codex", env);
}
