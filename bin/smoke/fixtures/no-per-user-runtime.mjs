import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** Preload that changes what a process sees at /run/user/<uid>, whatever the machine has there.
 *  SMOKE_PER_USER_RUNTIME: "absent" (default), "loose" (mode 0755) or "foreign" (owned by another uid). */
const lstatSync = fs.lstatSync;
fs.lstatSync = (file, ...args) => {
  if (file !== `/run/user/${process.geteuid()}`) return lstatSync(file, ...args);
  const shown = process.env.SMOKE_PER_USER_RUNTIME ?? "absent";
  if (shown === "absent") throw Object.assign(new Error("no per-user runtime directory"), { code: "ENOENT" });
  const real = lstatSync(file, ...args);
  return Object.create(real, shown === "loose" ? { mode: { value: (real.mode & ~0o777) | 0o755 } } : { uid: { value: real.uid + 1 } });
};
syncBuiltinESMExports();
