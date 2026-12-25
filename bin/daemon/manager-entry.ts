/** Hosted Managers share the machine's sign-in and have a private local control channel. */
import { registry, resolveAuthProvider, type Command } from "@cotal-ai/core";
import { IdpSessionRejectedError, IdpUnreachableError, ManagerAuthorityTransportError, withIdpSessionDir } from "@cotal-ai/auth";
import { runMachineManager, type ApplicationPathRead } from "@cotal-ai/manager";
import { bindHostedConnectorVersion, CommandFailure } from "@cotal-ai/workspace";
import { agentAppVersionsViaDaemon } from "./client.js";
import { checkDir, daemonPaths, daemonPathsFor } from "./endpoint.js";
import { ApplicationPathProbeError, discoverDesktopApplicationPath, serviceApplicationPath } from "./desktop-path.js";
import { bindManagerCleanup, readManagerCleanup, STALE_MANAGER_CLEANUP } from "./manager-cleanup.js";
import { daemonCommandCopy } from "./guidance.js";
import { managerStartupCode } from "./manager-start-failure.js";
import { serveManagerUnit } from "./manager-unit.js";
import type { SupervisorPins } from "./manager-supervisor.js";
import { matchesManagerInvocation, readManagerWithdrawal } from "./manager-withdrawal.js";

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

const stock = registry.resolve<Command>("command", "__daemon-manager");
const command: Command = {
  ...stock,
  name: "__machine-manager",
  // The daemon supplies a registered, pinned space. Start against its own authority so a catalog
  // outage does not prevent the child from reporting the cause through its parent channel.
  prepareMeshTarget: false,
  flags: [...stock.flags ?? [], { name: "session-directory", type: "string", description: "the owning machine daemon's private sign-in directory" }, { name: "expected-connector-generation", type: "string", description: "the generation captured by the owning daemon" }, { name: "supervised-linux-manager", type: "string", description: "run under the named independent Linux Manager unit" }, { name: "supervised-launchd-manager", type: "string", description: "run under the named independent Manager LaunchAgent" }, { name: "supervised-windows-manager", type: "string", description: "run under the named independent Windows Manager task" }, { name: "explicit-daemon-home", type: "boolean", description: "use the explicit daemon home endpoint" }, { name: "supervisor-unit", type: "string", description: "the daemon service this hosted Manager is launched under" }, { name: "supervisor-invocation", type: "string", description: "that service's invocation at launch" }],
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
    const control = { ...channel,
      readAgentApps: (space: string, instance: string) => agentAppVersionsViaDaemon(paths, space, instance),
      beforeIdentityCreate: () => {
        if (typeof space !== "string" || !readManagerCleanup(home, space)?.instanceId) return;
        channel.send({ kind: "manager-refusal", reason: STALE_MANAGER_CLEANUP, terminal: true, code: "manager-cleanup-repair-required" });
        throw new Error(STALE_MANAGER_CLEANUP);
      }, localWithdrawal: () => {
        const target = unit?.withdrawalTarget();
        const row = target && typeof space === "string" ? readManagerWithdrawal(home, space) : undefined;
        return !!(row?.local && !row.completed && target && matchesManagerInvocation(row, target));
      },
    };
    provider.managerServiceAuthority = async (request) => {
      bindManagerCleanup(home, request.request.space, request.request.instanceId);
      control.send({ kind: "manager-instance", instanceId: request.request.instanceId });
      try { return await authority.call(provider, request); }
      catch (error) {
        const { status, refusal } = error as { status?: unknown; refusal?: unknown };
        const message = error instanceof Error ? error.message : "Manager authority preparation failed";
        const rejected = error instanceof IdpSessionRejectedError;
        const code = rejected || status === 401 ? "sign-in-required" : status === 403 ? "permission-denied" :
          error instanceof IdpUnreachableError || error instanceof ManagerAuthorityTransportError ? "space-unavailable" : managerStartupCode(error);
        control.send({ kind: "manager-refusal", reason: message, terminal: rejected || status === 400 || status === 401 || status === 403 || status === 404, status, code, refusal });
        throw error;
      }
    };
    const { "session-directory": _, ...values } = args.values;
    const machineSetup = typeof values.space === "string" ? daemonCommandCopy("setup", home, [["--space", values.space]]) : undefined;
    try { await withIdpSessionDir(home, () => runMachineManager({ ...args, values: { ...values, "machine-parent": true, "machine-setup-command": machineSetup, ...(process.platform === "linux" && unit ? { "hosted-custody": true } : {}) } }, readApplicationPath, control)); }
    finally { unit?.close(); }
  },
};
registry.register(command);

/** Share the desktop bridge's filtered, same-user application search path. */
async function readApplicationPath(): Promise<ApplicationPathRead> {
  // Leave room for an explicit daemon status to return within its 2.5-second connector deadline.
  const timeoutMs = 1_500;
  try {
    const { path } = await discoverDesktopApplicationPath(timeoutMs, true);
    return { path: process.platform === "win32" ? path : serviceApplicationPath(path) };
  } catch (error) {
    // Do not put the shell's output or environment on a connector row.
    const windows = process.platform === "win32", failure = error instanceof ApplicationPathProbeError ? error : undefined;
    const detail = failure?.kind === "timeout" ? `reading PATH timed out after ${timeoutMs / 1_000} seconds`
      : failure?.kind === "empty" ? "the read returned no absolute entries"
      : failure?.probeDetail ? windows ? failure.probeDetail : `the login shell ${failure.probeDetail}` : "the read failed";
    return { unavailableReason: `Could not refresh the account's application PATH: ${detail}. ${windows ? "Check the Path variable in Windows' environment settings" : "Check that the login shell returns an absolute PATH promptly"}, then try again.` };
  }
}
