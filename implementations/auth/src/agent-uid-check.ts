import { parseAgentUid } from "@cotal-ai/core";

export function isAgentUid(value: unknown): boolean {
  try {
    parseAgentUid(value);
    return true;
  } catch {
    return false;
  }
}
