import { assertDerivedOwnerToken, assertValidOwnerToken } from "@cotal-ai/core";

export function ledgerRowFilename(owner: string, actor: string): string {
  assertDerivedOwnerToken(owner);
  assertValidOwnerToken(actor);
  return `${owner}.${actor}.json`;
}
