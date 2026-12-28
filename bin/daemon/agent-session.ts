export function inAgentSession(): boolean {
  return Boolean(process.env.COTAL_LIFECYCLE_UID || process.env.COTAL_MANAGER_INSTANCE);
}
