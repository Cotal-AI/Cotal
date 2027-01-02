import { proveRepeatedWideningAfterBind } from "./_owner-post-widening.js";

const modes = ["readable", "unreadable", "slow", "unanswered"] as const;
const selected = process.argv[2];
if (selected !== undefined && !modes.some(mode => mode === selected)) throw new Error(`Unknown case: ${selected}`);
for (const mode of modes) {
  if (selected === undefined || selected === mode) await proveRepeatedWideningAfterBind(mode);
}
