/** Whether the access of an agent that left the mesh was taken away. The Manager asks the sign-in service while the
 *  agent still runs, and only shows the answer in the agent's row. Nothing here ends an agent or removes a file. */
import { resolve } from "node:path";
import { parsePrincipalKey, rejectionText, type RemoteRetainedAgentRefusalReason } from "@cotal-ai/core";
import { agentAuthState, agentLifecycleSecretFilePaths, agentSecretKeyForFile } from "@cotal-ai/workspace";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagedAgent, Manager } from "./manager.js";
import { withTimeout } from "./manager-timeout.js";
import { RetainedAgentRefusalError } from "./remote-authority.js";

const CHECK_MS = 30_000;
const OFF_MESH_MS = 2 * 60_000;
const ASK_AGAIN_MS = 10 * 60_000;
const ANSWER_MS = 8_000;

/** `cotal ps` already explains this refusal and how to replace the agent. */
const SPAWNER_GONE = /: spawner "[^"]+"(?: \(an ancestor\))? is no longer granted/;

const ENDED: Readonly<Record<RemoteRetainedAgentRefusalReason, string>> = {
  revoked: "Its access to this space was taken away",
  retired: "The space has ended this agent",
  superseded: "A newer agent has taken over its name",
  "unknown-lifecycle": "The space does not know this agent",
};

export interface EndedAccessDeps {
  agents: () => Iterable<ManagedAgent>;
  /** Whether the agent's own presence is live, or undefined while the Manager's view of the mesh is not current. */
  onMesh: (a: ManagedAgent) => boolean | undefined;
  principal: (a: ManagedAgent) => string;
}

export function endedAccessDeps(m: Manager): EndedAccessDeps {
  return {
    agents: () => m["agents"].values(),
    onMesh: (a) => {
      if (m["ep"].presenceView().state !== "current") return undefined;
      const own = m["ep"].getRoster().find((p) => m["seatStopComponent"].isOwnPresence(a, p));
      return own !== undefined && own.status !== "offline";
    },
    principal: (a) => m["managedPrincipal"](a),
  };
}

/** `answer` is absent until the service was asked, and while it still grants the agent. */
interface Absence { since: number; askedAt?: number; answer?: RemoteRetainedAgentRefusalReason | "unchecked" }

export class EndedAccess {
  private readonly absences = new WeakMap<ManagedAgent, Absence>();
  private timer?: ReturnType<typeof setInterval>;
  private checking = false;

  constructor(private readonly config: Readonly<ManagerConfig>, private readonly deps: EndedAccessDeps) {}

  /** Only a service on the network gives a final answer, so a Manager that holds the space's key asks nothing. */
  start(): void {
    if (!this.config.remoteAuthority || this.timer) return;
    this.timer = setInterval(() => { void this.check().catch((e) => console.error(`! manager: agents off the mesh were not checked: ${rejectionText(e)}`)); }, CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** What an agent's row says about its sign-in, given what the agent itself reported. */
  reason(a: ManagedAgent, reported: string | undefined): string | undefined {
    const answer = this.absences.get(a)?.answer;
    if (answer === undefined) return reported;
    if (answer === "unchecked") {
      const unchecked = "whether its access was taken away could not be checked";
      return reported ? `${reported} (${unchecked})` : unchecked;
    }
    const again = answer === "unknown-lifecycle" ? ", and `cotal spawn` can then start it again" : "";
    // A newer agent can have the name on another Manager, so the command names this one.
    const stop = `cotal stop ${a.name} --space ${this.config.space} --on ${this.config.remoteAuthority!.instanceId}`;
    return `${ENDED[answer]}. Its program still runs on this computer. \`${stop}\` ends it${again}.`;
  }

  private async check(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      for (const a of [...this.deps.agents()]) if (!await this.checkAgent(a)) return;
    } finally {
      this.checking = false;
    }
  }

  /** False when the service gave no answer, so that it is asked about one agent only until the next check. */
  private async checkAgent(a: ManagedAgent): Promise<boolean> {
    const onMesh = this.deps.onMesh(a);
    if (onMesh === undefined) return false;
    if (onMesh || a.terminalizing || a.handle.status() !== "running") {
      this.absences.delete(a);
      return true;
    }
    const now = Date.now();
    const absence: Absence = this.absences.get(a) ?? { since: now };
    this.absences.set(a, absence);
    const files = a.secretPaths ?? agentLifecycleSecretFilePaths(this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid);
    const signIn = files.health ? agentAuthState(files.health) : undefined;
    if (!files.actorToken || !files.sentinelCreds || signIn?.state !== "auth-renewal-failed" || SPAWNER_GONE.test(signIn.reason ?? "")) {
      absence.answer = undefined;
      return true;
    }
    if (now - absence.since < OFF_MESH_MS || now - (absence.askedAt ?? -Infinity) < ASK_AGAIN_MS) return true;
    absence.askedAt = now;
    const before = absence.answer;
    absence.answer = await this.ask(a, files.actorToken, files.sentinelCreds);
    if (absence.answer !== undefined && absence.answer !== "unchecked" && absence.answer !== before)
      console.error(`! ${a.name}: ${this.reason(a, undefined)}`);
    return absence.answer !== "unchecked";
  }

  private async ask(a: ManagedAgent, tokenPath: string, sentinelPath: string): Promise<Absence["answer"]> {
    const { remoteAuthority, secrets, space } = this.config;
    const target = parsePrincipalKey(this.deps.principal(a));
    if (!remoteAuthority || !target) return "unchecked";
    try {
      const actorToken = await secrets.get(agentSecretKeyForFile(resolve(tokenPath), space));
      const sentinelCreds = await secrets.get(agentSecretKeyForFile(resolve(sentinelPath), space));
      if (!actorToken || !sentinelCreds) return "unchecked";
      await withTimeout(remoteAuthority.validateRetainedAgent({
        owner: target.owner, actor: target.actor, lifecycleUid: a.lifecycleUid, actorToken, sentinelCreds,
      }), ANSWER_MS, "the sign-in service did not answer");
      return undefined;
    } catch (error) {
      return error instanceof RetainedAgentRefusalError ? error.reason : "unchecked";
    }
  }
}
