/** The launchd argument vector carries the working directory for native definition checks. */
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

const [directory, entry, ...args] = process.argv.slice(2);
if (process.platform !== "darwin" || process.ppid !== 1 || !directory || !entry ||
    !isAbsolute(directory) || !isAbsolute(entry) || args[0] !== "__machine-manager") {
  throw new Error("The hosted Manager LaunchAgent requires its recorded directory and entry");
}
const stat = lstatSync(directory);
if (!stat.isDirectory() || stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o700) {
  throw new Error("The hosted Manager working directory is not private");
}
process.chdir(directory);
process.argv = [process.execPath, entry, ...args];
await import(pathToFileURL(entry).href);
