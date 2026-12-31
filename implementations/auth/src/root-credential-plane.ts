import { bindAgentIdAtSignIn } from "./agent-id-at-sign-in.js";
import { readRetainedRootExpiresAt } from "./continuity.js";
import { findActorUnified } from "./ledger.js";
import type { LifecycleRegistry } from "./lifecycle-registry.js";
import { ensureRootCredential } from "./root-credential.js";
import { interactiveRootCredential } from "./root-renewal.js";
import type { ReleasePolicy, ReleaseSubject } from "./release-policy.js";
import type { AuthAuthorityPlane } from "./service-plane-types.js";

function rootRepairCoordinates(dir: string, space: string, args: { owner: string; actor: string; lifecycleUid: string }) {
  return () => {
    const row = findActorUnified(dir, args.owner, args.actor);
    return [row?.lifecycleUid === args.lifecycleUid ? row : undefined, space] as const;
  };
}

/** Root-credential mint and expiry read for the authority plane. The expiry read mints nothing. */
export function rootCredentialPlane(
  registry: LifecycleRegistry,
  barrierRegistry: LifecycleRegistry,
  refuseIfFenced: () => void,
  dir: string,
  space: string,
  serialize: <T>(owner: string, actor: string, run: () => Promise<T>) => Promise<T>,
  releasePolicy?: ReleasePolicy,
): Pick<AuthAuthorityPlane, "mintConnectCredential" | "readRetainedRootExpiresAt"> {
  return {
    mintConnectCredential: async (args) => {
      refuseIfFenced();
      const subject: ReleaseSubject = args.interactive === true ? { kind: "person", owner: args.owner }
        : { kind: "agent", owner: args.owner, actor: args.actor, lifecycleUid: args.lifecycleUid };
      const policy = releasePolicy && { policy: releasePolicy, subject };
      if (releasePolicy) await releasePolicy.admit(subject);
      const run = { owner: args.owner, actor: args.actor, lifecycleUid: args.lifecycleUid };
      const coordinates = { ...run, managerInstance: `auth-service:${space}` };
      if (args.interactive !== true) {
        const link = await bindAgentIdAtSignIn(registry, dir, run, coordinates.managerInstance);
        const credentialId = await ensureRootCredential(registry, coordinates, rootRepairCoordinates(dir, space, args), policy);
        link?.record();
        return credentialId;
      }
      return interactiveRootCredential({
        dir,
        mintRegistry: registry,
        barrierRegistry,
        serialize,
        repair: rootRepairCoordinates(dir, space, args),
        policy,
      }, coordinates, args.renewal === true);
    },
    readRetainedRootExpiresAt: (args) => {
      refuseIfFenced();
      return readRetainedRootExpiresAt(registry, args);
    },
  };
}
