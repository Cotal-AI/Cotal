import { importNativeSubjectPermissions, issuedPermitsSubject } from "@cotal-ai/core";
import { tagFactKey, type TagFact } from "./channel-tag-effect-domain.js";
import type { TagProfile } from "./channel-tag-profiles.js";
import type { TagClassification } from "./channel-tag-support.js";
import { boundedTagReference } from "./channel-tag-terminal.js";

/** STAND-IN: finite concrete read-subject partition and ordered release evidence. */
export type TagPath = { placement: string; kind: "native" | "mediated"; generation: string; controlled: boolean | null;
  downstream: boolean | null; rows: readonly { fact: TagFact; subject: string }[] };
export type TagAcceptedBlock = { lineage: string; profile: string; bytes: string };

export function closeTagPaths(profile: TagProfile, classification: TagClassification, ceiling: Set<string>, accepted: Set<string>,
  gained: TagFact[], lost: TagFact[],
) {
  const { paths, acceptedBlock } = profile;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 16 || acceptedBlock === undefined) return undefined;
  let permissions;
  if (acceptedBlock !== null) {
    if (acceptedBlock.profile !== profile.id || acceptedBlock.lineage !== profile.lineage || typeof acceptedBlock.bytes !== "string"
      || Buffer.byteLength(acceptedBlock.bytes) > 65536) return undefined;
    try { permissions = importNativeSubjectPermissions(JSON.parse(acceptedBlock.bytes)); }
    catch { return undefined; }
  } else if (accepted.size) return undefined;
  const placements = new Set<string>(), native = new Set<string>(), deferredNative: string[] = [];
  const coveredAccepted = new Set<string>();
  for (const path of paths) {
    if (!path || !profile.placements.includes(path.placement) || placements.has(path.placement) || !boundedTagReference(path.generation)
      || !["native", "mediated"].includes(path.kind) || !Array.isArray(path.rows) || path.rows.length > 256) return undefined;
    placements.add(path.placement);
    const covered = new Set<string>();
    for (const row of path.rows) {
      if (!row?.fact || row.fact.action !== "read" || typeof row.subject !== "string" || row.subject.length > 4096) return undefined;
      const key = tagFactKey(row.fact);
      if (!ceiling.has(key)) return undefined;
      covered.add(key);
      if (path.kind === "native") {
        native.add(key);
        try { if (permissions && issuedPermitsSubject(permissions.subscribe, row.subject)) coveredAccepted.add(key); }
        catch { return undefined; }
      } else if (accepted.has(key)) coveredAccepted.add(key);
    }
    if ([...ceiling].some((key) => !covered.has(key))) return undefined;
    if ((lost.length || classification.mixedHold && gained.length) && path.controlled !== true) return undefined;
    if (path.kind === "native" && (gained.length || lost.length) && path.downstream !== true) {
      if (classification.kind !== "withdrawal-only") return undefined;
      deferredNative.push(path.placement);
    }
  }
  if (placements.size !== profile.placements.length || coveredAccepted.size !== accepted.size
    || [...coveredAccepted].some((key) => !accepted.has(key))) return undefined;
  return { compiledGains: gained.filter((fact) => native.has(tagFactKey(fact))),
    compiledLosses: lost.filter((fact) => native.has(tagFactKey(fact))), deferredNative };
}
