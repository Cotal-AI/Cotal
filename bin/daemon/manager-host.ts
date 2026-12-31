import type { Socket } from "node:net";
import type { DaemonPaths } from "./endpoint.js";
import type { ManagerBinding } from "./manager-withdrawal.js";

export type ManagerTicket = { v: 1; nonce: string; version: string; binding?: ManagerBinding; native?: unknown };
export type ManagerIdentity = { pid: number; birth: string; launch: string; invocation?: string; native?: unknown };
export type ManagerLocation = { file: string; identity: string; socket: string; unit: string };
export type ManagerLaunch = { node: string; args: string[]; root: string; env: NodeJS.ProcessEnv };
export type ManagerPeer = { pid: number; birth?: string };
/** The daemon service's main process as the service manager reports it, that service's unit name and
 *  current invocation, and the notification policy in effect for that invocation. */
export type SupervisorAttestation = { unit: string; pid: number; birth: string; invocation: string; notifyAccess: string };

export interface DaemonWorkerHost {
  launch(unit: string, ownerUnit: string, launch: ManagerLaunch, folder: string): Promise<void>;
  verify(unit: string, identity: { pid: number; birth: string; invocation: string }): Promise<void>;
  stop(unit: string, folder: string): Promise<void>;
}

/** Native ownership and local transport for one independently hosted Manager. */
export interface ManagerHost {
  location(home: string, space: string, paths: DaemonPaths, ticket?: ManagerTicket): ManagerLocation;
  readRecord(file: string): unknown;
  assertAvailable(): Promise<void>;
  prepareLaunch(where: ManagerLocation, launch: ManagerLaunch): Promise<unknown>;
  launch(where: ManagerLocation, launch: ManagerLaunch, ticket: ManagerTicket): Promise<void>;
  alive(id: ManagerIdentity): boolean;
  inactive(where: ManagerLocation, ticket: ManagerTicket): Promise<boolean>;
  reap(where: ManagerLocation, ticket: ManagerTicket): void | Promise<void>;
  verify(where: ManagerLocation, id: ManagerIdentity, ticket: ManagerTicket): Promise<string>;
  signal(where: ManagerLocation, signal: "SIGTERM" | "SIGKILL", id: ManagerIdentity, invocation: string, ticket: ManagerTicket): Promise<void>;
  stop(where: ManagerLocation, id: ManagerIdentity, invocation: string, ticket: ManagerTicket, beforeForce?: () => void): Promise<void>;
  connect(where: ManagerLocation, id: ManagerIdentity): Promise<Socket>;
  listen(where: ManagerLocation, receive: (socket: Socket, peer: () => ManagerPeer | undefined) => void): Promise<() => void>;
  ownIdentity(where: ManagerLocation, ticket: ManagerTicket): Pick<ManagerIdentity, "invocation" | "native"> | Promise<Pick<ManagerIdentity, "invocation" | "native">>;
  /** Asks the service manager which process is the daemon service's main process. Throws when it
   *  attests none or cannot be asked. Absent on a host whose supervisor is not attested this way;
   *  on Linux that refuses every guarded frame. `daemonHome` only selects the service. */
  supervisor?(daemonHome: string | undefined): Promise<SupervisorAttestation>;
}
