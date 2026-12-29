/** The read-only eligibility gate for a team boot that resumes one exact stopped controller stack:
 *  one whose manager was never attempted, or one that an earlier boot of the same team file started
 *  and whose stop ended its agents. It reads the stack journal, each member's saved definition
 *  and exact instance record, and each role's own native terminal evidence. It writes nothing and
 *  infers no stop from process absence: a member whose role has no stronger native stop evidence
 *  than a settled stopped record, released custody and gone process is named as such, and any
 *  unknown, partial or unresolved state refuses. The result binds the exact bytes it read so the
 *  caller can recheck them under its maintenance lock before the first effect. */
import { createHash } from "node:crypto";
import {
  AUTH_PIDFILE, CommandFailure, DELIVERY_PIDFILE, MANAGER_PIDFILE, MANAGER_SHUTDOWN_INTENT, canonicalLocalProcessPath, canonicalRoot,
  readLocalRecordSource, stopReservationPath,
} from "@cotal-ai/workspace";
import { shellWord } from "./endpoint-errors.js";
import { serviceDefinitionStore } from "./service-definitions.js";
import { observeServiceProcess, serviceInstances, serviceInstanceStore } from "./service-instances.js";
import { assertNoServiceUnitAttempts, removableServiceInstances } from "./service-process.js";
import { serviceSupervisorStore } from "./service-supervision.js";
import { findFreshTeamInputs, freshTeamAgentsEnded, freshTeamAttemptSettled, listFreshTeamAttempts, listFreshTeamSummaries, teamTabsToClose } from "./team-fresh.js";
import { readStackJournal, stackMaintenanceFence, stackRoleApplies, STACK_ADAPTER, STACK_DEFINITION, type StackJournal, type StackRole } from "./stack-journal.js";

/** What a member's stop is proved by. `kernel-exit`: the broker's exact-exit receipt. `process-exit`:
 *  the generic stop's own receipt that it signalled this pinned process and saw it exit, plus the
 *  settled record and released native custody. `process`: the same without that receipt, the
 *  strongest evidence an earlier generic stop recorded. Both generic kinds are accepted here. */
export type StackResumeEvidence = "kernel-exit" | "process-exit" | "process";

export interface StackResumeBinding {
  root: string;
  space: string;
  server: string;
  mode: StackJournal["mode"];
  journalSha256: string;
  priorDown: string;
  broker: NonNullable<StackJournal["broker"]>;
  members: { role: StackRole; definition: string; definitionRevision: string; definitionSha256: string; instanceId: string; instanceRevision: string; instanceSha256: string; evidence: StackResumeEvidence }[];
  /** The settled boot that started this stack's team before, the latest when there were several. */
  earlierBoot?: string;
}

const refuse = (code: "LIFECYCLE_BLOCKED" | "CONFLICT" | "TARGET_UNAVAILABLE", message: string, target: Record<string, unknown>, remedy?: string): never => {
  throw new CommandFailure("refused", code, message, { target, ...(remedy ? { remedy } : {}) });
};

/** Exact custody record of a role's native child; present means it may still be held. */
function custodyRetained(root: string, space: string, template: string): boolean {
  return readLocalRecordSource(canonicalLocalProcessPath(template, { root, space }), 128, true) !== undefined;
}

/** The latest settled boot recorded for this stack, or undefined when none ran. The team starts again only from the file
 *  that boot read, and only after a stop that ended its agents: agents that still run would be started twice. */
function earlierTeamBoot(root: string, space: string, journal: StackJournal, manifestPath: string, target: Record<string, unknown>, ownAttempt?: string): string | undefined {
  let attempts, summaries;
  try { attempts = listFreshTeamAttempts(root); summaries = listFreshTeamSummaries(root); }
  catch { return refuse("TARGET_UNAVAILABLE", "fresh boot records under this root could not be read; no earlier boot was assumed absent", target); }
  const earlier = attempts.valid.filter((row) => row.deploymentId !== ownAttempt).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const settled = (id: string) => {
    const attempt = earlier.find((row) => row.deploymentId === id);
    return attempt !== undefined && freshTeamAttemptSettled(attempt, summaries.valid.find((summary) => summary.deploymentId === id));
  };
  const ids = [...new Set([...earlier, ...summaries.valid].map((row) => row.deploymentId))];
  const inspect = ids.length ? `inspect the earlier boot with ${ids.map((id) => `\`cotal team show ${id} --space ${space}\``).join(", ")}` : "list the recorded boots with `cotal team` there";
  const detail = { ...target, attempts: ids.map((deploymentId) => ({ deploymentId, settled: settled(deploymentId) })) };
  if (attempts.refused.length || summaries.refused.length || ids.some((id) => !settled(id)))
    refuse("LIFECYCLE_BLOCKED", "this root records an earlier team boot whose outcome is not settled or not readable; its team was not started again", detail, inspect);
  const last = earlier.at(-1);
  if (!last) return undefined;
  if (!freshTeamAgentsEnded(root, journal.operation)) {
    const inputs = findFreshTeamInputs(root, last.deploymentId), tabs = teamTabsToClose(inputs);
    // A Manager takes back the agents of another runtime only when it is started with that runtime.
    const up = `cotal up${inputs && inputs.runtime !== "pty" ? ` --runtime ${shellWord(inputs.runtime)}` : ""}`;
    refuse("LIFECYCLE_BLOCKED", "this root records an earlier team boot, and nothing shows that the last stop ended that team's agents; a second boot could start them twice", detail,
      `${tabs ? `${tabs}. Then ` : ""}start this stack again with \`${up}\` in ${root}. To start the team from its file instead, run \`cotal down --with-agents\` after that, then this boot again. Or ${inspect}`);
  }
  if (last.manifestPath !== manifestPath)
    refuse("CONFLICT", `this stack's last team boot read ${last.manifestPath}; its stopped stack starts again only from that file`, { ...detail, recorded: last.manifestPath, requested: manifestPath },
      `boot that file, or boot this one as a new space in another folder prepared with \`cotal space create <space>\`. Or ${inspect}`);
  return last.deploymentId;
}

export function stackResumeEligibility(rootInput: string, space: string, expected: { server: string; mode: StackJournal["mode"]; manifestPath: string }, ownAttempt?: string): StackResumeBinding {
  const root = canonicalRoot(rootInput);
  const snapshot = readStackJournal(root);
  if (!snapshot) return refuse("TARGET_UNAVAILABLE", "this root records no controller stack to resume", { root, space });
  const journal = snapshot.journal, target = { root, space, operation: journal.operation.id };
  if (journal.space !== space || journal.server !== expected.server || journal.mode !== expected.mode)
    refuse("CONFLICT", "the recorded stack names another space, broker address or auth mode than this manifest; nothing was resumed", { ...target, recorded: { space: journal.space, server: journal.server, mode: journal.mode } });
  // A stop that ends the agents is finished with the same flag while the manager that ends them still runs.
  const endsAgents = journal.operation.kind === "down" && journal.operation.withAgents && !journal.members.some((row) => row.role === "manager" && ["stopped", "already-stopped"].includes(row.state));
  if (journal.operation.kind !== "down" || journal.operation.phase !== "completed")
    refuse("LIFECYCLE_BLOCKED", "the recorded stack's last operation is not a completed whole-stack stop; only a confirmed stopped stack is resumed", { ...target, last: { kind: journal.operation.kind, phase: journal.operation.phase } }, `stop it with \`cotal down${endsAgents ? " --with-agents" : ""}\`, or inspect its members with \`cotal service --space ${space}\``);
  if (!journal.broker) refuse("LIFECYCLE_BLOCKED", "the recorded stack predates its recorded broker inputs; its store and cap cannot be frozen, so it is not resumed by a team boot", target, `restart it once with its original store named explicitly (\`cotal up --store-dir <original store dir> [--max-file-store <bytes>] [--host <host>] --space ${space}\`), which records the inputs, then \`cotal down\`, then run this team boot again`);
  // A settled restore of this stack does not fence its own up and down, but its cut ran a manager,
  // and a team boot resumes only a stack whose manager never launched.
  const maintenance = stackMaintenanceFence(root, journal);
  if (maintenance.admittedRestore) refuse("LIFECYCLE_BLOCKED", "this stack was restored from a preserved cut whose manager already ran; a team boot resumes only a stopped stack whose manager never launched, so nothing was resumed", { ...target, admittedRestore: maintenance.admittedRestore }, "start the restored stack with `cotal up`");
  if (maintenance.fenced) refuse("LIFECYCLE_BLOCKED", "this root retains a maintenance or recovery attempt; nothing was resumed", target);
  const earlierBoot = earlierTeamBoot(root, space, journal, expected.manifestPath, target, ownAttempt);
  if (serviceSupervisorStore(space).list().length) refuse("LIFECYCLE_BLOCKED", "an OS supervisor receipt remains for this space; the controller stack is not resumed beside it", target);

  // Without an earlier boot the manager must never have been attempted: no instance anywhere and a
  // definition that is absent. The manager of an earlier boot is checked as a stopped member below,
  // and the start replaces its definition. In both cases no custody, stop request, reservation or
  // shutdown intent may remain.
  const managerRow = journal.members.find((row) => row.role === "manager")!;
  if (!earlierBoot && (managerRow.instanceId !== null || managerRow.state !== "not-attempted")) refuse("LIFECYCLE_BLOCKED", "the recorded stack's manager was attempted before; a team boot does not adopt a previously launched manager or its agents", { ...target, manager: managerRow });
  if (!earlierBoot && serviceInstances(space, STACK_DEFINITION.manager).length) refuse("LIFECYCLE_BLOCKED", "a manager instance record exists for this space; a team boot does not adopt it", target);
  const managerPid = canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space });
  if (custodyRetained(root, space, MANAGER_PIDFILE) || readLocalRecordSource(stopReservationPath(managerPid), 128, true) !== undefined || readLocalRecordSource(canonicalLocalProcessPath(MANAGER_SHUTDOWN_INTENT, { root, space }), 8192, true) !== undefined)
    refuse("LIFECYCLE_BLOCKED", "manager custody, a stop reservation or a shutdown intent remains for this space; nothing was resumed", target);
  assertNoServiceUnitAttempts(space, STACK_DEFINITION.manager);
  // A never-attempted manager has no saved definition: neither the withheld-login path nor
  // `--no-manager` defines one. Any saved stack manager definition was shaped by another writer or
  // an earlier launch, and it is never adopted or rewritten. The first manager runtime is therefore
  // the manifest's own preflighted request; there is no earlier pin to honor.
  if (!earlierBoot && serviceDefinitionStore(space).read(STACK_DEFINITION.manager)) refuse("LIFECYCLE_BLOCKED", "a saved stack manager definition exists although the manager was never attempted; it is not adopted or rewritten", { ...target, definition: STACK_DEFINITION.manager }, `inspect it with \`cotal service show ${STACK_DEFINITION.manager} --space ${space}\``);

  const members: StackResumeBinding["members"] = [];
  for (const row of journal.members) {
    if (row.role === "manager" && !earlierBoot) continue;
    if (!stackRoleApplies(journal.mode, row.role)) continue;
    if (row.instanceId === null || !["stopped", "already-stopped"].includes(row.state))
      refuse("LIFECYCLE_BLOCKED", `the recorded ${row.role} member has no confirmed stop in the last whole-stack stop; nothing was resumed`, { ...target, member: row });
    const definition = serviceDefinitionStore(space).read(row.definition);
    if (!definition || definition.record.value.launch.type !== "adapter" || definition.record.value.launch.adapter !== STACK_ADAPTER[row.role] || definition.record.value.launch.options.root !== root)
      refuse("LIFECYCLE_BLOCKED", `the recorded ${row.role} definition is missing or belongs to another adapter or root; nothing was resumed`, { ...target, definition: row.definition });
    const instances = serviceInstances(space, row.definition);
    if (instances.length !== 1 || instances[0]!.name !== row.instanceId) refuse("LIFECYCLE_BLOCKED", `the ${row.role} definition does not hold exactly the recorded instance; nothing was resumed`, { ...target, definition: row.definition, recorded: row.instanceId, found: instances.map((item) => item.name) });
    const instance = serviceInstanceStore(space).read(row.instanceId!)!;
    const value = instance.record.value;
    if (value.definitionRevision !== definition!.record.revision) refuse("LIFECYCLE_BLOCKED", `the recorded ${row.role} instance belongs to another definition revision; nothing was resumed`, { ...target, instanceId: row.instanceId });
    if (value.state !== "stopped") refuse("LIFECYCLE_BLOCKED", `the recorded ${row.role} instance is not settled stopped; nothing was resumed`, { ...target, instanceId: row.instanceId, state: value.state });
    // The existing removable-instance contract: gone process, terminal native receipts where the
    // role requires them, and no install, removal, unit action or supervisor.
    removableServiceInstances(space, row.definition);
    const observed = observeServiceProcess(value);
    if (observed !== "gone" && observed !== "previous-boot") refuse("LIFECYCLE_BLOCKED", `the recorded ${row.role} process is not provably gone; nothing was resumed`, { ...target, instanceId: row.instanceId, process: observed });
    let evidence: StackResumeEvidence;
    if (row.role === "broker") {
      if (value.kernelStopRequired !== true || !value.kernelStop) refuse("LIFECYCLE_BLOCKED", "the recorded broker has no exact kernel-exit receipt from its last stop; nothing was resumed", { ...target, instanceId: row.instanceId });
      evidence = "kernel-exit";
    } else {
      // Auth service and delivery declare no native stop policy. Their strongest recorded stop
      // evidence is the settled record plus released native custody; retained custody refuses. The
      // manager's own stop receipt is among the checks above, and so is its custody.
      if (row.role !== "manager" && custodyRetained(root, space, row.role === "auth" ? AUTH_PIDFILE : DELIVERY_PIDFILE))
        refuse("LIFECYCLE_BLOCKED", `the ${row.role} child's native custody record remains; its stop is not proved and nothing was resumed`, { ...target, instanceId: row.instanceId });
      evidence = value.processStop ? "process-exit" : "process";
    }
    members.push({ role: row.role, definition: row.definition, definitionRevision: definition!.record.revision, definitionSha256: definition!.hash, instanceId: row.instanceId!, instanceRevision: instance.record.revision, instanceSha256: instance.hash, evidence });
  }
  return { root, space, server: journal.server, mode: journal.mode, journalSha256: snapshot.sha256, priorDown: journal.operation.id, broker: journal.broker!, members, ...(earlierBoot ? { earlierBoot } : {}) };
}

/** Recheck under the caller's lock that every bound record is byte-identical to what the gate read. */
export function recheckStackResume(binding: StackResumeBinding, manifestPath: string, ownAttempt?: string): void {
  const again = stackResumeEligibility(binding.root, binding.space, { server: binding.server, mode: binding.mode, manifestPath }, ownAttempt);
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  if (digest(again) !== digest(binding)) throw new CommandFailure("refused", "CONFLICT", "the stopped stack's journal, definitions or instance records changed after the team boot checked them; nothing was started", { target: { root: binding.root, space: binding.space, operation: binding.priorDown } });
}
