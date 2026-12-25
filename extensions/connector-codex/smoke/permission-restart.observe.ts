/** Run the real-host F1 observation.
 * Run: pnpm exec tsx extensions/connector-codex/smoke/permission-restart.observe.ts */
process.env.COTAL_OBSERVE_PERMISSION_RESTART = "1";
await import("./codex-skill-command-auth.smoke.js");
