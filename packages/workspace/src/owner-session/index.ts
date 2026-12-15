/**
 * `@cotal-ai/workspace/owner-session`: a session client's view of a Cotal space as the owner of its
 * agents, over NATS from this machine. `openLiveMesh` binds the {@link Mesh} interface to a real
 * space: the launch lists and the launch, the agent list and the commands sent to one agent, its
 * `agent` endpoint, and its frames and presence. The ACP bridge drives a seat through it, and so can
 * a terminal client, without importing an implementation.
 */
export {
  agentCatalogs, answeredReads, frameOf, listedChoice, managerChoice, managerPlan, namesDeregister, openLiveMesh, runningManagers,
  type LiveMeshOptions,
} from "./live-mesh.js";
export {
  AgentCallFailed, defaultManager, deregisterRemedy, LaunchListsRefused, NoLaunchManager, NoManagerRegistered, SignInRequired,
  type AgentCatalog, type AguiEventLike, type CatalogModel, type ChannelRow, type FrameHistory, type HarnessSessionRow, type HarnessSessions, type ManagerChoice, type Mesh,
  type NativeActionCall, type NativeActionStateCall, type NativeControlsCall, type PersonaRow,
  type PromptCounter, type RosterEntry, type SeatCondition, type SeatFrame, type SeatList, type SeatRef, type SeatRow, type SpawnRequest,
} from "./mesh.js";
