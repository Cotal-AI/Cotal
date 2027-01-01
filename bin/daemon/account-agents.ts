/**
 * What a signed-in account sees of this computer's agents, and its orders to stop one: a list and answers that go with the heartbeat.
 *
 * Both need a proof of this computer's own key, and the host's word, in this run of the service, that the
 * key is this computer's. A host that takes such a key echoes a header. Until it does, the heartbeat is the one that an
 * older service sends, and no key is made.
 */
import type { AuthSpaceCatalogAccount } from "@cotal-ai/core";
import { accountRecordDir } from "./account-identity.js";
import type { createAccountReconciler } from "./account-reconcile.js";
import { createAgentStops, type AgentStops, type Asked, type StopAck } from "./agent-stops.js";
import { computerProof, forgetComputerKey, type RequestProof } from "./computer-key.js";
import type { createHostedManagers } from "./manager.js";
import { processReport, type ProcessReport } from "./process-report.js";

/** How the polls of one sign-in use this computer's key. */
export interface KeyUse {
  account?: AuthSpaceCatalogAccount;
  prove?: RequestProof;
  /** The host said that the key is this computer's. */
  enrolled?: true;
  /** Nothing is asked or proved until the service starts again or the person signs in again. */
  off?: true;
  /** The next heartbeat goes with the next poll. */
  soon?: boolean;
  /** The refused proof is in the log. */
  said?: true;
  /** The orders whose answer the host has. */
  told?: ReadonlySet<string>;
}

/** What one heartbeat carries for this computer's agents. */
export interface AgentHeartbeat { readonly proof?: "ask" | RequestProof; readonly processes?: ProcessReport; readonly stopAcks?: readonly StopAck[] }

/** The host's answer to a heartbeat: its echo, and its word about the key. */
export interface KeyAnswer { readonly takesKey?: true; readonly keyState?: string }

export function createAccountAgents(home: string, { processes, stops, log }: {
  /** The agents in this account's spaces. Undefined while nobody can say. */
  readonly processes: (owner: string) => Promise<ProcessReport | undefined>;
  readonly stops: AgentStops;
  readonly log: (line: string) => void;
}) {
  const stop = (use: KeyUse, line: string) => { use.off = true; delete use.prove; log(`daemon: ${line}, so the account can't show this computer's agents`); };
  const keeper = (account: AuthSpaceCatalogAccount) => ({ key: account.ownerKey, dir: accountRecordDir(home, account) });
  return {
    /** A heartbeat of this account should not wait for its minute. */
    due: (account: AuthSpaceCatalogAccount, use: KeyUse): boolean => use.soon === true || (use.enrolled === true && stops.acks(keeper(account)).some(ack => !use.told?.has(ack.orderId))),
    /** The proof for a read. Without one the host names no orders. */
    reading: (use: KeyUse): RequestProof | undefined => use.enrolled && use.prove,
    /** The orders in an answer to a request that carried a proof. */
    offer(account: AuthSpaceCatalogAccount, use: KeyUse, body: unknown, asked: Asked): void {
      if (use.enrolled) stops.offer(keeper(account), (body as { stopOrders?: unknown } | undefined)?.stopOrders, asked);
    },
    /** The service hands its orders over to the next one, or goes on after all. */
    pause: stops.pause, resume: stops.resume,
    /** What the next heartbeat carries. It never fails: without a list the heartbeat goes alone. */
    async heartbeat(account: AuthSpaceCatalogAccount, use: KeyUse): Promise<AgentHeartbeat> {
      use.account = account;
      if (use.off) return {};
      if (!use.prove) return { proof: "ask" };
      const list = use.enrolled ? await processes(account.ownerKey).catch(() => undefined) : undefined;
      return { proof: use.prove, ...(list ? { processes: list } : {}), ...(use.enrolled ? { stopAcks: stops.acks(keeper(account)) } : {}) };
    },
    /** The host answered a heartbeat. */
    answered(account: AuthSpaceCatalogAccount, use: KeyUse, sent: AgentHeartbeat, { takesKey, keyState }: KeyAnswer): void {
      const before = use.enrolled;
      delete use.enrolled; use.soon = false;
      if (!sent.proof) return;
      if (!takesKey) { delete use.prove; return; }
      if (sent.proof === "ask") {
        try { use.prove = computerProof(home, account); use.soon = true; }
        catch { stop(use, "this computer's key for the account can't be read or made"); }
        return;
      }
      if (keyState === "enrolled") { use.enrolled = true; use.soon = !before; delete use.said; use.told = new Set(sent.stopAcks?.map(ack => ack.orderId)); }
      else if (keyState === "other-key") stop(use, "the account knows this computer by another key (remove this computer from the account and sign in again)");
      else if (keyState === "proof-refused" && !use.said) {
        use.said = true;
        log("daemon: the account did not accept this computer's proof, so it can't show this computer's agents. Check this computer's clock");
      }
    },
    /** The account removed this computer. */
    forget(use: KeyUse | undefined): void {
      if (!use?.account) return;
      try { forgetComputerKey(home, use.account); delete use.prove; }
      catch { log("daemon: this computer was removed from the account, but its key for the account could not be deleted"); }
    },
  };
}

export type AccountAgents = ReturnType<typeof createAccountAgents>;

/** The service's own: what its hosted Managers run, in the spaces that its records hold for the account, and their Stop. */
export function serviceAccountAgents(home: string, managers: ReturnType<typeof createHostedManagers>, reconciler: ReturnType<typeof createAccountReconciler>, log: (line: string) => void): AccountAgents {
  return createAccountAgents(home, { log, stops: createAgentStops({ stop: managers.stopAgent, spaces: reconciler.custody, log }),
    async processes(owner) {
      const spaces = reconciler.custody(owner), hosts = await managers.processes();
      // A Manager that should run here and has not started yet has not answered either.
      const waiting = [...spaces.keys()].filter(space => !hosts?.some(host => host.space === space) && managers.status(space).hostingIntent === true);
      return hosts && processReport(spaces, [...hosts, ...waiting.map(space => ({ space }))]);
    },
  });
}
