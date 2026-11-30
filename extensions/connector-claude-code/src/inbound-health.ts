import { AUTOMATIC_QUEUE_STALL_MS, type MeshAgent } from "@cotal-ai/connector-core";

function stalledInboxSummary(agent: MeshAgent): { count: number; oldest: string } | undefined {
  if (agent.stopping || !agent.connected || !agent.transportConnected) return undefined;
  const held = agent.automaticQueueStalledForMs();
  if (held === undefined || held < AUTOMATIC_QUEUE_STALL_MS) return undefined;
  const oldest = agent.oldestAutomaticReceivedAt();
  if (oldest === undefined) return undefined;
  return { count: agent.inboxCount("automatic"), oldest: new Date(oldest).toISOString() };
}

export function stalledInboxActivity(agent: MeshAgent): string | undefined {
  const summary = stalledInboxSummary(agent);
  return summary && `inbound: ${summary.count} automatic queued, oldest since ${summary.oldest}`;
}

export function stalledInboxContext(agent: MeshAgent, carrying = 0): string | undefined {
  const summary = stalledInboxSummary(agent);
  if (!summary) return undefined;
  const { count, oldest } = summary;
  if (carrying > 0) {
    const remaining = count - carrying;
    return `Cotal inbox stalled: oldest queued since ${oldest}. ${remaining} message${remaining === 1 ? " remains" : "s remain"} outside this hook. Read with cotal_inbox.`;
  }
  return `Cotal inbox stalled: ${count} message${count === 1 ? " is" : "s are"} waiting, oldest since ${oldest}. Read with cotal_inbox.`;
}
