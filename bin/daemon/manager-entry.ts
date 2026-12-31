/** Hosted Managers share the machine's sign-in and have a private local control channel. */
import { registry, resolveAuthProvider, type Command } from "@cotal-ai/core";
import { loadIdpSession, IdpSessionRejectedError, IdpUnreachableError, ManagerAuthorityTransportError, withIdpSessionDir } from "@cotal-ai/auth";
import { runMachineManager, type ManageAgentApp } from "@cotal-ai/manager";
import { findMesh, bindHostedConnectorVersion, CommandFailure } from "@cotal-ai/workspace";
import { agentAppAccountViaDaemon, agentAppVersionsViaDaemon, manageAgentAppViaDaemon } from "./client.js";
import { checkDir, daemonPaths, daemonPathsFor } from "./endpoint.js";
import { accountApplicationPath } from "./desktop-path.js";
import { bindManagerCleanup, readManagerCleanup, STALE_MANAGER_CLEANUP } from "./manager-cleanup.js";
import { daemonCommandCopy } from "./guidance.js";
import { managerRenewal } from "./manager-renewal.js";
import { managerStartupCode } from "./manager-start-failure.js";
import { serveManagerUnit } from "./manager-unit.js";
import type { SupervisorPins } from "./manager-supervisor.js";
import { managerLogin, withdrawalFor } from "./manager-withdrawal.js";
import type { AppAccountRequest } from "./remote-agent-app-account-contract.js";
import type { AppManagementRequest } from "./remote-agent-app-contract.js";

// Reports are observational. Teardown still obtains authority directly after its parent leaves.
function report(frame: object): void {
  if (!process.connected) return;
  process.send?.(frame, () => { /* A disconnect racing this report cannot fail shutdown. */ });
}

let parentGone = false;
process.once("disconnect", () => {
  parentGone = true;
  if (process.listenerCount("SIGTERM") === 0) process.exit(0);
  process.emit("SIGTERM", "SIGTERM");
});

const supervisorPins = (values: Record<string, unknown>): SupervisorPins | undefined => {
  const unit = values["supervisor-unit"], invocation = values["supervisor-invocation"];
  return typeof unit === "string" && typeof invocation === "string" ? { unit, invocation } : undefined;
};

/** The space's own answer that refuses an instance and names no reason in `refusal`. One that names a reason this build doesn't know isn't one. */
const refusedWithoutReason = (error: unknown): boolean => {
  const { status, body } = error as { status?: unknown; body?: unknown };
  return status === 403 && body !== null && typeof body === "object" && !Object.hasOwn(body, "refusal");
};

const stock = registry.resolve<Command>("command", "__daemon-manager");
const command: Command = {
  ...stock,
  name: "__machine-manager",
  // The daemon supplies a registered, pinned space. Start against its own authority so a catalog
  // outage does not prevent the child from reporting the cause through its parent channel.
  prepareMeshTarget: false,
  flags: [...stock.flags ?? [], { name: "session-directory", type: "string", description: "the owning machine daemon's private sign-in directory" }, { name: "expected-connector-generation", type: "string", description: "the generation captured by the owning daemon" }, { name: "supervised-linux-manager", type: "string", description: "run under the named independent Linux Manager unit" }, { name: "supervised-launchd-manager", type: "string", description: "run under the named independent Manager LaunchAgent" }, { name: "supervised-windows-manager", type: "string", description: "run under the named independent Windows Manager task" }, { name: "explicit-daemon-home", type: "boolean", description: "use the explicit daemon home endpoint" }, { name: "supervisor-unit", type: "string", description: "the daemon service this hosted Manager is launched under" }, { name: "supervisor-invocation", type: "string", description: "that service's invocation at launch" }, { name: "register-again", type: "string", description: "the refused instance that a person chose to replace on this computer" }],
  async run(args) {
    const home = args.values["session-directory"];
    const supervised = process.platform === "linux" ? args.values["supervised-linux-manager"]
      : process.platform === "darwin" ? args.values["supervised-launchd-manager"] : process.platform === "win32" ? args.values["supervised-windows-manager"] : undefined;
    if (typeof home !== "string" || (!supervised && (!process.connected || parentGone))) throw new CommandFailure("refused", "USAGE_INVALID", "the machine Manager requires its daemon's session directory and control channel");
    try { checkDir(home); }
    catch (error) { report({ kind: "manager-start-failure", code: managerStartupCode(error) }); throw error; }
    const expected = args.values["expected-connector-generation"];
    if (typeof expected !== "string" || !expected.trim()) throw new CommandFailure("refused", "USAGE_INVALID", "the machine Manager requires its daemon's captured connector generation");
    bindHostedConnectorVersion(expected);
    const provider = resolveAuthProvider();
    const authority = provider.managerServiceAuthority;
    if (!authority) throw new CommandFailure("refused", "UNSUPPORTED", "the auth provider does not support hosted Manager authority");
    const paths = args.values["explicit-daemon-home"] === true ? daemonPathsFor(home) : daemonPaths(process.env, home);
    const unit = typeof supervised === "string" && typeof args.values.space === "string" ? await serveManagerUnit(home, args.values.space,
      paths, expected, supervised, undefined, supervisorPins(args.values)) : undefined;
    const channel = unit ?? { send: report, receive: (handler: (frame: unknown) => void) => { process.on("message", handler); } };
    const space = args.values.space;
    // Bind local control to the sign-in under which this child obtained authority.
    const login = (forIssuance: boolean) => {
      try {
        const entry = typeof space === "string" ? findMesh(space) : undefined;
        if (entry?.mode !== "user" || !entry.userAuth?.remote) return;
        const url = entry.userAuth.idp.url, session = loadIdpSession(home, url);
        if (!session?.sub || (forIssuance && !(session.expiresAt > Date.now() / 1000))) return;
        return managerLogin(url, session.sub, session.token);
      } catch { return undefined; }
    };
    // Process-local evidence only. A restarted Manager must obtain its own authority.
    let bound: { account: string; owner: string; instanceId: string } | undefined;
    let renewed = false;
    // The person chose to register this computer again in place of this instance. It counts once, at a refusal of that instance.
    let replaces = args.values["register-again"], asksAnew = false;
    const control = { ...channel, ...(typeof space === "string" ? managerRenewal(home, space) : {}),
      ownsLocalStop: (owner: string, instanceId: string) => !!bound && bound.owner === owner &&
        bound.instanceId === instanceId && login(false)?.owner === bound.account,
      runsFor: () => bound && login(false)?.owner === bound.account ? { account: bound.account, owner: bound.owner } : undefined,
      readAgentApps: (space: string, instance: string) => agentAppVersionsViaDaemon(paths, space, instance),
      manageAgentApp: ((kind, caller, request, mayStill) => kind === "manage" ? manageAgentAppViaDaemon(paths, caller, request as AppManagementRequest, mayStill)
        : agentAppAccountViaDaemon(paths, caller, request as AppAccountRequest, mayStill)) satisfies ManageAgentApp,
      beforeIdentityCreate: () => {
        if (typeof space !== "string" || !readManagerCleanup(home, space)?.instanceId) return;
        channel.send({ kind: "manager-refusal", reason: STALE_MANAGER_CLEANUP, terminal: true, code: "manager-cleanup-repair-required" });
        throw new Error(STALE_MANAGER_CLEANUP);
      }, identityAsksAnew: () => asksAnew, withdrawal: () => {
        const target = unit?.withdrawalTarget();
        return target && typeof space === "string" ? withdrawalFor(home, space, target) : undefined;
      },
    };
    provider.managerServiceAuthority = async (request) => {
      const { instanceId, operation } = request.request, anew = asksAnew;
      asksAnew = false;
      // A new instance that only asks isn't this computer's yet: its files go on naming the recorded one.
      if (!anew) {
        bindManagerCleanup(home, request.request.space, instanceId);
        control.send({ kind: "manager-instance", instanceId });
      }
      try {
        const before = login(true);
        const answer = await authority.call(provider, request);
        const after = login(true);
        if (before && after?.owner === before.owner && after.session === before.session &&
            answer.space === space && answer.instanceId === instanceId && answer.owner)
          bound = { account: before.owner, owner: answer.owner, instanceId: answer.instanceId };
        return answer;
      }
      catch (error) {
        const { status, refusal } = error as { status?: unknown; refusal?: unknown };
        if (refusal === "instance-retired" && !renewed) {
          // Not this start's outcome: it goes on under a new identity, once.
          renewed = true;
          throw error;
        }
        const replaceable = operation === "prepare" && !anew && refusedWithoutReason(error);
        if (replaceable && instanceId === replaces) {
          // A new instance asks next, and its answer is this start's outcome.
          replaces = undefined;
          asksAnew = true;
          throw error;
        }
        const message = error instanceof Error ? error.message : "Manager authority preparation failed";
        const rejected = error instanceof IdpSessionRejectedError;
        const code = rejected || status === 401 ? "sign-in-required" : status === 403 ? "permission-denied" :
          error instanceof IdpUnreachableError || error instanceof ManagerAuthorityTransportError ? "space-unavailable" : managerStartupCode(error);
        control.send({ kind: "manager-refusal", reason: message, terminal: rejected || status === 400 || status === 401 || status === 403 || status === 404, status, code, refusal, ...(replaceable ? { instanceId } : {}) });
        throw error;
      }
    };
    const { "session-directory": _, ...values } = args.values;
    const machineSetup = typeof values.space === "string" ? daemonCommandCopy("setup", home, [["--space", values.space]]) : undefined;
    try { await withIdpSessionDir(home, () => runMachineManager({ ...args, values: { ...values, "machine-parent": true, "machine-setup-command": machineSetup, ...(process.platform === "linux" && unit ? { "hosted-custody": true } : {}) } }, accountApplicationPath, control)); }
    finally { unit?.close(); }
  },
};
registry.register(command);
