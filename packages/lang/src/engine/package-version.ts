import { createRequire } from "node:module";

declare const retainedWorkerBuildVersion: string | undefined;

const version = typeof retainedWorkerBuildVersion === "string"
  ? retainedWorkerBuildVersion
  : (createRequire(import.meta.url)("../../package.json") as { version?: unknown }).version;
if (typeof version !== "string" || !version.trim())
  throw new Error("the cotal-lang package manifest has no version");

/** Captured once per isolate, so a later install cannot change the host's package identity. */
export const PACKAGE_VERSION = version;
