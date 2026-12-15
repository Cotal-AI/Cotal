// Loading the kit opts every child that inherits this process's environment out of telemetry, the
// same default CI sets for the whole job. A suite that tests sending builds that one child's
// environment itself. Only test code imports the kit, so a CLI started from a source checkout is
// unaffected.
process.env.DO_NOT_TRACK = "1";

/** Apply these after building a fixture's environment, including any scrub or overrides. */
export const smokeTelemetryOff = Object.freeze({ DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off" });

/** Ordinary smoke children never inherit the calling shell's telemetry preference. */
export function smokeTelemetryEnv(env = process.env) {
  return { ...env, ...smokeTelemetryOff };
}

/** Use at the final CLI spawn boundary so a later scrub cannot silently undo the opt-out. */
export function assertSmokeTelemetryOff(env) {
  if (env?.DO_NOT_TRACK !== smokeTelemetryOff.DO_NOT_TRACK || env?.COTAL_TELEMETRY !== smokeTelemetryOff.COTAL_TELEMETRY)
    throw new Error("Smoke CLI child needs DO_NOT_TRACK=1 and COTAL_TELEMETRY=off");
}
