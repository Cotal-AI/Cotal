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
