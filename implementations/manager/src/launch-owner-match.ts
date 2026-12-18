import type { UserAuthLaunch } from "@cotal-ai/core";

/** Use only the hosted authority's owner and the provisioned or revalidated launch principal. */
export function attestLaunchOwner(launch: UserAuthLaunch, remoteAuthority: { owner: string } | undefined): UserAuthLaunch {
  const { managerOwnerMatch: _previous, ...identity } = launch;
  return remoteAuthority && identity.owner === remoteAuthority.owner ? { ...identity, managerOwnerMatch: true } : identity;
}
