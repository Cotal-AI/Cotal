/** Controller-owned fresh team boot. It starts a complete stopped local environment through the
 *  same service controller as `cotal up`, with the manifest's channels seeded through the native
 *  broker path and its agents launched by the stack's own manager member from one pinned launch
 *  spec. It writes the existing fresh-boot attempt and summary records, never an additive ledger:
 *  stop authority stays with the stack journal and `cotal down`. Every input is frozen before the
 *  first effect; a failure after it keeps what started and is reported as partial or unknown, and
 *  nothing is replayed. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as prompts from "../lib/prompts.js";
import { oneLine, resolveAuthProvider, type BrokerTransport } from "@cotal-ai/core";
import {
  CLI_USER_ACTOR, CommandFailure, ConfirmationRequired, brokerAddressForDisplay, codeSpan, getCurrent, isCommandFailure, readMaintenanceJournal, recordOperationWarning, releaseMaintenanceLock,
  shellPath, userAuthStateDir, workspaceSecretStore, writeResult, type MaintenanceLock, type OutputWarning, type Report,
} from "@cotal-ai/workspace";
import { buildLaunchSpec, genRunId, launchSpecOwner, manifestToChannels, teamFilePermission, writeLaunchSpec } from "../lib/manifest/apply.js";
import { personaReferences } from "../lib/manifest/resolve.js";
import { observeServiceProcess, serviceInstances } from "../lib/service-instances.js";
import { acquireStackOperationLock, readStackJournal, stackStartedWithoutManager, STACK_DEFINITION, type StackJournal } from "../lib/stack-journal.js";
import { agentsTakenBack, findFreshTeamInputs, findLeftAgents, leftAgentText, removeLeftAgents, teamTabsToClose, writeFreshTeamAttempt, writeFreshTeamInputs, writeFreshTeamSummary, type LeftAgent } from "../lib/team-fresh.js";
import { canPrompt } from "./meshes-wizard.js";
import { startControllerStack, stackMembersView, stackUpForegroundNotice } from "./stack-up.js";
import { assertManagerLogin, assertUserStackTransport, preflightUserStack, userLoginState } from "./stack-user-auth.js";
import { controllerStackNative, holdForegroundStack, prepareFreshTeamBoot, prepareResumeTeamBoot, recheckFreshTeamBoot, type FreshTeamBootPlan } from "./up.js";
import { recheckStackResume, stackResumeEligibility, type StackResumeBinding } from "../lib/stack-resume.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { displayCmd } from "../lib/self-exec.js";
import { authModeText } from "../lib/team-text.js";

export interface ControllerTeamBootRequest {
  file: string;
  space: string;
  transport: BrokerTransport;
  foreground: boolean;
  presentation: "rich" | "json" | "plain";
  /** Start a team that ran here before without asking, also when its file changed. */
  yes: boolean;
  retry: () => string;
}

/** The controller boot's receipt. Evidence fields are the members' own controller receipts; the
 *  launch summary keeps its existing meaning and is not stop or ownership authority. */
interface ControllerTeamBootResult {
  kind: "fresh-team-boot";
  route: "service-controller" | "service-controller-resume";
  /** The completed whole-stack stop this boot resumed, when it resumed one. */
  resumedStopped: { operation: string; members: { role: string; instanceId: string; evidence: string }[] } | null;
  space: string;
  root: string;
  deploymentId: string;
  server: string;
  mode: "open" | "static-auth" | "user-auth";
  manifestPath: string;
  runtime: string;
  launchSpec: { path: string; sha256: string } | null;
  operation: StackJournal["operation"];
  members: StackJournal["members"];
  summaryRecorded: boolean;
  requestedAgents: { name: string; application: string; role: string | null }[];
  declaredChannels: string[];
  agentReadiness: "not-checked";
  foreground: boolean;
  currentSelection: string | null;
}

const MODE_LABEL = { open: "open", auth: "static-auth", user: "user-auth" } as const;

/** The members' own evidence projected onto the existing summary fields. Readiness of each member is
 *  its controller receipt: delivery reports ready only after its `ctl.delivery` responder is bound. */
function summaryEvidence(journal: StackJournal): { controlPlaneReturned: boolean; authServiceReturned: boolean; deliveryResponderBound: boolean | null; brokerPid: number | undefined } {
  const member = (role: StackJournal["members"][number]["role"]) => journal.members.find((row) => row.role === role)!;
  const up = (role: StackJournal["members"][number]["role"]) => ["started", "reused"].includes(member(role).state);
  const brokerId = member("broker").instanceId;
  const broker = brokerId ? serviceInstances(journal.space, STACK_DEFINITION.broker).find((row) => row.name === brokerId) : undefined;
  return {
    controlPlaneReturned: up("manager"),
    authServiceReturned: journal.mode === "user" ? up("auth") : true,
    deliveryResponderBound: journal.mode === "open" ? null : up("delivery"),
    brokerPid: broker && observeServiceProcess(broker.record.value) === "running" ? broker.record.value.process?.pid : undefined,
  };
}

function bootView(data: ControllerTeamBootResult, journal: StackJournal): Report {
  const members = stackMembersView({ ...journal, members: data.members }, "Controller stack members");
  return { sections: [
    { title: "Fresh team boot started", blocks: [{ kind: "fields", rows: [["Space", data.space], ["Deployment", data.deploymentId], ["Root", data.root], ["Broker", data.server], ["Manifest", data.manifestPath], ["Auth mode", authModeText(data.mode)], ["Runtime request", data.runtime], ["Launch spec", data.launchSpec ? `${data.launchSpec.path} (sha256 ${data.launchSpec.sha256.slice(0, 12)}…)` : "not written"], ["Launch summary", data.summaryRecorded ? "recorded" : "not recorded"], ["Lifetime", data.foreground ? "this terminal" : "background"], ["Agent readiness", "not checked"]] }, { kind: "lines", lines: ["The stack's own manager member was started with this exact pinned launch spec. Manager readiness proves the manager, not that each requested agent joined. The launch summary is not stop authority; stop the stack with `cotal down`."] }] },
    ...members.sections,
    { title: "Requested topology", blocks: [data.requestedAgents.length ? { kind: "table", columns: [{ key: "name", label: "Agent" }, { key: "application", label: "Application" }, { key: "role", label: "Role" }], rows: data.requestedAgents.slice(0, 100).map((agent) => ({ ...agent, role: agent.role ?? "none" })) } : { kind: "lines", lines: ["No agents requested."] }, { kind: "lines", lines: data.declaredChannels.length ? data.declaredChannels.slice(0, 100).map((name) => `declared #${name}`) : ["No channels declared."] }] },
    { title: "Next", blocks: [{ kind: "commands", items: [{ command: `cotal team show ${data.deploymentId} --space ${data.space}`, description: "Read this local launch summary, with each agent that the manager did not start" }, { command: `cotal ps --space ${data.space}`, description: "List the agents the manager reports" }, { command: `cd ${shellPath(data.root)} && ${displayCmd({ fromAnyFolder: true })} down --space ${shellWord(data.space)} --dry-run`, description: "Preview the guarded whole-stack stop" }] }] },
  ] };
}

/** The SHA-256 of the team file and of each persona file it names, by path. Read before the boot resolves them, so a file
 *  that changes in between is recorded with its earlier bytes and the next boot asks. */
function teamSources(file: string): Record<string, string> {
  const digest = (path: string) => { try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return "unreadable"; } };
  let personas: string[] = [];
  try { personas = personaReferences(readFileSync(file, "utf8"), file).map((row) => row.persona); } catch { /* The boot's own read refuses it. */ }
  return Object.fromEntries([file, ...personas].map((path) => [path, digest(path)]));
}

/** What the operator says yes to, in words. `tabs` is the part about tabs that an earlier boot's agents can go on in. */
interface ToConfirm { open: string[]; tabs: string | undefined }

/** What an earlier boot of this stack leaves the operator to confirm before the team is started again: a file changed since,
 *  that boot left no record to compare, or its agents ran where a stop can leave them running. Another signed-in person is
 *  refused. */
async function sinceEarlierBoot(request: ControllerTeamBootRequest, plan: FreshTeamBootPlan, earlierBoot: string, sources: Record<string, string>): Promise<ToConfirm> {
  const inputs = findFreshTeamInputs(plan.root, earlierBoot), before = inputs?.sources, tabs = teamTabsToClose(inputs, plan.mode), target = { root: plan.root, space: plan.space, deploymentId: earlierBoot };
  const open: string[] = [];
  if (!before) open.push("the last boot of this team left no record of the files it read");
  else {
    const changed = [...new Set([...Object.keys(before), ...Object.keys(sources)])].filter((path) => before[path] !== sources[path]);
    if (changed.length) open.push(`${changed.map((path) => path === plan.manifestPath ? "the team file" : `the persona file ${path}`).join(", ")} changed since the last boot of this team`);
  }
  if (plan.mode === "user") {
    const login = await resolveAuthProvider().userStatus({ store: workspaceSecretStore(plan.root), dir: userAuthStateDir(plan.root, plan.space, { readOnly: true }), space: plan.space, actor: CLI_USER_ACTOR }).catch(() => undefined);
    if (login?.owner === undefined) throw new CommandFailure("refused", "AUTH_REQUIRED", "the signed-in person could not be read, so they were not compared with the one who booted this team before; nothing was started", { target, remedy: `sign in with \`cotal login\`, then retry with ${request.retry()}` });
    const owner = launchSpecOwner(plan.root, earlierBoot);
    if (owner === undefined) open.push(`the last boot left no readable record of who started it, and the team will run as ${login.login?.name ? `${login.login.name} (${login.owner})` : login.owner}`);
    else if (owner !== login.owner) throw new CommandFailure("refused", "CONFLICT", "another person booted this team before; nothing was started", { target, remedy: "sign in as that person with `cotal login`, or boot the file as a new space in another folder prepared with `cotal space create <space>`" });
  }
  if (tabs) open.push(tabs);
  return { open, tabs };
}

/** The question before a team is started: about its earlier boot, when it had one, and about the agents in `left` that an
 *  earlier stop let go on. The team starts from the files as they are now, with the grant of the person who boots it now, in
 *  every case. False when the operator declines. */
async function agreed(request: ControllerTeamBootRequest, plan: FreshTeamBootPlan, earlierBoot: string | undefined, sources: Record<string, string>, left: readonly LeftAgent[]): Promise<boolean> {
  const target = { root: plan.root, space: plan.space, ...(earlierBoot !== undefined ? { deploymentId: earlierBoot } : {}) };
  const { open, tabs }: ToConfirm = earlierBoot === undefined ? { open: [], tabs: undefined } : await sinceEarlierBoot(request, plan, earlierBoot, sources);
  for (const agent of left) {
    const message = leftAgentText(agent);
    open.push(message);
    // A yes given in advance answers for a program the operator may not know of, so it is still named.
    if (request.yes) recordOperationWarning({ code: "AGENT_MAY_STILL_RUN", target: { space: plan.space, agent: agent.name, path: agent.path }, message: oneLine(message) }, { echo: request.presentation !== "json" });
  }
  if (!open.length || request.yes) return true;
  const why = open.join("; ");
  if (!canPrompt() || request.presentation === "json") throw new ConfirmationRequired(`${why}; nothing was started`, { target, remedy: `${left.length ? "close those agents and check the files" : tabs ? "close those tabs and check the files" : "check the files"}, then retry with ${request.retry()} and --yes` });
  return await prompts.confirm({ message: `${oneLine(why[0]!.toUpperCase() + why.slice(1))}. Start the team as its files say now?`, initialValue: false }) === true;
}

/** Boot a manifest as a fresh controller stack. The caller has made the prepared root the cwd. */
export async function controllerTeamBoot(request: ControllerTeamBootRequest): Promise<void> {
  // Freeze every input before the first effect. A root without a stack journal takes the fresh
  // route. A root whose journal records a completed stop resumes that exact stack when its manager
  // was never attempted, or when an earlier boot of this file started it and the stop ended its
  // agents; every other recorded stack refuses with its exact reason. Nothing is written.
  const sources = teamSources(resolve(request.file));
  const recorded = readStackJournal(process.cwd())?.journal;
  let binding: StackResumeBinding | undefined;
  let plan: FreshTeamBootPlan;
  if (!recorded) plan = await prepareFreshTeamBoot(request.file, { space: request.space, transport: request.transport, retry: request.retry });
  else {
    // A stack whose last operation started it is up. Say so before the resume checks name the stop
    // it lacks. This manifest may already own cards on the running stack.
    if (recorded.space === request.space && recorded.operation.kind === "up" && recorded.operation.phase === "completed") {
      const space = shellWord(request.space);
      const atRoot = `cd ${shellPath(recorded.root)} && cotal`;
      const restart = `${atRoot} up --space ${space}${stackStartedWithoutManager(recorded) ? " --no-manager" : ""}`;
      throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `"${request.space}" is already up at this root and no \`cotal down\` has stopped it; a team boot starts only a stopped stack, so nothing was booted`, { target: { root: recorded.root, space: request.space, operation: recorded.operation.id }, remedy: `inspect the recorded stack with ${codeSpan(`cotal service --space ${space}`)}, or preview a stop with ${codeSpan(`${atRoot} down --space ${space} --dry-run`)}. After stopping it, restart the recorded stack with ${codeSpan(restart)}` });
    }
    binding = stackResumeEligibility(recorded.root, request.space, { server: recorded.server, mode: recorded.mode, manifestPath: resolve(request.file) });
    plan = await prepareResumeTeamBoot(request.file, { space: request.space, transport: request.transport, recorded: { server: binding.server, mode: binding.mode, ...(binding.broker.host ? { host: binding.broker.host } : {}) } });
  }
  if (plan.prepared.agents.length === 0 && plan.prepared.manifest.channels.length === 0)
    throw new CommandFailure("refused", "USAGE_INVALID", "this manifest declares no agents and no channels; a fresh team boot has nothing to start beyond an ordinary stack", { target: { space: plan.space }, remedy: "use `cotal up` for a stack without a team" });
  // A user-auth boot checks its transport and the provider's IdP inputs before the maintenance lock,
  // the fresh intent, trust or any journal exists. Preparation repeats them authoritatively.
  if (plan.mode === "user") {
    assertUserStackTransport(plan.server, plan.transport.kind === "tls-required");
    await preflightUserStack(plan.root, plan.space, plan.idp);
    // The manifest's agents launch from the manager, which a user stack reads and starts only as the
    // invoking user's existing signed-in, granted login, confirmed with its IdP. Without it the boot
    // could start everything except the team and leave its intent unsettled, so it refuses here
    // before any effect. A fresh root cannot hold a login grant before its first enable, so its
    // refusal names the whole native preparation path rather than login alone.
    if (!binding && (await userLoginState(plan.root, plan.space)).state !== "ready") {
      const space = shellWord(plan.space), root = shellPath(plan.root);
      const server = brokerAddressForDisplay(plan.server) === plan.server ? shellWord(plan.server) : "<manifest broker address>";
      const idp = plan.idp ? ` --idp ${shellWord(plan.idp)}` : "";
      const prepare = `cotal up --root ${root} --space ${space} --server ${server}${plan.host ? ` --host ${shellWord(plan.host)}` : ""} --user-auth${idp} --no-manager`;
      const login = `cotal login${idp || " --idp <pinned auth base URL>"}`;
      throw new CommandFailure("refused", "AUTH_REQUIRED", "a user-auth team boot needs a prepared space with your granted login, and this root has none yet; nothing was written", { target: { root: plan.root, space: plan.space },
        remedy: `prepare with ${codeSpan(prepare)}, then ${codeSpan(login)}. Have the space owner run ${codeSpan(`cotal auth grant cli --sub <subject> --full --space ${space}`)}. Stop the prepared stack with ${codeSpan(`cd ${root} && cotal down --space ${space}`)}, then retry from the original folder with ${request.retry()}` });
    }
    await assertManagerLogin(plan.root, plan.space, request.retry, "nothing was started or written");
  }
  if (readMaintenanceJournal(plan.root)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "this root retains a maintenance or recovery attempt; team boot cannot substitute an ordinary startup", { target: { root: plan.root, space: plan.space } });
  const left = findLeftAgents(plan.root, plan.space);
  if (!await agreed(request, plan, binding?.earlierBoot, sources, left)) {
    prompts.cancel("Nothing was started.");
    return;
  }
  const lock = acquireStackOperationLock(plan.root, "team boot");
  let starting = false;
  const start = () => {
    starting = true;
    return startTeamBoot(request, plan, binding, sources, left, lock);
  };
  try {
    if (request.foreground) await holdForegroundStack(plan.root, plan.space, start);
    else await start();
  } finally {
    // A failed foreground claim never entered startTeamBoot to release the lock.
    if (!starting) releaseMaintenanceLock(lock);
  }
}

/** Run the pinned boot and release its lock before the foreground hold can stop the stack. */
async function startTeamBoot(request: ControllerTeamBootRequest, plan: FreshTeamBootPlan, binding: StackResumeBinding | undefined, sources: Record<string, string>, left: readonly LeftAgent[], lock: MaintenanceLock): Promise<void> {
  let result!: ControllerTeamBootResult;
  let journal!: StackJournal;
  let storeWarnings: OutputWarning[] = [];
  try {
    if (binding) recheckStackResume(binding, plan.manifestPath); else await recheckFreshTeamBoot(plan);
    removeLeftAgents(plan.root, plan.space, left, `${request.retry()}${request.yes ? " and --yes" : ""}`);
    const deploymentId = genRunId();
    try { writeFreshTeamAttempt(plan.root, { schemaVersion: 1, kind: "fresh-team-attempt", deploymentId, space: plan.space, root: plan.root, server: plan.server, authMode: plan.mode, manifestPath: plan.manifestPath, createdAt: new Date().toISOString() }); }
    catch { throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "fresh boot intent creation or its durability did not confirm; no trust preparation, launch spec or listener was requested", { target: { space: plan.space, deploymentId, root: plan.root }, remedy: "inspect the exact intent path before deciding whether any further boot can be attempted" }); }
    if (binding) recheckStackResume(binding, plan.manifestPath, deploymentId); else await recheckFreshTeamBoot(plan, { deploymentId });
    const started = await startControllerStack({
      maintenanceLock: lock, root: plan.root, space: plan.space, server: plan.server, transport: plan.transport, runtime: plan.runtime, noManager: false, mode: plan.mode,
      ...(plan.idp !== undefined ? { idp: plan.idp } : {}), ...(plan.host ? { host: plan.host } : {}), ...(plan.maxSessions !== undefined ? { maxSessions: plan.maxSessions } : {}), ...(plan.logFile !== undefined ? { logFile: plan.logFile } : {}), ...(plan.logfileSizeLimit !== undefined ? { logfileSizeLimit: plan.logfileSizeLimit } : {}), ...(plan.logfileMaxNum !== undefined ? { logfileMaxNum: plan.logfileMaxNum } : {}),
      foreground: request.foreground, presentation: request.presentation,
      ...(binding ? { expectPriorDown: { journalSha256: binding.journalSha256, operationId: binding.priorDown } } : {}),
      manifest: {
        deploymentId,
        seed: manifestToChannels(plan.prepared),
        // Called once, after broker preparation and before the manager member is defined. A user
        // owner is the invoking user's own login over the provider state that preparation created.
        async launchSpec({ root, space, server, mode, user }) {
          if (root !== plan.root || space !== plan.space || server !== plan.server || mode !== plan.mode) throw new CommandFailure("refused", "CONFLICT", "the stack's prepared target differs from the frozen boot plan; no launch spec was written", { target: { space, deploymentId } });
          let owner: string | undefined;
          if (mode === "user") {
            if (!user) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "a user-auth team boot needs this call's own provider preparation to resolve the invoking user; no launch spec was written", { target: { space, deploymentId } });
            try { owner = await resolveAuthProvider().ownerForLogin({ store: workspaceSecretStore(root), dir: user.stateDir, space }); }
            catch (error) { throw new CommandFailure("refused", "AUTH_REQUIRED", "the invoking user's login could not resolve an owner for this space; no launch spec was written and the manager was not started", { target: { space, deploymentId }, native: { code: "OWNER_FOR_LOGIN", outcome: "refused", detail: (error as Error).message }, remedy: "cotal login, then inspect the stack before another boot" }); }
          }
          const files = await teamFilePermission(mode, user && owner !== undefined ? { provider: resolveAuthProvider(), dir: user.stateDir, owner } : undefined);
          let path: string;
          try { path = writeLaunchSpec(root, buildLaunchSpec(plan.prepared, deploymentId, owner, files)); }
          catch { throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "launch-spec creation did not confirm its outcome; the manager was not started and the intent remains for inspection", { target: { space, deploymentId } }); }
          return { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
        },
      },
    }, controllerStackNative());
    journal = started.journal;
    storeWarnings = started.storeWarnings ?? [];
    const evidence = summaryEvidence(journal);
    let summaryRecorded = false;
    // Without this record the next boot of this stack asks before it starts the team.
    try { writeFreshTeamInputs(plan.root, { schemaVersion: 1, kind: "fresh-team-inputs", deploymentId, sources, runtime: plan.runtime, agents: plan.prepared.agents.map((agent) => agent.name), takenBack: agentsTakenBack(plan.runtime, plan.mode) }); } catch { /* The boot stands. */ }
    try {
      writeFreshTeamSummary(plan.root, {
        schemaVersion: 1, kind: "fresh-team-summary", deploymentId, space: plan.space, root: plan.root, server: plan.server, authMode: plan.mode,
        ...(evidence.brokerPid !== undefined ? { brokerPid: evidence.brokerPid } : {}), manifestPath: plan.manifestPath,
        requestedAgents: plan.prepared.agents.map((agent) => agent.name), declaredChannels: plan.prepared.manifest.channels.map((channel) => channel.name),
        recordedAt: new Date().toISOString(), managerRequested: true,
        controlPlaneReturned: evidence.controlPlaneReturned, authServiceReturned: evidence.authServiceReturned, deliveryResponderBound: evidence.deliveryResponderBound,
        agentReadiness: "not-checked",
      });
      summaryRecorded = true;
    } catch { /* Reported below as a partial outcome; the started members stand and nothing is retried. */ }
    let currentSelection: string | null = null;
    try { currentSelection = getCurrent() ?? null; } catch { /* Not checked; no default is inferred. */ }
    result = {
      kind: "fresh-team-boot", route: binding ? "service-controller-resume" : "service-controller", resumedStopped: binding ? { operation: binding.priorDown, members: binding.members.map((member) => ({ role: member.role, instanceId: member.instanceId, evidence: member.evidence })) } : null, space: plan.space, root: plan.root, deploymentId, server: plan.server, mode: MODE_LABEL[plan.mode],
      manifestPath: plan.manifestPath, runtime: plan.runtime, launchSpec: started.launch ?? null, operation: journal.operation, members: journal.members, summaryRecorded,
      requestedAgents: plan.prepared.agents.map((agent) => ({ name: agent.name, application: agent.agentType, role: agent.role ?? null })),
      declaredChannels: plan.prepared.manifest.channels.map((channel) => channel.name), agentReadiness: "not-checked", foreground: request.foreground, currentSelection,
    };
    if (!summaryRecorded) throw new CommandFailure("partial", "OPERATION_PARTIAL", "every stack member started, but the fresh launch summary was not recorded; the boot was not repeated", { target: { space: plan.space, deploymentId, members: journal.members }, changed: [{ kind: "controller-stack-started", operation: journal.operation.id }, ...(started.launch ? [{ kind: "launch-spec-written", path: started.launch.path }] : [])], remedy: "inspect `cotal team show` and `cotal down --dry-run`; do not repeat the boot to recreate the summary" });
  } catch (error) {
    // Partial and unknown startup keeps the retained attempt with no summary: never adopted as
    // settled, never replayed. A stack journal, when one was written, names the exact members.
    throw isCommandFailure(error) ? error : new CommandFailure("unknown", "OPERATION_UNKNOWN", "the fresh controller team boot did not confirm its outcome; its retained intent and any started members were kept", { target: { space: plan.space, root: plan.root } });
  } finally { releaseMaintenanceLock(lock); }
  if (request.foreground && request.presentation !== "json") stackUpForegroundNotice(request.presentation, result.space);
  // With no agents requested, no join is left unchecked and the receipt is complete.
  const joins = result.requestedAgents.length > 0;
  writeResult(request.presentation, { command: "team boot", target: { space: result.space, root: result.root, deploymentId: result.deploymentId }, result, ...(joins ? { completeness: "partial" as const, partial: { message: `Agent joins are not checked by this receipt. ${codeSpan(`cotal team show ${result.deploymentId} --space ${result.space}`)} names each agent that the manager did not start, with its reason.` } } : {}), warnings: [...storeWarnings, ...plan.prepared.warnings.map((warning) => ({ code: "MANIFEST_WARNING", target: { agent: warning.agent }, message: warning.message }))] }, (data) => bootView(data, journal));
}
