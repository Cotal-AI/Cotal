import type { ChildProcess } from "node:child_process";
import { launchTui } from "./tui.js";
import type { RemoteEndpoint } from "./app-server.js";

interface TuiHost {
  enabled: boolean;
  codexHome: string;
  /** `-c key=value` settings for the terminal's own Codex process. */
  config: readonly (readonly [string, string])[];
  bin: string | undefined;
  ready(): { remote: RemoteEndpoint; threadId: string } | undefined;
  handoff(remote: RemoteEndpoint, threadId: string): void;
  error(error: Error): void;
  quit(code: number | null): void;
}

const TUI_TERM_GRACE_MS = 1_500;
const TUI_REAP_GRACE_MS = 500;

/** Own the only writable TUI that the connector starts. A sleep detach must observe its exit
 *  before relying on the driver's idle check. A restart can instead discard that dead listener. */
export function codexHostTui(host: TuiHost) {
  let child: ChildProcess | undefined;
  let closing = false;

  function start(): void {
    if (!host.enabled || child) return;
    const ready = host.ready();
    if (!ready) return;
    const { remote, threadId } = ready;
    host.handoff(remote, threadId);
    const tui = launchTui({ url: remote.url, token: remote.token, threadId, codexHome: host.codexHome, config: host.config, cwd: process.cwd(), bin: host.bin });
    child = tui;
    tui.on("error", host.error);
    tui.once("close", (code) => {
      if (child !== tui) return;
      child = undefined;
      const expected = closing;
      closing = false;
      if (!expected) host.quit(code);
    });
  }

  return {
    get attached() { return child !== undefined; },
    start,
    stop(): void {
      const tui = child;
      child = undefined;
      closing = false;
      tui?.kill("SIGTERM");
    },
    detach(): Promise<boolean> {
      const tui = child;
      if (!tui) return Promise.resolve(true);
      closing = true;
      return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout>;
        const done = (exited: boolean): void => {
          clearTimeout(timer);
          tui.off("close", closed);
          // A failed detach leaves the current TUI live. A later exit is an operator quit.
          if (!exited && child === tui) closing = false;
          resolve(exited);
        };
        const closed = (): void => done(true);
        tui.once("close", closed);
        timer = setTimeout(() => {
          if (child !== tui) return done(false);
          timer = setTimeout(() => done(false), TUI_REAP_GRACE_MS);
          try { tui.kill("SIGKILL"); }
          catch { done(false); }
        }, TUI_TERM_GRACE_MS);
        try { tui.kill("SIGTERM"); }
        catch { done(false); }
      });
    },
  };
}
