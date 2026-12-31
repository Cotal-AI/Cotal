import { createHash } from "node:crypto";
import { tagFactKey } from "./channel-tag-effect-domain.js";
import type { TagEffectAnalysis } from "./channel-tag-effects.js";
import type { checkTagGuarantees, TagGuaranteeProof } from "./channel-tag-guarantee.js";
import type { SavedTagCharge, SavedTagNative, TagSaveWork } from "./channel-tag-save-records.js";
import type { TagControl } from "./channel-tag-staging.js";

type Assurance = Extract<ReturnType<typeof checkTagGuarantees>, { kind: "assured" }>;
type MeasuredNative = Assurance["native"][number];

export function buildTagSaveWork(analysis: TagEffectAnalysis, controls: TagControl[], assurance: Assurance,
  guarantee: TagGuaranteeProof | null,
): TagSaveWork | undefined {
  const { gains, losses } = analysis.classification;
  const coordinates = (profile: string, placement: string) => JSON.stringify([profile, placement]);
  const measured = new Map<string, MeasuredNative>(assurance.native.map(path => [coordinates(path.profile, path.placement), path]));
  const proofs = new Map(analysis.classification.kind === "withdrawal-only" ? [] : guarantee?.native.map(path => [coordinates(path.profile, path.placement), path]));
  const deadlines = new Map(analysis.classification.kind === "withdrawal-only" ? [] : guarantee?.service?.outstanding.map(attempt => [attempt.lineage, attempt.due]));
  const native: SavedTagNative[] = [];
  for (const profile of analysis.profiles) {
    if (!profile.affected) continue;
    for (const path of profile.paths!) {
      if (path.kind !== "native") continue;
      const { placement, generation } = path;
      const saved = measured.get(coordinates(profile.id, placement));
      const input = proofs.get(coordinates(profile.id, placement));
      if (analysis.classification.kind !== "withdrawal-only" && (!saved || !input || (saved.fit === null) !== (input.replacement === null))) return undefined;
      const kept = new Set([...profile.held, ...profile.gained].map(tagFactKey));
      const pathFacts = new Set(path.rows.map(({ fact }) => tagFactKey(fact)));
      const due = input?.replacement?.due;
      const previousDue = profile.lineage === null ? undefined : deadlines.get(profile.lineage);
      const replacement = saved?.fit && input?.replacement ? {
        due: typeof due === "number" && previousDue !== undefined ? Math.min(due, previousDue) : input.replacement.due,
        digest: createHash("sha256").update(JSON.stringify(input.replacement.candidate)).digest("hex"),
        signed: saved.fit.signed, transports: saved.fit.transports,
      } : profile.lost.length && !saved ? "deferred" as const : null;
      const before = profile.outsideBefore.filter(fact => pathFacts.has(tagFactKey(fact)));
      const after = profile.outsideAfter.filter(fact => pathFacts.has(tagFactKey(fact)));
      const owed = !saved && (replacement === "deferred" || JSON.stringify(before) !== JSON.stringify(after));
      native.push({ profile: profile.id, placement, generation, lineage: profile.lineage,
        accepted: profile.acceptedBlock === undefined ? "unproved" : profile.acceptedBlock,
        coverage: path.rows.filter(({ fact }) => kept.has(tagFactKey(fact))).map(({ subject }) => subject),
        outside: saved?.outside ?? null, priorShare: saved?.priorShare ?? null, bound: saved?.bound ?? null, replacement,
        accounting: owed ? { kind: "owed", before, after } : null });
    }
  }
  const member = charge(assurance.window, assurance.principalUnits ?? 0);
  const outside = charge(assurance.outsideWindow, assurance.outsideUnits ?? 0);
  if (member === undefined || outside === undefined) return undefined;
  return { gains, losses, controls, native, charges: { member, outside } };
}

function charge(window: Omit<SavedTagCharge, "units"> | null, units: number): SavedTagCharge | null | undefined {
  if (!units) return null;
  if (!window || window.spent + window.carry + units > window.limit) return undefined;
  return { ...window, units };
}
