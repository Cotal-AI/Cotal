import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { assertRecordIdentity, bootIdentity, defaultStartToken, isBootIdentity, managerMachineId, processGroupMembers } from "@cotal-ai/workspace";
import { processStatFields, statRuns, type EndingNote } from "@cotal-ai/seat";
import { rejectionText, type AgentHandle, type Runtime } from "@cotal-ai/core";
import { withTimeout } from "../manager-timeout.js";
import type { SeatRecord, StoppedExecution } from "../resume.js";

const originalGroup = Symbol("originalGroup");
type GroupHandle = AgentHandle & { [originalGroup]?: number };

export function withOriginalGroup<T extends AgentHandle>(handle: T, pid: number | undefined): T {
  if ((process.platform === "linux" || process.platform === "darwin") && pid !== undefined && pid > 1) {
    Object.assign(handle, { [originalGroup]: pid });
  }
  return handle;
}

export function originalProcessGroup(handle: GroupHandle): number | undefined {
  return handle[originalGroup];
}

export function processHost(): string | undefined {
  try { return managerMachineId(); }
  catch { return undefined; }
}

export function stoppedOnEarlierBoot(prior: { boot?: string; host?: string } | undefined): boolean {
  const boot = bootIdentity();
  return isBootIdentity(prior?.boot) && boot !== undefined &&
    (process.platform === "win32" ? Number(prior.boot) < Number(boot) : prior.boot.toLowerCase() !== boot.toLowerCase()) &&
    prior.host !== undefined && prior.host === processHost();
}

export function processHostRefusal(prior: { host?: string } | undefined): string | undefined {
  return prior?.host !== undefined && prior.host !== processHost() ? "the earlier run's computer could not be verified" : undefined;
}

export function processCommandLabel(pid: number): string {
  try {
    const command = (process.platform === "linux"
      ? linuxExecutableName(pid)
      : execFileSync("/bin/ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }))
      .replace(/[\p{Cc}\p{Cf}]+/gu, "").trim();
    return command ? `${pid} (${command.split("/").at(-1)?.slice(0, 60)})` : String(pid);
  } catch { return String(pid); }
}

function linuxExecutableName(pid: number): string {
  try { return readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ""); }
  catch { return readFileSync(`/proc/${pid}/comm`, "utf8"); }
}

export function stoppedProcessRefusal(prior: { boot?: string; host?: string; group?: number; unconfirmed?: true } | undefined): string | undefined {
  if (!prior) return undefined;
  if (stoppedOnEarlierBoot(prior)) return undefined;
  const hostRefusal = processHostRefusal(prior);
  if (hostRefusal) return hostRefusal;
  if (prior.unconfirmed) return "the execution's exit could not be confirmed";
  if (prior.group === undefined) return undefined;
  if (process.platform !== "linux" && process.platform !== "darwin")
    return `process group ${prior.group} cannot be checked on this platform`;
  try {
    process.kill(-prior.group, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return undefined;
    return `process group ${prior.group} could not be checked`;
  }
  try {
    const members = processGroupMembers(prior.group, true);
    if (members.length > 0)
      return `process group ${prior.group} is still running (processes ${members.slice(0, 5).map(processCommandLabel).join(", ")})`;
    return undefined;
  } catch {
    return `process group ${prior.group} could not be checked`;
  }
}

export function launchEvidence(handle: Pick<AgentHandle, "pid" | "workReference">): Pick<SeatRecord, "launchBoot" | "launchHost" | "launchProcess" | "launchWorkReference"> {
  const pid = handle.pid;
  const start = pid === undefined ? undefined : defaultStartToken(pid);
  return {
    launchBoot: bootIdentity(), launchHost: processHost(), launchWorkReference: handle.workReference,
    launchProcess: pid !== undefined && start !== undefined ? { pid, start } : undefined,
  };
}

export function recordedProcessExited(identity: { pid: number; start: string }): boolean {
  const fields = process.platform === "linux" ? processStatFields(identity.pid) : undefined;
  if (fields) return fields[19] !== identity.start || !statRuns(fields);
  const verdict = assertRecordIdentity({ pid: identity.pid, token: identity.start });
  return verdict.kind === "gone" || verdict.kind === "mismatch";
}

export const UNRECORDED_SCOPE_END = "its ending could not be saved and it may start again after a computer restart";

export async function stoppedScopeRefusal(
  execution: StoppedExecution,
  runtime: Pick<Runtime, "kind" | "closeWorkScope" | "workScope">,
  timeoutMs: number,
  ending: EndingNote,
): Promise<string | undefined> {
  const reference = execution.workReference;
  if (!reference) {
    const reason = runtime.workScope?.available === false ? ` (${runtime.workScope.reason})`
      : !runtime.workScope ? ` (runtime ${runtime.kind} does not verify what it starts)` : "";
    const group = stoppedProcessRefusal(execution.group === undefined ? execution : { ...execution, unconfirmed: undefined });
    return `no work record${reason}, and a later boot of the same computer could not be verified.${group ? ` ${group}.` : ""} Starting again could duplicate work.`;
  }
  const foreignHost = processHostRefusal(execution);
  if (foreignHost) return foreignHost;
  if (reference.kind !== runtime.kind || !runtime.closeWorkScope)
    return `runtime ${runtime.kind} cannot match the record to what the earlier run started`;
  try {
    await withTimeout(runtime.closeWorkScope(reference), timeoutMs, "the check did not finish in time");
    if (ending.kind === "requested" && !ending.confirmed) return UNRECORDED_SCOPE_END;
  } catch (error) {
    const detail = rejectionText(error);
    if (/no readable launch record|reservation is missing|ENOENT/.test(detail)) return "no readable launch record for what this run started";
    if (/still populated|still reports processes|did not become empty/.test(detail)) return "some of what this run started did not end in time";
    if (/another computer|different machine|foreign|mismatch|reused|belongs to another|different invocation|not the recorded|does not match/.test(detail))
      return "the work record does not match this run";
    return "could not confirm everything this run started had ended";
  }
}
