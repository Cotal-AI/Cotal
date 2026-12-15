import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { writeSecretFileCreateOnly } from "@cotal-ai/core/secret-fs";
import { checkDir } from "./endpoint.js";

const unitPattern = /^cotal-[A-Za-z0-9_-]+\.service$/;

function environmentFile(folder: string, unit: string): string {
  if (!isAbsolute(folder) || /[\0\r\n]/.test(folder) || !unitPattern.test(unit)) throw new Error("Invalid private systemd environment file location");
  return join(folder, `${unit}.env`);
}

/** Publish once, before submitting the unit. The caller retains the file until all native starts are settled. */
export function systemdEnvironmentProperties(folder: string, unit: string, variables: NodeJS.ProcessEnv): string[] {
  const file = environmentFile(folder, unit);
  const lines = Object.entries(variables).filter((entry): entry is [string, string] => entry[1] !== undefined).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /\0/u.test(value) || Buffer.from(value).toString("utf8") !== value) throw new Error("Invalid systemd environment variable");
    // Both the old and new environment-file parsers preserve literal newlines in double quotes.
    return `${name}="${value.replace(/[\\"]/g, "\\$&")}"`;
  });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  checkDir(folder);
  writeSecretFileCreateOnly(file, `${lines.join("\n")}\n`);
  // The native property is a literal path, but the environment-file reader expands globs.
  return [`EnvironmentFile=${file.replace(/[\\*?\[\]]/g, "\\$&")}`];
}

/** Retire only after the caller proves the unit will not read its file again. */
export function retireSystemdEnvironment(folder: string, unit: string): void {
  const file = environmentFile(folder, unit);
  try { checkDir(folder); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o600) throw new Error("Systemd environment file is not an owned private regular file");
  rmSync(file, { force: true });
}

export function systemdEnvironmentUnits(folder: string): string[] {
  try { checkDir(folder); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  return readdirSync(folder).filter(name => name.endsWith(".env") && unitPattern.test(name.slice(0, -4))).map(name => name.slice(0, -4));
}
