import type { MeshAgent, SleepCheckReply } from "@cotal-ai/connector-core";
import type { BridgeServer } from "./bridge.js";

export function profileControl(agent: Pick<MeshAgent, "quiesce" | "unquiesce" | "quiesceTurnRefusalReason" | "queuedCommands" | "prompts" | "hasPendingOptionWrite" | "inboxPreview">, bridge: () => BridgeServer | undefined, sessionId: string) {
  let stopping = false;
  let held = false;
  let checking = false;
  const refusal = () => {
    if (stopping) return "Hermes is shutting down";
    const host = bridge();
    if (!host) return "the Hermes bridge is not connected";
    return (agent.prompts?.waiting ? "a Hermes approval or question is open" : undefined)
      ?? agent.quiesceTurnRefusalReason() ?? host.sleepRefusal()
      ?? (agent.queuedCommands || agent.inboxPreview("automatic").length ? "Hermes has a message waiting" : undefined)
      ?? (agent.hasPendingOptionWrite ? "Hermes is applying a setting" : undefined);
  };
  return {
    stop() { stopping = true; },
    onSession: () => !stopping && bridge()?.connected() ? sessionId : undefined,
    async onSleepCheck(asked: boolean): Promise<SleepCheckReply | undefined> {
      if (!asked) return undefined;
      if (checking) return { ok: false, reason: "Hermes is already checking whether it can sleep" };
      const reason = refusal();
      if (reason) return { ok: false, reason };
      try {
        const native = await bridge()!.askSleep();
        const changed = refusal() ?? native.refusal;
        return changed || !native.background ? { ok: false, reason: changed ?? "Hermes did not confirm the gateway is idle" } : { ok: true, sessionId, background: native.background };
      } catch (error) {
        return { ok: false, reason: `Hermes could not confirm gateway idleness: ${(error as Error).message}` };
      }
    },
    async onQuiesce() {
      if (stopping || !bridge()?.connected()) return { ok: false as const, reason: stopping ? "Hermes is shutting down" : "the Hermes bridge is not connected" };
      if (checking) return { ok: false as const, reason: "Hermes is already checking whether it can sleep" };
      if (held) return { ok: true as const, sessionId };
      const reason = refusal();
      if (reason) return { ok: false as const, reason };
      const host = bridge()!;
      checking = true;
      try {
        const native = await host.checkSleep();
        const changed = refusal();
        if (changed) return { ok: false as const, reason: changed };
        if (native) return { ok: false as const, reason: native };
        agent.quiesce();
        held = true;
        return { ok: true as const, sessionId };
      } catch (error) {
        return { ok: false as const, reason: `Hermes could not confirm gateway idleness: ${(error as Error).message}` };
      } finally {
        checking = false;
        if (!held && !stopping) host.releaseSleep();
      }
    },
    async onUnquiesce() {
      if (stopping || checking) return { ok: false as const, reason: stopping ? "Hermes is shutting down" : "Hermes is checking whether it can sleep" };
      if (held) {
        checking = true;
        try { await agent.unquiesce(); }
        finally { checking = false; }
        held = false;
        if (!stopping) bridge()?.releaseSleep();
      }
      return { ok: true as const };
    },
  };
}
