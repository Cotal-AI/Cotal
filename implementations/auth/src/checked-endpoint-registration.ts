import {
  compileContract, contractDigest, EpEnvelopeError, parseClosureManifest, parseServiceSpec, RECORD_KINDS, recordSpecKey, serviceWitnessDigest,
  readSvcRecordLeader, SERVICE_ACCESS_TTL_SECONDS, verifyClusterManifest, verifyClusterRoot, type CheckedEndpointCommand, type CheckedEndpointSelector, type SchemaBundle, type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import { checkedEndpointRefused } from "./checked-endpoint-caller.js";
import type { ConnectReader } from "./connect-reader.js";
import { registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { readNativeServiceAccess } from "./native-service-gate.js";
import type { ServiceHostOperations } from "./service-host-ops.js";
import type { ValidatedUserToken } from "./token.js";

export function checkedEndpointRegistration(opts: {
  engine: Pick<ServiceHostOperations, "serviceBinding" | "checkedServiceWitness">;
  registry: LifecycleRegistry; reader(): ConnectReader; readArtifact(digest: string, label?: string): Promise<unknown>;
}) {
  const { engine, registry, readArtifact } = opts;
  const { jsm, space } = registryStores(registry);

  async function current({ endpoint, instanceId }: CheckedEndpointSelector) {
    return engine.checkedServiceWitness(endpoint, instanceId);
  }

  async function assertCurrent(witness: ServiceRegistrationWitness) {
    const observed = await current(witness);
    if (!observed || serviceWitnessDigest(witness) !== serviceWitnessDigest(observed)) throw checkedEndpointRefused();
  }

  async function authenticate(token: ValidatedUserToken): Promise<ServiceRegistrationWitness> {
    const witness = token.act.service?.witness;
    if (!witness || token.act.service?.duty !== "serve" || token.act.view !== "service-endpoint") throw checkedEndpointRefused();
    const binding = await engine.serviceBinding(witness);
    const now = Math.floor(Date.now() / 1000);
    await readNativeServiceAccess(registry, opts.reader(), binding, token, Math.min(token.exp, now + SERVICE_ACCESS_TTL_SECONDS));
    return witness;
  }

  async function commands(witness: ServiceRegistrationWitness) {
    const { endpoint, instanceId, registrationRevision } = witness;
    const spec = await readSvcRecordLeader(jsm, space, recordSpecKey(RECORD_KINDS.svc, [endpoint, instanceId]));
    if (!spec || "deleted" in spec || spec.revision !== registrationRevision) throw checkedEndpointRefused();
    const parsed = parseServiceSpec(spec.value, { endpoint });
    if (parsed.owner !== witness.principal.owner) throw checkedEndpointRefused();
    const found = new Map<string, Omit<CheckedEndpointCommand, "input" | "output">>();
    for (const digest of parsed.clusterDigests) {
      const { root } = verifyClusterManifest(digest, await readArtifact(digest));
      for (const c of verifyClusterRoot(root, await readArtifact(root)).commands) {
        if (c.name === "describe" || c.class !== "ephemeral" || c.targeted || c.action || c.authorities || c.traits?.length) continue;
        if (found.has(c.name)) throw new EpEnvelopeError("failed-precondition", "Ambiguous checked endpoint contract.");
        found.set(c.name, { command: c.name, capability: c.capability, inputDigest: c.inputDigest, outputDigest: c.outputDigest });
      }
    }
    return found;
  }

  async function schema(digest: string): Promise<SchemaBundle> {
    const manifest = await readArtifact(digest);
    if (contractDigest(manifest) !== digest) throw new EpEnvelopeError("contract-mismatch", "Checked contract manifest digest mismatch.");
    const { root, members } = parseClosureManifest(manifest, "checked endpoint schema");
    const documents = new Map(await Promise.all([...new Set([root, ...members])].map(async ref => {
      const label = ref === root ? "the checked contract root document" : "the checked contract member document";
      const document = await readArtifact(ref, label);
      if (document === undefined) throw new EpEnvelopeError("failed-precondition", `${label} ${ref} is missing`);
      if (contractDigest(document) !== ref) throw new EpEnvelopeError("contract-mismatch", `${label} ${ref} does not match its digest`);
      return [ref, document] as const;
    })));
    const bundle = { root: documents.get(root), members: Object.fromEntries(members.map(ref => [ref, documents.get(ref)])) };
    if (compileContract(bundle).closureDigest !== digest) throw new EpEnvelopeError("contract-mismatch", "Checked contract closure digest mismatch.");
    return bundle;
  }

  return { current, assertCurrent, authenticate, commands, schema };
}
