import { resolve } from "node:path";
import { EnvFlagError } from "@cotal-ai/connector-core";
import { runJcodeHost } from "./host.js";
import {
  JcodeConnectorError,
  JcodeCursorStateUnreadable,
  JcodeEffortRefusal,
  JcodeEffortUnsupported,
  JcodeModelMismatch,
  JcodeProjectMcpConfig,
  JcodeReadinessProviderRefusal,
  JcodeSessionsEnumerationFailure,
  JcodeSessionsUnwritableFailure,
  jcodeDiagnosticLogPath,
  retainJcodeStartupError,
  writeJcodeDiagnostic,
} from "./startup-diagnostics.js";

const STARTUP_FAILURE_CODES = new Set([
  "project_mcp_config",
  "jcode_not_found",
  "startup_failed",
  "startup_timeout",
  "invalid_instance_home",
  "connect_failed",
  "handshake_failed",
  "unsupported_version",
  "model_prefix_rejected",
  "model_refused",
  "model_mismatch",
  "private_state",
  "readiness_timeout",
  "sessions_enumeration_failed",
  "sessions_unwritable",
  "cursor_state_unreadable",
  "provider_auth_refused",
  "provider_payment_required",
  "provider_forbidden",
  "provider_rate_limited",
  "provider_client_error",
  "provider_request_failed",
]);

function startupFailureCode(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && STARTUP_FAILURE_CODES.has(code) ? code : "unknown";
}

function renderEffortRefusal(error: unknown): string | undefined {
  if (!(error instanceof JcodeEffortRefusal)) return undefined;
  const ladder = error.acceptedLadder.length ? `; accepted tiers: ${error.acceptedLadder.join(", ")}` : "";
  const via = error.apiMethod ? ` via ${JSON.stringify(error.apiMethod)}` : "";
  return `Jcode reasoning effort refused: requested tier ${JSON.stringify(error.requestedTier)}; effective model ${JSON.stringify(error.effectiveModel)}; provider ${JSON.stringify(error.provider)}${via}; provider code ${error.providerCode}${ladder}`;
}

runJcodeHost().catch((error) => {
  if (error instanceof JcodeEffortUnsupported) {
    const via = error.apiMethod ? ` via ${JSON.stringify(error.apiMethod)}` : "";
    writeJcodeDiagnostic(
      `[cotal-jcode] fatal: Jcode model ${JSON.stringify(error.effectiveModel)} on provider ${JSON.stringify(error.provider)}${via} does not support reasoning effort; requested tier ${JSON.stringify(error.requestedTier)} was not applied.\n`,
    );
    process.exit(1);
  }
  const effortRefusal = renderEffortRefusal(error);
  if (effortRefusal) {
    writeJcodeDiagnostic(`[cotal-jcode] fatal: ${effortRefusal}\n`);
    process.exit(1);
  }
  // The SDK appends captured child stderr to startup errors. A Jcode auth failure can therefore
  // carry sensitive provider material. Keep the SDK's fixed error code for diagnosis, but never
  // render the caught message, stack, or child bytes. The one narrow exception is a classified
  // readiness-turn provider refusal: it contains only the provider code plus the rejected
  // model/effort value the connector parsed from that response (#828).
  if (error instanceof JcodeReadinessProviderRefusal) {
    writeJcodeDiagnostic(
      `[cotal-jcode] fatal: Jcode readiness turn refused ${error.parameter} ${JSON.stringify(error.value)} (${error.providerCode}); inspect the private Jcode logs for other details.\n`,
    );
  } else if (error instanceof JcodeSessionsEnumerationFailure) {
    writeJcodeDiagnostic(
      `[cotal-jcode] fatal: Jcode host startup failed (sessions_enumeration_failed): ${error.causeText} while reading ${error.sessionsPath}\n`,
    );
  } else if (error instanceof JcodeSessionsUnwritableFailure) {
    writeJcodeDiagnostic(
      `[cotal-jcode] fatal: Jcode host startup failed (sessions_unwritable): the harness cannot persist sessions at ${error.sessionsPath} (${error.errnoCode}); fix the directory's permissions on the seat's private state\n`,
    );
  } else if (error instanceof JcodeConnectorError && error.code === "model_prefix_rejected") {
    const logPath = jcodeDiagnosticLogPath();
    writeJcodeDiagnostic(`[cotal-jcode] fatal: Jcode launch failed (${error.code}): ${logPath ? `Workspace log: ${resolve(logPath)}. ` : ""}${error.message}\n`);
  } else if (error instanceof JcodeModelMismatch || error instanceof JcodeCursorStateUnreadable || error instanceof JcodeProjectMcpConfig ||
      (error instanceof JcodeConnectorError && error.code === "session_refused")) {
    // These classes construct bounded diagnostics from selected fields, never downstream messages.
    writeJcodeDiagnostic(`[cotal-jcode] fatal: Jcode host startup failed (${error.code}): ${error.message}\n`);
  } else if (error instanceof EnvFlagError) {
    // The message is only the flag's name and the operator's own value, never child output.
    writeJcodeDiagnostic(`[cotal-jcode] fatal: ${error.message}\n`);
  } else {
    retainJcodeStartupError(error);
    const logPath = jcodeDiagnosticLogPath();
    writeJcodeDiagnostic(`[cotal-jcode] fatal: Jcode startup failed (${startupFailureCode(error)}); ${logPath ? `workspace log: ${resolve(logPath)}` : "private diagnostic log unavailable"}\n`);
  }
  process.exit(1);
});
