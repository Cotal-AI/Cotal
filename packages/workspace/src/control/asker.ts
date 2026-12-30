import type { ControlTarget } from "../control-target.js";
import { sharedConnection, type SharedConnection } from "./connection.js";
import { askManager, type ControlClient, type ManagerPin, type ManagerReply } from "./manager.js";

/** How long one sign-in is used. It lasts five minutes, and the longest request may take two of them. */
const SIGN_IN_USED_MS = 120_000;

/** Many requests to one Manager. `end` closes their connection once the last one has its answer. */
export interface ManagerAsker {
  readonly ask: (command: string, args: Record<string, unknown> | undefined, timeoutMs: number) => Promise<ManagerReply>;
  readonly end: () => void;
}

interface SignIn {
  readonly target: ControlTarget;
  readonly at: number;
  readonly connection: SharedConnection;
  inUse: number;
}

/** Asks one Manager over longer than one sign-in lasts. A space admits 60 connects a minute from an account's CLI, which
 *  its person uses as well, so the requests of one sign-in go over one connection. When a sign-in cannot be renewed,
 *  the present one is used and the next request tries again. */
export function managerAsker(client: ControlClient, pin: ManagerPin, signIn: () => Promise<ControlTarget>, first?: ControlTarget): ManagerAsker {
  const begin = (target: ControlTarget): SignIn => ({ target, at: Date.now(), connection: sharedConnection(), inUse: 0 });
  let current = first && begin(first);
  let renewing: Promise<SignIn> | undefined;
  const closeUnused = (one: SignIn | undefined): void => {
    if (one && one !== current && one.inUse === 0) void one.connection.close().catch(() => {});
  };
  const renew = async (): Promise<SignIn> => {
    const before = current;
    try { current = begin(await signIn()); }
    catch (error) { if (!before) throw error; return before; }
    closeUnused(before);
    return current;
  };
  return {
    ask: async (command, args, timeoutMs) => {
      const used = current && Date.now() - current.at < SIGN_IN_USED_MS ? current : await (renewing ??= renew().finally(() => { renewing = undefined; }));
      used.inUse++;
      const { space, server, auth } = used.target;
      try { return await askManager(client, space, server, command, args, auth, auth.bearer ? "owner" : "any", timeoutMs, { ...pin, connection: used.connection }); }
      finally { used.inUse--; closeUnused(used); }
    },
    end: () => { const last = current; current = undefined; closeUnused(last); },
  };
}
