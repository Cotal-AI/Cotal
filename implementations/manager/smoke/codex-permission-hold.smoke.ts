/**
 * Bounded Manager control for a live Codex runtime held by an unanswered permission write.
 *
 * Run: pnpm smoke:manager-codex-permission-hold
 */
process.env.COTAL_PERMISSION_HOLD_ONLY = "1";
await import("./codex-wake-after-restart.smoke.js");
