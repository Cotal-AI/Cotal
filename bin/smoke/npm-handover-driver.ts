/** Stands in for `cotal` started through npm's wrapper, for npm-handover.smoke.ts: it gives the real choice and hand-over the folders of the suite and the real process.execve.
 *  Without anything to hand over to, it does what the bootstrap does next, and runs a program that says so. */
import { chooseExecutionProgram, handOverToApp, npmCommandLink } from "../cotal.js";
import { dirname } from "node:path";

const uid = process.getuid!(), packageRoot = process.env.DRIVER_PACKAGE_ROOT!;
const selected = chooseExecutionProgram(packageRoot, selectedRoot => handOverToApp({
  platform: "linux", env: process.env, args: process.argv.slice(2), packageRoot, appRoot: process.env.DRIVER_APP_ROOT!,
  selectedRoot, nodeVersion: process.versions.node, appParents: [dirname(process.env.DRIVER_APP_ROOT!)],
  home: process.env.COTAL_HOME!, units: [`${process.env.COTAL_HOME!}/cotal-daemon.service`], locks: "/proc/locks", owner: uid, uid, tty: false,
  execve: (process as NodeJS.Process & { execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never }).execve?.bind(process), write: line => { process.stderr.write(`${line}\n`); },
}, Boolean(process.env.DRIVER_ENTRY) && npmCommandLink(packageRoot, process.env.DRIVER_ENTRY!)), line => { process.stderr.write(`${line}\n`); });
if (selected) console.log(`npm program ran: ${process.argv.slice(2).join("|")}`);
else process.exitCode = 1;
