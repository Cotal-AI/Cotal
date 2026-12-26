/** The account's row for a space reports its agent host's own state. The machine status service is a
 *  separate thing: its unapproved state is reported beside it, and is never taken for the state of the
 *  space. Only a space that was left, and whose old service records couldn't be removed, reads that.
 *  Drives the real createAccountReconciler with stub services and Managers, so nothing is hosted. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(realpathSync(tmpdir()), "cotal-space-start-exits-"));
const previousHome = process.env.COTAL_HOME;
const previousTelemetry = [process.env.DO_NOT_TRACK, process.env.COTAL_TELEMETRY];
process.env.COTAL_HOME = home;
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_TELEMETRY = "off";
mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });

let checks = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  checks++;
  if (!ok) { console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail)); process.exitCode = 1; }
  else console.log(`ok   ${name}`);
};

// One space per host state. "no-host" has no host row.
const HOST_STATE: Record<string, string> = { starting: "starting", restarting: "restarting", refused: "refused", stopping: "stopping", stopped: "stopped" };
const spaces = [...Object.keys(HOST_STATE), "no-host"].map(name => `${name}-proof`);
const owner = "0".repeat(64);
writeFileSync(join(home, "daemon", "account-spaces.json"), JSON.stringify({ v: 1, spaces: Object.fromEntries(spaces.map(slug => [slug, { owner, id: `stable-${slug}`, revision: 1 }])) }));

// The machine status service waits for the space owner's approval, for every space.
let serviceState = "approval-pending";
const services = {
  register: async () => ({ outcome: "refused" }), connect: async () => ({ state: "approval-pending" }),
  disconnect: async () => ({ state: "not-requested" }), status: () => ({ state: serviceState }),
  resume: async () => [], close: async () => {},
};
const managers = {
  status: (space: string) => {
    const state = HOST_STATE[space.replace(/-proof$/, "")];
    return state ? { space, state, restarts: 4, hostingIntent: true } : { space, state: "stopped", restarts: 0, hostingIntent: false };
  },
  startupFailure: () => undefined, hasLiveChild: () => false,
  refresh: async () => ({ space: "", state: "stopped" }), start: async () => ({ space: "", state: "stopped" }),
  disconnect: async () => ({}),
};

try {
  const { createAccountReconciler } = await import("../daemon/account-reconcile.js");
  const view = createAccountReconciler(home, services as never, managers as never).view();
  const row = (name: string) => view.find(item => item.space === `${name}-proof`);
  check("a space whose agent host is starting reads starting, not the machine service's state", row("starting")?.observed === "starting", row("starting"));
  check("a space whose agent host is restarting between two exits reads starting", row("restarting")?.observed === "starting", row("restarting"));
  check("the machine service's own state stays beside it", row("starting")?.machineService === "approval-pending", row("starting"));
  for (const name of ["refused", "stopping", "stopped"])
    check(`a space whose host is ${name} reads ${name}`, row(name)?.observed === name, row(name));
  check("a space without a host reads stopped, with the machine service's state beside it", row("no-host")?.observed === "stopped" && row("no-host")?.machineService === "approval-pending", row("no-host"));
  serviceState = "local-state-error";
  const left = createAccountReconciler(home, services as never, managers as never).view().find(item => item.space === "stopped-proof");
  check("a space that was left says that its old service records couldn't be removed", left?.desired === false && left.observed === "local-state-error", left);
} finally {
  if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome;
  if (previousTelemetry[0] === undefined) delete process.env.DO_NOT_TRACK; else process.env.DO_NOT_TRACK = previousTelemetry[0];
  if (previousTelemetry[1] === undefined) delete process.env.COTAL_TELEMETRY; else process.env.COTAL_TELEMETRY = previousTelemetry[1];
  rmSync(home, { recursive: true, force: true });
}
console.log(`${checks} checks, ${process.exitCode ? "FAILED" : "passed"}`);
