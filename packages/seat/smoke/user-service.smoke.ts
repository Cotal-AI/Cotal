/**
 * The three answers to "does this launcher run inside a systemd user service": inside (and which
 * unit), proved outside, or cannot tell. Fed the text `/proc/self/cgroup` would hold, so it starts
 * nothing and needs no particular host. The S cells refuse a launch before any process starts.
 */
import * as scope from "../src/scope.js";
import { existsSync, rmSync } from "node:fs";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";
import { launchSeat, reapSeat, recordPath, seatId, type SeatRecord } from "../src/index.js";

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

type Topology = { state: "inside"; unit: string } | { state: "outside" } | { state: "unknown"; reason: string };
// Reached by name so the suite compiles before the classifier exists, and fails its cells instead.
const classify = (scope as unknown as { classifyUserService?: (text: string | Error) => Topology }).classifyUserService;
const read = (text: string | Error): Topology | undefined => {
  try {
    return classify?.(text);
  } catch {
    return undefined;
  }
};

const inside = read("0::/user.slice/user-1000.slice/user@1000.service/app.slice/cotal-manager-abc-def.service\n");
check("P1 a v2 cgroup through user@<uid>.service ending in a .service: inside, naming that unit", inside?.state === "inside" && inside.unit === "cotal-manager-abc-def.service", inside);

const session = read("0::/user.slice/user-1000.slice/session-4.scope\n");
check("P2 a v2 login session scope: proved outside", session?.state === "outside", session);

const ownScope = read("0::/user.slice/user-1000.slice/user@1000.service/app.slice/cotal-seat-0123.scope\n");
check("P3 a v2 cgroup under user@<uid>.service ending in a .scope: proved outside (no service stop owns it)", ownScope?.state === "outside", ownScope);

const system = read("0::/system.slice/github-runner.service\n");
check("P4 a v2 system service: proved outside", system?.state === "outside", system);

const unreadable = read(Object.assign(new Error("EACCES"), { code: "EACCES" }));
check("P5 an unreadable cgroup file: unknown, never outside", unreadable?.state === "unknown", unreadable);

const v1 = read("12:pids:/user.slice\n11:memory:/user.slice\n1:name=systemd:/user.slice/user-1000.slice/user@1000.service/x.service\n");
check("P6 cgroup v1 only: unknown, never outside", v1?.state === "unknown", v1);

const hybrid = read("12:pids:/user.slice\n1:name=systemd:/user.slice/user-1000.slice/user@1000.service/x.service\n0::/user.slice/user-1000.slice/user@1000.service/x.service\n");
check("P7 a hybrid hierarchy (v1 lines beside the 0:: line): unknown, as the hosted unit's own launch check treats it", hybrid?.state === "unknown", hybrid);

const garbage = read("not a cgroup file\n");
check("P8 a shape it does not know: unknown, never outside", garbage?.state === "unknown", garbage);

const sub = read("0::/user.slice/user-1000.slice/user@1000.service/app.slice/cotal-manager-abc-def.service/worker\n");
check("P9 a subgroup under a user service (the leaf is not the .service): not proved outside; inside, naming the enclosing service", sub?.state === "inside" && sub.unit === "cotal-manager-abc-def.service", sub);

const deep = read("0::/user.slice/user-1000.slice/user@1000.service/app.slice/cotal-manager-abc-def.service/a/b.scope\n");
check("P10 a deeper group of any kind under a user service: inside, naming that service, never outside", deep?.state === "inside" && deep.unit === "cotal-manager-abc-def.service", deep);

// S: a launch the caller chose to scope carries that requirement to the spawn boundary. The required
// service is one no host runs this suite in, so the launcher's own read can never meet it: the launch
// must refuse before any process exists, wherever the suite runs.
if (process.platform === "linux") {
  const root = makeSeatRoot("cotal-seat-req-");
  const id = seatId();
  let refused = "";
  let started: SeatRecord | undefined;
  try {
    started = launchSeat({
      root, name: "required", id, cwd: process.cwd(), space: "space-under-test", managerInstanceId: "manager-under-test",
      spec: { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } },
      userService: "cotal-never-this-host.service",
    } as Parameters<typeof launchSeat>[0]);
  } catch (e) {
    refused = (e as Error).message;
  }
  check("S1 a launch chosen scoped refuses before spawn when its launcher is not in the required user service: no custody record", refused !== "" && !existsSync(recordPath(root, id)), { refused, record: existsSync(recordPath(root, id)) });
  check("S2 the refusal says the seat was not started because its scope placement could not be met", /not started/.test(refused) && /scope/.test(refused), refused);
  // Before the fix the launch is not refused and starts this suite's own seat: reap exactly that one.
  if (started) await reapSeat(root, started.id, { graceMs: 3_000 }).catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nSEAT USER SERVICE ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
