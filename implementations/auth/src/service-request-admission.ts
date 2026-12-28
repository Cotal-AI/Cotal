import {
  EpEnvelopeError, SERVICE_ACCESS_TTL_SECONDS, epAuthBucket, epRequestGrantRows, epRequestSubject, isIssuedCaller, issuedPermitsSubject, parseActorLedgerSource,
  parseEpSubject, subjectMatches, type HeldIssuerSession, type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import { authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import { ledgerActorSourceIsLive } from "./ledger.js";
import type { LifecycleRegistry } from "./lifecycle-registry.js";
import { readNativeServiceAccess } from "./native-service-gate.js";
import { effectiveEndpointCaller } from "./service-caller-effective.js";
import type { ServiceHostOperations } from "./service-host-ops.js";
import type { ValidatedUserToken } from "./token.js";

export type ServiceRequestAdmission = (subject: string, witness: ServiceRegistrationWitness,
  token: ValidatedUserToken) => Promise<"admitted" | "refused">;
const MAX_ADMISSION_READS = 16;

/** Fresh reads of the service registration, listing, caller row, root credential and starter chain.
 *  The subject identifies what to check; it supplies none of those rights. */
export function serviceRequestAdmission(opts: {
  registry: LifecycleRegistry; reader: () => ConnectReader; engine: ServiceHostOperations;
  issuer: HeldIssuerSession; dir: string; assertOpen(): void; onRead?(kind: "actor" | "policy"): void;
}): ServiceRequestAdmission {
  const { reader, engine, registry, issuer, dir, assertOpen } = opts;
  const actorSourceIsLive = ledgerActorSourceIsLive(dir);
  let inFlight = 0;
  return async (subject, witness, token) => {
    if (inFlight >= MAX_ADMISSION_READS) throw new EpEnvelopeError("unavailable", "request admission read limit reached");
    inFlight++;
    try { return await admit(subject, witness, token); }
    finally { inFlight--; }
  };

  async function admit(subject: string, witness: ServiceRegistrationWitness, token: ValidatedUserToken) {
    const deadline = performance.now() + 2_000;
    const ensureTimely = () => {
      if (performance.now() >= deadline) throw new EpEnvelopeError("unavailable", "request admission read deadline expired");
    };
    const expiresAt = Math.min(token.exp, Math.floor(Date.now() / 1000) + SERVICE_ACCESS_TTL_SECONDS);
    const checkRegistration = async () => {
      assertOpen();
      const binding = await engine.serviceBinding(witness);
      return readNativeServiceAccess(registry, reader(), binding, token, expiresAt);
    };
    const caller = callerRequest(subject, witness);
    if (!caller) return "refused";
    const first = await checkRegistration();
    const decision = await checkCaller(subject, witness, caller).catch(error => {
      if (error instanceof EpEnvelopeError && error.code === "permission-denied") return false;
      throw error;
    });
    ensureTimely();
    if (!decision) return "refused";
    const final = await checkRegistration();
    assertOpen();
    ensureTimely();
    return first.gateRevision === final.gateRevision ? "admitted" : "refused";
  }

  async function checkCaller(subject: string, { space, accountPublicKey, endpoint, instanceId }: ServiceRegistrationWitness,
    { caller, command }: NonNullable<ReturnType<typeof callerRequest>>): Promise<boolean> {
    const { owner, actor, uid } = caller;
    let hasActor = false, hasRoot = false;
    const evidence = await issuer.run(async ({ store }) => (await store.resolve({ ...caller, space }, async source => {
      if (source.space !== space) return false;
      const identity = parseActorLedgerSource(source);
      if (identity) {
        opts.onRead?.("actor");
        hasActor = identity.owner === owner && identity.actor === actor && identity.lifecycleUid === uid && actorSourceIsLive(source);
        return hasActor;
      }
      const prefix = `cred.${uid}.`;
      if (source.bucket !== epAuthBucket(space) || !source.key.startsWith(prefix)) return false;
      await authorizeNativeCredential(reader(), { owner, actor, uid, credid: source.key.slice(prefix.length) }, Date.now, true);
      hasRoot = true;
      return true;
    })).evidence);
    if (!hasActor || !hasRoot || evidence.sources.length !== 2 || !issuedPermitsSubject(evidence.permissions.publish, subject)) return false;
    const effective = await effectiveEndpointCaller(registry, accountPublicKey, dir, { owner, actor, lifecycleUid: uid },
      { endpoint, instanceId, command, ...(opts.onRead ? { onRead: opts.onRead } : {}) });
    return effective.capabilities.some(cap => epRequestGrantRows(space, cap, caller).some(row => subjectMatches(row, subject)));
  }
}

/** Refuse an out-of-registration subject before looking up that subject's caller or policy. */
function callerRequest(subject: string, { space, endpoint, instanceId }: ServiceRegistrationWitness) {
  const parsed = parseEpSubject(subject);
  if (parsed?.plane !== "request" || parsed.route !== "inst" || parsed.endpoint !== endpoint || parsed.instanceId !== instanceId ||
      !isIssuedCaller(parsed.caller)) return;
  const { caller, command, target, nonce } = parsed;
  try {
    if (epRequestSubject(space, { route: { mode: "inst", instanceId }, endpoint, command, target: target ?? undefined, caller, nonce }) === subject)
      return { caller, command };
  } catch { /* Invalid subject tokens are not an admission request. */ }
}
