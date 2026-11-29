export function isAgentUid(value: unknown): value is string {
  return typeof value === "string" && /^ag_[a-z2-7]{26}$/.test(value);
}

export function isLinkOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}
