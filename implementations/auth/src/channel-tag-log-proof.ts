import type { TagPrerequisiteGenerations } from "./channel-tag-staging.js";
import type { Registration, RegistrationAudit } from "./channel-tag-store.js";

export type RequestLogLimits = Readonly<{ maxMessages: number; maxBytes: number; maxMessageSize: number; duplicateWindow?: number }>;
export type RequestLogPlacement = Readonly<{ account: string; space: string; incarnation: string }>;
export type RequestLogPoint = Readonly<RequestLogPlacement & {
  stream: string; created: string; config: string; seq: number; id: string; digest: string; revision: string | null; floor: number;
}>;

/** STAND-IN: retain claims and possible appends independently of the broker's restore domain. */
export interface RequestLogWitness {
  claim(placement: RequestLogPlacement): boolean;
  begin(previous: RequestLogPoint | null, next: RequestLogPoint): boolean;
  settle(next: RequestLogPoint, disposition: "landed" | "excluded"): void;
  check(prefix: readonly RequestLogPoint[], epoch: number): boolean;
  external(point: RequestLogPoint, body: Uint8Array): boolean;
  /** Attests intact history and that a missing attempt at this native position cannot land. */
  excludes(nextSequence: number, epoch: number): boolean;
}

export type RequestLogCut = Readonly<{
  kind: "genesis" | "registration" | "prepare" | "prepare-save" | "terminal" | "save" | "recovery" | "abort" | "cleanup" | "control" | "checkpoint" | "policy" | "end";
  epoch: number; at: number | null; floor: number; row?: Readonly<Registration>; checked?: Readonly<TagPrerequisiteGenerations>;
  audit?: RegistrationAudit;
  personForbid?: "set" | "remove";
}>;

/** STAND-IN: hold the promised space, timing, standing, epoch, and a removal's archive prefix through native acceptance. */
export interface RequestLogAuthority {
  read(): { epoch: number; now: number } | null;
  budget(limits: RequestLogLimits): boolean;
  excludes(oldEpoch: number, epoch: number, owner: string): boolean;
  accept<T>(cut: RequestLogCut, append: () => Promise<T>): Promise<T | "authority">;
}

export type RequestLogProofs = Readonly<{ witness: RequestLogWitness; authority: RequestLogAuthority }>;
