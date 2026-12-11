/**
 * The four answers a launch can get when it asks whether the seat scope under its name is the one
 * its own `systemd-run` helper created. Fed the text the reads return, so no unit is started.
 */
import { classifyOccurrence } from "../src/scope.js";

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

const HELPER = 4242;
const INVOCATION = "0123456789abcdef0123456789abcdef";
const loaded = `LoadState=loaded\nControlGroup=/user.slice/user-1000.slice/user@1000.service/app.slice/cotal-seat-x.scope\nInvocationID=${INVOCATION}\n`;
const missing = "LoadState=not-found\nControlGroup=\nInvocationID=\n";
const gone = Object.assign(new Error("ENOENT"), { code: "ENOENT" });

const owned = classifyOccurrence(loaded, `17\n${HELPER}\n`, HELPER);
check("O1 the helper's pid is listed in the scope's cgroup.procs: owned, with that occurrence's invocation id", owned.owned === INVOCATION, owned);

const notYet = classifyOccurrence(missing, undefined, HELPER);
check("O2 the unit is not loaded: not-yet, nothing of this launch exists under that name", notYet.state === "not-yet" && notYet.owned === undefined, notYet);

const foreign = classifyOccurrence(loaded, "17\n18\n", HELPER);
check("O3 the unit is loaded and the helper's pid is not a member: foreign", foreign.state === "foreign" && foreign.owned === undefined, foreign);

const prefix = classifyOccurrence(loaded, `${HELPER}0\n1${HELPER}\n`, HELPER);
check("O4 a pid that only contains the helper's digits is not a member", prefix.state === "foreign", prefix);

const noManager = classifyOccurrence(undefined, undefined, HELPER);
check("O5 the user manager did not answer: unreadable, and not owned", noManager.state === "unreadable" && noManager.owned === undefined, noManager);

const noProcs = classifyOccurrence(loaded, gone, HELPER);
check("O6 cgroup.procs could not be read: unreadable, and not owned", noProcs.state === "unreadable" && noProcs.owned === undefined, noProcs);

const noInvocation = classifyOccurrence("LoadState=loaded\nControlGroup=/x.scope\nInvocationID=\n", `${HELPER}\n`, HELPER);
check("O7 a loaded unit with no invocation id yet is not counted as owned", noInvocation.owned === undefined, noInvocation);

console.log(`\nSEAT SCOPE OCCURRENCE ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
