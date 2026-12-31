import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { ledgerRowFilename } from "./actor-row-filename.js";
import type { ActorRow } from "./ledger.js";
import { assertLiveRightsTarget, type LiveRightsTarget } from "./live-rights-records.js";
import type { LiveRightsChannelPolicy } from "./service-live-rights.js";

/** Issuer policy for a newly admitted lifecycle and for re-admission on the same profile. */
export interface LiveChannelAdmissionPolicy {
  /** The trusted composition exclusively holds issuance for this space. */
  issuerTopology: "single";
  /** Choose service-checked admission for a fresh lifecycle before its managed row is written.
   * A lifecycle approved before the switch keeps its original profile even if it has not connected yet. */
  mayStartMediated(target: LiveRightsTarget): Promise<boolean>;
  /** Confirm the mediated services can serve this lifecycle. */
  ready(target: LiveRightsTarget): Promise<boolean>;
  /** The composition enables the reviewed, service-owned post rail. */
  post?: true;
  follow?: true;
  /** Enable exact dedicated Manager ingress for mediated managed agents. */
  managerIngress?: true;
  artifactIngress?: true;
  /** Prove the separate attributed endpoint route is ready for this managed lifecycle. */
  checkedEndpointReady?(target: LiveRightsTarget): Promise<boolean>;
}

export function assertLiveChannelAdmissionPolicy(policy: LiveChannelAdmissionPolicy | undefined): void {
  if (policy !== undefined && policy?.issuerTopology !== "single")
    throw new Error("Service-checked enrollment requires one issuer; several issuers cannot enforce the same channel admission record.");
  if (policy !== undefined && (!policy || typeof policy.mayStartMediated !== "function" || typeof policy.ready !== "function" ||
      (policy.post !== undefined && policy.post !== true) || (policy.follow !== undefined && policy.follow !== true) ||
      (policy.managerIngress !== undefined && policy.managerIngress !== true) ||
      (policy.artifactIngress !== undefined && policy.artifactIngress !== true) ||
      (policy.checkedEndpointReady !== undefined && typeof policy.checkedEndpointReady !== "function")))
    throw new Error("A mediated channel profile requires an issuer-owned admission policy.");
}

type Profile = "native" | "service-checked";

function profileFile(dir: string, target: LiveRightsTarget): { folder: string; path: string } {
  assertLiveRightsTarget(target);
  const folder = join(dir, "channel-admissions");
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("The channel admission store is not a real directory.");
  return { folder, path: join(folder, `${target.lifecycleUid}.${ledgerRowFilename(target.owner, target.actor)}`) };
}

function profileRow(target: LiveRightsTarget, profile: Profile, legacy = false) {
  const { space, owner, actor, lifecycleUid } = target;
  return { v: legacy ? 1 : 2, space, owner, actor, lifecycleUid, profile: legacy && profile === "service-checked" ? "mediated" : profile };
}

function readProfile(path: string, target: LiveRightsTarget): { profile: Profile; legacy: boolean } | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error("The channel admission must be a regular file.");
    const stored = JSON.parse(readFileSync(fd, "utf8")) as { v?: unknown; profile?: unknown } | null;
    const profile = stored?.v === 1 && stored.profile === "mediated" ? "service-checked" : stored?.profile;
    if ((profile !== "native" && profile !== "service-checked") || canonicalJson(stored) !== canonicalJson(profileRow(target, profile, stored?.v === 1)))
      throw new Error("The channel admission names another profile or lifecycle.");
    return { profile, legacy: stored?.v === 1 };
  } finally { closeSync(fd); }
}

/** Called under the managed-grant lock, before any credential can be issued against the row. */
export function recordServiceCheckedEnrollment(dir: string, target: LiveRightsTarget): void {
  const { folder, path } = profileFile(dir, target);
  const current = readProfile(path, target)?.profile;
  if (current === "service-checked") return;
  if (current === "native") throw new Error("A native lifecycle cannot change channel profile.");
  mkSecretDir(folder);
  writeSecretFileAtomic(path, JSON.stringify(profileRow(target, "service-checked")));
}

export function requireServiceCheckedEnrollment(dir: string, target: LiveRightsTarget): void {
  if (!isMediatedChannelProfile(dir, target)) throw new Error("The lifecycle's service-checked enrollment is missing. Update the issuer and retire this incomplete enrollment before starting again.");
}

export async function liveChannelProfileIsMediated(dir: string, target: LiveRightsTarget, policy: LiveChannelAdmissionPolicy | undefined,
  marker?: ActorRow["channelProfile"]): Promise<boolean> {
  const record = readProfile(profileFile(dir, target).path, target);
  if (record?.profile !== "service-checked") return false;
  if (!record.legacy && marker !== "service-checked") throw new Error("The service-checked enrollment has no matching managed grant. Update the issuer before starting this agent.");
  if (!policy || await policy.ready(target) !== true) throw new Error("The lifecycle's service-checked channel profile is unavailable. Update or restore the issuer and channel service before connecting.");
  return true;
}

export async function chooseServiceCheckedEnrollment(policy: LiveChannelAdmissionPolicy | undefined, target: LiveRightsTarget): Promise<"service-checked" | undefined> {
  if (!policy) return undefined;
  const selected = await policy.mayStartMediated(target);
  if (selected === false) return undefined;
  if (selected !== true) throw new Error("The issuer could not choose a channel profile. Update or restore the issuer before starting this agent.");
  if (await policy.ready(target) !== true)
    throw new Error("This space requires service-checked channels for this agent. Update or restore the issuer and channel service before starting it.");
  return "service-checked";
}

export function isMediatedChannelProfile(dir: string, target: LiveRightsTarget): boolean {
  return readProfile(profileFile(dir, target).path, target)?.profile === "service-checked";
}

/** An already admitted lifecycle cannot be demoted by a new hosting composition. */
export async function assertMediatedProfilesServed(dir: string, space: string, readRows: () => readonly ActorRow[], admission?: LiveChannelAdmissionPolicy, policy?: LiveRightsChannelPolicy): Promise<void> {
  const folder = lstatSync(join(dir, "channel-admissions"), { throwIfNoEntry: false });
  if (!folder) return;
  if (!folder.isDirectory()) throw new Error("The channel admission store is not a real directory.");
  for (const { owner, actor, lifecycleUid, channelProfile } of readRows()) {
    if (!lifecycleUid) continue;
    const target = { space, owner, actor, lifecycleUid };
    if ((channelProfile === "service-checked" || isMediatedChannelProfile(dir, target)) && (!admission || !policy || (await policy(target)).mediatedChannels !== true))
      throw new Error("This host cannot serve an existing mediated channel lifecycle. Keep its mediated policy or retire the lifecycle before starting the host.");
  }
}
