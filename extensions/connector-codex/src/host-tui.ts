import type { ChildProcess } from "node:child_process";
import { launchTui } from "./tui.js";
import type { RemoteEndpoint } from "./app-server.js";

interface TuiHost {
  enabled: boolean;
  codexHome: string;
  bin: string | undefined;
  ready(): { remote: RemoteEndpoint; threadId: string } | undefined;
  handoff(remote: RemoteEndpoint, threadId: string): void;
  error(error: Error): void;
  quit(code: number | null): void;
}

/** Own the only writable TUI that the connector starts. A sleep detach must observe its exit
 *  before relying on the driver's idle check. A restart can instead discard that dead listener. */
export function codexHostTui(host: TuiHost) {
  let child: ChildProcess | undefined;
  let closing = false;
  let restore = false;

  function start(): void {
    if (!host.enabled) return;
    if (child) {
      if (closing) restore = true;
      return;
    }
    const ready = host.ready();
    if (!ready) return;
    const { remote, threadId } = ready;
    host.handoff(remote, threadId);
    const tui = launchTui({ url: remote.url, token: remote.token, threadId, codexHome: host.codexHome, cwd: process.cwd(), bin: host.bin });
    child = tui;
    tui.on("error", host.error);
    tui.once("close", (code) => {
      if (child !== tui) return;
      child = undefined;
      const expected = closing;
      closing = false;
      if (!expected) host.quit(code);
      else if (restore) {
        restore = false;
        start();
      }
    });
  }

  return {
    get attached() { return child !== undefined; },
    start,
    stop(): void {
      const tui = child;
      child = undefined;
      restore = closing = false;
      tui?.kill("SIGTERM");
    },
    detach(): Promise<boolean> {
      const tui = child;
      if (!tui) return Promise.resolve(true);
      closing = true;
      return new Promise((resolve) => {
        const done = (exited: boolean): void => {
          clearTimeout(timer);
          tui.off("close", closed);
          resolve(exited);
        };
        const closed = (): void => done(true);
        const timer = setTimeout(() => done(false), 1_500);
        tui.once("close", closed);
        try { tui.kill("SIGTERM"); }
        catch { done(false); }
      });
    },
  };
}
