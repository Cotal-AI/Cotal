import { beginActionProgress, progressCopy, waitForAction } from "./action-progress";
import { renderAgents, shownAgentName, type AgentAction, type LocalAgent, type PendingAgentAction } from "./agents";
import { DaemonRefusal, type ComputerAccount, type Request } from "./model";
import { AGENT_ACTION_COPY } from "./surface-copy";

type Running = {
  status: () => Record<string, unknown> | undefined;
  request: (body: Request) => Promise<Record<string, unknown>>;
  refresh: () => void;
  refusalText: (error: unknown) => string;
};

export function runningView({ status, request, refresh, refusalText }: Running) {
  const root = document.getElementById("running-agents")!;
  const message = document.getElementById("running-message")!;
  const pending = new Map<string, PendingAgentAction>();
  let identity: string | undefined;

  function observe(account: ComputerAccount | undefined, hasAccount: boolean): void {
    // Legacy services omit the field. An account frame without a match cannot establish continuity.
    const next = account ? JSON.stringify([account.idpUrl, account.sub, account.mode]) : hasAccount ? undefined : "legacy";
    if (next !== undefined && next === identity) return;
    identity = next;
    message.textContent = "";
    // Retire feedback, not the command. Reserve its target until the original request settles.
    for (const [key, command] of pending) {
      pending.set(key, null);
      command?.end();
    }
  }

  function render(): void {
    const current = status();
    if (!current) observe(undefined, true);
    renderAgents(current ?? {}, root, { pending, act });
    if (!current) root.querySelector("#agents-unavailable")!.textContent = "Can’t read agents until the background service responds.";
  }

  async function act(key: string, agent: LocalAgent, op: AgentAction): Promise<void> {
    if (!agent.lifecycleUid || pending.has(key) || !status() || root.closest("[hidden]")) return;
    message.textContent = "";
    message.classList.remove("error");
    const name = shownAgentName(agent.name);
    const end = beginActionProgress(op === "agent-stop" ? progressCopy.stopAgents : progressCopy.openAgentSession(name), message.id);
    pending.set(key, { op, end, name: agent.name, space: agent.space });
    render();
    try {
      const timeout = op === "agent-stop"
        ? "Stop did not finish within 30 seconds. Check whether the agent is still running before trying again."
        : "Opening the terminal did not finish within 30 seconds. Check your terminal before trying again.";
      const result = await waitForAction(30_000, timeout, () => request({ op, space: agent.space, lifecycleUid: agent.lifecycleUid }));
      if (op === "agent-terminal" && pending.get(key)) {
        if (result.started !== true) throw new Error("The app did not confirm that it opened the terminal.");
        message.classList.remove("error");
        message.textContent = `Terminal opened for ${name}.`;
      }
    } catch (error) {
      if (pending.get(key)) {
        message.classList.add("error");
        message.textContent = error instanceof DaemonRefusal && error.native === "SPACE_ACCESS_UNCONFIRMED"
          ? AGENT_ACTION_COPY.spaceAccessUnconfirmed : `${name} (${agent.space}): ${refusalText(error)}`;
      }
    } finally {
      pending.get(key)?.end();
      pending.delete(key);
      render();
      if (op === "agent-stop") refresh();
    }
  }

  return { observe, render };
}
