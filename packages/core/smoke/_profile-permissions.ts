/**
 * The permission objects of EVERY provisioned profile, one representative mint each, shared by the
 * smokes that walk the whole profile set: `eps-grant-sweep` (which asks what a credential can reach
 * on a session rail) and `display-label-census-auth` (which asks what it can reach on a space's
 * display label stream). The table is keyed `Record<Profile, …>`, so the compiler refuses a missing
 * profile where it is typechecked, and both smokes also prove at runtime that the key set is exactly
 * the profile set of `CREDENTIAL_LIFETIMES`.
 *
 * `endpoint-serve` is unconstructible through `permissionsFor` by design (its rows are emitted only by
 * `mintCreds` behind the §13.1 issuance fence), so it is built through the row builder the mint calls.
 */
import { permissionsFor, epServeGrantRows, sessionTransferActor, DEV_OWNER, type Profile } from "@cotal-ai/core";

export const SWEEP_SPACE = "epssweep";
export const SWEEP_ENDPOINT = "manager";
export const SWEEP_EPOCH = 7;
/** The one session a per-session credential is minted for. */
export const SWEEP_MINE = "s".repeat(26);
/** A DIFFERENT live session on the same endpoint and epoch. */
export const SWEEP_FOREIGN = "f".repeat(26);
export const SWEEP_UID = "u".repeat(26);
export const SWEEP_IID = "i".repeat(26);
/** The holder's incarnation uid rides the MINT PRINCIPAL: the agent baseline and the operator
 *  instruments carry lifecycle-keyed ep caller rows, and their mint refuses without it. */
export const SWEEP_PRINCIPAL = { owner: DEV_OWNER, actor: "sweep", connId: "conn0123456789abcdef", lifecycleUid: SWEEP_UID };

/** One minted permission object. `recorded` marks the ones whose bytes the main-parity fixture pins. */
export interface ProfileMint { name: string; permissions: Record<string, unknown>; recorded: boolean }

const SPACE = SWEEP_SPACE, EP = SWEEP_ENDPOINT, EPOCH = SWEEP_EPOCH, MINE = SWEEP_MINE, UID = SWEEP_UID, IID = SWEEP_IID, pr = SWEEP_PRINCIPAL;

const via = (profile: Profile, opts: Record<string, unknown> = {}) => (): ProfileMint[] => [
  { name: profile, permissions: permissionsFor(profile, SPACE, pr, { ...opts, pluginChannelsEnabled: false } as never), recorded: true },
];
const viaEnvironment = (profile: Profile, actor: string) => (): ProfileMint[] => {
  const owner = `u_${"a".repeat(26)}`;
  return [{
    name: profile,
    recorded: true,
    permissions: permissionsFor(profile, SPACE, { ...pr, owner, actor }, {
      pluginChannelsEnabled: false,
      environmentManager: { owner, instanceId: IID, lifecycleUid: UID,
        authorityEndpoint: "test.example.environment", authorityInstanceId: IID,
        expiresAt: Math.floor(Date.now() / 1000) + 240 },
    } as never),
  }];
};

/** How each profile's permission objects are produced. Every entry is a REPRESENTATIVE mint: the
 *  per-session profiles are pinned to `MINE`, so a row that reaches a foreign session is a genuine leak. */
export const PROFILE_MINTS: Record<Profile, () => ProfileMint[]> = {
  agent: via("agent", { allowSubscribe: ["general", "ops.>", ["ext", "linear", "inbox"].join(".")], allowPublish: ["general", ["ext", "linear", "inbox"].join(".")] }),
  observer: via("observer"),
  admin: via("admin"),
  supervisor: via("supervisor"),
  "manager-caller": via("manager-caller", { managerInstanceId: IID, capabilities: ["spawn", "run", "admin"] }),
  "remote-manager": () => [`manager_${IID}`, `manager_exec_${IID}`].map((actor) => ({
    name: actor,
    recorded: true,
    permissions: permissionsFor("remote-manager", SPACE,
      { ...pr, actor }, { remoteManager: { instanceId: IID, owner: DEV_OWNER, actor }, pluginChannelsEnabled: false } as never),
  })),
  "environment-bootstrap": viaEnvironment("environment-bootstrap", `manager_bootstrap_${IID}`),
  "environment-manager-supervisor": viaEnvironment("environment-manager-supervisor", `manager_${IID}`),
  "environment-manager-executor": viaEnvironment("environment-manager-executor", `manager_exec_${IID}`),
  "environment-manager-goal-writer": viaEnvironment("environment-manager-goal-writer", `manager_goal_${IID}`),
  provisioner: via("provisioner"),
  deprovisioner: via("deprovisioner", { deprovisionTarget: { principal: `${DEV_OWNER}.worker`, lifecycleUid: UID } }),
  "boundary-pauser": via("boundary-pauser", { boundaryTarget: { principal: `${DEV_OWNER}.worker`, lifecycleUid: UID } }),
  "retirement-requester": via("retirement-requester", { retirementRequester: { owner: DEV_OWNER, actor: "manager", uid: UID, target: { owner: DEV_OWNER, actor: "worker", lifecycleUid: UID } } }),
  "presence-keeper": via("presence-keeper", { presenceKeeper: { owner: DEV_OWNER, actor: "worker", lifecycleUid: UID } }),
  "lifecycle-executor": via("lifecycle-executor", { lifecycleExecutor: { owner: DEV_OWNER, actor: "worker", lifecycleUid: UID, alias: "worker" } }),
  "endpoint-serve-executor": via("endpoint-serve-executor", { endpointServeExecutor: { endpoint: EP, instanceId: IID } }),
  operator: via("operator"),
  purger: via("purger"),
  backup: via("backup", { backup: { operation: "inspect", selection: "full" } }),
  restore: via("restore", { restore: { operation: "initiate", stream: `CHAT_${SPACE}` } }),
  delivery: via("delivery"),
  "membership-rw": via("membership-rw"),
  "space-quiescence-reader": via("space-quiescence-reader"),
  probe: via("probe"),
  "channel-writer": via("channel-writer"),
  "channel-purger": via("channel-purger"),
  "static-label-purger": via("static-label-purger"),
  "display-label-history-reader": via("display-label-history-reader"),
  teardown: via("teardown"),
  "membership-store-recreate": via("membership-store-recreate"),
  "issued-store-recreate": via("issued-store-recreate"),
  "control-caller-privileged": via("control-caller-privileged"),
  "control-caller-admin": via("control-caller-admin"),
  deployer: via("deployer"),
  "agent-caller": via("agent-caller"),
  "file-sharer": via("file-sharer"),
  "session-transfer": () => (["in", "out"] as const).map((side) => ({ name: `session-transfer/${side}`, recorded: false,
    permissions: permissionsFor("session-transfer", SPACE, { ...pr, actor: sessionTransferActor("0".repeat(32), side) }, {}) })),
  "endpoint-serve": () => {
    const g = epServeGrantRows(SPACE, { endpoint: EP, instanceId: IID, epoch: EPOCH, ephemeralCommands: ["ps", "attach"] });
    return [{ name: "endpoint-serve", recorded: false, permissions: { pub: { allow: g.pub }, sub: { allow: g.sub } } }];
  },
  "goal-writer": via("goal-writer", { goalWriter: { endpoint: EP } }),
  "session-caller": via("session-caller", { sessionCaller: { endpoint: EP, sessionId: MINE, epoch: EPOCH } }),
  "dm-reader": via("dm-reader"),
  "session-ledger": via("session-ledger", { sessionLedger: { instanceId: IID } }),
  "session-serving": via("session-serving", { sessionServing: { endpoint: EP, sessionId: MINE, epoch: EPOCH } }),
  "run-driver": via("run-driver", { runDriver: { endpoint: EP, runId: "run-sweep", takeoverId: "tk000001", instanceId: IID, epoch: EPOCH } }),
  "run-mediator": via("run-mediator", { runMediator: { endpoint: EP, runId: "run-sweep", takeoverId: "tk000003", instanceId: IID, epoch: EPOCH } }),
  "run-operator": via("run-operator", { runOperator: { endpoint: EP, runId: "run-sweep", takeoverId: "tk000002" } }),
  "endpoint-evictor": via("endpoint-evictor"),
  issuer: via("issuer"),
  "registry-reader": via("registry-reader"),
  "run-admitter": via("run-admitter", { runAdmitter: { endpoint: EP, runId: "run-sweep" } }),
  "run-channel-reader": via("run-channel-reader", { runChannelReader: { stream: `CHAT_${SPACE}`, consumer: `wfr_${"0".repeat(32)}`, subject: `cotal.${SPACE}.chat.*.*.sweep` } }),
  "transfer-writer": via("transfer-writer", { transferWriter: { instanceId: IID, hex: "0".repeat(64) } }),
  "transfer-reader": via("transfer-reader", { transferReader: { instanceId: IID } }),
  "artifact-data": via("artifact-data"),
  "artifact-sweeper": via("artifact-sweeper"),
};
