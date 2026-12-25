import { Store } from "../lib/store";
import { DaemonRefusal } from "../model";
import type { Context } from "./context";

export interface LogsState { readonly of?: string; readonly text?: string; readonly truncated?: boolean }

/** The end of a log: the background service's own, or the agent host's of one space. */
export class Logs extends Store<LogsState> {
  constructor(private readonly app: Context) { super({}); }

  read(space = ""): Promise<void> {
    return this.app.operations.run("log", { label: "Reading the log…", failure: "The log couldn't be read" }, async ({ signal }) => {
      try {
        const { text, truncated } = await this.app.bridge.request({ op: "log", ...(space ? { space } : {}) }, { signal });
        if (typeof text !== "string") throw new DaemonRefusal("OPERATION_FAILED", "The background service returned an unsupported log.");
        this.set({ of: space, text, truncated: truncated === true });
      } catch (error) {
        // What was read before isn't the log that was asked for now.
        if (!signal.aborted) this.close();
        throw error;
      }
    });
  }

  close(): void { this.set({ of: undefined, text: undefined, truncated: undefined }); }
}
