import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** npm and pnpm put only a `<name>.cmd` on a Windows PATH, and a program can't start a command file without a shell.
 *  Give the executable behind it instead, so ending the child ends the agent app and not a wrapper. `executable` turns
 *  the file a command file runs into that program, for an app whose command file runs a script. */
export function npmProgram(named: string, env: NodeJS.ProcessEnv, executable = (file: string): string | undefined => file, platform = process.platform): string {
  if (platform !== "win32") return named;
  const behind = (commandFile: string): string | undefined => {
    const file = commandFileTarget(commandFile), program = file && executable(file);
    return program && /\.exe$/i.test(program) && existsSync(program) ? program : undefined;
  };
  if (/[\\/]/.test(named)) return behind(named) ?? named;
  const path = env[Object.keys(env).find(key => key.toLowerCase() === "path") ?? "PATH"] ?? "";
  const folders = path.split(";").filter(Boolean);
  if (folders.some(folder => existsSync(join(folder, `${named}.exe`)))) return named;
  for (const folder of folders) {
    const program = behind(join(folder, `${named}.cmd`));
    if (program) return program;
  }
  return named;
}

/** The package file an npm or pnpm command file runs. */
function commandFileTarget(commandFile: string): string | undefined {
  if (!/\.cmd$/i.test(commandFile)) return undefined;
  let text: string;
  try { text = readFileSync(commandFile, "utf8"); } catch { return undefined; }
  const relative = /"%(?:dp0%|~dp0)\\([^"%]*node_modules\\[^"%]+)"/i.exec(text)?.[1];
  return relative && join(dirname(commandFile), relative.replaceAll("\\", "/"));
}
