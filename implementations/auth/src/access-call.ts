/**
 * The `call` action of SPEC 15.1: calling each listed command on one instance of one endpoint. A rule
 * or grant carries up to 16 commands, and every command is its own decision, so a query names one.
 * Pure helpers over plain data: no rule logic lives here.
 */

type PersonKey = string;

/** A `call` action: the commands, the endpoint by `[name, owner]`, and the one instance they are called on. */
export type AccessCall = {
  readonly call: readonly string[];
  readonly endpoint: readonly [name: string, owner: PersonKey];
  readonly instanceId: string;
};

/** An instance registered for an endpoint, with the commands its current contract lists. */
export type AccessInstance = {
  readonly endpoint: readonly [name: string, owner: PersonKey];
  readonly instanceId: string;
  readonly commands: readonly string[];
};

export const isCall = (action: string | AccessCall): action is AccessCall => typeof action !== "string";

export const sameEndpoint = (a: readonly [string, string], b: readonly [string, string]): boolean => a[0] === b[0] && a[1] === b[1];

/** One string for each distinct action, for a memo. */
export const actionKey = (action: string | AccessCall): string =>
  isCall(action) ? JSON.stringify(["call", action.endpoint, action.instanceId, action.call]) : action;

/** Does a rule's or grant's action decide a query's action? A call covers a query for the same endpoint and instance whose every command it lists. */
export function actionCovers(held: string | AccessCall, queried: string | AccessCall): boolean {
  if (!isCall(held) || !isCall(queried)) return held === queried;
  return sameEndpoint(held.endpoint, queried.endpoint) && held.instanceId === queried.instanceId && queried.call.every(command => held.call.includes(command));
}

/** Is the instance registered for the endpoint with a current contract that lists every command? */
export function isRegistered(instances: readonly AccessInstance[], action: AccessCall): boolean {
  return instances.some(item =>
    sameEndpoint(item.endpoint, action.endpoint) && item.instanceId === action.instanceId && action.call.every(command => item.commands.includes(command)));
}
