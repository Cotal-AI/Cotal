import { homeCotalDir, resolveControlTarget } from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { withIdpSessionDir } from "@cotal-ai/auth";

/** The agents one hosted Manager listed when the person agreed to stop them. */
export interface ConsentedStop {
  readonly space: string;
  readonly instanceId: string;
  readonly agents: readonly { readonly name: string; readonly id: string; readonly lifecycleUid: string }[];
}

const client = { versionSkew: (text: string) => text, roster: async () => [] };

function call(manager: ConsentedStop, op: string, args?: Record<string, unknown>, timeoutMs = 3000, expectedTarget?: { id: string; lifecycleUid: string }) {
  return withIdpSessionDir(homeCotalDir(), async () => {
    const target = await resolveControlTarget({ space: manager.space }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
    return askManager(client, manager.space, target.server, op, args, target.auth, "owner", timeoutMs, { instanceId: manager.instanceId, ...(expectedTarget ? { expectedTarget } : {}) });
  });
}

/** Stop consented agents only after every Manager still lists exactly them, so a changed
 *  inventory anywhere refuses before any agent is stopped. */
export async function stopConsentedAgents(managers: readonly ConsentedStop[]): Promise<void> {
  for (const manager of managers) {
    const fresh = await call(manager, "ps");
    const rows = fresh.data as { name: string; id: string; lifecycleUid: string }[];
    if (!fresh.ok || !Array.isArray(rows) || rows.length !== manager.agents.length || manager.agents.some(agent => !rows.some(row => row.name === agent.name && row.id === agent.id && row.lifecycleUid === agent.lifecycleUid)))
      throw new Error("agent inventory changed after consent; no agent was stopped; retry the update");
  }
  for (const manager of managers) {
    for (const agent of manager.agents) {
      const stopped = await call(manager, "stop", { name: agent.name }, 20_000, { id: agent.id, lifecycleUid: agent.lifecycleUid });
      if (!stopped.ok) throw new Error(stopped.error ?? `could not stop ${agent.name}`);
    }
    const empty = await call(manager, "managerStatus");
    if (!empty.ok || (empty.data as { agentCount?: number })?.agentCount !== 0) throw new Error("hosted Manager still has running agents; update deferred");
  }
}
