/** @module index */
import { registry } from "@cotal-ai/core";
import register from "./factory.js";

export * from "./factory.js";

register({ contract: 1, register: (...providers) => registry.register(...providers) });
