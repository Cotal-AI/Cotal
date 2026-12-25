/** Codex was not asked to compact: a turn runs, or a compaction is already on its way. */
export class CompactRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompactRefused";
  }
}

/** Value-free mark that crosses separately bundled host and worker error instances. */
const APP_SERVER_NOT_RUNNING_NO_SEND = Symbol.for("ai.cotal.connector-codex.app-server-not-running-no-send");

/** A request the driver could not put on the app-server socket. */
export class AppServerNotRunningError extends Error {
  readonly [APP_SERVER_NOT_RUNNING_NO_SEND] = true;
  constructor() {
    super("app-server not running");
    this.name = "AppServerNotRunningError";
  }
}

/** Whether the driver proved it could not send this request, including across host/worker bundles. */
export function isAppServerNotRunningNoSend(error: unknown): error is AppServerNotRunningError {
  return error instanceof AppServerNotRunningError
    || (typeof error === "object" && error !== null
      && (error as { [APP_SERVER_NOT_RUNNING_NO_SEND]?: unknown })[APP_SERVER_NOT_RUNNING_NO_SEND] === true);
}
