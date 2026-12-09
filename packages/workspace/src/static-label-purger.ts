import { credsClaims, mintCreds, newIdentity, type SpaceAuth } from "@cotal-ai/core";
import { findCotalRoot, getSpaceAuth } from "./auth-paths.js";
import { findMesh } from "./mesh-registry.js";
import { workspaceSecretStore } from "./secret-store-fs.js";

/** The credential that reads and clears a space's display labels when no Auth service stands in for it. It is minted from the
 *  space's own signing material: the resolved mesh's, or, for an explicit credentials file, the material this machine holds for
 *  the account that issued the file. Undefined when no signing material is here, so the purge refuses by name before it removes
 *  anything on a space that has a label store. */
export async function staticLabelPurgerCreds(conn: { space: string; auth?: SpaceAuth; creds?: string }): Promise<string | undefined> {
  const auth = conn.auth ?? (conn.creds === undefined ? undefined : await localAuthFor(conn.space, conn.creds));
  return auth && mintCreds(auth, newIdentity(), "static-label-purger");
}

async function localAuthFor(space: string, creds: string): Promise<SpaceAuth | undefined> {
  const auth = await getSpaceAuth(workspaceSecretStore(findMesh(space)?.root ?? findCotalRoot()), space);
  const claims = credsClaims(creds);
  return auth && (claims.nats?.issuer_account ?? claims.iss) === auth.account.pub ? auth : undefined;
}
