import { MeshAgent } from "@cotal-ai/connector-core";

// Run the actual host entry. Only the workflow input is injected, because this smoke owns no
// Manager. All control replies, presence writes, reconnects and DM deliveries use production paths.
const start = MeshAgent.prototype.start;
MeshAgent.prototype.start = function () {
  const agent = this;
  const workflow = agent as unknown as { activeTurns: Map<string, unknown>; turnPollBusy: boolean };
  process.on("message", (msg) => {
    switch (msg) {
      case "hold":
        workflow.activeTurns.set("codex-sleep-test", { goalId: "codex-sleep-test", payload: "{}", acceptedAt: Date.now(), surfaced: true });
        break;
      case "release": workflow.activeTurns.delete("codex-sleep-test"); break;
      case "poll": workflow.turnPollBusy = true; break;
      case "settle": workflow.turnPollBusy = false; break;
      case "reconnect": void agent.reconnect().then((result) => process.send?.(result)); return;
      case "latch": process.send?.({ quiesced: agent.quiesced }); return;
    }
    process.send?.({ ok: true });
  });
  return start.call(agent);
};

await import("../../src/host-main.js");
