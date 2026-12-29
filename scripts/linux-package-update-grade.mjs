// Grades the Linux package update proof's receipt from fixed words only. The three parts are graded
// apart and never folded into one pass: who started the install, which versions run, and whether the
// seat and its conversation carried across.

const liveMoveReason = 'the seat is a stand-in the live mover does not move';
const invocation = /^[0-9a-f]{32}$/;
const count = value => Number.isSafeInteger(value) && value >= 0;

/** The reason words the worker writes into a receipt. */
const receiptReasons = ['available', 'signature', 'locked', 'network', 'metadata', 'install', 'unsupported', 'busy'];

/** A receipt file's reason, from its text: one of the worker's words, or none for an empty reason, text that does not parse, or
 *  any other word. */
export function receiptReasonWord(text) {
  let reason;
  try { reason = JSON.parse(text)?.reason; } catch { return 'none'; }
  return receiptReasons.includes(reason) ? reason : 'none';
}

/** Who started the worker for this route, as one closed word. Only the system timer is unattended. */
export function authorityWord({ route, timerFired = false, jobStartedUnit = false, userCall, rootCall }) {
  if (route === 'timer') return jobStartedUnit ? 'runner-started-unit' : timerFired ? 'system-timer' : 'not-reached';
  if (route === 'app' || route === 'cli') {
    if (userCall === 'started') return 'polkit-user';
    return userCall === 'refused' && rootCall === 'started' ? 'root-stand-in-for-button' : 'not-reached';
  }
  return 'not-reached';
}

// The units systemd's format_timespan writes, largest first (time-util.c v255 :531-541, time-util.h v255 :47-63), and how
// many fraction digits it gives the one dotted part, which only a value under a minute has (:584-607).
const timespanUnits = [
  ['y', 31557600000000n], ['month', 2629800000000n], ['w', 604800000000n], ['d', 86400000000n], ['h', 3600000000n],
  ['min', 60000000n], ['s', 1000000n, 6], ['ms', 1000n, 3], ['us', 1n],
];

/** A microsecond value as systemctl show prints it: plain digits, or a timespan such as "1month 10h 58min 18.541361s". */
export function systemdMicroseconds(text) {
  if (typeof text !== 'string') return undefined;
  if (/^\d+$/.test(text)) return BigInt(text);
  const parts = text.split(' ');
  let total = 0n, next = 0;
  for (const [index, part] of parts.entries()) {
    const match = /^(\d+)(?:\.(\d+))?([a-z]+)$/.exec(part);
    const unit = match && timespanUnits.findIndex(([suffix], at) => at >= next && suffix === match[3]);
    if (!match || unit < 0) return undefined;
    const [, size, digits] = timespanUnits[unit];
    if (match[2] !== undefined && (match[2].length !== digits || index !== parts.length - 1)) return undefined;
    total += BigInt(match[1]) * size + (match[2] === undefined ? 0n : BigInt(match[2]) * size / 10n ** BigInt(digits));
    next = unit + 1;
  }
  return total;
}

/** Whether the timer itself started the scheduled unit: two complete reads, a new job, a later trigger and the job ended. */
export function timerFired(before, after) {
  if (before?.complete !== true || after?.complete !== true) return false;
  if (!(before.InvocationID === '' || invocation.test(before.InvocationID ?? '')) || !invocation.test(after.InvocationID ?? '')) return false;
  if (after.InvocationID === before.InvocationID) return false;
  // systemctl prints this trigger as a timespan: its name holds "USec" and is not a timestamp (bus-print-properties.c v255 :107-113).
  const [was, now] = [systemdMicroseconds(before.LastTriggerUSecMonotonic), systemdMicroseconds(after.LastTriggerUSecMonotonic)];
  if (was === undefined || now === undefined || now <= was) return false;
  return ['inactive', 'failed'].includes(after.ActiveState);
}

/** What one status reading says about the seat, naming which part of the status was missing. */
export function seatWord(status, { space, name, lifecycle }) {
  if (!status || typeof status !== 'object') return 'unread';
  if (!Array.isArray(status.agents)) return 'no-agents-field';
  const row = status.agents.find(item => item?.space === space);
  if (!row) return 'no-space-row';
  if (row.state !== 'read' || !Array.isArray(row.agents)) return 'unreadable';
  const seat = row.agents.find(item => item?.name === name);
  if (!seat) return 'absent';
  return seat.lifecycleUid === lifecycle ? 'same' : 'changed';
}

const waitingWords = [
  [text => text === 'preparing activation', 'preparing'],
  [text => text === 'Daemon worker verified retained Managers', 'verifying'],
  [text => text === 'worker exited; waiting for systemd to restart it', 'worker-exited'],
  [text => text.startsWith('activation failed:'), 'failed'],
];

/** The generation the service reports it is waiting on, as a closed word matched against the owner's fixed texts. */
export function generationWord(status) {
  const text = status?.generation?.waiting;
  if (typeof text !== 'string') return 'none';
  return waitingWords.find(([matches]) => matches(text))?.[1] ?? 'other';
}

const pair = value => value && typeof value === 'object' && count(value.queued) && count(value.later);

/** The seat's own record of what it received and sent. A missing file is missing and a short or broken one is partial. */
export function seatEvents(raw) {
  if (raw === undefined) return { state: 'missing' };
  let record;
  try { record = JSON.parse(raw); } catch { return { state: 'partial' }; }
  if (!pair(record?.received) || !pair(record.replied) || !pair(record.publishing) || !count(record.publishFailed)) return { state: 'partial' };
  const take = ({ queued, later }) => ({ queued, later });
  return { state: 'read', received: take(record.received), replied: take(record.replied), publishing: take(record.publishing), publishFailed: record.publishFailed };
}

/**
 * How the stand-in seat ended, from its launcher's record (hosted-consent-diagnostics.mjs writeHostedSeatRecorder), as fixed
 * words only. Its error text, command and paths are never read into the receipt.
 */
export function seatExitWord(raw) {
  let record;
  try { record = JSON.parse(raw); } catch { return 'unread'; }
  if (record?.state === 'running') return 'still running';
  if (record?.state === 'spawn-error') return 'spawn error';
  if (record?.state !== 'exited') return 'unread';
  const code = Number.isInteger(record.exit) && record.exit >= 0 && record.exit <= 255 ? String(record.exit) : record.exit === null ? 'none' : undefined;
  const signal = typeof record.signal === 'string' && /^SIG[A-Z0-9]{1,10}$/.test(record.signal) ? record.signal : record.signal === null ? 'none' : undefined;
  if (code === undefined || signal === undefined || (code === 'none' && signal === 'none')) return 'unread';
  return `code ${code} / signal ${signal}`;
}

// The error classes the stand-in's endpoint can raise: Node's own, @nats-io/nats-core and jetstream 3.5.0's, and core's named
// errors. Anything else is "other"; no message is read.
const seatErrorNames = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'AggregateError', 'AbortError',
  'AuthorizationError', 'UserAuthenticationExpiredError', 'PermissionViolationError', 'ClosedConnectionError', 'DrainingConnectionError',
  'ConnectionError', 'ProtocolError', 'RequestError', 'TimeoutError', 'NoResponders', 'InvalidSubjectError', 'InvalidArgumentError',
  'InvalidOperationError', 'UnhandledCallbackError', 'JetStreamError', 'JetStreamApiError', 'JetStreamStatusError', 'JetStreamNotEnabled', 'ConsumerNotFoundError',
  'StreamNotFoundError', 'ServiceAccessNotYetValidError', 'ServiceAuthorityTransportError', 'PresenceWriteStuckError', 'DmBindRefusedError',
  'DmDurableMissingError', 'EpEnvelopeError', 'TlsMaterialError', 'RegistryDiscoveryError', 'ReconnectBusyError',
]);
const seatErrorCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOENT', 'EACCES', 'EPERM', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_UNHANDLED_ERROR',
  'ERR_UNHANDLED_REJECTION', 'ERR_ASSERTION', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_STATE']);
const seatCrashOrigins = new Set(['uncaughtException', 'unhandledRejection']);
// The bearer command's own failures, by the fixed text core writes for them (packages/core/src/auth-provider.ts bearerCommandFailure).
export const bearerFailures = [['timeout', 'the bearer command timed out after '], ['killed', 'the bearer command was killed by '], ['exit', 'the bearer command exited with code ']];
const seatBearerWords = new Set(bearerFailures.map(([word]) => word));

// The files @cotal-ai/core's dist and the @nats-io packages ship, the only places a crash frame is named. A cell checks these
// lists against the installed packages, so a new or removed file fails there rather than reading as "other" unnoticed.
export const seatFrameFiles = {
  core: new Set([
    'account-claims.js', 'acls.js', 'advisory-lock.js', 'agent-command-list.js', 'agent-contract.js', 'agent-endpoint-schema.js',
    'agent-endpoint.js', 'agent-file.js', 'agent-identity.js', 'agent-mcp-schema.js', 'agent-native-schema.js', 'agent-queue-schema.js', 'agent-selection.js',
    'agent-session-steer-schema.js', 'agui-kind.js',
    'anycast-requests.js', 'artifact-index-stores.js', 'artifact-permissions.js', 'artifact-source.js', 'artifact-store.js', 'artifact.js',
    'artifacts-client.js', 'artifacts-contract.js', 'artifacts-direct-client.js', 'auth-provider.js',
    'authority-store-config.js', 'backup-config.js', 'backup.js', 'base64url.js', 'broker-away.js', 'broker-floor.js', 'broker-identity.js',
    'broker-protected.js', 'broker-tls.js', 'browser-control.js', 'browser-validators-build.js', 'call-forbid.js',
    'canonical-json.js', 'canonical.js',
    'channel-grants.js', 'channel-policy.js', 'channels.js', 'checkpoint-answer.js', 'cleanup.js', 'command.js',
    'connection-cleanup.js', 'connector-config.js', 'connector-setup.js', 'connector.js', 'contract-manifest.js',
    'contract-validator.js', 'control-exchange.js', 'conversation-approval.js', 'conversation-selection.js',
    'creds-authenticator.js', 'deadline.js', 'delegated-recovery.js', 'delivery-history.js', 'deprovision.js', 'digest-id.js',
    'display-label-client.js', 'display-label-commands.js', 'display-label-contract.js', 'display-label-history.js', 'display-label-kv.js',
    'display-label-record.js', 'display-label-reply.js', 'dm-address-fence.js', 'endpoint-action.js', 'endpoint-anycast.js',
    'endpoint-auth-digest.js', 'endpoint-binding.js', 'endpoint-boot-memberships.js', 'endpoint-call.js', 'endpoint-caller.js',
    'endpoint-capability-policy.js', 'endpoint-channel-access.js', 'endpoint-channel-discovery.js', 'endpoint-channel-positions.js',
    'endpoint-channel-registry-state.js',
    'endpoint-channel-route.js', 'endpoint-checkpoint.js', 'endpoint-cluster.js', 'endpoint-connection-state.js',
    'endpoint-connection.js', 'endpoint-consumers.js', 'endpoint-contract-store.js', 'endpoint-control-plane.js',
    'endpoint-coverage.js', 'endpoint-credential-state.js', 'endpoint-credentials.js', 'endpoint-delivery-frame.js',
    'endpoint-delivery-lease.js', 'endpoint-delivery-plane.js', 'endpoint-delivery-state.js', 'endpoint-deregister.js',
    'endpoint-describe-observation.js', 'endpoint-dial.js', 'endpoint-discovery.js', 'endpoint-durable-backstop.js',
    'endpoint-durable.js', 'endpoint-effects.js', 'endpoint-envelope.js', 'endpoint-epname.js', 'endpoint-error.js',
    'endpoint-family-copy.js', 'endpoint-goal-follow.js', 'endpoint-goaleff.js', 'endpoint-grants.js', 'endpoint-guard.js', 'endpoint-handle.js',
    'endpoint-history.js', 'endpoint-identity.js', 'endpoint-inbound.js', 'endpoint-invoke.js', 'endpoint-journal.js',
    'endpoint-lifecycle-state.js', 'endpoint-liveness.js', 'endpoint-messages.js', 'endpoint-messaging.js',
    'endpoint-options.js', 'endpoint-parts.js', 'endpoint-presence.js', 'endpoint-principal-serve.js', 'endpoint-provenance.js',
    'endpoint-provisioning.js', 'endpoint-publish-denial.js', 'endpoint-receipt.js', 'endpoint-reconcile.js',
    'endpoint-reconnect.js', 'endpoint-records.js', 'endpoint-reply-waits.js', 'endpoint-schema-diff.js', 'endpoint-sealed.js', 'endpoint-serve-kv.js',
    'endpoint-serve.js', 'endpoint-service-grant.js', 'endpoint-service-replies.js', 'endpoint-service-spec.js',
    'endpoint-service.js', 'endpoint-session-rail.js', 'endpoint-session.js', 'endpoint-signing.js', 'endpoint-subjects.js',
    'endpoint-subscriptions.js', 'endpoint-supervisor.js', 'endpoint-traits.js', 'endpoint-verbs.js', 'endpoint-virtual.js',
    'endpoint-work.js', 'endpoint.js', 'environment-manager-grants.js', 'environment.js', 'event-channel.js',
    'event-payloads.js', 'event-state.js', 'evict.js', 'file-sharer.js', 'fixed-options.js', 'fs-safe.js', 'goal-result-fact.js', 'grant-bound.js',
    'identity.js', 'inbox-reader.js', 'index.js', 'issued-accepted.js', 'issued-authority.js', 'issued-store-recreate.js', 'issuer-session.js',
    'jetstream-missing.js', 'kv-read-view.js', 'kv-scan.js', 'launch-artifacts.js', 'launch-choice.js', 'launch-material.js',
    'launch.js', 'lease.js', 'lifecycle-saga.js', 'lifecycle-state.js', 'link.js', 'live-channel-authority.js',
    'live-channel-client.js', 'live-channel-contract.js', 'live-manager-client.js', 'live-rights-wire.js', 'liveness.js', 'local-consumer-custody.js',
    'loopback.js', 'managed-handoff.js', 'manager-caller.js', 'manager-contract.js', 'manager-skill-commands.js', 'mediated-channel-post.js', 'members.js', 'membership-feed.js',
    'native-connection.js', 'native-uid-custody.js', 'nkey-signer.js', 'one-line.js', 'parts.js', 'peer-label.js',
    'permission-denied.js', 'persona-endpoints.js', 'plugin-channel-projection.js', 'plugin-channel-route.js',
    'plugin-channel-space-state.js', 'presence-ages.js', 'presence-heartbeat.js', 'presence-text.js', 'private-tool-results.js',
    'process-runtime.js', 'provision-jwt.js', 'provision-observer-permissions.js', 'provision-permission-builders.js',
    'provision-permissions.js', 'provision-resources.js', 'provision-server-config.js', 'provision-service-permissions.js',
    'provision.js', 'pull-window.js', 'registry-call-coverage.js', 'registry-client.js', 'registry-contract.js', 'registry-service.js',
    'registry.js', 'remote-endpoint-deregister.js', 'remote-manager-authority.js', 'remote-manager-capability-authorization.js', 'remote-service-authority.js',
    'renewal-overlap.js', 'renewal.js', 'replace-file.js', 'request-account.js', 'request-safe-reconnect.js', 'resolve.js', 'run-admission.js', 'run-cancel.js',
    'run-driver-grants.js', 'run-host.js', 'run-journal.js', 'run-migration.js', 'run-notice.js', 'run-program.js', 'run-read.js',
    'run-record.js', 'run-submission-client.js', 'run-submission.js', 'runtime.js', 'safe-pattern.js', 'schema-bounds.js',
    'schema-profile.js', 'sealed-reply.js', 'seat-store.js', 'secret-fs-entry.js', 'secret-fs.js', 'secret-store.js',
    'service-authority-limits.js', 'service-gate.js', 'service-request-admission.js', 'session-browser.js', 'session-terminal-frames.js', 'session-transfer.js', 'settled-adds.js',
    'signing-key-rotation.js', 'skill-package.js', 'slow-connects.js', 'space-auth.js', 'space-deletion-targets.js', 'space-initialization-diff.js',
    'space-initialization-observation.js', 'space-quiescence-resources.js', 'space-resource-creation.js',
    'space-resource-definitions.js', 'space-schema-diff.js', 'space-schema-observation.js', 'spaces.js', 'standalone-connect.js',
    'startup-confirm.js', 'stream-read-config.js', 'stream-read.js', 'stream-schema-diff.js', 'streams.js', 'subject-grammar.js',
    'subjects.js', 'text-encoding.js', 'tool-view.js', 'transfer.js', 'turn-contract.js', 'types.js', 'wait-budget.js',
    'websocket-dial.js',
  ]),
  'nats-core': new Set([
    'authenticator.js', 'bench.js', 'codec.js', 'core.js', 'databuffer.js', 'denobuffer.js', 'encoders.js', 'errors.js',
    'headers.js', 'heartbeats.js', 'idleheartbeat_monitor.js', 'internal_mod.js', 'ipparser.js', 'mod.js', 'msg.js',
    'muxsubscription.js', 'nats.js', 'nkeys.js', 'nuid.js', 'options.js', 'parser.js', 'protocol.js', 'queued_iterator.js',
    'request.js', 'semver.js', 'servers.js', 'transport.js', 'types.js', 'util.js', 'version.js', 'ws_transport.js',
  ]),
  'jetstream': new Set([
    'consumer.js', 'internal_mod.js', 'jsapi_types.js', 'jsbaseclient_api.js', 'jsclient.js', 'jserrors.js', 'jslister.js',
    'jsm_direct.js', 'jsmconsumer_api.js', 'jsmsg.js', 'jsmstream_api.js', 'jsutil.js', 'mod.js', 'pushconsumer.js', 'types.js',
  ]),
  'kv': new Set([
    'internal_mod.js', 'kv.js', 'mod.js', 'types.js',
  ]),
  'transport-node': new Set([
    'connect.js', 'mod.js', 'nats-base-client.js', 'node_transport.js', 'version.js',
  ]),
};

// Where each package's files sit in a stack: core's dist under packages/core/dist or @cotal-ai/core/dist, and an @nats-io
// package under node_modules/@nats-io/<name>/lib, or lib/esm where it was imported, by any link or store path.
const framePlaces = [['core', /[\\/](?:packages[\\/]core|@cotal-ai[\\/]core)[\\/]dist[\\/]([^\\/:]+\.js):(\d+):\d+\)?$/],
  ...['nats-core', 'jetstream', 'kv', 'transport-node'].map(pkg => [pkg, new RegExp(`[\\\\/]@nats-io[\\\\/]${pkg}[\\\\/]lib[\\\\/](?:esm[\\\\/])?([^\\\\/:]+\\.js):(\\d+):\\d+\\)?$`)])];

/**
 * The first stack frame inside core or an @nats-io package, as { pkg, file, line }, or null. The message line is never read.
 * The app's packages have many modules in one file, each below a line with its name. There `file` is that module, `line` stays
 * the one in the packed file, and `packed` says so. The packed file is read as it is now, so the name counts only for a program whose
 * files were not replaced since it started.
 * Self-contained, with its places as an argument, so the stand-in seat runs this same function on its own stack.
 */
export function seatCrashFrame(stack, places = framePlaces) {
  if (typeof stack !== 'string') return null;
  const packedModule = (row, line) => {
    const [, opened] = /(?:^at (?:async )?| \()((?:file:\/\/|[A-Za-z]:[\\/]|[\\/]).*):\d+:\d+\)?$/.exec(row) ?? [];
    try {
      const above = process.getBuiltinModule('node:fs').readFileSync(opened.startsWith('file:') ? new URL(opened) : opened, 'utf8').split('\n').slice(0, line);
      return above.reverse().map(text => /^\/\/ (?:\S*\/)?(?:dist|lib)\/(?:esm\/)?(\S+\.js)$/.exec(text)?.[1]).find(Boolean);
    } catch { return undefined; }
  };
  for (const row of stack.split('\n').slice(1)) {
    for (const [pkg, place] of places) {
      const match = place.exec(row.trim());
      if (!match) continue;
      const line = Number(match[2]), module = packedModule(row.trim(), line);
      return module ? { pkg, file: module, line, packed: true } : { pkg, file: match[1], line };
    }
  }
  return null;
}

// Who called: core's dist, or the stand-in's own seat script, whose generated name is fixed.
const callerPlaces = [framePlaces[0], ['seat', /[\\/]connector[\\/](seat\.mjs):(\d+):\d+\)?$/]];
const callerFiles = { core: seatFrameFiles.core, seat: new Set(['seat.mjs']) };

/** The first frame in core's dist or the seat script: the code that asked for what failed, or null when the stack holds none. */
export function seatCallerFrame(stack) {
  return seatCrashFrame(stack, callerPlaces);
}

const placesSource = places => `[${places.map(([pkg, place]) => `[${JSON.stringify(pkg)},${place}]`).join(',')}]`;
/** framePlaces and callerPlaces as source the seat script can embed. */
export const framePlacesSource = placesSource(framePlaces);
export const callerPlacesSource = placesSource(callerPlaces);

/**
 * A RequestError's message as a closed word: one of nats-core 3.4.0's three fixed texts (muxsubscription.js :77, protocol.js
 * :387 and nats.js :463, request.js :130), "from cause" when it copies its cause's message (request.js :115, nats.js :337),
 * "empty", or "other". Self-contained, so the seat runs it on its own error and stores only the word.
 */
export function requestMessageWord(error) {
  if (!error || error.name !== 'RequestError') return 'not a request error';
  const text = typeof error.message === 'string' ? error.message : undefined;
  if (text === 'connection closed' || text === 'connection disconnected' || text === 'cancelled') return text;
  if (text === '') return 'empty';
  if (error.cause && typeof error.cause.message === 'string' && error.cause.message === text) return 'from cause';
  return 'other';
}
const requestMessageWords = new Set(['connection closed', 'connection disconnected', 'cancelled', 'from cause', 'empty', 'other', 'not a request error']);

/** The nats-core maker a crash's message, cause and frame point to. "at none" is evidence: resetOutbound clears its stack. */
export function requestMaker({ message, cause, at }) {
  if (message === 'connection disconnected' && cause === 'none')
    return at === 'none' ? 'a flush or ping pending when the socket dropped (protocol.js resetOutbound)'
      : at.startsWith('nats-core nats.js:') ? 'a ping while disconnected (nats.js rtt)' : 'unknown';
  if (message === 'connection closed' && cause === 'RequestError') return 'a request open when the connection closed (muxsubscription.js close)';
  if (message === 'from cause' && cause === 'NoResponders') return 'a request with no responder on its subject';
  if (message === 'from cause' && cause === 'PermissionViolationError') return 'a request whose publish the broker refused';
  if (message === 'cancelled') return 'a request cancelled (request.js cancel)';
  return 'unknown';
}

/**
 * The route token core's subject builders write after `cotal.<space>.` (packages/core/src): subjects.ts unicastSubject :343 `inst`,
 * anycastSubject :361 `svc`, takeSubject :381 TAKE_ROUTE `take` (:375), controlServiceSubject :408 `ctl`, livenessSubject :461
 * LIVENESS_ROUTE `live` (:447), dlvSubject :1031 `dlv`; subject-grammar.ts chatSubjectPrefix :97 `chat`; endpoint-subjects.ts
 * epPlaneTokens :209 `ep`; plugin-channel-route.ts PLUGIN_CHANNEL_ROOT :3 `ext`. A cell checks the first six against the builders.
 */
export const cotalRouteFamilies = {
  inst: 'unicast', svc: 'anycast', take: 'anycast take', ctl: 'control', live: 'liveness', dlv: 'plane-3 delivery',
  chat: 'channel', ep: 'endpoint rail', ext: 'plugin channel',
};
export const cotalRouteFamiliesSource = JSON.stringify(cotalRouteFamilies);

/**
 * A broker refusal's operation and subject family, as closed words. The family is read from the subject's shape: the private
 * reply inbox (`_INBOX_<connId>.`, provision-permissions.ts :473), JetStream's API, ack and flow-control subjects, a KV write
 * (`$KV.`), or a `cotal.<space>.<route>` subject by its route token. Self-contained, with the route table as an argument, so the
 * seat runs it on the refusal and stores only the words.
 */
export function refusalWords(error, routes = cotalRouteFamilies) {
  if (!error || error.name !== 'PermissionViolationError') return undefined;
  const operation = error.operation === 'publish' || error.operation === 'subscription' ? error.operation : 'other';
  const subject = typeof error.subject === 'string' ? error.subject : '';
  let family = 'other';
  if (subject.startsWith('_INBOX_')) family = 'inbox';
  else if (subject.startsWith('$JS.API.')) family = 'jetstream api';
  else if (subject.startsWith('$JS.ACK.')) family = 'jetstream ack';
  else if (subject.startsWith('$JS.FC.')) family = 'jetstream flow control';
  else if (subject.startsWith('$KV.')) family = 'kv write';
  else {
    const tokens = subject.split('.');
    if (tokens.length >= 4 && tokens[0] === 'cotal' && Object.hasOwn(routes, tokens[2])) family = routes[tokens[2]];
  }
  return { operation, family };
}
const refusalOperations = new Set(['publish', 'subscription', 'other']);
const refusalFamilies = new Set(['inbox', 'jetstream api', 'jetstream ack', 'jetstream flow control', 'kv write', 'other', ...Object.values(cotalRouteFamilies)]);

// The status events a NATS connection reports (nats-core 3.4.0: protocol.js `disconnect`, `reconnect`, `reconnecting`, `error`,
// and others such as `ping`, `staleConnection`, `ldm`, `update`, `slowConsumer`, `forceReconnect`, `close`). A grant changes only
// when a connection re-authenticates, so these say whether a re-mint could have happened.
const connectionCounts = ['connections', 'disconnect', 'reconnect', 'reconnecting', 'error', 'other'];

/**
 * A counter the seat runs on each status event: the four named types by name, every other type as "other". When given `types`,
 * each "other" event is also counted by nats-core 3.4.0's own type name (ping, staleConnection, ldm, update, slowConsumer,
 * forceReconnect, close), or "other". When given `order`, each event is placed before, at or after the refusal: the first status
 * error carrying a PermissionViolationError, which is how the broker's -ERR reaches the client (protocol.js :675-692). Counts
 * only; self-contained, so the seat runs it.
 */
export function seatStatusCounter(counts, types, order) {
  const named = ['ping', 'staleConnection', 'ldm', 'update', 'slowConsumer', 'forceReconnect', 'close'];
  let phase = 'before';
  return status => {
    const type = status && typeof status === 'object' ? status.type : undefined;
    const key = type === 'disconnect' || type === 'reconnect' || type === 'reconnecting' || type === 'error' ? type : 'other';
    counts[key] = (counts[key] ?? 0) + 1;
    const word = key !== 'other' ? key : named.includes(type) ? type : 'other';
    if (types && key === 'other') types[word] = (types[word] ?? 0) + 1;
    if (!order) return;
    const refusal = type === 'error' && status.error?.name === 'PermissionViolationError';
    const at = refusal && phase === 'before' ? 'refusal' : phase;
    order[at][word] = (order[at][word] ?? 0) + 1;
    if (at === 'refusal') phase = 'after';
  };
}
const statusTypeWords = ['ping', 'staleConnection', 'ldm', 'update', 'slowConsumer', 'forceReconnect', 'close', 'other'];
const statusOrderWords = new Set(['disconnect', 'reconnect', 'reconnecting', 'error', ...statusTypeWords]);

const cardRoleWords = new Set(['card role matches the spawn\'s', 'no role (bind skipped)', 'mismatch']);
const startWords = new Set(['started', 'start refused']);
const closedField = (raw, field, words) => {
  let record;
  try { record = JSON.parse(raw); } catch { return 'unread'; }
  return words.has(record?.[field]) ? record[field] : 'unread';
};

/**
 * The seat's role case, read from its endpoint's own card against the role its spawn handed it: matching, no role (so
 * startConsumers skips the TASK bind, endpoint-consumers.ts :154), a mismatch, or unread. Never the role itself.
 */
export function seatCardRoleWord(raw) {
  return closedField(raw, 'cardRole', cardRoleWords);
}

/** Whether the seat's ep.start() completed: started, start refused, or unread (not yet settled, or an older record). */
export function seatStartWord(raw) {
  return closedField(raw, 'start', startWords);
}

/** The seat's per-type counts of its non-named status events: the eight fields exactly, each a count, or "unread". */
export function seatConnectionTypesWord(raw) {
  let record;
  try { record = JSON.parse(raw); } catch { return 'unread'; }
  const c = record?.connectionTypes;
  if (!c || typeof c !== 'object') return 'unread';
  if (Object.keys(c).length !== statusTypeWords.length || !statusTypeWords.every(key => count(c[key]))) return 'unread';
  return statusTypeWords.map(key => `${key} ${c[key]}`).join(', ');
}

/** Where the seat's status events fell relative to the refusal, as closed words: each phase's types and counts, or "unread". */
export function seatConnectionOrderWord(raw) {
  let record;
  try { record = JSON.parse(raw); } catch { return 'unread'; }
  const o = record?.connectionOrder;
  const phases = [['before', 'before the refusal'], ['refusal', 'at the refusal'], ['after', 'after the refusal']];
  if (!o || typeof o !== 'object' || Object.keys(o).length !== phases.length) return 'unread';
  const parts = [];
  for (const [key, label] of phases) {
    const p = o[key];
    if (!p || typeof p !== 'object' || !Object.entries(p).every(([type, n]) => statusOrderWords.has(type) && count(n))) return 'unread';
    const entries = Object.entries(p).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
    parts.push(`${label}: ${entries.length ? entries.map(([type, n]) => `${type} ${n}`).join(', ') : 'none'}`);
  }
  return parts.join('; ');
}

/** The seat's connection counts from its own record: the six fields exactly, each a count, or "unread". */
export function seatConnectionWord(raw) {
  let record;
  try { record = JSON.parse(raw); } catch { return 'unread'; }
  const c = record?.connection;
  if (!c || typeof c !== 'object') return 'unread';
  const keys = Object.keys(c);
  if (keys.length !== connectionCounts.length || !connectionCounts.every(key => count(c[key]))) return 'unread';
  return connectionCounts.map(key => `${key} ${c[key]}`).join(', ');
}

/**
 * The layout of a JetStream consumer API subject: `$JS.API.CONSUMER.<op>.<stream>.<name>[.<filter>]`, where the op is one token
 * (INFO, CREATE, DELETE) or two (MSG.NEXT, DURABLE.CREATE), as jetstream 3.4.0 builds them (jsmconsumer_api.js :101-107, :158, :164;
 * consumer.js :551). Any other op is "other", and its stream and name are not read. Undefined when it is not a consumer subject.
 * Self-contained, so the seat runs it.
 */
export function consumerLayout(subject) {
  if (typeof subject !== 'string') return undefined;
  const t = subject.split('.');
  if (t[0] !== '$JS' || t[1] !== 'API' || t[2] !== 'CONSUMER' || t.length < 5) return undefined;
  const two = (t[3] === 'MSG' && t[4] === 'NEXT') || (t[3] === 'DURABLE' && t[4] === 'CREATE');
  const op = two ? `${t[3]}.${t[4]}` : t[3] === 'INFO' || t[3] === 'CREATE' || t[3] === 'DELETE' ? t[3] : 'other';
  if (op === 'other') return { op, stream: undefined, name: undefined };
  const at = two ? 5 : 4;
  return { op, stream: t[at], name: t[at + 1] };
}

/**
 * The refused consumer's stream, as a closed word, compared only with the stream core's exported builders (passed in as `builders`)
 * name for the seat's own space: its DM stream (dmStream), its Plane-3 delivery stream (dlvStream), or the chat stream its
 * chat-history reader reads (chatStream; provision-permissions.ts :466, :494), or the space's task stream (taskStream,
 * subjects.ts :999). Anything else is other. Core exports no stream builder for the presence or channel-registry KV buckets, only
 * presenceBucket and channelBucket (provision-permissions.ts :468-469 build the streams inline), so those words are not offered.
 * Self-contained, so the seat runs it.
 */
export function consumerStreamWord(subject, builders, space) {
  if (typeof subject !== 'string') return 'not a consumer subject';
  const t = subject.split('.');
  if (t[0] !== '$JS' || t[1] !== 'API' || t[2] !== 'CONSUMER' || t.length < 5) return 'not a consumer subject';
  const two = (t[3] === 'MSG' && t[4] === 'NEXT') || (t[3] === 'DURABLE' && t[4] === 'CREATE');
  if (!two && t[3] !== 'INFO' && t[3] !== 'CREATE' && t[3] !== 'DELETE') return 'stream not read for this op';
  const stream = t[two ? 5 : 4];
  for (const [build, word] of [[builders.dmStream, 'the seat\'s DM stream'], [builders.dlvStream, 'the seat\'s delivery stream'],
    [builders.chatStream, 'the seat\'s chat-history stream'], [builders.taskStream, 'the space\'s task stream']]) {
    try { if (stream === build(space)) return word; } catch { /* no builder answer is not a match */ }
  }
  return 'other';
}
const consumerStreamWords = new Set(['the seat\'s DM stream', 'the seat\'s delivery stream', 'the seat\'s chat-history stream',
  'the space\'s task stream', 'other',
  'stream not read for this op', 'not a consumer subject']);

/**
 * The JetStream consumer op of a refused subject, as a closed word. A consumer op is `$JS.API.CONSUMER.<op>.<stream>.<name>`
 * (jetstream jsmconsumer_api.js :101-107, :158, :164; consumer.js :551), where the op is one token for INFO, CREATE and DELETE and
 * two for MSG.NEXT and DURABLE.CREATE. Any other consumer op is "other". Self-contained, so the seat runs it.
 */
export function consumerOpWord(subject) {
  if (typeof subject !== 'string') return 'not a consumer subject';
  const t = subject.split('.');
  if (t[0] !== '$JS' || t[1] !== 'API' || t[2] !== 'CONSUMER' || t.length < 5) return 'not a consumer subject';
  if (t[3] === 'MSG' && t[4] === 'NEXT') return 'MSG.NEXT';
  if (t[3] === 'DURABLE' && t[4] === 'CREATE') return 'DURABLE.CREATE';
  return t[3] === 'INFO' || t[3] === 'CREATE' || t[3] === 'DELETE' ? t[3] : 'other';
}

/**
 * Whose consumer a refused JetStream consumer subject names. The op is read first, and the name is taken from that op's own
 * position: the token after the stream, which follows a one-token op (INFO, CREATE, DELETE) or a two-token one (MSG.NEXT,
 * DURABLE.CREATE). Every comparison uses core's own exported builders, passed in as `builders`: historyReaderConsumer,
 * calloutReaderId and HISTORY_READERS (packages/core/src/subjects.ts :1104, :1118, :1096), from each connection's server INFO the way
 * core's history reader does (endpoint-history.ts :726-730); and dmDurable, dlvDurable and chatHistDurable (subjects.ts) for the
 * seat's own owner, actor and lifecycle. Self-contained, so the seat runs it; only the word is kept.
 */
export function readerNameWord(refusal, connections, builders, seat) {
  if (!refusal || refusal.family !== 'jetstream api' || typeof refusal.subject !== 'string') return 'not a consumer subject';
  const t = refusal.subject.split('.');
  if (t[0] !== '$JS' || t[1] !== 'API' || t[2] !== 'CONSUMER' || t.length < 5) return 'not a consumer subject';
  const op = t[3] === 'MSG' && t[4] === 'NEXT' ? 'MSG.NEXT' : t[3] === 'DURABLE' && t[4] === 'CREATE' ? 'DURABLE.CREATE'
    : t[3] === 'INFO' || t[3] === 'CREATE' || t[3] === 'DELETE' ? t[3] : undefined;
  if (op === undefined) return 'name not read for this op';
  const at = op.includes('.') ? 6 : 5;
  const name = t[at];
  if (typeof name !== 'string' || name === '') return 'not a consumer subject';
  const own = (() => {
    try { return [builders.dmDurable, builders.dlvDurable, builders.chatHistDurable].map(build => build(seat.owner, seat.actor, seat.uid)); }
    catch { return []; }
  })();
  if (own.includes(name)) return 'the seat\'s own consumer';
  // The role's task durable, for the role the seat announces, by core's taskDurable (subjects.ts :1135).
  try { if (seat?.role !== undefined && name === builders.taskDurable(seat.role)) return 'the role\'s task durable'; } catch { /* no builder answer is not a match */ }
  const namesOf = info => {
    try {
      const id = builders.calloutReaderId(info.server_id, info.client_id);
      return Array.from({ length: builders.HISTORY_READERS }, (_, slot) => builders.historyReaderConsumer(id, slot));
    } catch { return []; }
  };
  // A history-reader name for some reader id is one core's builder makes again from its own id and slot. The split keeps the
  // builder the only judge: a name that does not rebuild to itself is not one.
  const readerShaped = (() => {
    const cut = name.lastIndexOf('_'), slot = Number(name.slice(cut + 1)), head = name.slice(0, cut);
    for (let start = head.indexOf('_'); start >= 0; start = head.indexOf('_', start + 1)) {
      try { if (builders.historyReaderConsumer(head.slice(start + 1), slot) === name) return true; } catch { /* not this split */ }
    }
    return false;
  })();
  if (!Array.isArray(connections) || connections.length === 0) return readerShaped ? 'unread' : 'other';
  const last = connections.length - 1;
  if (namesOf(connections[last]).includes(name)) return 'current connection';
  if (connections.slice(0, last).some(info => namesOf(info).includes(name))) return 'an earlier connection';
  return readerShaped ? 'a history-reader name for another reader id' : 'other';
}
const readerNameWords = new Set(['current connection', 'an earlier connection', 'a history-reader name for another reader id',
  'the seat\'s own consumer', 'the role\'s task durable', 'other', 'name not read for this op', 'not a consumer subject', 'unread']);
const consumerOpWords = new Set(['INFO', 'CREATE', 'DURABLE.CREATE', 'DELETE', 'MSG.NEXT', 'other', 'not a consumer subject']);

function frameWord(frame, allowed = seatFrameFiles) {
  if (frame === null || frame === undefined) return 'none';
  const files = Object.hasOwn(allowed, frame?.pkg) ? allowed[frame.pkg] : undefined;
  return files?.has(frame.file) && Number.isSafeInteger(frame.line) && frame.line > 0 ? `${frame.pkg} ${frame.file}:${frame.line}${frame.packed === true ? ' of the packed file' : ''}` : 'other';
}

/** What crashed the stand-in and which errors its endpoint emitted, as closed words from its own record. */
export function seatFaults(raw) {
  let record;
  try { record = JSON.parse(raw); } catch { return { crash: 'unread', emitted: 'unread' }; }
  if (seatEvents(raw).state !== 'read') return { crash: 'unread', emitted: 'unread' };
  return { crash: crashWord(record.crash), emitted: emittedWord(record.emitted), maker: makerWord(record.crash), connection: seatConnectionWord(raw),
    connectionTypes: seatConnectionTypesWord(raw), connectionOrder: seatConnectionOrderWord(raw), cardRole: seatCardRoleWord(raw), start: seatStartWord(raw) };
}

function crashWord(crash) {
  if (crash === undefined || crash === null) return 'none';
  if (typeof crash !== 'object' || !seatCrashOrigins.has(crash.origin)) return 'unread';
  const name = seatErrorNames.has(crash.name) ? crash.name : 'other';
  const code = crash.code === null || crash.code === undefined ? 'none' : seatErrorCodes.has(crash.code) ? crash.code : 'other';
  const bearer = crash.bearer === null || crash.bearer === undefined ? '' : ` / bearer ${seatBearerWords.has(crash.bearer) ? crash.bearer : 'other'}`;
  // A record from before the cause and frame were kept has neither field, and reads as it did.
  const cause = !('cause' in crash) ? '' : ` / cause ${crash.cause === null ? 'none' : seatErrorNames.has(crash.cause) ? crash.cause : 'other'}`;
  const at = !('frame' in crash) ? '' : ` / at ${frameWord(crash.frame)}`;
  const caller = !('caller' in crash) ? '' : ` / caller ${frameWord(crash.caller, callerFiles)}`;
  const message = !('message' in crash) ? '' : ` / message ${requestMessageWords.has(crash.message) ? crash.message : 'other'}`;
  const refused = !crash.refusal || typeof crash.refusal !== 'object' ? ''
    : ` / refused ${refusalOperations.has(crash.refusal.operation) ? crash.refusal.operation : 'other'} ${refusalFamilies.has(crash.refusal.family) ? crash.refusal.family : 'other'}`
      + (!('op' in crash.refusal) ? '' : ` / consumer op ${consumerOpWords.has(crash.refusal.op) ? crash.refusal.op : 'other'}`)
      + (!('stream' in crash.refusal) ? '' : ` / stream ${consumerStreamWords.has(crash.refusal.stream) ? crash.refusal.stream : 'other'}`)
      + (!('reader' in crash.refusal) ? '' : ` / reader name ${readerNameWords.has(crash.refusal.reader) ? crash.refusal.reader : 'other'}`);
  return `${crash.origin} ${name} / code ${code}${bearer}${cause}${at}${caller}${message}${refused}`;
}

function makerWord(crash) {
  if (!crash || typeof crash !== 'object' || crash.name !== 'RequestError' || !('message' in crash)) return undefined;
  const cause = crash.cause === null ? 'none' : seatErrorNames.has(crash.cause) ? crash.cause : 'other';
  const message = requestMessageWords.has(crash.message) ? crash.message : 'other';
  return requestMaker({ message, cause, at: frameWord(crash.frame) });
}

function emittedWord(emitted) {
  if (emitted === undefined) return 'none';
  if (!emitted || typeof emitted !== 'object' || !Object.values(emitted).every(count)) return 'unread';
  const totals = new Map();
  for (const [name, total] of Object.entries(emitted)) {
    const word = seatErrorNames.has(name) ? name : 'other';
    totals.set(word, (totals.get(word) ?? 0) + total);
  }
  const named = [...totals].filter(([word, total]) => word !== 'other' && total > 0).sort(([a], [b]) => a.localeCompare(b));
  const other = totals.get('other') ?? 0;
  const parts = [...named.map(([word, total]) => `${word} ${total}`), ...(other > 0 ? [`other ${other}`] : [])];
  return parts.length ? parts.join(', ') : 'none';
}

/**
 * The cause sentences a "seat reaped" line can carry, by their key (implementations/manager/src/seat-stop.ts FREE_SLOT_CAUSE_TEXT and
 * stopCauseText). A sentence with a requester, parent or reason is matched by its fixed text before that part.
 */
export const reapCauseSentences = [
  ['process-exit', 'its own process exited and this manager did not stop it'],
  ['pi-crash-loop', 'this manager retired it after a crash loop'],
  ['pi-recovery-failed', 'this manager retired it after its session recovery failed'],
  ['supervise-crash-loop', 'this manager retired it after its supervise restart budget was spent'],
  ['supervise-recovery-failed', 'this manager retired it after a supervised restart failed'],
  ['session-bind-failed', 'this manager stopped it: its host session could not be bound at launch'],
  ['idle-wake-unavailable', 'this manager stopped it: startup proved no path could wake it while idle'],
  ['resume-session-rebind-failed', 'this manager stopped it: its host session could not be rebound on resume'],
  ['carried-fork-refused', 'this manager stopped it: it recorded no fork of the carried transcript'],
  ['resume-custody-unrecorded', 'this manager stopped it: its custody reference could not be recorded on resume'],
  ['supervise-record-failed', 'this manager stopped it: its supervise policy could not be recorded for a manager restart'],
  ['inline-snapshot-changed', 'this manager retired it instead of restarting it: its inline persona snapshot changed after launch'],
  ['stopped-requested', 'this manager stopped it at ${cause.requester}'],
  ['stopped-self', 'it stopped itself (self-stop)'],
  ['stopped-reap', 'this manager stopped it because its parent ${cause.parent}'],
  ['stopped-shutdown', 'this manager stopped it on manager shutdown'],
  ['stopped-once', 'this manager stopped it: its once task ended ('],
];
const causeMatchers = reapCauseSentences.map(([key, text]) => [key, text.split('${')[0]]).sort(([, a], [, b]) => b.length - a.length);

/**
 * The exit the Manager saw (seat-stop.ts logSeatReaped), as fixed words: "exit code N[, signal S]" or "exit unread". Its signal is a
 * name or a number, and 0 means none. The diagnostic after it is never read.
 */
function reapExitWord(tail) {
  const match = /; exit code (\d{1,3}|unknown)(?:, signal (SIG[A-Z0-9]{1,10}|\d{1,2}))?(?:;|$)/.exec(tail);
  if (!match) return 'exit unread';
  const signal = match[2] === undefined || match[2] === '0' ? '' : `, signal ${match[2]}`;
  return `exit code ${match[1]}${signal}`;
}

/** The causes of every "seat reaped" line in the Manager's current and rotated logs, counted by key and exit. */
export function managerReapCauses({ current, rotated }) {
  if (typeof current !== 'string' || rotated === undefined) return 'unread';
  const totals = new Map();
  for (const row of [...(rotated ?? '').split('\n'), ...current.split('\n')]) {
    if (!managerLogPatterns['seat reaped'].test(row)) continue;
    const at = row.indexOf(') - ');
    const tail = at < 0 ? '' : row.slice(at + 4);
    const key = causeMatchers.find(([, prefix]) => tail.startsWith(prefix))?.[0] ?? 'other';
    const word = `${key} (${reapExitWord(tail)})`;
    totals.set(word, (totals.get(word) ?? 0) + 1);
  }
  return totals.size ? [...totals].map(([word, total]) => `${word} ${total}`).join(', ') : 'none';
}

/** Where the later turn stopped: by the replies the participant saw, then by the seat's own record. */
export function laterTurnWord(record, seen) {
  if (seen === 1) return 'answered';
  if (seen > 1) return 'answered-twice-or-more';
  if (record?.state === 'missing') return 'record-missing';
  if (record?.state !== 'read') return 'record-partial';
  if (record.received.later === 0) return 'not-received';
  if (record.publishing.later > 0) return 'inconclusive';
  return record.replied.later === 0 ? 'not-sent' : 'sent-not-seen';
}

/** The install as the run record and the last-installed pointer show it. The legacy receipt files are not read here. */
function installFailure(install) {
  if (install?.packageAfter !== 'N+1') return `package after: ${install?.packageAfter ?? 'unread'}`;
  if (install.runOutcome !== 'installed') return `run outcome: ${install.runOutcome ?? 'unread'}`;
  if (install.runBefore !== 'N') return `run before: ${install.runBefore ?? 'unread'}`;
  if (install.runAfter !== 'N+1') return `run after: ${install.runAfter ?? 'unread'}`;
  if (install.lastInstalled !== 'this-run') return `last installed: ${install.lastInstalled ?? 'unread'}`;
  return undefined;
}

const onTarget = row => row.service === 'new' && row.manager === 'new';

function rowFailure(row, verb) {
  if (row.service !== 'new') return `service ${verb} the target at ${row.at} s`;
  return row.manager === 'new' ? undefined : `Manager not on the target at ${row.at} s`;
}

function versionsLine(install, rows) {
  const first = rows.findIndex(onTarget);
  const final = rows.at(-1);
  const head = `(b) service and Manager on N+1 at every sampled read from first reached (${first < 0 ? 'never' : `${rows[first].at} s`}) `
    + `to final (${final ? `${final.at} s` : 'none'})`;
  const failed = installFailure(install);
  if (failed) return `${head}: FAIL (${failed})`;
  if (!final) return `${head}: FAIL (no reading)`;
  if (first < 0) return `${head}: FAIL (${rowFailure(final, 'not on') ?? 'never on the target'})`;
  for (const row of rows.slice(first + 1)) {
    const reason = rowFailure(row, 'left');
    if (reason) return `${head}: FAIL (${reason})`;
  }
  return first === rows.length - 1 ? `${head}: NOT PROVEN (one target reading only, at ${final.at} s)` : `${head}: PASS`;
}

function queuedFailure(queued) {
  if (!queued) return 'queued message unread';
  if (queued.beforeInstall !== 0) return `queued reply before install: ${queued.beforeInstall}`;
  if (queued.releasedAfterTarget !== true) return 'released before both reached the target';
  if (queued.replies !== 1) return `queued replies: ${queued.replies}`;
  if (queued.lifecycle !== 'same') return `queued lifecycle: ${queued.lifecycle}`;
  if (queued.seatProcessAtReply !== 'alive') return `seat process ${queued.seatProcessAtReply ?? 'unread'} at the reply; seat exit: ${queued.seatExit ?? 'unread'}`;
  return queued.later === 'answered' ? undefined : `later turn: ${queued.later}`;
}

/** The seat's process pin (pid and start ticks) at a reading against the first reading's: same, changed (or gone), or unread. */
export function seatPinWord(first, now) {
  if (!first || now === undefined) return 'unread';
  return now !== null && now.pid === first.pid && now.startTicks === first.startTicks ? 'same' : 'changed';
}

const gapWord = 'no-agents-field';

/**
 * Continuity over the sampled readings. A reading with no agents field says nothing about the lifecycle: it is bridged only when
 * its process pin is the first reading's and the nearest readable readings before and after it are the same lifecycle. Returns
 * a failure, a reason it is not proven, and how many readings were bridged.
 */
function seatContinuity(rows, label = '') {
  let bridged = 0, unproven;
  for (const [index, row] of rows.entries()) {
    const at = `${row.at} s${label}`;
    if (row.seatAlive !== 'yes') return { failed: `seat not alive at ${at}`, bridged };
    if (row.seatLifecycle !== gapWord) {
      if (row.seatLifecycle !== 'same') return { failed: `seat lifecycle ${row.seatLifecycle} at ${at}`, bridged };
      continue;
    }
    if (row.seatPin === 'changed') return { failed: `seat process pin changed at ${at}`, bridged };
    const before = rows.slice(0, index).findLast(item => item.seatLifecycle !== gapWord);
    const after = rows.slice(index + 1).find(item => item.seatLifecycle !== gapWord);
    if (row.seatPin !== 'same') unproven ??= `no agents field at ${at}, and the seat process pin was not read`;
    else if (!before) unproven ??= `no agents field at ${at}, with no readable seat reading before it`;
    else if (!after) unproven ??= `no agents field at ${at}, with no readable seat reading after it`;
    // A neighbour that is not the same lifecycle fails on its own turn in this loop.
    else if (before.seatLifecycle === 'same' && after.seatLifecycle === 'same') bridged++;
  }
  // Each gap's nearest readable neighbours were checked; the later one fails above if it is not the same lifecycle.
  return { unproven, bridged };
}

function continuity(rows, queued) {
  const kept = seatContinuity(rows);
  return kept.failed ? kept : { ...kept, failed: queuedFailure(queued) };
}

/**
 * One status-watch over the switch. The proof opens it before the move can start and stops it after the fixed grid; the service
 * pushes a status on every generation change, so the switch is seen as it happens rather than sampled. Only preparing and verifying
 * rows are kept, apart from the fixed rows, so (b) never sees them. Its word: "watch held" when it lasted to the stop and its last
 * push was the service on N+1 with nothing waiting, "watch dropped" when the stream ended before the stop, else unread. A row's
 * `at` is pushed in seconds and read against `origin()`, the move's end.
 */
export function switchWatch(origin = () => 0) {
  const rows = [];
  let pushes = 0, last, stopped = false, dropped = false;
  return {
    push(row) {
      if (stopped) return;
      pushes++; last = row;
      if (duringSwitch(row)) rows.push(row);
    },
    closed() { if (!stopped && pushes > 0) dropped = true; },
    stop() { stopped = true; },
    result() {
      const word = pushes === 0 ? 'unread' : dropped ? 'watch dropped'
        : stopped && last.service === 'new' && last.generation === 'none' ? 'watch held' : 'unread';
      return { word, rows: rows.map(row => ({ ...row, at: Math.round(row.at - origin()) })) };
    },
  };
}

function watchLines(watch) {
  const same = watch.rows.filter(row => row.seatLifecycle === 'same').length;
  return [`switch readings: ${watch.rows.length} (watch)`, `switch watch: ${watch.word}`,
    `watch switch rows: same ${same}, bridged by process pin ${seatContinuity(watch.rows, ' (watch)').bridged}`];
}

/** What the switch watch could not see, said beside (c) whenever (c) was graded from its rows. Text only; never a verdict. */
function watchNotes(watch) {
  if (!watch?.rows.length) return [];
  if (watch.word === 'watch held')
    return ['(c) note: the watch reports one push per generation state change; a seat replaced and restored within a single state would not be observed'];
  if (watch.word === 'watch dropped') return [`(c) note: the watch dropped after ${watch.rows.length} switch push(es); nothing after the drop was observed`];
  if (watch.word === 'unread')
    return ['(c) note: the watch never confirmed it reached the final state (service on N+1, nothing waiting); nothing after its last push was observed'];
  return [];
}

/** (c)'s verdict over the fixed rows and, when given, the switch watch's rows, which count as switch readings. */
function continuityVerdict(kept, switched, watch) {
  const watched = watch ? seatContinuity(watch.rows, ' (watch)') : undefined;
  if (kept.failed) return `FAIL (${kept.failed})`;
  if (watched?.failed) return `FAIL (${watched.failed})`;
  if (kept.unproven) return `NOT PROVEN (${kept.unproven})`;
  if (watched?.unproven) return `NOT PROVEN (${watched.unproven})`;
  if (watch && watch.word !== 'watch held' && watch.rows.length === 0)
    return `NOT PROVEN (switch watch ${watch.word === 'unread' ? 'unread' : 'dropped'} before any switch push)`;
  return switched + (watch?.rows.length ?? 0) === 0 ? 'NOT PROVEN (no reading during the switch)' : 'PASS';
}

function managerLine(row) {
  const word = row?.manager === 'new' ? 'target' : row?.manager ?? 'unread';
  const parts = [row?.managerProcess && `process ${row.managerProcess}`, row?.managerInstance && `instance ${row.managerInstance}`].filter(Boolean);
  return `manager at final: ${[word, ...parts].join(', ')}`;
}

function seatReadings(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.seatLifecycle, (counts.get(row.seatLifecycle) ?? 0) + 1);
  return `seat readings: ${[...counts].map(([word, total]) => `${word} ${total}`).join(', ')}`;
}

// A reading the service answered while it prepared or verified the new worker.
const duringSwitch = row => row.generation === 'preparing' || row.generation === 'verifying';

function noAgentLines({ adminInstall, packageAfter, disable, automaticOff }) {
  const install = adminInstall !== 'refused' ? adminInstall : packageAfter !== 'N' ? `package after: ${packageAfter}` : undefined;
  const setting = disable !== 'refused' ? disable : automaticOff !== 'unchanged' ? 'setting changed' : undefined;
  return [
    `(a2) administrator install with no polkit agent: refused, installs 0: ${install ? `FAIL (${install})` : 'PASS'}`,
    `(a3) turning automatic updates off with no polkit agent: refused, setting unchanged: ${setting ? `FAIL (${setting})` : 'PASS'}`,
  ];
}

/**
 * The hosted Manager's own seat lines, as it writes them to <space>/manager/manager.log (never the journal): the name, the
 * Manager source file under implementations/manager/src, and the fixed text it writes there once.
 */
export const managerLogSources = [
  ['adopted', 'seat-custody.ts', 'adopted the seat its previous manager left ('],
  ['seat reaped', 'seat-stop.ts', '`seat reaped: ${'],
  ['released seat refused', 'preservation.ts', "the released seat's lifecycle was refused ("],
  ['late join', 'preserved-resume.ts', ': joined after its readiness window, but '],
];
// Each line as it lands in the log: after the Manager's timestamp, a seat line names the seat first ("! <name>: ...").
const managerLogPatterns = {
  adopted: /^(?:\S+ )?! [^:\s]+: adopted the seat its previous manager left \(/,
  'seat reaped': /^(?:\S+ )?seat reaped: \S/,
  'released seat refused': /^(?:\S+ )?! [^:\s]+: the released seat's lifecycle was refused \(/,
  'late join': /^(?:\S+ )?! [^:\s]+: joined after its readiness window, but /,
};

/** Counts of the Manager's seat lines from its current and rotated logs. A log that exists but cannot be read is unread. */
export function managerLogCounts({ current, rotated }) {
  if (typeof current !== 'string' || rotated === undefined) return 'unread';
  const rows = [...(rotated ?? '').split('\n'), ...current.split('\n')];
  return Object.fromEntries(managerLogSources.map(([name]) => [name, rows.filter(row => managerLogPatterns[name].test(row)).length]));
}

function managerLogLine(counts) {
  return `manager log (not graded): ${counts === 'unread' ? 'unread' : Object.entries(counts).map(([name, total]) => `${name} ${total}`).join(', ')}`;
}

function journalLine(journal) {
  return `log evidence (not graded): ${Object.entries(journal).map(([name, total]) => `${name} ${total}${total === 0 ? ' (absent)' : ''}`).join(', ')}`;
}

/**
 * Whether the receipt fails its job: a graded claim, one of (a) to (c) or a numbered claim such as (a2), whose verdict is FAIL or
 * NOT PROVEN. NOT CLAIMED, NOT GRADED and "(not graded)" evidence lines never fail it.
 */
export function receiptFails(lines) {
  return lines.some(text => /^\([a-z]\d*\) .*: (?:FAIL|NOT PROVEN)(?: \(.*\))?$/.test(text));
}

/** The receipt's lines, in order: (a) and its scope, (b) with its Manager and connector lines, then (c). */
export function gradeReceipt({ route, authority, install, rows, queued, held, noAgent, journal, managerLog, seatFaults: faults, reapCauses, watch }) {
  const lines = [];
  if (route === 'timer') {
    lines.push('timer schedule: shortened by a drop-in for this proof; the shipped calendar was not exercised');
    lines.push('first-hop scope: the system timer on an already provisioned proof package; the released 0.206.0 bootstrap was not exercised');
  }
  lines.push(authority === 'system-timer' ? '(a) unattended first hop: PASS (system-timer)' : `(a) unattended first hop: NOT CLAIMED (${authority})`);
  if (noAgent) lines.push(...noAgentLines(noAgent));
  lines.push(versionsLine(install, rows));
  lines.push(managerLine(rows.at(-1)));
  lines.push(`connector: NOT CLAIMED (${liveMoveReason})`);
  if (journal) lines.push(journalLine(journal));
  if (managerLog) lines.push(managerLogLine(managerLog));
  if (reapCauses) lines.push(`seat reaped causes (not graded): ${reapCauses}`);
  if (faults) lines.push(`seat crash (not graded): ${faults.crash}`, `seat emitted errors (not graded): ${faults.emitted}`);
  if (faults?.maker) lines.push(`seat crash maker (not graded): ${faults.maker}`);
  if (faults?.connection) lines.push(`seat connection (not graded): ${faults.connection}`);
  if (faults?.connectionTypes) lines.push(`seat connection types (not graded): ${faults.connectionTypes}`);
  if (faults?.connectionOrder) lines.push(`seat connection order (not graded): ${faults.connectionOrder}`);
  if (faults?.cardRole) lines.push(`seat card role: ${faults.cardRole}`);
  if (faults?.start) lines.push(`seat start: ${faults.start}`);
  if (route !== 'timer') {
    lines.push('(c) continuity: NOT GRADED (no seat on this route)');
    return lines;
  }
  lines.push(seatReadings(rows));
  const switched = rows.filter(duringSwitch).length;
  lines.push(`readings during the switch: ${switched}`);
  if (watch) lines.push(...watchLines(watch));
  lines.push(`readings whose status had no agents field: ${rows.filter(row => row.seatLifecycle === 'no-agents-field').length}`);
  const kept = continuity(rows, queued);
  lines.push(`bridged by process pin: ${kept.bridged}`);
  lines.push('reply source: stand-in reply, native conversation not exercised');
  if (queued) {
    lines.push(`queued message: released ${queued.releasedAfterTarget === true ? 'after' : 'before'} both reached the target; duplicates counted for ${queued.windowSeconds} s`);
    lines.push(`seat exit: ${queued.seatExit ?? 'unread'}`);
  }
  if (held) lines.push(`held delivery (not graded): replies ${held.replies}, delivery count ${held.deliveryCount ?? 'unread'}`);
  const verdict = continuityVerdict(kept, switched, watch);
  lines.push(`(c) same seat at every sampled read, queued message received once by the same lifecycle: ${verdict}`);
  lines.push(...watchNotes(watch));
  if (verdict === 'PASS' && faults?.cardRole === 'no role (bind skipped)')
    lines.push('(c) note: the role bind was not exercised (no role on the card, so the seat skipped the TASK bind); this PASS does not cover it');
  return lines;
}
