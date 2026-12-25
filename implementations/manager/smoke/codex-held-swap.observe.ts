/** Run the real live-move F2 observation.
 * Run: pnpm exec tsx implementations/manager/smoke/codex-held-swap.observe.ts */
process.env.COTAL_OBSERVE_PERMISSION_SWAP = "1";
await import("./codex-live-move.smoke.js");
