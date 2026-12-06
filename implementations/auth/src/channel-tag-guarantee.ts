import type { TagEffectAnalysis } from "./channel-tag-effects.js";
import { actorKey, tagFactKey, type TagFact } from "./channel-tag-effect-domain.js";
import type { DecisionCut } from "./channel-tag-gates.js";
import { readConcreteTagPermissions, type TagPath } from "./channel-tag-paths.js";
import { isDeepStrictEqual } from "node:util";
import type { ChannelTagPolicy } from "./channel-tag-policy.js";
import type { ClosedTagProfile } from "./channel-tag-profiles.js";
import { boundTagCredential, isCount, measureTagCandidate, outsideBytes, saneTagLimits,
  type FitLimits, type ReplacementEnvelope, type TagCandidate } from "./channel-tag-credential-fit.js";
import { readTagWindow, type TagWindowLedger } from "./channel-tag-decision-window.js";
import { tagServiceSuffices, type TagAttempt, type TagServiceProof } from "./channel-tag-service-proof.js";

type NativeProof = { profile: string; placement: string; generation: string; limits: FitLimits;
  reserve: ReplacementEnvelope; replacement: { due: number | "connect"; candidate: TagCandidate } | null };

/** STAND-IN: complete slot-bound reservation, issuer, accounting and service ledgers. */
export type TagGuaranteeProof = { position: number; native: readonly NativeProof[]; service: TagServiceProof | null;
  window: TagWindowLedger | null; outsideWindow?: TagWindowLedger | null };

function nativeInputs(profiles: readonly ClosedTagProfile[], proofs: readonly NativeProof[]) {
  const relevant = profiles.filter(({ affected }) => affected).flatMap((profile) => profile.paths!.filter(({ kind }) => kind === "native")
    .map((path) => ({ profile, path })));
  if (!Array.isArray(proofs) || proofs.length !== relevant.length) return undefined;
  const byPath = new Map<string, NativeProof>();
  for (const proof of proofs) {
    if (!proof) return undefined;
    byPath.set(JSON.stringify([proof.profile, proof.placement]), proof);
  }
  if (byPath.size !== proofs.length) return undefined;
  const paths = [];
  for (const { profile, path } of relevant) {
    const proof = byPath.get(JSON.stringify([profile.id, path.placement]));
    if (!proof || proof.generation !== path.generation || path.downstream !== true || !saneTagLimits(proof.limits)) return undefined;
    paths.push({ profile, path, proof });
  }
  return paths;
}

function reservation(profile: ClosedTagProfile, path: TagPath, proof: NativeProof, ownerAfter: ReadonlySet<string>) {
  const subjects = (facts: readonly TagFact[]) => {
    const keys = new Set(facts.map(tagFactKey));
    return path.rows.filter(({ fact }) => keys.has(tagFactKey(fact))).map(({ subject }) => subject);
  };
  const required = subjects([...profile.held, ...profile.gained]);
  const allowed = subjects(profile.after);
  if (profile.acceptedBlock) {
    const accepted = readConcreteTagPermissions(profile.acceptedBlock.bytes);
    if (!accepted || accepted.publish.allow.mode !== "patterns" || !proof.reserve?.fixedSubjects
      || !isDeepStrictEqual(accepted.publish.allow.patterns, proof.reserve.fixedSubjects.pub)
      || !isDeepStrictEqual(accepted.publish.deny, proof.reserve.fixedSubjects.denyPub)
      || !isDeepStrictEqual(accepted.subscribe.deny, proof.reserve.fixedSubjects.denySub)) return undefined;
  }
  const bound = boundTagCredential(proof.reserve, required);
  const { limits } = proof;
  if (!bound || bound.outside > limits.outside || bound.signed > limits.signed || bound.transport > limits.transport) return undefined;
  const compiledChange = profile.compiledGains.length > 0 || profile.compiledLosses.some((lost) => profile.accepted!.some((fact) => tagFactKey(lost) === tagFactKey(fact)));
  if (typeof proof.replacement !== "object" || proof.replacement !== null && (!compiledChange || !profile.lineage)
    || proof.replacement === null && compiledChange && profile.state !== "obtainable") return undefined;
  const outsideEligible = subjects(profile.after.filter((fact) => !ownerAfter.has(tagFactKey(fact))));
  return { profile, path, proof, bound, required, allowed, outsideEligible,
    priorShare: outsideBytes(subjects(profile.outsideBefore)), heldShare: outsideBytes(subjects(profile.outsideAfter)), compiledChange };
}

type ReservedPath = NonNullable<ReturnType<typeof reservation>>;
function serviceDemand(paths: readonly ReservedPath[], now: number) {
  const online = new Map<string, TagAttempt>(), offline = new Map<string, Set<string>>();
  const dueByBinding = new Map<string, number | "connect">();
  for (const { profile, path, proof } of paths) {
    const { replacement } = proof;
    if (!replacement) continue;
    const lineage = profile.lineage!;
    const { due } = replacement;
    const prior = dueByBinding.get(lineage);
    if (prior !== undefined && prior !== due) return undefined;
    dueByBinding.set(lineage, due);
    if (due === "connect") {
      if (profile.state !== "offline") return undefined;
      const bindings = offline.get(path.placement) ?? new Set<string>();
      bindings.add(lineage);
      offline.set(path.placement, bindings);
    } else {
      if (profile.state !== "current" || !isCount(due) || due < now) return undefined;
      online.set(lineage, { lineage, due });
    }
  }
  return { online: [...online.values()], offline };
}

const stop = (reason: "K" | "Zs" | "Zt") => ({ kind: "stop", reason }) as const;
export function checkTagGuarantees(analysis: TagEffectAnalysis, schedules: ChannelTagPolicy["schedules"], cut: DecisionCut,
  input: TagGuaranteeProof | null, ownerAfter: ReadonlySet<string>,
) {
  if (analysis.classification.kind === "withdrawal-only") return { kind: "assured", native: [], window: null, outsideWindow: null } as const;
  if (!input || input.position !== cut.snapshot.revision) return stop("K");
  const paths = nativeInputs(analysis.profiles, input.native);
  if (!paths) return stop("K");
  const reserved: ReservedPath[] = [];
  for (const { profile, path, proof } of paths) {
    const item = reservation(profile, path, proof, ownerAfter);
    if (!item) return stop("K");
    reserved.push(item);
  }
  const now = Math.floor(cut.snapshot.head.now! / 1000);
  const demand = serviceDemand(reserved, now);
  if (!demand || (reserved.length > 0 && !tagServiceSuffices(input.service, now, demand.online, demand.offline))) return stop("K");
  const memberCheck = analysis.classification.gains.length > 0 && reserved.some(({ compiledChange }) => compiledChange);
  const outsideBindings = new Set(reserved.filter(({ profile, proof, outsideEligible }) => proof.replacement && outsideEligible.length)
    .map(({ profile }) => profile.lineage));
  const shareCheck = reserved.some(({ outsideEligible, priorShare, heldShare, proof }) => proof.replacement ? outsideEligible.length > 0 : heldShare > priorShare);
  const window = memberCheck || shareCheck ? readTagWindow(schedules, cut, input.window, "member") : null;
  const outsideWindow = memberCheck && outsideBindings.size ? readTagWindow(schedules, cut, input.outsideWindow ?? null, "outside") : null;
  if (window === undefined || outsideWindow === undefined) return stop("K");

  const measured = reserved.map(({ proof, required, allowed, outsideEligible, heldShare, priorShare }) => {
    const fit = proof.replacement && measureTagCandidate(proof.replacement.candidate, proof.reserve, required, allowed);
    if (fit === undefined) return undefined;
    return { profile: proof.profile, placement: proof.placement, fit,
      outside: fit ? outsideBytes(fit.rows.filter((row) => outsideEligible.includes(row))) : heldShare, priorShare };
  });
  if (measured.some((row) => !row)) return stop("K");
  if (measured.some((row, i) => row?.fit && row.fit.signed > reserved[i]!.proof.limits.signed)) return stop("Zs");
  if (measured.some((row, i) => row?.fit && row.fit.transports.some((bytes) => bytes > reserved[i]!.proof.limits.transport))) return stop("Zt");
  if (window && (memberCheck && window.spent + window.carry >= window.limit
    || outsideWindow && outsideWindow.spent >= outsideWindow.limit
    || measured.some((row, i) => row!.outside > row!.priorShare && row!.outside > reserved[i]!.proof.limits.outside))) {
    return { kind: "stop", reason: "W", windowEnd: window.end } as const;
  }
  return { kind: "assured", native: measured.map((row, i) => ({ ...row!, bound: reserved[i]!.bound })), window, outsideWindow,
    principalUnits: new Set(reserved.filter(({ proof }) => proof.replacement).map(({ profile }) => actorKey(profile.principal))).size,
    outsideUnits: outsideBindings.size } as const;
}
