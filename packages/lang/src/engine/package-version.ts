import { createRequire } from "node:module";

declare const COTAL_WORKER_PACKAGE_VERSION: string | undefined;

const version = typeof COTAL_WORKER_PACKAGE_VERSION === "string"
  ? COTAL_WORKER_PACKAGE_VERSION
  : (createRequire(import.meta.url)("../../package.json") as { version?: unknown }).version;
if (typeof version !== "string" || !version.trim())
  throw new Error("the cotal-lang package manifest has no version");

/** Captured once per isolate, so a later install cannot change the host's package identity. */
export const PACKAGE_VERSION = version;
