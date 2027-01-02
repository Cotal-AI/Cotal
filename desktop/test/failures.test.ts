import assert from "node:assert/strict";
import { test } from "node:test";
import { failureOf, ownWords, type NextStep } from "../src/failures.ts";
import { DaemonRefusal, moveFailure } from "../src/model.ts";

const TRIED = "The space wasn't added";
/** Text written for a terminal, and text that names an address or a file. */
const COMMAND = /`|\bcotal\s|systemctl|loginctl|launchctl|schtasks/, ADDRESS = /https?:\/\/|\/(?:Users|Applications|usr|opt|home)\//;

/** The refusals the background service and the app are known to send, with the one step the person gets for each. */
const CODES: Readonly<Record<string, NextStep>> = {
  // About the service itself.
  ANOTHER_INSTALLATION: "take-over", NOT_RUNNING: "start", SERVICE_STOPPED: "start", NOT_ANSWERING: "restart", DAEMON_LOST: "restart", VERSION_MISMATCH: "restart",
  SOCKET_IN_USE: "retry", PEER_NOT_LOCK_OWNER: "retry", NO_RUNTIME_DIR: "retry", DISK_FULL: "retry", TASK_REGISTRATION_REFUSED: "retry", SERVICE_CHANGE_RUNNING: "retry", HANDOFF_BUSY: "retry", HANDOVER_PENDING: "retry", PLAN_CHANGED: "retry", SERVICE_CHANGED: "retry", SERVICE_RUN_UNREAD: "retry",
  SERVICE_KEPT: "take-over", SERVICE_ABSENT: "start", LEFTOVER_IN_USE: "clear-service", LEFTOVER_END_UNCONFIRMED: "retry",
  // Nothing in this app can change these two, so no button is offered.
  PEER_UID_MISMATCH: "none", RUNNING_WITHOUT_UNIT: "none",
  // About a sign-in.
  DENIED: "retry", EXPIRED: "retry", SIGN_IN_UNREACHABLE: "retry", ADDRESS_UNREACHABLE: "retry", NOT_COTAL: "retry", AUTHORIZATION_REFUSED: "retry", LOGIN_IN_PROGRESS: "retry", CREDENTIAL_EXPIRED: "sign-in", AUTH_REQUIRED: "sign-in", NOT_SIGNED_IN: "sign-in",
  // About agents, spaces and the network.
  SEATS_ACTIVE: "retry", SERVICE_MANAGER_SILENT: "retry", MANAGER_START_NOT_ADMITTED: "retry", SPACE_ACCESS_UNCONFIRMED: "retry", UNREACHABLE: "retry", SPACE_UNREACHABLE: "retry", OFFLINE: "retry",
  // About this copy of the app and where it runs from.
  SETUP_RUNNING: "retry", SETUP_INTERRUPTED: "installer", TRANSIENT_LOCATION: "move", MOVE_COPY_FAILED: "move", MOVE_COPY_INCOMPLETE: "move", MOVE_INSTALLED_MISSING: "move", MOVE_QUARANTINE_KEPT: "move",
  MOVE_DESTINATION_EXISTS: "open", MOVE_REOPEN_FAILED: "open", MOVE_QUARANTINE_REPEATED: "installer", MOVE_NOT_PERMITTED: "none", MOVE_OPEN_FAILED: "none", MOVE_NOT_NEEDED: "check",
  // The service has no more to say about these than its own sentence.
  CONFLICT: "retry", LOCK_HELD: "retry", LIFETIME_RESTORE_UNAVAILABLE: "retry", OPERATION_UNKNOWN: "check", TARGET_UNAVAILABLE: "retry", TARGET_NOT_FOUND: "retry", OPERATION_FAILED: "retry", OPERATION_PARTIAL: "retry",
  DEPENDENCY_UNAVAILABLE: "retry", LIFECYCLE_BLOCKED: "retry", MANAGER_UNAVAILABLE: "retry", GENERATION_PENDING: "retry", PERMISSION_DENIED: "retry", REFUSED: "retry", UNSUPPORTED_PLATFORM: "retry", UNSUPPORTED: "retry",
  CODEX_REPLACE_FAILED: "retry", USAGE_INVALID: "retry", BAD_REQUEST: "retry", NO_AVAILABLE_CONNECTOR: "retry", NO_SPACES: "retry", APPROVAL_PENDING: "retry", RETRY: "retry",
};

test("every refusal has a title, a sentence for a person, and a button that says what it does", () => {
  for (const [code, next] of Object.entries(CODES)) {
    for (const error of [new DaemonRefusal(code, "x"), new DaemonRefusal("OPERATION_FAILED", "x", code)]) {
      const failure = failureOf(error, TRIED);
      assert.equal(failure.next, next, code);
      assert.ok(failure.title && failure.text, code);
      assert.match(failure.text, /[.!?]$/, code);
      assert.equal(failure.label === "", next === "none", `${code}: ${failure.label}`);
      for (const text of [failure.title, failure.text, failure.label]) {
        assert.doesNotMatch(text, COMMAND, code);
        assert.doesNotMatch(text, ADDRESS, code);
        assert.doesNotMatch(text, /\brepair/i, code);
        assert.doesNotMatch(text, /—/, code);
      }
    }
  }
  assert.equal(Object.keys(CODES).length, 76);
});

test("a cause the window knows wins over the general code around it", () => {
  assert.equal(failureOf(new DaemonRefusal("CONFLICT", "x", "SOCKET_IN_USE"), TRIED).title, "The background service can't start");
  assert.equal(failureOf(new DaemonRefusal("NOT_RUNNING", "x", "SOMETHING_NEW"), TRIED).next, "start", "and without one the outer code still says enough");
});

test("where nobody saw the end, no cause makes the button repeat the change", () => {
  for (const cause of ["RESTART_FAILED", "RESTART_STOPPED", "REMOVE_FAILED", "LEFTOVER_END_UNCONFIRMED", "STOP_END_UNCONFIRMED", "NOT_ANSWERING"]) {
    const failure = failureOf(new DaemonRefusal("OPERATION_UNKNOWN", "Cotal couldn't confirm it.", cause), TRIED);
    assert.deepEqual([failure.title, failure.next, failure.label], ["This may not have finished", "check", "Check again"], cause);
  }
  assert.equal(failureOf(new DaemonRefusal("OPERATION_FAILED", "x", "OPERATION_UNKNOWN"), TRIED).next, "check", "whichever of the two says so");
});

test("a failure Cotal has no words of its own for says what was tried and what the service said", () => {
  assert.deepEqual(failureOf(new DaemonRefusal("OPERATION_FAILED", "the space did not answer"), TRIED), { title: TRIED, text: "The space did not answer.", next: "retry", label: "Try again" });
  assert.deepEqual(failureOf(new Error("the space did not answer!\nstack"), TRIED).text, "The space did not answer!");
  for (const terminal of ["Run `cotal daemon status`.", "", "  "]) assert.equal(failureOf(new DaemonRefusal("OPERATION_FAILED", terminal), TRIED).text, "The background service refused the request. Nothing is assumed to have changed.", terminal);
  assert.equal(failureOf(new Error("Run `cotal update --self`."), TRIED).text, "Something went wrong in the app. Nothing is assumed to have changed.", "the app's own trouble is not the service's");
});

test("what the service says to do is added in words for a person, and a command for a terminal is not", () => {
  const said = (remedy: string) => failureOf(new DaemonRefusal("OPERATION_FAILED", "The new Codex didn't start.", "CODEX_REPLACE_FAILED", remedy), TRIED);
  assert.deepEqual(said("The older one still works"), { title: TRIED, text: "The new Codex didn't start. The older one still works.", next: "retry", label: "Try again" });
  assert.equal(said("Run `codex --version`.").text, "The new Codex didn't start.");
});

test("an end that nobody saw is not called a failure", () => {
  for (const error of [new DaemonRefusal("OPERATION_UNKNOWN", "Cotal stopped waiting."), new DaemonRefusal("OPERATION_FAILED", "Cotal stopped waiting.", "OPERATION_UNKNOWN")])
    assert.deepEqual(failureOf(error, TRIED), { title: "This may not have finished", text: "Cotal stopped waiting.", next: "check", label: "Check again" });
  assert.match(failureOf(new DaemonRefusal("OPERATION_UNKNOWN", "Run `cotal daemon status`."), TRIED).text, /couldn't confirm the result/);
});

test("a refusal that asks for a fresh look keeps its own reason, and its button only looks", () => {
  const moved = new DaemonRefusal("OPERATION_FAILED", "Codex changed while it was being installed", "CODEX_SELECTION_INVALID", undefined, { recovery: "check-again" });
  assert.deepEqual(failureOf(moved, "Codex wasn't installed"), { title: "Codex wasn't installed", text: "Codex changed while it was being installed.", next: "check", label: "Check again" });
});

test("the service's own words are one whole sentence", () => {
  assert.equal(ownWords(new Error("  the disk is slow ")), "The disk is slow.");
  assert.equal(ownWords("is it on?"), "Is it on?");
  assert.equal(ownWords(new Error("Run `cotal up`.")), "");
});

test("a second move in a row that could not be confirmed asks for a fresh copy instead", () => {
  const error = new Error("MOVE_QUARANTINE_KEPT: kept");
  assert.equal(failureOf(moveFailure(error), "Cotal wasn't moved").next, "move");
  assert.equal(failureOf(moveFailure(error, "MOVE_QUARANTINE_KEPT"), "Cotal wasn't moved").next, "installer");
});
