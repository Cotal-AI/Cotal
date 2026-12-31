/**
 * THE MESH COLUMN OF `cotal ps` MUST NOT RENDER A LIVENESS VERDICT FROM A BLIND OBSERVER.
 *
 * A live deployment, 2026-09-09: the manager's presence watch was dead under a live connection for hours.
 * Its roster froze, and `ps` printed `mesh offline` for every seat older than the freeze and
 * `not in roster` for every seat younger, all of them heartbeating. Operators and the lane
 * watchdog acted on those words. The row now carries the manager's own view state; this grades
 * the rendering of every (mesh, meshView) pair a manager can emit, and that `--json` carries
 * `meshView` through the compiled ps output contract unchanged.
 *
 * Run: pnpm smoke:ps-mesh-column
 */
import assert from "node:assert/strict";
import { attachChoiceLabel, joinedAgentRows, meshCell, processCell, psSeatLabel, psView } from "../src/commands/agents.js";
import { MANAGER_CONTRACTS } from "../../manager/src/manager-service-contract.js";
let pass = 0, fail = 0;
const check = (name: string, actual: { text: string }, expected: string): void => {
  try { assert.equal(actual.text, expected, `${name}: ${JSON.stringify(actual.text)}`); pass++; console.log(`  ✓ ${name}`); }
  catch (error) { fail++; console.error(`  ✗ ${name}: ${(error as Error).message}`); }
};
// A current view: the mesh fact is a verdict and renders as it always has.
check("current view, seat in roster and working", meshCell({ mesh: "working", meshView: "current" }), "working · progress unknown");
check("current view, seat in roster and idle", meshCell({ mesh: "idle", meshView: "current" }), "idle");
check("current view, seat in roster and waiting", meshCell({ mesh: "waiting", meshView: "current" }), "waiting");
check("current view, a sleeping seat is neither idle nor offline", meshCell({ mesh: "asleep", meshView: "current" }), "asleep");
check("current view, seat offline is a verdict", meshCell({ mesh: "offline", meshView: "current" }), "mesh offline");
check("current view, seat absent is a verdict", meshCell({ mesh: "absent", meshView: "current" }), "not in roster");
check("a readiness timeout is degraded join health, separate from the process",
  meshCell({ mesh: "absent", meshView: "current", joinHealth: { state: "degraded", reason: "launch status uncertain" } }), "join degraded (readiness deadline elapsed)");
check("a stale observer never invents current presence from the join diagnostic",
  meshCell({ mesh: "absent", meshView: "stale", joinHealth: { state: "degraded", reason: "launch status uncertain" } }), "mesh unknown (manager's presence view is stale)");
// A stale view: neither 'offline' nor 'absent' may be printed; the reason names the manager.
check("stale view hides 'offline' behind mesh unknown", meshCell({ mesh: "offline", meshView: "stale" }), "mesh unknown (manager's presence view is stale)");
check("stale view hides 'absent' behind mesh unknown", meshCell({ mesh: "absent", meshView: "stale" }), "mesh unknown (manager's presence view is stale)");
check("stale view hides a last-known 'working' too (it is last-known, not current)", meshCell({ mesh: "working", meshView: "stale" }), "mesh unknown (manager's presence view is stale)");
// An unpopulated view: 'absent' means nothing yet.
check("unpopulated view hides 'absent' behind mesh unknown", meshCell({ mesh: "absent", meshView: "unpopulated" }), "mesh unknown (manager's presence view not yet populated)");
check("unpopulated view hides 'offline' behind mesh unknown", meshCell({ mesh: "offline", meshView: "unpopulated" }), "mesh unknown (manager's presence view not yet populated)");
// The rest of the matrix: every non-current view hides every mesh word, including the live ones.
for (const mesh of ["working", "idle", "waiting", "asleep"] as const) {
  check(`unpopulated view hides '${mesh}' behind mesh unknown`, meshCell({ mesh, meshView: "unpopulated" }), "mesh unknown (manager's presence view not yet populated)");
}
for (const mesh of ["idle", "waiting", "asleep"] as const) {
  check(`stale view hides '${mesh}' behind mesh unknown`, meshCell({ mesh, meshView: "stale" }), "mesh unknown (manager's presence view is stale)");
}
// A row from a manager that predates the field renders as before (no invented state).
check("no meshView (older manager): offline renders as before", meshCell({ mesh: "offline" }), "mesh offline");
check("no meshView (older manager): absent renders as before", meshCell({ mesh: "absent" }), "not in roster");
// `--json` passthrough: a row carrying each meshView value validates against the compiled ps
// output contract (additionalProperties: false, so an unknown field would be refused), a row
// without the field validates too, and a value outside the enum is refused.
const psOut = MANAGER_CONTRACTS.ps.output;
const baseRow = { name: "seat", id: "id", agent: "claude", space: "s", mode: "managed", status: "running", uptimeMs: 1, mesh: "offline", lifecycleUid: "u" };
const validates = (row: Record<string, unknown>): boolean => psOut.validate([row]) === true;
const judge = (name: string, cond: boolean, detail?: unknown): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); return; }
  fail++; console.error(`  ✗ ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
};
judge("--json: a sleeping seat passes the compiled ps output contract", validates({ ...baseRow, mesh: "asleep" }), psOut.validate.errors);
for (const meshView of ["current", "stale", "unpopulated"]) {
  judge(`--json: a row with meshView=${meshView} passes the compiled ps output contract`, validates({ ...baseRow, meshView }), psOut.validate.errors);
}
judge("--json: a row without meshView (older manager) still passes the contract", validates(baseRow), psOut.validate.errors);
judge("--json: a meshView outside the enum is refused by the contract (the enum is enforced, not decorative)", !validates({ ...baseRow, meshView: "frozen" }) && (psOut.validate.errors?.length ?? 0) > 0, psOut.validate.errors);
judge("--json: an unknown row field is refused (additionalProperties is closed, so meshView passing is a real admission)", !validates({ ...baseRow, meshVeiw: "current" }));
judge("--json: a degraded join diagnostic passes the closed ps contract",
  validates({ ...baseRow, joinHealth: { state: "degraded", reason: "launch status uncertain" } }), psOut.validate.errors);
judge("--json: a join diagnostic cannot claim a terminal process exit",
  !validates({ ...baseRow, joinHealth: { state: "exited", reason: "not observed" } }));
for (const name of [" ", "", "\n", " \n\t"]) {
  const label = psSeatLabel({ name, id: "local.blank" });
  judge(`a seat named ${JSON.stringify(name)} is shown as its id`, label === "local.blank" && !label.includes("\n"));
}
judge("a seat keeps its name", psSeatLabel({ name: "ada", id: "local.ada" }) === "ada");
judge("a seat keeps its name and role", psSeatLabel({ name: "ada", id: "local.ada", role: "worker" }) === "ada/worker");
judge("a blank seat name with a role uses the id", psSeatLabel({ name: " ", id: "local.blank", role: "worker" }) === "local.blank/worker");
judge("an attach choice uses the id when the name is blank", attachChoiceLabel({ name: " ", id: "local.blank", status: "idle" }) === "local.blank · idle");
judge("an attach choice uses the id when the name is empty", attachChoiceLabel({ name: "", id: "local.blank", status: "idle" }) === "local.blank · idle");
judge("an attach choice uses the id when the name is a newline", attachChoiceLabel({ name: "\n", id: "local.blank", status: "idle" }) === "local.blank · idle");
judge("an attach choice keeps a name with a leading space", attachChoiceLabel({ name: " ada", id: "local.blank", status: "idle" }) === " ada · idle");
judge("an attach choice keeps a name", attachChoiceLabel({ name: "ada", id: "local.ada", status: "idle" }) === "ada · idle");
const joined = (name: string) => joinedAgentRows({ name, id: "local.blank", managerInstanceId: "mgr" });
judge("a joined receipt uses the id when the name is blank", joined(" ")[0]?.[1] === "local.blank" && joined(" ")[1]?.[1] === "local.blank");
judge("a joined receipt uses the id when the name is empty", joined("")[0]?.[1] === "local.blank");
judge("a joined receipt uses the id when the name is a newline", joined("\n")[0]?.[1] === "local.blank");
judge("a joined receipt keeps a name with a leading space", joined(" ada")[0]?.[1] === " ada");
judge("a joined receipt keeps a name", joinedAgentRows({ name: "ada", id: "local.ada", managerInstanceId: "mgr" })[0]?.[1] === "ada");
// An empty list with no agent application: the Next agrees with `status` — bare `setup` only
// where a terminal can answer its questions, `setup --help` anywhere else, so a scripted run
// never follows the Next into a usage error.
const nextOf = (report: ReturnType<typeof psView>): readonly { command: string; description: string }[] => {
  return report.sections.flatMap((section) => section.blocks.flatMap((block) => block.kind === "commands" ? block.items : []));
};
const emptyPs = { kind: "seats", items: [], managers: [{ instanceId: "mgr", state: "answered" }] } as const;
const interactiveNext = nextOf(psView(emptyPs, false, new Map(), true));
judge("an empty ps on a terminal offers bare setup",
  interactiveNext.length === 1 && interactiveNext[0]!.command.endsWith(" setup") && interactiveNext[0]!.description === "Set up an agent application", interactiveNext);
const headlessNext = nextOf(psView(emptyPs, false, new Map(), true, undefined, false));
judge("an empty ps without a terminal offers setup --help instead of bare setup",
  headlessNext.length === 1 && headlessNext[0]!.command.endsWith(" setup --help") && headlessNext[0]!.description === "See setup flags for scripts. Bare setup needs a terminal.", headlessNext);
const appNext = nextOf(psView(emptyPs, false, new Map(), false, undefined, false, "cotal spawn --space roster-check"));
judge("an empty ps with an application set up still offers spawn without a terminal",
  appNext.length === 1 && appNext[0]!.command === "cotal spawn --space roster-check" && appNext[0]!.description === "Launch your default agent", appNext);

// A kept agent says when and why it stopped. The word `asleep` alone hid a crash.
const stoppedAt = 1_000_000, fiveMinutesOn = stoppedAt + 5 * 60_000;
const asleep = { ...baseRow, status: "asleep", mesh: "asleep" };
const processText = (stopped: Parameters<typeof processCell>[0]["stopped"]) => processCell({ ...asleep, stopped }, fiveMinutesOn);
check("a killed agent names the signal", processText({ at: stoppedAt, reason: "killed", signal: "SIGKILL" }), "stopped 5m ago · its program was killed (SIGKILL)");
check("an agent whose program ended names the exit code", processText({ at: stoppedAt, reason: "exited", exitCode: 0 }), "stopped 5m ago · its program ended (exit code 0)");
check("an agent stopped by a full memory says so", processText({ at: stoppedAt, reason: "out-of-memory" }), "stopped 5m ago · the computer ran out of memory");
check("an agent stopped by a restart says so", processText({ at: stoppedAt, reason: "host-restarted" }), "stopped 5m ago · the computer restarted");
check("a forced sleep is told from a failure", processText({ at: stoppedAt, reason: "requested" }), "stopped 5m ago · on request");
judge("only a stop nobody asked for is marked as failed",
  processText({ at: stoppedAt, reason: "requested" }).tone === "waiting" && processText({ at: stoppedAt, reason: "killed" }).tone === "failed");
check("a stop time ahead of this computer's clock is not negative", processCell({ ...asleep, stopped: { at: fiveMinutesOn, reason: "exited" } }, stoppedAt), "stopped 0s ago · its program ended");
check("an agent put to sleep in the ordinary way stays asleep", processCell({ ...asleep, uptimeMs: 60_000 }, fiveMinutesOn), "asleep 1m");
judge("ps prints the reason in its process column",
  JSON.stringify(psView({ kind: "seats", items: [{ ...asleep, stopped: { at: stoppedAt, reason: "killed", signal: "SIGKILL" } }], managers: [{ instanceId: "mgr", state: "answered" }] }, false)).includes("its program was killed (SIGKILL)"));

const holder = "a".repeat(26), other = "b".repeat(26);
const orphan = { ...baseRow, id: "local.probe", instanceId: other, authHealth: "auth-renewal-failed",
  authReason: 'agent-bearer: exchange refused: agent "probe": spawner "local.parent" (an ancestor) is no longer granted. Renewal requires that spawner\'s grant in space "s".' };
const scopes = { space: "s", resolvedSpace: "s", server: "nats://127.0.0.1:4222" };
const reports = (row: typeof orphan, resolvedSpace = "s") => psView({
  kind: "seats", items: [row], managers: [{ instanceId: other, state: "answered" }, { instanceId: holder, state: "answered" }],
}, true, new Map([[holder, [row]]]), false, undefined, false, undefined, undefined, undefined, { ...scopes, resolvedSpace });
const recovery = nextOf(reports(orphan));
const route = `--on ${holder} --space s --server ${scopes.server}`;
judge("ps recovery commands use the answering manager and distinguish the actor from the seat name",
  recovery.length === 2 && recovery[0]?.command.endsWith(` spawn probe --name NEW_NAME --detach ${route}`) &&
  recovery[1]?.command.endsWith(` stop seat ${route}`), recovery);
judge("ps does not render recovery actions for a different space or principal",
  nextOf(reports(orphan, "other")).length === 0 && nextOf(reports({ ...orphan, id: "local.other" })).length === 0);
console.log(`\nps mesh column smoke: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
