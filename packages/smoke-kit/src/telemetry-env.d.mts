export const smokeTelemetryOff: Readonly<{ DO_NOT_TRACK: "1"; COTAL_TELEMETRY: "off" }>;
export function smokeTelemetryEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function assertSmokeTelemetryOff(env?: NodeJS.ProcessEnv): void;
