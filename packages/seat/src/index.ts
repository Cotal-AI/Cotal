export {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  GRACE_MS,
  MAX_SOCKET_PATH,
  PROTOCOL_VERSION,
  SCROLLBACK_ROWS,
  UNATTENDED_MS,
  assertSocketPathFits,
  unattendedMs,
  unsupportedTransport,
} from "./protocol.js";
export { launchSeat, loadSeat, RUN_MARKER_FLAG, runMarker, runMarkerOf, type LaunchSeatOpts, type SeatLaunchSpec } from "./launcher.js";
export { adoptSeat, adoptSeatSync, type SeatHandle, type SeatAttachSession } from "./handle.js";
export { assertSeatId, bootToken, parseSeatRecord, processEnded, processStartToken, processStatFields, readRecord, recordPath, seatId, socketPath, statRuns, type SeatRecord } from "./record.js";
export { readHeldSeats, type HeldSeat, type HeldSeatsLimits, type HeldSeatsRead } from "./held-seats.js";
export { custodianElsewhere } from "./listens.js";
export { censusCustodians, drainSeats, identityVerdict, reapSeat, type CustodianSighting, type SeatInventoryEntry, type SeatReapEvidence } from "./reap.js";
export { seatsLeftBy, stopHeldSeat, stopSeatsOf, type SeatsLeft, type StopHeldOutcome } from "./stop-held.js";
export { SeatClient, type ReleaseOutcome } from "./client.js";
export { flockExclusiveNb, peerCredentials, type PeerCredentials } from "./peercred.js";
export { checkUnixControlDir, checkUnixControlSocket, ensureUnixControlDir, unixControlUid } from "./unix-control.js";
export { connectPipe, darwinLaunchdJob, darwinUserCacheDir, execCurrentProcess, listenPipe, localPeerCredentials, lockExclusiveNb, processStartTime, windowsDirSecurity, windowsUserSid, type DarwinLaunchdJob, type DarwinLaunchdLookup, type PipeListener, type PipePeer, type PipeRefused, type WindowsAce, type WindowsDirSecurity } from "./host.js";
export { runCustodian, type CustodianLaunch } from "./custodian.js";
export { SEAT_OOM_SCORE_ADJ, preferSeatForOomKill, type OomPreference } from "./oom.js";
export { readRecordedSeatExit } from "./reap.js";
export { endingBytes, EndingNote, flushEndingDirectory, readRunEnding, retireRunEnding, updateRunEnding, type EndingState, type RunEnding, type RunEndingTarget } from "./ending-file.js";
export { hostShutdownObserved } from "./host-shutdown.js";
export { recordObservedManagerEnd } from "./ending-observer.js";
export { ConnectorDiagnosticReader } from "./diagnostic.js";
export { hasWorkScope, prepareWorkScope, probeWorkScopes, reapWorkScope, reserveWorkScope, type WorkScopeRunner } from "./work-scope.js";
export { StartupConfirmGate, StartupConfirmMatcher, StartupConfirmSequence, type StartupReply, type StartupBlocker, type StartupOutcome, type StartupWatchOutcome, normalizeConfirmText, unmatchedConfirmMessage } from "./startup-confirm.js";
