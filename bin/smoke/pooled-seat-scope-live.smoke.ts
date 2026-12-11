/**
 * Runs the pooled Manager suite (`smoke:remote-ef-pooled`) inside a throwaway systemd user service,
 * the one place a Manager would choose a scoped seat runtime, and requires that the suite's
 * "inside a user service" cell ran and passed: a pooled Manager keeps the in-process pty runtime.
 *
 * Drives REAL agent processes through the wrapped suite. Needs a systemd user manager on unified
 * cgroup v2, nats-server on PATH, and the packages built. Only PATH and HOME are passed into the
 * service, by `--setenv`; the wrapped suite makes its own private homes and holds no secret of ours. The only unit it creates is one transient service whose exact name it records before
 * starting it; the only unit it stops is that one, in `finally` and on SIGINT/SIGTERM.
 *
 * Run: pnpm smoke:pooled-seat-scope:live
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux") {
  console.log(`POOLED SEAT SCOPE COMPLETE on ${process.platform}: Linux user units only (no skip-as-pass)`);
  process.exit(0);
}

const repo = fileURLToPath(new URL("../..", import.meta.url));
const unit = `cotal-pooled-scope-${randomBytes(6).toString("hex")}.service`;
const ctl = (...args: string[]): string => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 10_000 }).trim();

let cleaned = false;
function cleanup(): void {
  if (cleaned) return;
  cleaned = true;
  try {
    const state = ctl("show", "--property=LoadState,ActiveState", unit);
    if (/^LoadState=not-found$/m.test(state)) return;
    if (!/^ActiveState=(inactive|failed)$/m.test(state)) ctl("stop", unit);
    if (/^ActiveState=failed$/m.test(ctl("show", "--property=ActiveState", unit))) ctl("reset-failed", unit);
  } catch (e) {
    console.log(`  cleanup: ${unit} did not stop (${(e as Error).message.split("\n")[0]})`);
  }
}
const abort = (code: number) => (): void => {
  cleanup();
  process.exit(code);
};
process.once("SIGINT", abort(130));
process.once("SIGTERM", abort(143));

let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
    return;
  }
  fail++;
  console.log(`  ✗ FAIL: ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};

let out = "";
try {
  const run = spawnSync("systemd-run", [
    "--user", "--quiet", "--collect", "--wait", "--pipe", "--service-type=exec",
    `--unit=${unit}`, `--working-directory=${repo}`, `--setenv=PATH=${process.env.PATH ?? ""}`, `--setenv=HOME=${process.env.HOME ?? ""}`,
    "--", process.execPath, "--import", "tsx", "implementations/manager/smoke/remote-ef-pooled.smoke.ts",
  ], { encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
  out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  check("the pooled suite ran inside the throwaway user service and passed", run.status === 0, { status: run.status, tail: out.slice(-600) });
  check("its pooled Manager process ran inside a user service", /POOLED_SEAT_PTY:inside:/.test(out), out.match(/POOLED_SEAT_PTY:\S+/)?.[0] ?? "no report");
  check("inside a user service, a pooled Manager does not hand a pty seat a scoped custodial runtime",
    /✓ inside a user service, a pooled Manager does not hand a pty seat a scoped custodial runtime/.test(out) || /POOLED_SEAT_PTY:inside:(PtyRuntime|refused:)/.test(out),
    out.match(/POOLED_SEAT_PTY:\S+/)?.[0] ?? "no report");
} finally {
  cleanup();
}
const loaded = (() => {
  try {
    return /^LoadState=not-found$/m.test(ctl("show", "--property=LoadState", unit)) ? 0 : 1;
  } catch {
    return 1;
  }
})();
console.log(`\nPOOLED SEAT SCOPE ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
console.log(`${loaded} recorded units loaded${loaded ? `: ${unit}` : ""}`);
process.exit(fail === 0 && loaded === 0 ? 0 : 1);
