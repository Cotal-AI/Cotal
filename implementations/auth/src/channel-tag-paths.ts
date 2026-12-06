import { importNativeSubjectPermissions, issuedPermitsSubject } from "@cotal-ai/core";
import { tagFactKey, type TagFact } from "./channel-tag-effect-domain.js";
import { isChannelTagName } from "./channel-tag-input.js";
import type { TagProfile } from "./channel-tag-profiles.js";
import type { TagClassification } from "./channel-tag-support.js";
import { boundedTagReference } from "./channel-tag-terminal.js";

/** STAND-IN: finite concrete read-subject partition and ordered release evidence. */
export type TagPath = { placement: string; kind: "native" | "mediated"; generation: string; controlled: boolean | null;
  downstream: boolean | null; rows: readonly { fact: TagFact; subject: string }[] };
export type TagAcceptedBlock = { lineage: string; profile: string; bytes: string };

export function readConcreteTagPermissions(bytes: string) {
  if (typeof bytes !== "string" || Buffer.byteLength(bytes) > 65536) return undefined;
  try {
    const raw: unknown = JSON.parse(bytes);
    // The private fragment uses the issuer's compact encoding, which also excludes duplicate keys.
    if (JSON.stringify(raw) !== bytes) return undefined;
    const permissions = importNativeSubjectPermissions(raw);
    for (const { allow, deny } of [permissions.publish, permissions.subscribe]) {
      if (allow.mode !== "patterns" || allow.patterns.length > 256 || deny.length > 256
        || ![...allow.patterns, ...deny].every(isChannelTagName)) return undefined;
    }
    return permissions;
  } catch { return undefined; }
}

export function closeTagPaths(profile: TagProfile, classification: TagClassification, ceiling: Set<string>, accepted: Set<string>,
  gained: TagFact[], lost: TagFact[],
) {
  const { paths, acceptedBlock } = profile;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 16) return undefined;
  const deferredBlock = acceptedBlock === undefined && classification.kind === "withdrawal-only" && lost.length > 0;
  if (acceptedBlock === undefined && !deferredBlock) return undefined;
  let permissions;
  if (acceptedBlock) {
    if (acceptedBlock.profile !== profile.id || acceptedBlock.lineage !== profile.lineage) return undefined;
    permissions = readConcreteTagPermissions(acceptedBlock.bytes);
    if (!permissions) return undefined;
  } else if (!deferredBlock && accepted.size) return undefined;
  const placements = new Set<string>(), native = new Set<string>(), deferredNative: string[] = [];
  for (const path of paths) {
    if (!path || !profile.placements.includes(path.placement) || placements.has(path.placement) || !boundedTagReference(path.generation)
      || !["native", "mediated"].includes(path.kind) || !Array.isArray(path.rows) || path.rows.length > 256) return undefined;
    placements.add(path.placement);
    const covered = new Set<string>(), subjects = new Set<string>(), coveredAccepted = new Set<string>();
    for (const row of path.rows) {
      if (!row?.fact || row.fact.action !== "read" || !isChannelTagName(row.subject) || subjects.has(row.subject)) return undefined;
      const key = tagFactKey(row.fact);
      if (!ceiling.has(key) || covered.has(key)) return undefined;
      covered.add(key);
      subjects.add(row.subject);
      if (path.kind === "native") {
        native.add(key);
        if (permissions && issuedPermitsSubject(permissions.subscribe, row.subject)) coveredAccepted.add(key);
      } else if (accepted.has(key)) coveredAccepted.add(key);
    }
    if (path.kind === "native" && permissions?.subscribe.allow.mode === "patterns"
      && permissions.subscribe.allow.patterns.some((subject) => !subjects.has(subject) && !permissions.subscribe.deny.includes(subject))) return undefined;
    if ([...ceiling].some((key) => !covered.has(key)) || (!deferredBlock || path.kind !== "native") &&
      (coveredAccepted.size !== accepted.size || [...coveredAccepted].some((key) => !accepted.has(key)))) return undefined;
    const holdsGain = classification.mixedHold && (gained.length || classification.addedSupport.some((fact) => covered.has(tagFactKey(fact))));
    if ((lost.length || holdsGain) && path.controlled !== true) return undefined;
    if (path.kind === "native" && (gained.length || lost.length) && (path.downstream !== true || deferredBlock)) {
      if (classification.kind !== "withdrawal-only") return undefined;
      deferredNative.push(path.placement);
    }
  }
  if (placements.size !== profile.placements.length) return undefined;
  return { compiledGains: gained.filter((fact) => native.has(tagFactKey(fact))),
    compiledLosses: lost.filter((fact) => native.has(tagFactKey(fact))), deferredNative };
}
