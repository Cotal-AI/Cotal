/** @module index */
import "./register.js";

export { cotalAgent, COMMANDS, type CotalAgentOptions, type HiddenSessions, type ThreadLink, type ThreadLinks } from "./agent.js";
export { FrameMapper, type RunSignal } from "./frames.js";
export { promptParts } from "./turns.js";
export { openLiveMesh, frameOf } from "@cotal-ai/workspace/owner-session";
export type { Mesh, AgentCatalog, ManagerChoice, SeatRef, SeatRow, SeatFrame, SpawnRequest } from "@cotal-ai/workspace/owner-session";
export { SignInRequired } from "@cotal-ai/workspace/owner-session";
