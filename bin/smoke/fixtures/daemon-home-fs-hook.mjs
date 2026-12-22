// Test fixture only: loaded into the `cotal` child through NODE_OPTIONS=--import, so its execArgv, and the unit it renders,
// stay unchanged. It wraps one node:fs function and acts once at the planned call. In any process that is not the CLI named
// in the plan, such as the stand-in systemd tools the CLI runs, it does nothing.
import { createRequire, syncBuiltinESMExports } from "node:module";

const raw = process.env.LOST_HOME_FS_HOOK;
const fs = createRequire(import.meta.url)("node:fs");
const plan = raw ? JSON.parse(raw) : undefined;
const isCli = () => {
  try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(plan.cli); } catch { return false; }
};

if (plan && isCli()) {
  const { renameSync, mkdirSync, chmodSync, rmSync, appendFileSync, writeFileSync, readlinkSync, fstatSync } = fs;
  const real = fs[plan.fn];
  const isHomeDescriptorPath = (path) => {
    try { return typeof path === "string" && path.startsWith("/proc/self/fd/") && readlinkSync(path) === plan.home; } catch { return false; }
  };
  const isHomeDescriptor = (fd) => {
    try { return fstatSync(fd).isDirectory() && readlinkSync(`/proc/self/fd/${fd}`) === plan.home; } catch { return false; }
  };
  const matches = (args) => plan.fn === "openSync" ? args[0] === plan.target
    : plan.fn === "readdirSync" ? isHomeDescriptorPath(args[0])
    : plan.fn === "fchmodSync" ? isHomeDescriptor(args[0])
    : false;
  const act = () => {
    if (plan.act === "swap") { renameSync(plan.home, plan.aside); mkdirSync(plan.home); chmodSync(plan.home, 0o755); }
    else if (plan.act === "create") { mkdirSync(plan.home, { mode: 0o700 }); chmodSync(plan.home, 0o700); }
    else if (plan.act === "remove") rmSync(plan.home, { recursive: true });
    else if (plan.act === "append") appendFileSync(plan.unit, "# changed after the hardening\n");
    writeFileSync(plan.fired, `${plan.fn} ${seen}\n`);
  };
  let seen = 0, done = false;
  fs[plan.fn] = (...args) => {
    const step = !done && matches(args) && ++seen === plan.nth;
    if (step && plan.when === "before") { done = true; act(); }
    const out = real(...args);
    if (step && plan.when === "after") { done = true; act(); }
    return out;
  };
  syncBuiltinESMExports();
}
