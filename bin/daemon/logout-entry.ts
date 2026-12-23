/**
 * Composition hook connecting `cotal logout` to the running or stopped machine daemon.
 * When a daemon is running, delegates computer logout (agent check, space disconnects while signed in,
 * session revocation, signed-out state) to the daemon. When the daemon is stopped and computer spaces
 * or a stopped-service marker exist, disconnects this computer's spaces and clears login in-process
 * under lifetime exclusion without starting the service or clearing `service-stopped-by-you`.
 */
import { registry } from "@cotal-ai/core";
import { loadIdpSession, normalizeIdpUrl, type DaemonLogoutCoordinator } from "@cotal-ai/auth";
import { CommandFailure, COTAL_CLOUD_IDP, homeCotalDir } from "@cotal-ai/workspace";
import { logoutReviewViaDaemon, logoutViaDaemon, type LogoutDaemonReply } from "./client.js";
import { daemonPaths, EndpointRefusal } from "./endpoint.js";
import { otherRuntimeRefusal } from "./guidance.js";
import { personStopped } from "./install.js";
import {
  assertLogoutDaemonDirectoryReadable,
  logoutConsentRefusal,
  LogoutLocalStateError,
  readStoppedLogoutHoldings,
  readStoppedDaemonLogoutReview,
  runStoppedDaemonLogout,
} from "./logout-computer.js";

function loadSessionOrRefuse(home: string, idp: string, normalized: string) {
  try {
    return loadIdpSession(home, normalized);
  } catch {
    throw new CommandFailure("refused", "SCHEMA_INVALID", "the cached login could not be read; nothing was cleared", { target: { idp } });
  }
}

function rethrowLocalStateFailure(error: unknown, idp: string): never {
  if (error instanceof LogoutLocalStateError) {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", error.message, {
      target: { idp },
      remedy: error.remedy,
    });
  }
  throw error;
}

const coordinator: DaemonLogoutCoordinator = {
  kind: "daemon-logout",
  name: "default",
  async review({ idp, local }) {
    const home = homeCotalDir();
    const normalized = normalizeIdpUrl(idp);
    let paths;
    try { paths = daemonPaths(); }
    catch (error) {
      if (!(error instanceof EndpointRefusal) || !["UNSUPPORTED_PLATFORM", "NO_RUNTIME_DIR"].includes(error.code)) throw error;
      const session = loadSessionOrRefuse(home, idp, normalized);
      try {
        assertLogoutDaemonDirectoryReadable(home, normalized);
        const holdings = readStoppedLogoutHoldings(home, normalized, session?.sub);
        if (!holdings.heldSpaces.length && !holdings.hasOwnerSavedRows) return undefined;
      } catch (stateError) { rethrowLocalStateFailure(stateError, idp); }
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", error.message, { target: { idp }, native: { code: error.code }, remedy: error.remedy });
    }
    try {
      const reply = await logoutReviewViaDaemon({ paths, idp, local });
      if (reply.ok) return reply.result;
      if (reply.code === "UNKNOWN_OP" || reply.code === "UNKNOWN_FIELD") {
        throw olderService(idp, reply.code);
      }
      throw logoutFailure(idp, reply);
    } catch (rawError) {
      const error = otherRuntimeRefusal(rawError, paths);
      if (!(error instanceof EndpointRefusal)) throw error;
      if (error !== rawError || error.code !== "NOT_RUNNING") throw logoutFailure(idp, { code: error.code, message: error.message, remedy: error.remedy });
    }
    const session = loadSessionOrRefuse(home, idp, normalized);
    try {
      assertLogoutDaemonDirectoryReadable(home, normalized);
      const holdings = readStoppedLogoutHoldings(home, normalized, session?.sub);
      if (!holdings.heldSpaces.length && !holdings.hasOwnerSavedRows && !personStopped(paths)) return undefined;
    } catch (error) { rethrowLocalStateFailure(error, idp); }
    const outcome = await readStoppedDaemonLogoutReview({ paths, home, idp, local });
    if (!outcome.ok) throw logoutFailure(idp, outcome.error);
    return outcome.result;
  },
  async logout({ idp, local, stopAgents, reviewed }) {
    const refusal = logoutConsentRefusal({ stopAgents, reviewed });
    if (refusal) throw logoutFailure(idp, refusal);
    const home = homeCotalDir();
    const normalized = normalizeIdpUrl(idp);
    const retryCmd = normalized === COTAL_CLOUD_IDP ? "cotal logout" : `cotal logout --idp ${normalized}`;
    const session = loadSessionOrRefuse(home, idp, normalized);
    try {
      assertLogoutDaemonDirectoryReadable(home, normalized);
    } catch (error) {
      rethrowLocalStateFailure(error, idp);
    }

    let paths;
    try {
      paths = daemonPaths();
    } catch (error) {
      if (error instanceof EndpointRefusal && ["UNSUPPORTED_PLATFORM", "NO_RUNTIME_DIR"].includes(error.code)) {
        let holdings;
        try {
          holdings = readStoppedLogoutHoldings(home, normalized, session?.sub);
        } catch (stateError) {
          rethrowLocalStateFailure(stateError, idp);
        }
        if (!reviewed && !holdings.heldSpaces.length && !holdings.hasOwnerSavedRows) return { handled: false };
        const remedy = error.remedy ?? (error.code === "NO_RUNTIME_DIR"
          ? `point \`XDG_RUNTIME_DIR\` to an existing private directory owned by this user (mode 0700), then retry \`${retryCmd}\``
          : undefined);
        throw new CommandFailure(
          "refused",
          "DEPENDENCY_UNAVAILABLE",
          `${error.message}; ${holdings.heldSpaces.join(", ")} ${holdings.heldSpaces.length === 1 ? "has" : "have"} saved connections on this computer, so sign-out stopped before changing anything`,
          { target: { idp }, native: { code: error.code }, ...(remedy ? { remedy } : {}) },
        );
      }
      throw error;
    }

    let reply: Awaited<ReturnType<typeof logoutViaDaemon>>;
    try {
      reply = await logoutViaDaemon({ paths, idp, local, stopAgents, reviewed });
    } catch (rawError) {
      const error = otherRuntimeRefusal(rawError, paths);
      if (error === rawError && error instanceof EndpointRefusal && error.code === "NOT_RUNNING") {
        let holdings;
        try {
          holdings = readStoppedLogoutHoldings(home, normalized, session?.sub);
        } catch (stateError) {
          rethrowLocalStateFailure(stateError, idp);
        }
        if (!reviewed && !holdings.heldSpaces.length && !holdings.hasOwnerSavedRows && !personStopped(paths)) {
          return { handled: false };
        }
        const stoppedOutcome = await runStoppedDaemonLogout({ paths, home, idp, local, stopAgents, reviewed });
        reply = stoppedOutcome.ok
          ? { ok: true, result: stoppedOutcome.result }
          : { ok: false, ...stoppedOutcome.error };
      } else if (error instanceof EndpointRefusal) {
        throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", error.message, {
          target: { idp },
          native: { code: error.code },
          ...(error.remedy ? { remedy: error.remedy } : {}),
        });
      } else {
        throw error;
      }
    }

    if (reply.ok) {
      return {
        handled: true,
        result: reply.result as Awaited<ReturnType<typeof import("@cotal-ai/auth").signOutIdpSession>> & {
          readonly disconnectedSpaces?: readonly string[];
          readonly skippedServices?: readonly string[];
        },
      };
    }
    if (reply.code === "AGENTS_RUNNING" && reply.agents?.length) {
      return { handled: true, needsConfirm: true, agents: reply.agents };
    }
    if (reviewed && (reply.code === "UNKNOWN_OP" || reply.code === "UNKNOWN_FIELD")) throw olderService(idp, reply.code);
    throw logoutFailure(idp, reply);
  },
};

function olderService(idp: string, code: string): CommandFailure {
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "The background service is running an older version, so Cotal can't show what signing out stops. Nothing was stopped or signed out.", {
    target: { idp }, native: { code }, remedy: "run `cotal daemon stop`, then `cotal daemon start`, then sign out again",
  });
}

function logoutFailure(idp: string, reply: Omit<Extract<LogoutDaemonReply, { ok: false }>, "ok">): CommandFailure {
  const code: CommandFailure["code"] = reply.code === "SCHEMA_INVALID" ? "SCHEMA_INVALID"
    : reply.code === "OPERATION_UNKNOWN" ? "OPERATION_UNKNOWN"
    : reply.code === "OPERATION_PARTIAL" ? "OPERATION_PARTIAL"
    : reply.code === "LOGIN_IN_PROGRESS" ? "CONFLICT"
    : reply.code === "SEATS_ACTIVE" || reply.code === "REVIEW_REQUIRED" ? "LIFECYCLE_BLOCKED"
    : "DEPENDENCY_UNAVAILABLE";
  return new CommandFailure(reply.outcome ?? "refused", code, reply.message, {
    target: { idp },
    native: { code: reply.code, detail: reply.review ? { review: reply.review } : reply.detail },
    remedy: reply.remedy,
    changed: reply.changed,
  });
}

registry.register(coordinator);
