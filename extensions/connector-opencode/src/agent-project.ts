import type { Hooks } from "@opencode-ai/plugin";

const KNOCK_MS = 250;
/** How long OpenCode may answer requests for the project without having loaded the plugin for it. */
const GONE_MS = 30_000;

interface ProjectSeat {
  stopping(): boolean;
  /** OpenCode closed the project, and with it the turn that ran. */
  closed(): void;
  /** A request that needs the project, so that OpenCode opens it again. */
  knock(): Promise<unknown>;
  opened(): void;
  /** OpenCode opened the project again without the plugin. */
  gone(): void;
}

/**
 * The agent's own project on OpenCode 1.x.
 *
 * OpenCode closes a project while its server runs on: when a person signs in to a provider, when a setting
 * changes and on `POST /instance/dispose`. It cancels the project's turns, calls the plugin's `dispose` and
 * loads the plugin again for the next request that needs the project. The agent goes on: every load gets the
 * hooks of the one seat, and only a project that comes back without the plugin ends it.
 */
export class AgentProject {
  /** From the close until OpenCode loads the plugin again. A prompt sent in between is cancelled with the project. */
  closed = false;
  private own?: { directory?: string };

  constructor(private readonly seat: ProjectSeat, private readonly wait = { knockMs: KNOCK_MS, goneMs: GONE_MS }) {}

  /** The hooks for one load of the plugin. The first load is for the agent's own project; a person can open more in the same server. */
  load(hooks: Hooks, directory?: string): Hooks {
    this.own ??= { directory };
    const own = this.own.directory === directory;
    if (own && this.closed) {
      this.closed = false;
      this.seat.opened();
    }
    return { ...hooks, dispose: async () => { if (own) this.close(); } };
  }

  private close(): void {
    if (this.closed || this.seat.stopping()) return;
    this.closed = true;
    this.seat.closed();
    void this.reopen();
  }

  private async reopen(): Promise<void> {
    const since = Date.now();
    for (;;) {
      await new Promise<void>((resolve) => { setTimeout(resolve, this.wait.knockMs).unref(); });
      if (!this.closed || this.seat.stopping()) return;
      // An unanswered request means that OpenCode is still opening the project, however long that takes.
      const answered = await this.seat.knock().then(() => true, () => false);
      if (this.closed && answered && !this.seat.stopping() && Date.now() - since >= this.wait.goneMs) return this.seat.gone();
    }
  }
}
