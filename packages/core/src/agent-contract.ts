/**
 * The node-free entry for a reader of the `agent` endpoint (SPEC 13.22), published as
 * `@cotal-ai/core/agent-contract`: the command names, bounds, types and closed schemas as data, the
 * Web Crypto prompt digest, the AG-UI frame kind, and the event channel name helpers a frame decoder
 * uses to check a frame's sender. A browser bundles it with no Node built-in, and loading it
 * computes no digest. The compiled contracts, the cluster document and the synchronous digest stay
 * on the package root, which needs Node.
 *
 * Every runtime export is the same object the package root exports.
 */
export * from "./agent-endpoint-schema.js";
export { AGUI_FRAME_KIND, AGUI_EVENT_TYPE, isAguiFramePart } from "./agui-kind.js";
export { EVENT_CHANNEL_PREFIX, eventChannel, eventChannelPrincipal, isEventChannel } from "./event-channel.js";
export type { PresenceAgentEndpoint, PresencePrompts } from "./types.js";
