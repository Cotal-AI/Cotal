/** What a sign-out did with this computer's record of the account, where that record couldn't be used. `set-aside`: it was damaged and was moved
 *  away, so the next sign-in lists the computer anew. `kept`: it was damaged and is still there. `other-version`: a newer Cotal may have written it. */
export type ComputerRecordOutcome = "set-aside" | "kept" | "other-version";

const NOTICE: Record<ComputerRecordOutcome, string> = {
  "set-aside": "Cotal couldn't read this computer's record for this account. The account may still list this computer. If you sign in again, it's listed as a new one. You can remove the old one on the Computers page.",
  kept: "Cotal couldn't read this computer's record for this account, and it's still there. After you sign in again, sign out once more and Cotal tries again.",
  "other-version": "A newer version of Cotal may have written this computer's record for this account, so Cotal kept it. Update Cotal before you sign in again.",
};

/** What the person is told about it. Nothing for an answer that this version doesn't know. */
export const computerRecordNotice = (outcome: unknown): string | undefined =>
  typeof outcome === "string" && Object.hasOwn(NOTICE, outcome) ? NOTICE[outcome as ComputerRecordOutcome] : undefined;
