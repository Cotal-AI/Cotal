import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** npm and pnpm put only a `<name>.cmd` on a Windows PATH, and a program can't start a command file without a shell.
 *  Give the program a child process can start: the full path of the file that PATH leads to first. A bare name is never
 *  given back for a file that was found, because Windows looks in the child's own folder before it reads PATH, and that
 *  folder can be a project. `executable` turns the file a command file runs into that program, for an app whose command
 *  file runs a script. A command file with no program behind it is given as it is: it can't start without a shell, and
 *  no file further down PATH is what the person's shell would run. */
export function npmProgram(named: string, env: NodeJS.ProcessEnv, executable = (file: string): string | undefined => file, platform = process.platform): string {
  if (platform !== "win32") return named;
  const behind = (commandFile: string): string | undefined => {
    const file = commandFileTarget(commandFile), program = file && executable(file);
    return program && /\.exe$/i.test(program) && existsSync(program) ? program : undefined;
  };
  // A name with a folder or a drive says where the file is, so PATH has no part in it.
  if (/[\\/]|^[a-z]:/i.test(named)) return behind(named) ?? named;
  const path = env[Object.keys(env).find(key => key.toLowerCase() === "path") ?? "PATH"] ?? "";
  const files = /\.(?:exe|cmd)$/i.test(named) ? [named] : [`${named}.exe`, `${named}.cmd`];
  for (const folder of path.split(";").filter(Boolean)) {
    for (const name of files) {
      // A relative folder on PATH is relative to this process, so it is made absolute here and not left for the child's own folder to decide.
      const file = resolve(folder, name);
      if (isFile(file)) return behind(file) ?? file;
    }
  }
  return named;
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** The package file an npm or pnpm command file runs. The line that starts it names it, not a comment or an echo. pnpm 11 keeps its command files
 *  in a folder beside the one that holds the packages, so the path may go up first. */
function commandFileTarget(commandFile: string): string | undefined {
  if (!/\.cmd$/i.test(commandFile)) return undefined;
  let text: string;
  try { text = readFileSync(commandFile, "utf8"); } catch { return undefined; }
  for (const line of text.split(/\r?\n/)) {
    if (/^[\s@]*(?:rem\b|::|echo\b)/i.test(line)) continue;
    const target = /"%(?:dp0%|~dp0)\\([^"%]*node_modules\\[^"%]+)"/i.exec(line)?.[1];
    if (target) return resolve(dirname(commandFile), target.replaceAll("\\", "/"));
  }
  return undefined;
}
