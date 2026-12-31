import {
  CHECKED_ENDPOINT_INGRESS, credRowKey, epAuthBucket, epRequestGrantRows, EpEnvelopeError, epRequestSubject, hasStoredOrigin, isIssuedCaller, issuedPermitsSubject,
  parseActorLedgerSource, parseEpSubject, principalKey, statedPublisherConnection, type CheckedEndpointCaller, type HeldIssuerSession, type StatedPublisherConnection,
} from "@cotal-ai/core";
import type { Msg } from "@nats-io/transport-node";
import { hasCheckedEndpointConnection } from "./checked-endpoint-connection.js";
import { authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import { ledgerActorSourceIsLive } from "./ledger.js";
import { readLifecycleHeadForOperation, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";

export const checkedEndpointRefused = () => new EpEnvelopeError("not-found", "No checked endpoint command is available for that instance.", undefined, "not-executed");

export function checkedPublisher(space: string, account: string, msg: Msg) {
  if (hasStoredOrigin(msg.headers)) return;
  const parsed = parseEpSubject(msg.subject);
  if (parsed?.plane !== "request" || parsed.route !== "one" || parsed.target !== null || !isIssuedCaller(parsed.caller) ||
      parsed.endpoint !== CHECKED_ENDPOINT_INGRESS.endpoint || parsed.command !== CHECKED_ENDPOINT_INGRESS.command) return;
  if (msg.subject !== epRequestSubject(space, { ...CHECKED_ENDPOINT_INGRESS, caller: parsed.caller, nonce: parsed.nonce, route: { mode: "one" } })) return;
  const publisher = statedPublisherConnection(msg.headers, account);
  if (!publisher || publisher.serverName.length > 256 || publisher.principal !== principalKey(parsed.caller.owner, parsed.caller.actor).key) return;
  return { parsed, publisher, caller: parsed.caller };
}

export function checkedEndpointCallerAuthority(opts: {
  space: string; account: string; dir: string; registry: LifecycleRegistry; reader(): ConnectReader; issuer: HeldIssuerSession;
  serverIdFor(publisher: StatedPublisherConnection): Promise<string | undefined>; assertOpen(): void;
}) {
  const { space, account, registry, issuer } = opts;
  const { jsm } = registryStores(registry);
  const actorIsLive = ledgerActorSourceIsLive(opts.dir);

  async function currentCredential(caller: CheckedEndpointCaller["caller"]): Promise<string> {
    opts.assertOpen();
    const head = await readLifecycleHeadForOperation(registry, caller.owner, caller.actor);
    if (head?.mapping.state !== "active" || head.mapping.lifecycleUid !== caller.uid || !head.mapping.currentCredentialId)
      throw checkedEndpointRefused();
    return head.mapping.currentCredentialId;
  }

  async function recheck(bound: CheckedEndpointCaller): Promise<void> {
    const { caller, credentialId } = bound;
    if (bound.space !== space || bound.account !== account || await currentCredential(caller) !== credentialId ||
        !await hasCheckedEndpointConnection(jsm, bound)) throw checkedEndpointRefused();
    await authorizeNativeCredential(opts.reader(), { ...caller, credid: credentialId }, Date.now, true);
    const ref = { ...caller, space };
    let hasActor = false;
    const { evidence } = await issuer.run(({ store }) => store.resolve(ref, async source => {
      if (source.space !== space) return false;
      if (source.bucket === epAuthBucket(space) && source.key === credRowKey(caller.uid, credentialId)) return true;
      const actor = parseActorLedgerSource(source);
      hasActor = actor !== undefined && actor.owner === caller.owner && actor.actor === caller.actor &&
        actor.lifecycleUid === caller.uid && actorIsLive(source);
      return hasActor;
    }));
    if (!hasActor || !epRequestGrantRows(space, CHECKED_ENDPOINT_INGRESS, caller)
      .every(row => issuedPermitsSubject(evidence.permissions.publish, row.replace(/\*$/, "checked-probe")))) throw checkedEndpointRefused();
    opts.assertOpen();
  }

  return {
    async bind(attributed: NonNullable<ReturnType<typeof checkedPublisher>>): Promise<CheckedEndpointCaller> {
      const { caller, publisher } = attributed;
      const [credentialId, serverId] = await Promise.all([currentCredential(caller), opts.serverIdFor(publisher)]);
      if (!serverId) throw checkedEndpointRefused();
      const bound = { space, account, caller, credentialId, serverId, cid: publisher.cid };
      await recheck(bound);
      return bound;
    },
    recheck,
  };
}
