import type { Plugin } from "@opencode-ai/plugin";
import { cotalBody } from "./plugin-body.js";

export {
  SESSION_RETIRED,
  SETTLE_ABANDONED,
  WAL_REAPED,
  WAL_KEPT,
  modelRefusalSentence,
  verifyServerModel,
  settleWithin,
  SurfacedBatch,
} from "./plugin-seams.js";

export const cotal: Plugin = async (input) => cotalBody(input?.directory);
