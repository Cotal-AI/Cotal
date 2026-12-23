/**
 * The Manager's credentials that are minted without the plugin channel mode hold no right to post to
 * or read a channel. Each is minted with the options its issuing sites pass, and its rows are read
 * against both rails a space can use: chat, where every channel lives while plugin channels are off,
 * and the plugin rail beside it while they are on. None of these mints reads the space's record, so
 * one credential stands for both settings.
 *
 * Posting is a publish on a channel subject. Reading is a subscription to one, or a message read or
 * consumer on the chat, plugin or delivery stream. Stream metadata, purge and consumer removal are
 * neither. The provisioner is not judged here: it is the short-lived onboarding exception.
 *
 * `endpoint-serve` is judged from the row builder its fenced mint calls.
 * Run with: pnpm smoke:manager-credential-channel-access
 */
import {
  chatStream,
  chatWildcard,
  createSpaceAuth,
  credsClaims,
  dlvStream,
  epServeGrantRows,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  patternsOverlap,
  pluginChannelStream,
  subjectPatternCovers,
  PLUGIN_CHANNEL_ROOT,
  DEV_OWNER,
  type MintOpts,
  type Profile,
} from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const space = "channel-access-cells";
const auth = await createSpaceAuth(space);
const uid = mintLifecycleUid();
const instanceId = mintLifecycleUid();

const rails = [chatWildcard(space), chatWildcard(space).replace(/\.chat\.>$/, `.${PLUGIN_CHANNEL_ROOT}.>`), chatWildcard(space).replace(/\.chat\.>$/, ".dlv.>")];
const reads = [chatStream(space), pluginChannelStream(space), dlvStream(space)].flatMap((stream) => [
  `$JS.API.STREAM.MSG.GET.${stream}`, `$JS.API.DIRECT.GET.${stream}`, `$JS.API.DIRECT.GET.${stream}.>`,
  `$JS.API.CONSUMER.CREATE.${stream}`, `$JS.API.CONSUMER.CREATE.${stream}.>`,
  `$JS.API.CONSUMER.DURABLE.CREATE.${stream}.>`, `$JS.API.CONSUMER.MSG.NEXT.${stream}.>`,
]);
type Direction = { allow?: string[]; deny?: string[] };
type Rows = { pub?: Direction; sub?: Direction };
/** The allow rows that reach a target and no deny row covers whole. An absent allow list is all. */
const reaching = (rows: Direction | undefined, targets: string[]) => (rows?.allow ?? [">"]).filter((row) =>
  targets.some((target) => patternsOverlap(row, target)) && !(rows?.deny ?? []).some((deny) => subjectPatternCovers(deny, row)));
const channelRights = (rows: Rows) => [
  ...reaching(rows.pub, [...rails, ...reads]).map((row) => `pub ${row}`),
  ...reaching(rows.sub, rails).map((row) => `sub ${row}`),
];
const rowsOf = async (profile: Profile, opts: MintOpts = {}) =>
  (credsClaims(await mintCreds(auth, newIdentity(), profile, opts)) as unknown as { nats: Rows }).nats;

/** The control every cell carries: the same reader finds rights on a seat that holds channels. */
const seat = channelRights(await rowsOf("agent", {
  lifecycleUid: uid, pluginChannelsEnabled: true,
  allowSubscribe: ["review", "ext.fixture.issue"], allowPublish: ["review", "ext.fixture.issue"],
}));
const controlled = seat.some((row) => row.startsWith("pub ")) && seat.some((row) => row.startsWith("sub "))
  && seat.some((row) => row.includes(pluginChannelStream(space)));

const holdsNone = (sites: string, profile: string, rows: Rows) => {
  const found = channelRights(rows);
  check(`arm (ii) ${profile}: no right to post to or read a channel (${sites})`, controlled && found.length === 0, { found, control: seat.length });
};

const expiresAt = Math.floor(Date.now() / 1000) + 300;
const session = { endpoint: "manager", sessionId: "s".repeat(26), epoch: 1 };
const run = { endpoint: "manager", runId: "run-cells", takeoverId: "tk000001", instanceId, epoch: 1 };
const worker = { owner: DEV_OWNER, actor: "worker", lifecycleUid: uid };
const mints: [string, Profile, MintOpts?][] = [
  ["boot.ts supervisor; CHAT metadata only", "supervisor"],
  ["broker-transport.ts withIssuer", "issuer"],
  ["broker-transport.ts withLifecycleExecutor", "lifecycle-executor", { lifecycleExecutor: { ...worker, alias: "worker" } }],
  ["broker-transport.ts withTransferReader", "transfer-reader", { transferReader: { instanceId } }],
  ["broker-transport.ts, commands.ts, operator-deregister.ts", "endpoint-serve-executor", { endpointServeExecutor: { endpoint: "manager", instanceId } }],
  ["goal-writer.ts", "goal-writer", { goalWriter: { endpoint: "manager" } }],
  ["serve-plane.ts session ledger", "session-ledger", { sessionLedger: { instanceId } }],
  ["serve-plane.ts session serving", "session-serving", { sessionServing: session, expiresAt }],
  ["terminal-input.ts", "session-caller", { sessionCaller: session, expiresAt }],
  ["run-hosting.ts admission", "run-admitter", { runAdmitter: { endpoint: "manager", runId: "run-cells" } }],
  ["run-hosting.ts drive and renewal", "run-driver", { runDriver: run }],
  ["run-hosting.ts operator", "run-operator", { runOperator: { endpoint: "manager", runId: "run-cells", takeoverId: "tk000002" } }],
  ["presence-keeper.ts", "presence-keeper", { presenceKeeper: worker }],
  ["retirement.ts request", "retirement-requester", { retirementRequester: { owner: DEV_OWNER, actor: "manager", uid, target: worker } }],
  ["retirement.ts and seat-stop.ts teardown", "deprovisioner", { deprovisionTarget: { principal: `${DEV_OWNER}.worker`, lifecycleUid: uid, memberChannels: ["review"] } }],
  ["seat-stop.ts history purge", "purger"],
  ["operator-deregister.ts, manager-set-command.ts, service-observation.ts", "control-caller-privileged", { lifecycleUid: uid }],
  ["manager-set-command.ts", "control-caller-admin", { lifecycleUid: uid }],
  ["workspace eviction, liveness and daemon adoption", "endpoint-evictor"],
  ["workspace preflight", "probe"],
  ["daemon endpoint bootstrap", "artifact-data"],
  ["daemon endpoint bootstrap", "artifact-sweeper"],
  ["workspace daemon credential renewal", "membership-rw"],
];
for (const [sites, profile, opts] of mints) holdsNone(sites, profile, await rowsOf(profile, opts));

const serve = epServeGrantRows(space, { endpoint: "manager", instanceId, epoch: 1, ephemeralCommands: ["ps", "attach"] });
holdsNone("serve-plane.ts, credential-renewal.ts, daemon endpoint registration", "endpoint-serve", { pub: { allow: serve.pub }, sub: { allow: serve.sub } });

finish();
