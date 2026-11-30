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
import { logoutViaDaemon } from "./client.js";
import { daemonPaths, EndpointRefusal } from "./endpoint.js";
import { otherRuntimeRefusal } from "./guidance.js";
import { personStopped } from "./install.js";
import {
  assertLogoutDaemonDirectoryReadable,
  LogoutLocalStateError,
  readStoppedLogoutHoldings,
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
  async logout({ idp, local, stopAgents }) {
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
        if (!holdings.heldSpaces.length && !holdings.hasOwnerSavedRows) return { handled: false };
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
      reply = await logoutViaDaemon({ paths, idp, local, stopAgents });
    } catch (rawError) {
      const error = otherRuntimeRefusal(rawError, paths);
      if (error === rawError && error instanceof EndpointRefusal && error.code === "NOT_RUNNING") {
        let holdings;
        try {
          holdings = readStoppedLogoutHoldings(home, normalized, session?.sub);
        } catch (stateError) {
          rethrowLocalStateFailure(stateError, idp);
        }
        if (!holdings.heldSpaces.length && !holdings.hasOwnerSavedRows && !personStopped(paths)) {
          return { handled: false };
        }
        const stoppedOutcome = await runStoppedDaemonLogout({ paths, home, idp, local, stopAgents });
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
    const outcome = reply.outcome ?? "refused";
    const code: CommandFailure["code"] = reply.code === "SCHEMA_INVALID" ? "SCHEMA_INVALID"
      : reply.code === "OPERATION_UNKNOWN" ? "OPERATION_UNKNOWN"
      : reply.code === "OPERATION_PARTIAL" ? "OPERATION_PARTIAL"
      : reply.code === "LOGIN_IN_PROGRESS" ? "CONFLICT"
      : reply.code === "SEATS_ACTIVE" ? "LIFECYCLE_BLOCKED"
      : "DEPENDENCY_UNAVAILABLE";
    throw new CommandFailure(outcome, code, reply.message, {
      target: { idp },
      native: { code: reply.code },
      ...(reply.remedy ? { remedy: reply.remedy } : {}),
      ...(reply.changed ? { changed: reply.changed } : {}),
    });
  },
};

registry.register(coordinator);
