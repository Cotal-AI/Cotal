import { assertInboxConnId, channelBucket, chatStream, DEV_OWNER, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY, DISPLAY_LABEL_PURGE, DISPLAY_LABEL_RESTORED_READ_ONLY_DETAIL, EpEnvelopeError,
  DISPLAY_LABEL_KEY_PREFIX, displayLabelBucket, displayLabelStream, mintLifecycleUid, newIdentity, principalKey, recordsBucket, registerServingInstance,
  type EpServeContext, type SecretStore } from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { createAuthInstanceIdentity } from "@cotal-ai/workspace";
import type { AuthorityClientOpts } from "./authority-client.js";
import { openAuthorityClient, registrationExecutorGrants } from "./authority-client.js";
import { AUTH_SERVICE_ENDPOINT, authClusterArtifacts, authContractArtifactValues } from "./auth-service-contract.js";
import type { AuthServiceHandlers } from "./auth-service-contract.js";
import { assertLabelsOn, labelPermissionDenied, labelRefusalText, labelRequestCaller, readDisplayLabelAuthority, type DisplayLabelAuthorityDeps } from "./display-label-authority.js";
import { channelExists, labelChannelNotFound, labelListHandler, labelReadFailure } from "./display-label-list.js";
import { labelPurgeHandler } from "./display-label-purge.js";
import { openDisplayLabels, type DisplayLabelAuthority } from "./display-labels.js";
import { registerSelfAuthorizedInstance } from "./service-registration.js";
import { claimAuthInstanceIdentity } from "./store.js";

type Wiring = Omit<DisplayLabelAuthorityDeps, "records"> & Pick<AuthorityClientOpts, "server" | "dataAccount" | "log" | "onConnection">;

export function displayLabelStoreGrants(space: string, connId: string) {
  const bucket = displayLabelBucket(space), stream = displayLabelStream(space);
  return { publish: ["$JS.API.INFO", `$JS.API.STREAM.CREATE.${stream}`, `$JS.API.STREAM.INFO.${stream}`,
    `$JS.API.STREAM.MSG.GET.${stream}`, `$KV.${bucket}.${DISPLAY_LABEL_KEY_PREFIX}>`,
    `$JS.API.STREAM.MSG.GET.KV_${channelBucket(space)}`, `$JS.API.STREAM.INFO.${chatStream(space)}`,
    `$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}`],
  subscribe: [`_INBOX_${assertInboxConnId(connId)}.>`] };
}

function labelHandler(deps: DisplayLabelAuthorityDeps, labels: Awaited<ReturnType<typeof openDisplayLabels>>,
  action: "add" | "remove" | "set" | "claim") {
  return async (ctx: EpServeContext) => {
    const caller = labelRequestCaller(ctx);
    const { channel, tag } = ctx.request.args as { channel: string; tag: string };
    let disposition: "executed" | "not-executed" | "unknown" = "not-executed";
    const authority: DisplayLabelAuthority = async (request, use) => {
      disposition = request.outcome ?? "not-executed";
      const access = await readDisplayLabelAuthority(deps, caller, { subject: ctx.requestSubject, channel: request.channel })
        .catch(error => { throw namedAuthorityError(error, disposition); });
      if (request.phase !== "release" && access.tags && access.read !== null) assertLabelsOn(deps);
      return use(access);
    };
    if (!ctx.replyFits?.({ channel, labelVersion: Number.MAX_SAFE_INTEGER, status: "unchanged" }, 16_384))
      throw new EpEnvelopeError("resource-exhausted", "The display label reply would exceed the broker limit.", undefined, "not-executed");
    const result = await labels.execute(caller, { kind: "channel", channel }, { kind: action, tag }, authority,
      name => channelExists(deps.records, deps.space, name));
    if (result.kind === "refused") throw labelRefusal(result.reason, disposition, channel);
    if (result.kind === "unknown")
      throw new EpEnvelopeError("unavailable", "The display label change could not be confirmed. Do not retry this edit automatically. A caller with list access can check the current labels.", undefined, "unknown");
    if (result.kind === "conflict")
      throw new EpEnvelopeError("conflict", "Concurrent display label edits prevented the change.", undefined, "not-executed");
    if (!("version" in result)) throw new Error("display labels: invalid edit result");
    const data = { channel, labelVersion: result.version, status: result.kind, ...(result.kind === "taken" ? { held: result.held } : {}) };
    if (!ctx.replyFits?.(data, 16_384)) throw new EpEnvelopeError("resource-exhausted", "The display label reply would exceed the broker limit.", undefined, disposition);
    return data;
  };
}

function namedAuthorityError(error: unknown, outcome: "executed" | "not-executed" | "unknown"): EpEnvelopeError {
  if (error instanceof EpEnvelopeError && error.code === "permission-denied")
    return new EpEnvelopeError("permission-denied", labelRefusalText(error), undefined, outcome);
  return new EpEnvelopeError("unavailable", "Display label authority could not be checked.", undefined, outcome);
}

function labelRefusal(reason: string, outcome: "executed" | "not-executed" | "unknown", channel: string): EpEnvelopeError {
  if (["tags-required", "authentication-required", "channel-read-required"].includes(reason))
    return new EpEnvelopeError("permission-denied", labelPermissionDenied, undefined, outcome);
  if (reason === "channel-not-found") return labelChannelNotFound();
  if (reason === "channel-discovery-failed" || reason === "label-read-failed") return labelReadFailure();
  if (reason === "restored-read-only")
    return new EpEnvelopeError("failed-precondition", "Display labels are read-only in this restored space.", [{ kind: DISPLAY_LABEL_RESTORED_READ_ONLY_DETAIL }], "not-executed");
  if (reason.endsWith("-limit"))
    return new EpEnvelopeError("resource-exhausted", "The channel's display label limit would be exceeded.", [{ kind: "ai.cotal.tags.channel-label-limit" }], outcome);
  if (reason.endsWith("-record") || reason === "foreign-record-kind")
    return new EpEnvelopeError("failed-precondition", `The display label record for #${channel} could not be read.`, undefined, outcome);
  return new EpEnvelopeError("bad-request", `Display labels refused this request (${reason}).`, undefined, outcome);
}

export async function openDisplayLabelService(wiring: Wiring, probe?: (nc: NatsConnection) => void) {
  const client = await openAuthorityClient({ ...wiring, label: `cotal:display-labels:${wiring.space}`, grants: (id) => displayLabelStoreGrants(wiring.space, id) });
  try {
    const records = await jetstreamManager(client.nc);
    const labels = await openDisplayLabels(client.nc, wiring.space);
    probe?.(client.nc);
    const deps = { ...wiring, records };
    const handlers: Omit<AuthServiceHandlers, "retireLifecycle"> = {
      [DISPLAY_LABEL_COMMANDS.add]: labelHandler(deps, labels, "add"),
      [DISPLAY_LABEL_COMMANDS.remove]: labelHandler(deps, labels, "remove"),
      [DISPLAY_LABEL_COMMANDS.set]: labelHandler(deps, labels, "set"),
      [DISPLAY_LABEL_COMMANDS.claim]: labelHandler(deps, labels, "claim"),
      [DISPLAY_LABEL_COMMANDS.list]: labelListHandler(deps, labels, false),
      [DISPLAY_LABEL_LIST_MANY]: labelListHandler(deps, labels, true),
      [DISPLAY_LABEL_PURGE]: labelPurgeHandler(deps, client.nc),
    };
    return { handlers, close: client.close, closeClass: client.closeClass };
  } catch (error) { await client.close(); throw error; }
}

export async function registerAuthSurface(wiring: Pick<Wiring, "space" | "server" | "dataAccount" | "onConnection" | "log">,
  identityRoot: string, identityStore: SecretStore | undefined) {
  const { space } = wiring;
  const mint = () => ({ instanceId: mintLifecycleUid(), serveIdentity: newIdentity() });
  const identity = identityStore ? await claimAuthInstanceIdentity(identityStore, space, identityRoot, mint)
    : createAuthInstanceIdentity(identityRoot, space, mint);
  const instanceId = identity.instanceId;
  const artifacts = authClusterArtifacts();
  const client = await openAuthorityClient({ ...wiring, label: `cotal:auth-registration:${space}`,
    grants: (id) => registrationExecutorGrants(space, id, AUTH_SERVICE_ENDPOINT, instanceId) });
  try {
    return await registerSelfAuthorizedInstance(client.nc, {
      space, endpoint: AUTH_SERVICE_ENDPOINT, instanceId, principal: principalKey(DEV_OWNER, identity.serveIdentity.id).key,
      clusterDigest: artifacts.closureDigest, artifacts: [...authContractArtifactValues(), artifacts.document, artifacts.manifest],
    }, registerServingInstance);
  } finally { await client.close(); }
}
