import { existsSync } from "node:fs";
import { SPACE_ACCESS_UNCONFIRMED } from "./account-state.js";
import { hasDeferredWindowsManagerStart } from "./generation.js";
import type { Live } from "./manager.js";
import type { ManagerStartFailureCode } from "./manager-start-failure.js";
import { ManagerUnit, type ManagerChild } from "./manager-unit.js";
import { daemonManagerIntentFile } from "./manager-withdrawal.js";
import type { HostedManager } from "./protocol.js";

export function childIsLive(child: ManagerChild | undefined): boolean {
  return !!child?.pid && (child instanceof ManagerUnit ? child.connected : child.exitCode === null && child.signalCode === null);
}

/** An agent host that runs, and says that no agent app is installed here for it. */
export function withoutAgentApp(manager: Pick<HostedManager, "state" | "connectors"> | undefined): boolean {
  return manager?.state === "answering" && manager.connectors !== undefined && !manager.connectors.some(connector => connector.state === "available");
}

export function accessUnconfirmed(local: Live | undefined): boolean {
  return local?.view.state === "starting" && !local.stopping && childIsLive(local.child) && local.accessObservation?.child === local.child && local.accessObservation?.observedAt === local.view.observedAt;
}

export function hostedManagerStatus(space: string, view: HostedManager, current: Live | undefined, home: string, startupFailure: (space: string) => ManagerStartFailureCode | undefined, command: (text: string) => string): HostedManager {
  const starting = view.state === "starting" || view.state === "restarting" ? current : undefined;
  const retried = starting?.exits;
  const wait = starting?.stopping ? undefined : starting?.unitUnconfirmedSince;
  const code = view.state === "refused" ? startupFailure(space) : retried?.code;
  const target = code === "update-pending" ? current?.deferredWindowsTarget : undefined;
  return { ...view, ...(wait !== undefined ? { unitUnconfirmedSince: wait } : {}), ...(view.state === "starting" && accessUnconfirmed(current) ? { accessObservation: SPACE_ACCESS_UNCONFIRMED } : {}), hostingIntent: existsSync(daemonManagerIntentFile(space, home)), ...(retried ? { exitsInARow: retried.count } : {}), ...(code ? { startupFailure: code } : {}), ...(target && hasDeferredWindowsManagerStart(target) ? { windowsActivationDeferred: true } : {}), ...(view.next ? { next: command(view.next) } : {}), ...(view.reason ? { reason: command(view.reason) } : {}), ...(view.lastRefusal ? { lastRefusal: command(view.lastRefusal) } : {}) };
}
