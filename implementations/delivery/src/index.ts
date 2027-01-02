/**
 * `@cotal-ai/delivery` — the server-side Plane-3 delivery daemon, as a self-registering `deliver`
 * command. Importing this package registers `deliver` into the core `Registry`; the `cotal` binary
 * (composition root) pulls it in alongside `@cotal-ai/manager`. Structurally parallel to the manager:
 * a distinct long-lived infra role with its own scoped cred profile and lifecycle. It NEVER imports
 * `@cotal-ai/manager` or `@cotal-ai/cli` (one-way tiering).
 *
 * @module index
 */
import { deprecatedDaemonEntry, deprecatedDaemonEntrySummary, jsonFlag, warnDeprecatedDaemonEntry } from "@cotal-ai/workspace";
import { feedbackIntakePreset, feedbackIntakeProcess, runNativeFeedbackIntake, validateNativeIntakeArguments } from "./feedback-intake-service.js";
import { registry, type Command, type Extension } from "@cotal-ai/core";
import { DELIVERY_CREDS_KIND, deliveryCredsKey, openDeliveryLane, runDelivery, startDeliveryService, type DeliveryLane, type DeliveryLaneOptions, type DeliveryLog, type DeliveryNativeConnection, type DeliveryServiceHandle } from "./delivery.js";
import { assertUninjectedCredsSharesCwdRoot, reloadStoreIdentityFromCredsPath, reloadStoreIdentityOf } from "./delivery-creds.js";
import { runFeedbackIntake } from "./feedback-intake.js";
import { runDeliveryHost } from "./delivery-host.js";
import { deliveryPreset, deliveryService, nativeDeliveryCommand } from "./delivery-service.js";
import { runPending } from "./pending.js";
import { pendingFlags, pendingView, validatePendingArguments } from "./pending-view.js";

const deliveryCommands: Command[] = [
  {
    kind: "command", name: "pending", group: "Messaging",
    summary: "read one exact DM durable's native counts and bounded candidate IDs without acknowledging messages",
    positionals: "<agent>", usage: "cotal pending <agent> [--durable <exact-dm-durable>] [--limit <1..100>] [--space <s>] [--server <url>] [--creds <private-file>] [--json|--plain]",
    flags: pendingFlags, outputs: ["json", "plain"], reads: true, prepareMeshTarget: false,
    validate: validatePendingArguments, run: pendingView,
    examples: [{ command: "cotal pending <agent>", note: "count the DMs waiting for an agent, unread" }, { command: "cotal pending <agent> --json", note: "the same as one JSON document" }],
  },
  {
    kind: "command",
    // The delivery daemon `up` launches. `deliver` is the same entry for persisted callers, plus the
    // deprecation warning; help and completion list neither.
    name: "__daemon-deliver",
    hidden: true,
    group: "Manager",
    summary:
      "run the delivery daemon — the server-side Plane-3 durable backstop [--space <s>] [--server <url>] [--creds <file>] (auth mode only; N=1); or one lane per space from one process with --spaces <manifest> --server <url>; or `deliver pending <name>` to inspect a recipient's held DMs",
    positionals: "[pending <name> [--limit <n>] [--durable <name>]]",
    subcommands: [{ name: "pending", hidden: true, reads: true, summary: "inspect a recipient's held DMs",
      outputs: ["json"], flagNames: ["space", "server", "creds", "limit", "durable", "json"] }],
    flags: [
      { name: "space", type: "string", value: "<s>", description: "space to serve (required; the scoped cred doesn't encode it)" },
      { name: "spaces", type: "string", value: "<manifest>", description: "serve every space in this JSON manifest from one process, one delivery lane each, all on --server (replaces --space)" },
      { name: "server", type: "string", value: "<url>", description: "broker URL (default: the broker recorded for --space, else the local mesh)" },
      { name: "tls", type: "boolean", description: "REQUIRE TLS to the broker - refuse to connect if it is not offered" },
      { name: "creds", type: "string", value: "<file>", description: "pre-minted scoped delivery cred, or (with `pending`) an admin cred" },
      { name: "root", type: "string", value: "<dir>", description: "workspace root holding .cotal/ (default: the nearest .cotal/ above the working directory; none is refused)" },
      { name: "shard", type: "string", value: "<n>", description: "shard index (N=1 only; non-zero is rejected)" },
      { name: "shards", type: "string", value: "<n>", description: "shard count (N=1 only; >1 is rejected)" },
      { name: "dev-mint", type: "boolean", description: "standalone dev: mint a scoped delivery cred from the local signer" },
      { name: "serve", type: "string", value: "<endpoints>", description: "also serve these endpoints (comma-separated), each bound once the signer holder registers it and asks the daemon to adopt its credential; not given means none" },
      { name: "limit", type: "string", value: "<n>", description: "pending: max recent candidate ids to print (default 20)" },
      { name: "durable", type: "string", value: "<name>", description: "pending: read this exact DM durable (a live read's printed name) instead of resolving <name>" },
      { ...jsonFlag, description: "pending: use the `cotal pending` JSON receipt, including candidates and refusals" },
    ],
    prepareMeshTarget: false,
    run: (args) => {
      if (args.values.spaces !== undefined) return runDeliveryHost(args);
      if (args.positionals[0] !== "pending") return runDelivery(args);
      if (args.values.json) return pendingView({ ...args, positionals: args.positionals.slice(1) }, "deliver");
      return runPending(args);
    },
  },
  {
    kind: "command",
    name: "feedback-intake",
    group: "Manager",
    summary:
      "run the self-hosted feedback intake server — --keys <keys.json> [--port <n>] [--store <file>]",
    flags: [
      { name: "host", type: "string", value: "<addr>", description: "bind address (default: 127.0.0.1)" },
      { name: "port", type: "string", value: "<n>", description: "listen port (default: 8787)" },
      { name: "keys", type: "string", value: "<file>", description: "feedback keys file (required) — { keys: [{ key, tester, name? }] }" },
      { name: "store", type: "string", value: "<file>", description: "append records here (default: .cotal/feedback/feedback.jsonl)" },
      { name: "space", type: "string", value: "<s>", description: "space to announce feedback into (default: beta-feedback)" },
      { name: "channel", type: "string", value: "<name>", description: "channel to multicast feedback to (default: feedback)" },
      { name: "server", type: "string", value: "<url>", description: "broker URL (default: the broker --space is registered at)" },
      { name: "creds", type: "string", value: "<file>", description: "scoped feedback-intake NATS cred (required)" },
      { name: "max-bytes", type: "string", value: "<n>", description: "max request body size in bytes (default: 65536)" },
      { name: "rate-limit", type: "string", value: "<n>", description: "max requests per tester per minute (default: 30)" },
    ],
    prepareMeshTarget: false,
    run: (args) => {
      warnDeprecatedDaemonEntry("feedback-intake");
      return runFeedbackIntake(args);
    },
  },
];

const intake = deliveryCommands.find((command) => command.name === "feedback-intake")!;
const nativeIntakeFlags = intake.flags ?? [];
const nativeIntake: Command = {
  kind: "command", name: "__service-feedback-intake", hidden: true,
  summary: "native child for a controller-owned intake service", prepareMeshTarget: false,
  flags: [...nativeIntakeFlags,
    { name: "root", type: "string", value: "<root>" }, { name: "tls", type: "boolean" },
    { name: "service-instance", type: "string", value: "<full-id>" },
    { name: "service-request", type: "string", value: "<full-id>" },
    { name: "ready-file", type: "string", value: "<private-path>" },
  ],
  validate: validateNativeIntakeArguments, run: runNativeFeedbackIntake,
};
// The deprecated entries keep their pre-cut parsers and runners for persisted callers, hidden from
// help: `feedback-intake` as declared, `deliver` as its daemon twin plus the warning.
const commands = deliveryCommands.map((command): Command => command === intake ? { ...command, hidden: true, summary: deprecatedDaemonEntrySummary("feedback-intake", command.summary) } : command);
const daemonDeliver = deliveryCommands.find((command) => command.name === "__daemon-deliver")!;
const deliver = deprecatedDaemonEntry("deliver", daemonDeliver, (args) => args.positionals[0] === "pending" ? "deliver pending" : "deliver");
// The binary can load `service-adapter.ts` first and this module later. The entries registered then are these same
// objects and stay as they are. One batch holds the others named here, so a name that is taken leaves none of
// those behind. The artifact store registers itself when its module loads, before this batch.
const registered = new Set<Extension>(registry.all());
registry.register(...[...commands, deliver, nativeIntake, feedbackIntakePreset, feedbackIntakeProcess, nativeDeliveryCommand, deliveryPreset, deliveryService].filter((entry) => !registered.has(entry)));

export { assertUninjectedCredsSharesCwdRoot, DELIVERY_CREDS_KIND, deliveryCredsKey, openDeliveryLane, reloadStoreIdentityFromCredsPath, reloadStoreIdentityOf, runDelivery, startDeliveryService, type DeliveryLane, type DeliveryLaneOptions, type DeliveryLog, type DeliveryNativeConnection, type DeliveryServiceHandle };
export type { ArtifactGrantReader } from "./served-endpoints.js";
export { deliveryLaneSettings, parseDeliveryHostManifest, runDeliveryHost, type DeliveryLaneSettings } from "./delivery-host.js";
export { hostKickAuthority, type KickAuthority, type KickRequest } from "./kick-authority.js";
export { retainedBrokerSeed, type RetainedBrokerSeed } from "./sys-creds.js";
export { runFeedbackIntake };
export type { LiveArtifactIngress } from "./live-artifact-ingress.js";
