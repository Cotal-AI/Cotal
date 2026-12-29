import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { ledgerRowFilename, loadActorLedger, withCurrentGrantLock } from "./ledger.js";
import { assertLiveRightsTarget, type LiveRightsTarget } from "./live-rights-records.js";
import type { LiveRightsChannelPolicy } from "./service-live-rights.js";

/** Issuer policy for a newly admitted lifecycle and for re-admission on the same profile. */
export interface LiveChannelAdmissionPolicy {
  /** Prove the exact lifecycle has never had a native admission and the mediated service is ready. */
  mayStartMediated(target: LiveRightsTarget): Promise<boolean>;
  /** Confirm the immutable selection is exclusive across callout replicas and the mediated services are ready. */
  ready(target: LiveRightsTarget): Promise<boolean>;
  /** The composition enables the reviewed, service-owned post rail. */
  post?: true;
  /** Enable exact dedicated Manager ingress for mediated managed agents. */
  managerIngress?: true;
  artifactIngress?: true;
}

export function assertLiveChannelAdmissionPolicy(policy: LiveChannelAdmissionPolicy | undefined): void {
  if (policy !== undefined && (!policy || typeof policy.mayStartMediated !== "function" || typeof policy.ready !== "function" ||
      (policy.post !== undefined && policy.post !== true) || (policy.managerIngress !== undefined && policy.managerIngress !== true) ||
      (policy.artifactIngress !== undefined && policy.artifactIngress !== true)))
    throw new Error("A mediated channel profile requires an issuer-owned admission policy.");
}

type Profile = "native" | "mediated";

function profileFile(dir: string, target: LiveRightsTarget): { folder: string; path: string } {
  assertLiveRightsTarget(target);
  const folder = join(dir, "channel-admissions");
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("The channel admission store is not a real directory.");
  return { folder, path: join(folder, `${target.lifecycleUid}.${ledgerRowFilename(target.owner, target.actor)}`) };
}

function profileRow(target: LiveRightsTarget, profile: Profile) {
  const { space, owner, actor, lifecycleUid } = target;
  return { v: 1, space, owner, actor, lifecycleUid, profile };
}

function readProfile(path: string, target: LiveRightsTarget): Profile | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error("The channel admission must be a regular file.");
    const stored = JSON.parse(readFileSync(fd, "utf8")) as { profile?: unknown } | null;
    const profile = stored?.profile;
    if ((profile !== "native" && profile !== "mediated") || canonicalJson(stored) !== canonicalJson(profileRow(target, profile)))
      throw new Error("The channel admission names another profile or lifecycle.");
    return profile;
  } finally { closeSync(fd); }
}

export async function selectLiveChannelProfile(dir: string, target: LiveRightsTarget, policy: LiveChannelAdmissionPolicy | undefined): Promise<Profile> {
  const { folder, path } = profileFile(dir, target);
  let profile = readProfile(path, target);
  if (profile === undefined) {
    const eligible = policy !== undefined && await policy.mayStartMediated(target) === true;
    profile = await withCurrentGrantLock(dir, () => {
      const current = readProfile(path, target);
      if (current !== undefined) return current;
      const selected = eligible ? "mediated" : "native";
      mkSecretDir(folder);
      writeSecretFileAtomic(path, JSON.stringify(profileRow(target, selected)));
      return selected;
    });
  }
  if (profile === "mediated" && (!policy || await policy.ready(target) !== true))
    throw new Error("The lifecycle's mediated channel profile is unavailable.");
  return profile;
}

export async function liveChannelProfileIsMediated(dir: string, target: LiveRightsTarget, policy: LiveChannelAdmissionPolicy | undefined): Promise<boolean> {
  if (!isMediatedChannelProfile(dir, target)) return false;
  if (!policy || await policy.ready(target) !== true) throw new Error("The lifecycle's mediated channel profile is unavailable.");
  return true;
}

export function isMediatedChannelProfile(dir: string, target: LiveRightsTarget): boolean {
  return readProfile(profileFile(dir, target).path, target) === "mediated";
}

/** An already admitted lifecycle cannot be demoted by a new hosting composition. */
export async function assertMediatedProfilesServed(dir: string, space: string, admission?: LiveChannelAdmissionPolicy, policy?: LiveRightsChannelPolicy): Promise<void> {
  try { if (!lstatSync(join(dir, "channel-admissions")).isDirectory()) throw new Error("The channel admission store is not a real directory."); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const { owner, actor, lifecycleUid } of loadActorLedger(dir)) {
    if (!lifecycleUid) continue;
    const target = { space, owner, actor, lifecycleUid };
    if (isMediatedChannelProfile(dir, target) && (!admission || !policy || (await policy(target)).mediatedChannels !== true))
      throw new Error("This host cannot serve an existing mediated channel lifecycle. Keep its mediated policy or retire the lifecycle before starting the host.");
  }
}
