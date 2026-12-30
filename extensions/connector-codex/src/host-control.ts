import type { ControlServerOpts, MeshAgent } from "@cotal-ai/connector-core";
import { findRollout } from "./agui-rollout.js";
import { persistCodexSession } from "./session.js";

interface ControlHost {
  agent: MeshAgent;
  codexHome: string;
  checkpoint: string | undefined;
  generation(): number;
  session(): string | undefined;
  stopping(): boolean;
  busyReason(): string | undefined;
  tui: { readonly attached: boolean; detach(): Promise<boolean>; start(): void };
  confirmIdle(sessionId: string): Promise<boolean>;
  resume(): void;
  shutdown(): void;
}

export function codexHostControl(host: ControlHost): ControlServerOpts {
  const { agent, codexHome, checkpoint } = host;
  const refusal = (sessionId: string | undefined): string | undefined => {
    if (host.stopping()) return "Codex host is shutting down";
    if (!sessionId || host.session() !== sessionId) return "Codex thread is not ready";
    return agent.quiesced ? undefined : agent.quiesceTurnRefusalReason() ?? host.busyReason();
  };
  let quiescing: Promise<ReturnType<typeof latch>> | undefined;
  function latch(sessionId: string) {
    const reason = refusal(sessionId);
    if (reason) return { ok: false, reason } as const;
    const sessionFile = findRollout(codexHome, sessionId);
    if (!agent.quiesced) {
      if (checkpoint && !sessionFile) return { ok: false, reason: "the Codex thread has no saved rollout" } as const;
      // Checkpoint and latch are synchronous, after all refusal checks.
      persistCodexSession(checkpoint, sessionId, "running");
      agent.quiesce();
    }
    return { ok: true, sessionId, ...(sessionFile ? { sessionFile } : {}) } as const;
  }
  async function detachAndLatch(sessionId: string): Promise<ReturnType<typeof latch>> {
    const generation = host.generation();
    try {
      if (!await host.tui.detach()) return { ok: false, reason: "the Codex TUI did not detach in time" };
      const reason = refusal(sessionId);
      if (reason) return { ok: false, reason };
      if (!await host.confirmIdle(sessionId)) return { ok: false, reason: "Codex did not confirm an idle thread after the TUI detached" };
      if (generation !== host.generation() || host.tui.attached) return { ok: false, reason: "the Codex app-server or TUI changed during quiesce" };
      return latch(sessionId);
    } finally {
      if (!agent.quiesced) host.tui.start();
    }
  }
  return {
    fatalBind: true,
    onShutdown: host.shutdown,
    onSession: () => host.stopping() ? undefined : host.session(),
    // The id is the app-server's own answer to the start or resume of the managed thread. `/new` opens a
    // thread beside it and moves nothing, so there is no change to miss.
    sessionConfirmed: () => true,
    onQuiesce: () => {
      const sessionId = host.session();
      const reason = refusal(sessionId);
      if (reason || !sessionId) return { ok: false, reason: reason ?? "Codex thread is not ready" };
      if (quiescing) return quiescing;
      if (agent.quiesced || !host.tui.attached) return latch(sessionId);
      quiescing = detachAndLatch(sessionId).finally(() => { quiescing = undefined; });
      return quiescing;
    },
    onUnquiesce: async () => {
      if (host.stopping()) return { ok: false, reason: "Codex host is shutting down" };
      if (quiescing) return { ok: false, reason: "Codex quiesce is still in progress" };
      await agent.unquiesce();
      host.tui.start();
      host.resume();
      return { ok: true };
    },
  };
}
