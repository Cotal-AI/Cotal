import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { npmProgram } from "@cotal-ai/connector-core";

/** The Codex a child process can start. Codex's npm package runs a script that starts the `codex.exe` of its Windows package. */
export function codexProgram(named: string, env: NodeJS.ProcessEnv, platform = process.platform): string {
  return npmProgram(named, env, file => {
    if (!/\.js$/i.test(file)) return file;
    const [name, target] = process.arch === "arm64" ? ["@openai/codex-win32-arm64", "aarch64-pc-windows-msvc"] : ["@openai/codex-win32-x64", "x86_64-pc-windows-msvc"];
    try { return join(dirname(createRequire(realpathSync(file)).resolve(`${name}/package.json`)), "vendor", target, "bin", "codex.exe"); }
    catch { return undefined; }
  }, platform);
}
