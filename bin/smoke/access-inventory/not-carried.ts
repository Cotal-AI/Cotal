import { inventory as read, type ManualRow, type SourceAnchor } from "./map.js";

const symbol = (file: string, name: string, within?: string): SourceAnchor => ({ file, symbol: name, within });
const guard = (file: string, within: string, condition: string): SourceAnchor => ({ file, within, guard: condition });
const core = (file: string, name: string): SourceAnchor => symbol(`packages/core/src/${file}.ts`, name);
const manager = (file: string, name: string): SourceAnchor => symbol(`implementations/manager/src/${file}.ts`, name);
const runMethod = (name: string): SourceAnchor => symbol("implementations/manager/src/run-hosting.ts", name, "RunHosting");
const managerSchema = (name: string): SourceAnchor => manager("manager-service-contract", name);
const webFile = "implementations/web/src/web.ts";
const requestGuard = (condition: string): SourceAnchor => guard(webFile, "handleRequest", condition);
const web = (route: string, post = false): SourceAnchor => requestGuard(`path === ${JSON.stringify(route)}${post ? ' && req.method === "POST"' : ""}`);
const webCode = (name: string): SourceAnchor => symbol(webFile, name);
const history = (name: string): SourceAnchor => core("endpoint-history", name);
const payload = (name: string): SourceAnchor => core("endpoint-messaging", name);
const profile = (name: string): SourceAnchor => guard("packages/core/src/provision-permissions.ts", "profilePermissions", `profile === ${JSON.stringify(name)}`);
const agentContract = (name: string): SourceAnchor => core("agent-endpoint-schema", name);
const nativeContract = (name: string): SourceAnchor => core("agent-native-schema", name);
const projection = "observation: server answers: nested references, totals, cursors, errors and before and after results";
const reply = "message: correlated reply or trusted notice";
const item = (name: string, mapsTo: string, ...at: SourceAnchor[]): ManualRow => ({ item: name, mapsTo, at });

// Pin open reply bodies and non-contract paths the command census cannot infer. These anchors
// detect when a listed path disappears or moves. They do not discover new uncontracted paths.
export const notCarriedYet: ManualRow[] = [
  item("CLI channel and role completion", "none: Completions read locally declared persona values, not mesh records.",
    symbol("implementations/cli/src/commands/send.ts", "sendComplete"),
    symbol("implementations/cli/src/lib/personas.ts", "listDeclaredChannels"), symbol("implementations/cli/src/lib/personas.ts", "listDeclaredRoles")),
  item("Dashboard browser launch and session gate", "none: A local launch URL or session refusal is not a mesh record.",
    webCode("makeAuthGate"), webCode("SESSION_COOKIE"), guard(webFile, "check",
      'launchNonce && pathOf(req) === "/api/browser-launch" && req.method === "POST" && ' +
      'typeof req.headers["x-cotal-browser-launch"] === "string" && secretEquals(req.headers["x-cotal-browser-launch"], launchNonce) && ' +
      'req.headers.origin === undefined && req.headers["transfer-encoding"] === undefined && Number(req.headers["content-length"] ?? 0) === 0')),
  item("Presence native-control sequence", "none: The declaration flag and sequence contain no principal, channel or endpoint record.",
    symbol("packages/core/src/endpoint-presence.ts", "decodePresence", "EndpointPresence"),
    guard("packages/core/src/endpoint-presence.ts", "decodePresence", "p.nativeControls !== undefined")),
  item("Manager saved-session title redaction", "none: The replacement title does not name a mesh entity.",
    manager("harness-sessions", "fit"), manager("harness-sessions", "NEUTRAL_TITLE")),
  item("Named credentialed connection refusal", "none: The local target space and credential path are not a principal, channel or endpoint record.",
    symbol("packages/workspace/src/connect.ts", "rejectCredential"), symbol("packages/workspace/src/connect.ts", "reachableOrThrow")),
  item("Live message taps", projection, core("endpoint", "tap"), webCode("onTap")),
  item("Elevated all-owner event payload read", read.events, payload("eventPayloadHistory"), core("provision-permissions", "profilePermissions")),
  item("Elevated direct-message history", projection, history("dmHistory"), history("dmHistoryOf")),
  item("Manager goal result and launch results", projection, managerSchema("GOAL_RESULT_OUTPUT_SCHEMA"), managerSchema("LAUNCH_OUTPUT_SCHEMA"), core("manager-contract", "SPAWN_OUTPUT_SCHEMA")),
  item("Manager run submission status", read.runs, manager("run-hosting", "submissionStatus"), managerSchema("RUN_SUBMISSION_OUTPUT_SCHEMA")),
  item("Manager interrupt and despawn", read.seats, manager("command-dispatch", "interruptAuthorized"), manager("command-dispatch", "despawnAuthorized")),
  item("Manager turn", "message: run turn", manager("turn-relay", "serveTurnGoal")),
  item("Peer liveness probes", "none: the plane, verdict and random per-bind token identify no mesh entity.", core("endpoint-liveness", "bindLiveness"), core("liveness", "LivenessAnswer")),
  item("Contract artifacts Direct Get", projection, core("endpoint-contract-store", "fetchContractArtifact")),
  item("Manager persona catalogue and show", projection, managerSchema("LIST_PERSONAS_OUTPUT_SCHEMA"), managerSchema("SHOW_PERSONA_OUTPUT_SCHEMA")),
  item("Privileged scatter registration reads", read.describe, symbol("packages/workspace/src/control/manager.ts", "scatterManager"), symbol("packages/workspace/src/control/manager.ts", "askManagerScatterEp")),
  item("Manager turn cancellation, expiry, retry and restart notices", reply, manager("manager", "noticeSeatTurns"),
    manager("turn-relay", "serveTurnCancel"), manager("turn-relay", "sweepTurnDeadlines"), manager("turn-relay", "adoptTurnGoal"), manager("turn-relay", "runOnceSettle")),
  item("Focus and recall chat frontier", read.chatInfo, core("endpoint-consumers", "chatFrontier"),
    symbol("extensions/connector-core/src/agent-inbox.ts", "setAttention"), history("recallChannel")),
  item("Channel artifact fetch", projection, symbol("implementations/delivery/src/artifacts-endpoint.ts", "assertMayReadChannel"), core("artifacts-contract", "FETCH_BEGIN_OUTPUT")),
  item("Account storage totals", "observation: contention for one broker account's resources", core("endpoint-consumers", "storedBytes")),
  item("CLI retention summary by sender and channel", read.chatInfo, core("endpoint-subscriptions", "chatRetention"), symbol("implementations/cli/src/commands/history.ts", "readWindow")),
  item("Manager run cancellation reply", projection, managerSchema("RUN_CANCEL_OUTPUT_SCHEMA"), runMethod("cancel")),
  item("Plugin channel history create and bind", read.chat, core("plugin-channel-route", "pluginChannelStream"), core("provision-service-permissions", "pluginHistoryDeliveryRows"), history("openHistoryReader")),
  item("Event payload limit read before publish", read.payloadInfo, payload("eventPayloadLimit")),
  item("Focus recall loss check", read.chatInfo, history("chatMayHaveLost")),
  item("Governed operator, channel writer and purger profiles", projection, profile("operator"), profile("channel-writer"), profile("channel-purger")),
  item("Other user token views and caller profiles", projection, symbol("implementations/auth/src/token.ts", "USER_TOKEN_VIEWS"), profile("agent-caller"), profile("manager-caller")),
  item("Purge, backup, restore, quiescence, teardown and deployment profiles", projection, profile("purger"), profile("backup"), profile("restore"), profile("space-quiescence-reader"), profile("teardown"), profile("deployer")),
  item("Channel registry seeding and host read as a run actor", read.runRead, core("channels", "seedChannelRegistry"), core("run-driver-grants", "runMediatorGrants")),
  item("Authority refusal naming a missing renewal ancestor", read.policy, symbol("implementations/auth/src/ledger.ts", "assertWithinSpawnerGrant")),
  item("Delivery lease holder", projection, core("endpoint-delivery-lease", "readDeliveryLease"), core("lease", "DeliveryLeaseInfo")),
  item("Run answer refusal and amendments", read.runs, runMethod("answer"), runMethod("amend"), managerSchema("RUN_STATUS_OUTPUT_SCHEMA")),
  item("Prompt desk answers and late answers", reply, symbol("extensions/connector-core/src/prompt-desk.ts", "answer", "Desk"),
    symbol("extensions/connector-core/src/prompt-desk.ts", "answerWaiters"), agentContract("AGENT_PROMPT_ANSWER_OUTPUT_SCHEMA")),
  item("Turn participation reply", read.seats, managerSchema("TURN_PARTICIPATE_OUTPUT_SCHEMA"), manager("command-dispatch", "serveTurnParticipation")),
  item("Manager opaque attachment grant", "message: Manager attachment", managerSchema("ATTACH_OUTPUT_SCHEMA"), manager("terminal-input", "attachAuthorized"), core("endpoint-session", "mintSessionGrant")),
  item("Guard mismatch refusal naming the recorded caller", read.policy, core("endpoint-guard", "bindCheckpointToGoal")),
  item("DM reader fetch and acknowledgement", "message: direct send", core("provision-service-permissions", "dmReaderPermissions"), core("endpoint-consumers", "bindDmOnly")),
  item("Principal route options, sent and native controls reads", projection, agentContract("AGENT_OPTIONS_OUTPUT_SCHEMA"),
    agentContract("AGENT_SENT_OUTPUT_SCHEMA"), agentContract("AGENT_SENT_ITEM_OUTPUT_SCHEMA"), nativeContract("AGENT_NATIVE_CONTROLS_OUTPUT_SCHEMA"), nativeContract("AGENT_NATIVE_ACTION_STATE_OUTPUT_SCHEMA")),
  item("Principal route set-option, steer and native action", "message: acting command on the principal route", agentContract("AGENT_SET_OPTION_OUTPUT_SCHEMA"),
    agentContract("AGENT_STEER_OUTPUT_SCHEMA"), nativeContract("AGENT_NATIVE_ACTION_OUTPUT_SCHEMA")),
  item("Manager saved harness session catalogue", read.seats, manager("command-dispatch", "serveHarnessSessions")),
  item("Manager pending turn release", "message: run turn", manager("turn-relay", "turnPendingFor"), managerSchema("TURN_PENDING_OUTPUT_SCHEMA")),
  item("Manager unconfirmed turn reply", reply, manager("turn-relay", "serveTurnUnconfirmed")),
  item("Dashboard direct-message page and refusal", projection, web("/api/dms"), webCode("handleRequest")),
  item("Owner session composed transcript and missing payload hint", read.events, symbol("packages/workspace/src/owner-session/live-mesh.ts", "frameHistory")),
  item("Dashboard aggregate history and its rail reads", projection, web("/api/activity"), symbol("implementations/web/src/web-read.ts", "activityBackfill")),
  item("Dashboard single-channel history and refusal", projection, requestGuard('path.startsWith("/api/channels/") && path.endsWith("/history")')),
  item("Dashboard shared error body", projection, webCode("httpServer"), webCode("handleRequest")),
  item("Dashboard readiness operator ID", projection, symbol(webFile, "operatorId", "handleRequest"), requestGuard("path === WEB_READINESS_PATH")),
  item("Dashboard channel-delete reply and refusal", projection, web("/api/channel/delete", true)),
  item("Dashboard opening snapshot and live feed taps", projection, web("/feed"), webCode("onTap"), symbol("implementations/web/src/web-read.ts", "writeOpening")),
  item("Dashboard roster", read.presence, web("/api/roster"), webCode("rosterSnapshot")),
  item("Dashboard membership list", read.membershipFeed, web("/api/membership")),
  item("Dashboard channel list", read.registry, web("/api/channels")),
  item("Dashboard send resolves DM target", "message: direct send", web("/api/send", true)),
  item("Dashboard live agent-frame watch", read.events, requestGuard('path.startsWith("/api/agents/")'),
    requestGuard('(action === "watch" || action === "unwatch") && req.method === "POST"')),
  item("Dashboard per-agent events and grant hint", read.events, requestGuard('action === "events"'), symbol("implementations/web/src/web-read.ts", "agentEventsPage"), symbol("implementations/web/src/web-read.ts", "eventsGrantFor")),
  item("CLI elevated merged channel and DM history", projection, symbol("implementations/cli/src/commands/history.ts", "readWindow"), history("multiChannelHistory"), history("dmHistory")),
  item("Transfer writer exchange and profile", "none: The writer transfers one object into the manager's staging store, not to an addressed agent.", profile("transfer-writer"),
    guard("implementations/auth/src/token.ts", "validateUserToken", '(act.view === "transfer-writer") !== (act.transferWriter !== undefined)')),
  item("Manager transcript staging", "none: The claim is for a staged object; delivery to a launched seat is separate.", profile("transfer-reader"), manager("transcript-receive", "receive"),
    { file: "implementations/manager/src/command-dispatch.ts", within: "managerServiceDefs", property: "transcriptReceive" }),
  item("Manager slots and static chat session routes", projection, managerSchema("SLOTS_OUTPUT_SCHEMA"), managerSchema("CHAT_SESSION_OPEN_OUTPUT_SCHEMA"), managerSchema("CHAT_SESSION_RETIRE_OUTPUT_SCHEMA")),
  item("History oldest retained record", "observation: positions in shared streams", history("firstMatchingSeq")),
  item("Event writer re-reads last payload after lost acknowledgement", read.events, payload("publishEventPayload")),
  item("Event writer chat stream state", read.chatInfo, core("endpoint-consumers", "chatFrontier"), payload("multicastExpecting")),
  item("Delivery daemon membership and history control answer bodies", projection, core("endpoint-delivery-plane", "handleDeliveryControl"), core("endpoint-delivery-plane", "deliveryReadHistory")),
  item("Delivery admin open answer bodies", projection, core("endpoint-delivery-plane", "handleDeliveryAdmin"), core("endpoint-delivery-plane", "deliveryServedEndpoint")),
  item("Anycast take status and directed notice bodies", read.anycast, core("anycast-requests", "AnycastStatus"), core("endpoint-anycast", "serveTakes"), core("endpoint-anycast", "sendAnycastNotice")),
  item("Mention copy and notice", read.mentions, core("endpoint-delivery-plane", "fanOutMessage"), core("endpoint-anycast", "sendMentionNotice")),
  item("Dynamic exec endpoint contract", projection, symbol("implementations/cli/src/exec-endpoint/serve.ts", "serveExecEndpoint")),
  item("Run status open spec and status records", read.runs, managerSchema("RUN_STATUS_OUTPUT_SCHEMA"), runMethod("status")),
  item("Run answer values and recorded journal producer", read.runs, symbol("implementations/runtime/src/run-host.ts", "journalStepRow"), symbol("implementations/runtime/src/run-host.ts", "acceptedPauseAnswer")),
];
