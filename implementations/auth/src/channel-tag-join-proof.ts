import type { JoinBinding } from "./channel-tag-join-records.js";

export type JoinPlacement = Readonly<{
  account: string; user: string; genesis: string; revision: string;
  maxMessages: number; maxBytes: number; maxMessageSize: number; duplicateWindow: number; registrations: number;
}>;

/** Each digest commits to the complete preceding prefix as well as this native append. */
export type JoinPoint = Readonly<{
  account: string; stream: string; created: string; genesis: string; config: string; seq: number; id: string; digest: string;
  revision: string; auditSeq: number; floor: 0;
}>;

/** STAND-IN contract: independent of broker restore and durable before publish can escape. */
export interface JoinWitness {
  claim(placement: JoinPlacement): boolean;
  /** A false answer does not prove a native CAS rejection. */
  begin(previous: JoinPoint | null, next: JoinPoint): boolean;
  settle(next: JoinPoint, disposition: "landed" | "excluded"): void;
  /** A possibly committed missing suffix blocks success, even if the epoch excludes late wins. */
  check(prefix: readonly JoinPoint[], epoch: number): boolean;
}

export type JoinCut = Readonly<{
  kind: "registration" | "prepare" | "terminal" | "recovery" | "receipt";
  epoch: number; expires: number; binding: JoinBinding; selectedAt?: number;
}>;

/** STAND-IN contract: accept holds grant, time and epoch through native acceptance, including
 * a late publish if the acknowledgement is lost. No app-side preflight can supply this proof. */
export interface JoinAuthority {
  read(epoch?: number): { epoch: number; now: number } | null;
  budget(placement: JoinPlacement): boolean;
  excludes(oldEpoch: number, epoch: number): boolean;
  accept<T>(cut: JoinCut, append: () => Promise<T>): Promise<T | "authority">;
}

export type JoinProofs = { witness?: JoinWitness; authority?: JoinAuthority };
