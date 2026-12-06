import { ownerRefusalOf, ownerRefusalSentence, ownerRepairLine, recordOwnerRefusal, repairFolderOwners, retentionIdentity } from "@cotal-ai/workspace";

/** On Windows, make this account the owner of the connector storage folders the update is about to use when an
 *  elevated shell left them owned by Administrators or SYSTEM. It runs before the connector storage check, which then
 *  passes or refuses as it always does. A folder it may not repair, or cannot, is left exactly as it was. */
export function repairUpdateFolderOwners(report: (line: string) => void): void {
  if (process.platform !== "win32") return;
  try {
    const leaf = retentionIdentity()?.path;
    if (leaf === undefined) return;
    for (const repair of repairFolderOwners(leaf)) report(ownerRepairLine(repair));
  } catch { /* The storage check that follows reports what it finds. */ }
}

/** The sentence for a person when the connector storage check refused a folder because of its owner or its access
 *  list, with the folder kept in the diagnostics file. Undefined for any other error, which keeps its own message. */
export function wordOwnerRefusal(error: unknown): string | undefined {
  const found = ownerRefusalOf(error);
  if (found === undefined) return undefined;
  recordOwnerRefusal(found);
  return ownerRefusalSentence;
}
