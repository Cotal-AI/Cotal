/**
 * The node-free entry for a reader of the `agent` endpoint (SPEC 13.22), published as
 * `@cotal-ai/core/agent-contract`: the command names, bounds, types and closed schemas as data, the
 * Web Crypto prompt digest, the AG-UI frame kind, the event channel name helpers a frame decoder
 * uses to check a frame's sender, and the closed tool call view (SPEC 13.19). A browser bundles it
 * with no Node built-in, and loading it computes no digest. The compiled contracts, the cluster
 * document and the synchronous digest stay on the package root, which needs Node.
 *
 * Every runtime export is the same object the package root exports.
 */
export * from "./agent-endpoint-schema.js";
export { AGUI_FRAME_KIND, AGUI_EVENT_TYPE, isAguiFramePart } from "./agui-kind.js";
export { EVENT_CHANNEL_PREFIX, eventChannel, eventChannelPrincipal, isEventChannel } from "./event-channel.js";
export { TOOL_VIEW_DIFFS_MAX, TOOL_VIEW_KINDS, TOOL_VIEW_LOCATIONS_MAX, TOOL_VIEW_MAX_BYTES, TOOL_VIEW_PATH_MAX, TOOL_VIEW_TITLE_MAX, isToolView, toolViewDefect } from "./tool-view.js";
export type { PresenceAgentEndpoint, PresenceNativeControls, PresencePrompts, PresenceSent, ToolView, ToolViewDiff, ToolViewKind, ToolViewLocation } from "./types.js";
