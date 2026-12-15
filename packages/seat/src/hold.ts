import { readFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { writePrivate } from "./record.js";

/** The lifecycle a held seat belongs to: 26 to 32 lower-case letters and digits, as a lifecycle uid is. */
const LIFECYCLE_UID = /^[a-z0-9]{26,32}$/;

/** Where a custodian records that it holds its seat for the next claim: beside the custody record,
 *  which is written once and must not be rewritten. */
export function holdPath(recordFile: string): string {
  return join(dirname(recordFile), "hold.json");
}

/** What hold.json shows for a reader, or undefined when there is no readable hold. A seat a person
 *  ended reads `ended`: its record stays for the next start of its Manager to retire. Display only:
 *  no decision is made from it, since the custodian acts on its own state. */
export function readHoldDisplay(recordFile: string): HoldDisplay | undefined {
  let text: string;
  try {
    text = readFileSync(holdPath(recordFile), "utf8");
  } catch {
    return undefined;
  }
  return parseHoldDisplay(text);
}

export interface HoldDisplay { ended: boolean; instanceId: string; lifecycleUid: string; releasedAt: string }

/** What a hold file's text shows, or undefined when it is not JSON or is not a hold the custodian writes. */
export function parseHoldDisplay(text: string): HoldDisplay | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  const { held, ended, instanceId, lifecycleUid, releasedAt } = (body ?? {}) as Record<string, unknown>;
  if ((held !== true && ended !== true) || typeof instanceId !== "string" || typeof lifecycleUid !== "string" || !LIFECYCLE_UID.test(lifecycleUid) || typeof releasedAt !== "string") return undefined;
  return { ended: ended === true, instanceId, lifecycleUid, releasedAt };
}

/** The hold lifecycle a launch carries, checked: only a seat with an assignment can be held, since
 *  only a claim naming that assignment ends the hold. */
export function holdLifecycleOf(lifecycleUid: unknown, assigned: boolean): string | undefined {
  if (lifecycleUid === undefined) return undefined;
  if (typeof lifecycleUid !== "string" || !LIFECYCLE_UID.test(lifecycleUid))
    throw new Error("a seat hold lifecycle must be 26 to 32 lower-case letters and digits");
  if (!assigned) throw new Error("a seat hold lifecycle needs an assignment, since only a claim naming it ends the hold");
  return lifecycleUid;
}

/**
 * A released seat kept for the next claim, with no time bound. The custodian acts on this object's
 * state. `hold.json` (0600) only shows it to a reader and is never read back as authority, so a file
 * that cannot be written or removed is logged and changes nothing.
 */
export class SeatHold {
  private gen: number | undefined;
  private releasedAt = "";
  private stopped = false;

  constructor(
    private readonly path: string,
    private readonly lifecycleUid: string,
    private readonly instanceId: string,
    private readonly note: (line: string) => void,
  ) {}

  get held(): boolean {
    return this.gen !== undefined;
  }

  /** Enter the hold at `gen`. The file is renamed into place, so a reader never sees half of it. */
  enter(gen: number): void {
    this.gen = gen;
    this.releasedAt = new Date().toISOString();
    this.write({ v: 1, held: true, instanceId: this.instanceId, lifecycleUid: this.lifecycleUid, releasedAt: this.releasedAt, gen });
  }

  /** A person asked to end the held seat; the settle that follows records it as ended. */
  markStopped(): void {
    if (this.gen !== undefined) this.stopped = true;
  }

  /** End the hold on the claim that takes the seat. */
  end(): void {
    if (this.gen === undefined) return;
    this.gen = undefined;
    try {
      unlinkSync(this.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.note(`hold record not removed: ${(e as Error).message}\n`);
    }
  }

  /** End the hold as the seat settles. A seat a person ended keeps an ended record beside its custody
   *  record, so a reader can see its authority still awaits retirement by its Manager's next start. */
  settle(): void {
    if (this.gen === undefined || !this.stopped) return this.end();
    this.gen = undefined;
    this.write({ v: 1, ended: true, instanceId: this.instanceId, lifecycleUid: this.lifecycleUid, releasedAt: this.releasedAt, endedAt: new Date().toISOString() });
  }

  private write(body: Record<string, unknown>): void {
    const tmp = `${this.path}.tmp`;
    try {
      writePrivate(tmp, `${JSON.stringify(body)}\n`);
      renameSync(tmp, this.path);
    } catch (e) {
      this.note(`hold record not written: ${(e as Error).message}\n`);
    }
  }
}
