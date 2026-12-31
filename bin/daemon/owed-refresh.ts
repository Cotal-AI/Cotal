import { UPDATE_DAY_MS } from "@cotal-ai/workspace";
import { refreshOwedConnectors } from "./generation.js";

/** The first look waits until an update's own pass has ended. */
const FIRST_LOOK_MS = 60_000;
/** The wait while this version's connectors are not set up yet. */
const NOT_SET_UP_MS = 5 * 60_000;

/** Brings the copies of Cotal inside the agent apps to this version where an update could not, for example because it did not find the app.
 *  It looks soon after the service starts and then once a day, and asks each app's own check, which changes nothing. */
export function owedRefresh(host: { readonly version: string; eligible(): boolean | "pending"; report(line: string): void }, refresh = refreshOwedConnectors): { look(): void; close(): void } {
  let next = Date.now() + FIRST_LOOK_MS, running: AbortController | undefined;
  const run = async (signal: AbortSignal): Promise<number> => {
    try {
      const lines = await refresh(host.version, signal);
      for (const line of lines ?? []) host.report(`daemon: ${line}`);
      return lines ? UPDATE_DAY_MS : NOT_SET_UP_MS;
    } catch (error) {
      if (!signal.aborted) host.report(`daemon: ${error instanceof Error ? error.message : String(error)}`);
      return UPDATE_DAY_MS;
    }
  };
  return {
    look() {
      if (running || Date.now() < next || host.eligible() !== true) return;
      running = new AbortController();
      void run(running.signal).then(wait => { next = Date.now() + wait; running = undefined; });
    },
    close() { running?.abort(); },
  };
}
