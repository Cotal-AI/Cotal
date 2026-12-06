import { assertInboxConnId, channelBucket, chatStream, chatSubject, DEV_OWNER, DISPLAY_LABEL_COMMANDS, EP_CMD_RETIRE_LIFECYCLE, EpEnvelopeError,
  isIssuedCaller, isStreamNotFound, mintLifecycleUid, newIdentity, principalKey, recordsBucket, registerServingInstance,
  subjectMatches, validateChannelConfig, type EpCaller, type EpServeContext, type SecretStore } from "@cotal-ai/core";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { createAuthInstanceIdentity } from "@cotal-ai/workspace";
import type { AuthorityClientOpts } from "./authority-client.js";
import { openAuthorityClient, registrationExecutorGrants } from "./authority-client.js";
import { AUTH_SERVICE_ENDPOINT, authClusterArtifacts, authContractArtifactValues } from "./auth-service-contract.js";
import type { AuthServiceHandlers } from "./auth-service-contract.js";
import { labelPermissionDenied, labelRequestCaller, readDisplayLabelAuthority, type DisplayLabelAuthorityDeps } from "./display-label-authority.js";
import { displayLabelBucket } from "./display-label-kv.js";
import { openDisplayLabels, type DisplayLabelAuthority } from "./display-labels.js";
import { registerSelfAuthorizedInstance } from "./service-registration.js";
import { claimAuthInstanceIdentity } from "./store.js";

type Wiring = Omit<DisplayLabelAuthorityDeps, "records"> & Pick<AuthorityClientOpts, "server" | "dataAccount" | "log" | "onConnection">;

function grants(space: string, connId: string) {
  const bucket = displayLabelBucket(space), stream = `KV_${bucket}`;
  return { publish: ["$JS.API.INFO", `$JS.API.STREAM.CREATE.${stream}`, `$JS.API.STREAM.INFO.${stream}`,
    `$JS.API.STREAM.MSG.GET.${stream}`, `$KV.${bucket}.channel.>`,
    `$JS.API.STREAM.MSG.GET.KV_${channelBucket(space)}`, `$JS.API.STREAM.INFO.${chatStream(space)}`,
    `$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}`],
  subscribe: [`_INBOX_${assertInboxConnId(connId)}.>`] };
}

async function channelExists(jsm: JetStreamManager, space: string, channel: string): Promise<boolean> {
  const bucket = channelBucket(space);
  try {
    const entry = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${channel}` });
    const op = entry?.header?.get("KV-Operation");
    if (entry && !op) {
      const data: unknown = entry.json();
      if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("display labels: invalid channel registry entry");
      validateChannelConfig(data);
      return true;
    }
    if (entry && op !== "DEL" && op !== "PURGE") throw new Error("display labels: invalid channel registry entry");
  } catch (error) {
    if ((error as { code?: unknown }).code !== 10037) throw error;
  }
  try {
    const filter = chatSubject(space, "*", "*", channel);
    const { state } = await jsm.streams.info(chatStream(space), { subjects_filter: filter });
    return Object.entries(state.subjects ?? {}).some(([subject, count]) => count > 0 && subjectMatches(filter, subject));
  } catch (error) {
    if (isStreamNotFound(error)) return false;
    throw error;
  }
}

function labelHandler(deps: DisplayLabelAuthorityDeps, labels: Awaited<ReturnType<typeof openDisplayLabels>>,
  action: keyof typeof DISPLAY_LABEL_COMMANDS) {
  return async (ctx: EpServeContext) => {
    const caller = labelRequestCaller(ctx);
    const { channel, tag } = ctx.request.args as { channel: string; tag: string };
    let disposition: "executed" | "not-executed" | "unknown" = "not-executed";
    const authority: DisplayLabelAuthority = async (request, use) => {
      disposition = request.outcome ?? "not-executed";
      const access = await readDisplayLabelAuthority(deps, caller, { subject: ctx.requestSubject, channel: request.channel })
        .catch(error => { throw namedAuthorityError(error, disposition); });
      return use(access);
    };
    const operation = action === "list" ? { kind: action } : { kind: action, tag };
    if (action !== "list" && !ctx.replyFits?.({ channel, labelVersion: Number.MAX_SAFE_INTEGER, status: "unchanged" }, 16_384))
      throw new EpEnvelopeError("resource-exhausted", "The display label reply would exceed the broker limit.", undefined, "not-executed");
    const result = await labels.execute(caller, { kind: "channel", channel }, operation, authority);
    if (result.kind === "refused") throw labelRefusal(result.reason, disposition);
    if (result.kind === "listed" && !await channelExists(deps.records, deps.space, channel))
      throw new EpEnvelopeError("not-found", "That channel does not exist.", undefined, "not-executed");
    if (result.kind === "listed") {
      const access = await readDisplayLabelAuthority(deps, caller, { subject: ctx.requestSubject, channel })
        .catch(error => { throw namedAuthorityError(error, disposition); });
      if (access.mode !== "user" || !access.authenticated || !access.tags || !access.read)
        throw new EpEnvelopeError("permission-denied", labelPermissionDenied, undefined, disposition);
    }
    if (result.kind === "unknown")
      throw new EpEnvelopeError("unavailable", "The display label change could not be confirmed.", undefined, "unknown");
    if (result.kind === "conflict")
      throw new EpEnvelopeError("conflict", "Concurrent display label edits prevented the change.", undefined, "not-executed");
    if (!("version" in result)) throw new Error("display labels: invalid edit result");
    const data = { channel, labelVersion: result.version, ...(result.kind === "listed" ? { labels: result.labels } : { status: result.kind }) };
    if (!ctx.replyFits?.(data, 16_384)) throw new EpEnvelopeError("resource-exhausted", "The display label reply would exceed the broker limit.", undefined, disposition);
    return data;
  };
}

function namedAuthorityError(error: unknown, outcome: "executed" | "not-executed" | "unknown"): EpEnvelopeError {
  if (error instanceof EpEnvelopeError && error.code === "permission-denied")
    return new EpEnvelopeError("permission-denied", labelPermissionDenied, undefined, outcome);
  return new EpEnvelopeError("unavailable", "Display label authority could not be checked.", undefined, outcome);
}

function labelRefusal(reason: string, outcome: "executed" | "not-executed" | "unknown"): EpEnvelopeError {
  if (["tags-required", "authentication-required", "channel-read-required"].includes(reason))
    return new EpEnvelopeError("permission-denied", labelPermissionDenied, undefined, outcome);
  if (reason.endsWith("-limit"))
    return new EpEnvelopeError("resource-exhausted", "The channel's display label limit would be exceeded.", [{ kind: "ai.cotal.tags.channel-label-limit" }], outcome);
  if (reason.endsWith("-record") || reason === "foreign-record-kind")
    return new EpEnvelopeError("failed-precondition", `The display label record could not be read (${reason}).`, undefined, outcome);
  return new EpEnvelopeError("bad-request", `Display labels refused this request (${reason}).`, undefined, outcome);
}

export async function openDisplayLabelService(wiring: Wiring, probe?: (nc: NatsConnection) => void) {
  const client = await openAuthorityClient({ ...wiring, label: `cotal:display-labels:${wiring.space}`, grants: (id) => grants(wiring.space, id) });
  try {
    const records = await jetstreamManager(client.nc);
    const labels = await openDisplayLabels(client.nc, wiring.space);
    probe?.(client.nc);
    const deps = { ...wiring, records };
    const handlers = Object.fromEntries((Object.keys(DISPLAY_LABEL_COMMANDS) as Array<keyof typeof DISPLAY_LABEL_COMMANDS>).map(action =>
      [DISPLAY_LABEL_COMMANDS[action], labelHandler(deps, labels, action)])) as Omit<AuthServiceHandlers, "retireLifecycle">;
    const view = async (caller: EpCaller) => {
      const commands: string[] = [EP_CMD_RETIRE_LIFECYCLE];
      if (isIssuedCaller(caller)) {
        const access = await readDisplayLabelAuthority(deps, caller).catch(() => undefined);
        if (access?.mode === "user" && access.tags) commands.push(...Object.values(DISPLAY_LABEL_COMMANDS));
      }
      return { commands };
    };
    return { handlers, view, close: client.close };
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
