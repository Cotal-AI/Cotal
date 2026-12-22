/**
 * `@cotal-ai/smoke-kit` — helpers shared by the smoke suites, and nothing else.
 *
 * Private and never published: it is a devDependency of the packages whose suites use it, and no
 * `src/**` file anywhere may import it. That rail is enforced rather than stated, by
 * `packages/core/smoke/core-boundary.smoke.ts`, so a src import fails the `check` gate and CI.
 *
 * NO `dist`, AND THAT IS THE POINT. Every published package here resolves through `exports` to a
 * built `dist/`, which means a suite can read a compiled copy that is hours older than the `src` its
 * author is looking at — a failure that has cost real time on this repo: a fix that was correct in
 * source read as UNFIXED live, because the probe exercised a stale build while every grep read the
 * fixed source. These helpers are only ever loaded by `tsx`, which resolves an `exports` entry
 * pointing straight at `.ts`, so there is no build step, no build ordering, and no second copy that
 * can disagree with this one.
 */
export { SMOKE_BROKER_PREFIX, SMOKE_BROKER_TOKEN, awaitBrokerReady, killAndAwaitExit, teardownOnSignal, teardownPathOnSignal } from "./broker-teardown.js";
export { EXEMPT_MARKER, enumerateSpawnSites, inScope, isAdopted, type SpawnSite } from "./spawn-sites.js";
export {
  assertSmokeSandboxDown,
  assertSmokeSandboxLinkedDown,
  assertSmokeSandboxTargetDown,
  recordSmokeSandbox,
  type SmokeCommandOptions,
  type SmokeSandboxAnchor,
} from "./sandbox-guard.js";
export { checkSelection, defaultJobs, runFiles, type FileResult, type RunFilesOptions } from "./run-files.js";
export { PortInUseError, freePort, listenOn, onFreePort } from "./free-port.js";
export { openTelemetryIntake } from "./telemetry-intake.js";
export { assertSmokeTelemetryOff, smokeTelemetryEnv, smokeTelemetryOff } from "./telemetry-env.mjs";
export { withDeadline } from "./deadline.js";
export { runBounded, type BoundedCommandResult } from "./bounded-command.js";
export { writeStandInConnector, type StandInConnector } from "./stand-in-connector.js";
export { memorySubjectFrontier, type MemorySubjectFrontier } from "./subject-frontier.js";
export { brokerHeap, heapSnapshotTop, procMem, type BrokerHeap, type BrokerPart, type HeapRow, type ProcMem } from "./memory-profile.js";
export { controlTranscriptMac } from "./control-transcript.js";
export { SEAT_MAX_SOCKET_PATH, SEAT_SOCKET_OVERHEAD, makeSeatRoot, rootFits } from "./seat-root.js";
export { privateUserHome, type PrivateUserHome } from "./private-user-home.js";
export { backdateMessages, highwayHash64, streamMsgsDir } from "./backdate-messages.js";
export {
  SENTINEL_PREFIX,
  countedAssert,
  createSuite,
  emitSentinel,
  formatSentinel,
  parseSentinel,
  skipSuite,
} from "./sentinel.js";
