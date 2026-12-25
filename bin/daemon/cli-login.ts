/** CLI sign-in cancellation shared by login and setup, not the desktop bridge. */
import { CommandFailure, explicitNoInputFlag } from "@cotal-ai/workspace";
import { loginViaDaemon, type LoginOptions, type LoginReply } from "./client.js";
import { createLoginCoordinator } from "./login.js";
import type { LoginResult } from "./protocol.js";

async function withLoginSignals<T>(run: (signal: AbortSignal) => Promise<T>, stop?: AbortSignal): Promise<T> {
  const abort = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const removeHandlers = () => { for (const signal of signals) process.off(signal, onSignal); stop?.removeEventListener("abort", onSignal); };
  const onSignal = () => { removeHandlers(); abort.abort(); };
  for (const signal of signals) process.once(signal, onSignal);
  if (stop?.aborted) onSignal(); else stop?.addEventListener("abort", onSignal, { once: true });
  try {
    return await run(abort.signal);
  } finally {
    removeHandlers();
  }
}

function completedLogin(result: LoginResult) {
  if (result.outcome === "cancelled") {
    throw new CommandFailure("refused", "USAGE_INVALID", "the sign-in was cancelled on this machine; no sign-in was saved and nothing was revoked at the provider", { selfContained: true, native: { code: "CANCELLED" } });
  }
  return result;
}

/** Report the daemon's sign-in failure without claiming a session was not saved after an uncertain failure. */
export function loginFailure(r: Extract<LoginResult, { outcome: "failed" }>): CommandFailure {
  if (r.reason === "local-state-error") return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", r.message, { native: { code: r.reason.toUpperCase() }, remedy: r.remedy });
  const native = { native: { code: r.reason.toUpperCase().replaceAll("-", "_") } };
  if (r.reason === "unreachable" || r.reason === "authorization-refused") return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${r.message}; no session was saved`, native);
  if (r.reason === "denied" || r.reason === "expired") return new CommandFailure("refused", "PERMISSION_DENIED", `${r.message}; no session was saved`, native);
  return new CommandFailure("failed", "OPERATION_FAILED", `${r.message}; a session may have been saved before the failure, so sign in again`, native);
}

/** How a person names the account when the daemon holds no sign-in. */
export const CHOOSE_ACCOUNT = "pass --cloud for Cotal Cloud, or --idp <url> for another provider";

/** Every sign-in here waits for a person to approve it in a browser, and `--no-input` never waits for one. */
export function refuseSignInWithoutInput(): void {
  if (explicitNoInputFlag()) throw new CommandFailure("refused", "AUTH_REQUIRED", "a person must approve this sign-in in a browser, and --no-input does not wait for one; no approval was requested", { remedy: "run the same command without --no-input" });
}

/** Keep the command alive until the daemon answers cancellation, then restore signal handling. */
export async function loginFromCli(opts: LoginOptions) {
  refuseSignInWithoutInput();
  const reply: LoginReply = await withLoginSignals(signal => loginViaDaemon({ ...opts, signal }), opts.signal);
  if (!reply.ok && reply.code === "ABANDONED") {
    throw new CommandFailure("refused", "USAGE_INVALID", reply.message, { selfContained: true, native: { code: reply.code } });
  }
  if (!reply.ok) return reply;
  return { ...reply, result: completedLogin(reply.result) };
}

/** With no service yet, approve into the same session directory the daemon will use. */
export async function loginBeforeInstall({ signal: stop, ...opts }: LoginOptions, sessionDir: string) {
  refuseSignInWithoutInput();
  return withLoginSignals(async signal => {
    const abandoned = () => new CommandFailure("refused", "USAGE_INVALID", "stopped before the approval prompt; no sign-in was saved", { selfContained: true, native: { code: "ABANDONED" } });
    if (signal.aborted) throw abandoned();
    const login = createLoginCoordinator({ sessionDir });
    let prompted = false;
    const cancel = () => { void login.close(); };
    const attempt = login.start({ ...opts, onPrompt: (_, prompt) => { prompted = true; opts.onPrompt(prompt); }, onResult: async () => {} })!;
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await attempt.settled;
      if (result.outcome === "cancelled" && !prompted) throw abandoned();
      return completedLogin(result);
    }
    finally { signal.removeEventListener("abort", cancel); }
  }, stop);
}
