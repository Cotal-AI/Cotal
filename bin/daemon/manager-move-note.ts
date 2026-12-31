import type { Live } from "./manager.js";
import type { ManagerChild } from "./manager-unit.js";

export type MoveNote = { child: ManagerChild; next: string } & (
  | { kind: "idle" | "custodied" | "asleep"; until: number }
  | { kind: "waiting-for-exit" }
);

/** A retry reason belongs to a candidate. Only an unconfirmed move stop belongs on a stopping view. */
export function moveNote(l: Live, now = Date.now()): { next?: string } {
  const note = l.moveBlock;
  return note && validNote(l, note, now) && (note.kind === "waiting-for-exit" || l.view.state === "answering") ? { next: note.next } : {};
}

type Candidate = "idle" | "custodied" | "none";

function validNote(l: Live, note: MoveNote, now: number, candidate?: Candidate): boolean {
  if (note.child !== l.child) return false;
  if (note.kind === "waiting-for-exit") return l.stopping && l.view.state === "stopping";
  // It names agents, whichever version their Manager has.
  if (note.kind === "asleep") return !l.stopping && now < note.until;
  return !l.stopping && now < note.until && candidate !== "none" && (candidate !== "custodied" || note.kind === "custodied");
}

/** A lack of fresh inventory is transient; a known incompatible candidate invalidates its note. */
export function pruneMoveNote(l: Live, notify: () => void, now: number, candidate?: Candidate): void {
  if (l.moveBlock && !validNote(l, l.moveBlock, now, candidate)) clearMoveNote(l, notify);
}

export function clearMoveNote(l: Live, notify: () => void): void {
  if (!l.moveBlock) return;
  l.moveBlock = undefined;
  notify();
}
