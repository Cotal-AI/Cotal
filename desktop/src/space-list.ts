import { approvalFailure, closedApproval, closedApprovalView, launchReady, sameProvider, spacePresentation, type AccountSpace, type ComputerAccount, type ComputerSpace, type SurfaceState } from "./model";
import { ROW_COPY, SURFACE_COPY, surfaceOf } from "./surface-copy";

type SpaceGroup = "using" | "review" | "removed";
type Item = ReturnType<typeof spacePresentation> & { group: SpaceGroup };

/** A working space cannot settle another space's removal. Leave startup, outages and existing remedies alone. */
export function spaceSummary(base: SurfaceState, review: readonly { space: string; shown: Item }[]): SurfaceState {
  if (!review.length || !["connected", "no-space", "account-only"].includes(base.cause)) return base;
  const attention = review.filter(item => item.shown.word === "Needs you");
  const description = base.description === SURFACE_COPY[base.cause].description ? "" : base.description;
  if (!attention.length) return { ...base, title: "Spaces", description };
  const title = attention.length === 1 ? "1 space needs review" : `${attention.length} spaces need review`;
  return { ...surfaceOf("spaces-need-you"), title, description, openRow: attention[0]!.space };
}

/** A Manager can answer without a usable connector or launch identity. Neither is proof it is gone. */
export function removalPending(space: string, managers: unknown): boolean {
  return !Array.isArray(managers) || managers.some(host => host?.space === space &&
    (host.state === "answering" || host.state === "starting" || host.state === "restarting" || host.registrationCleanup));
}

function checkRow(text: string): Item {
  return { group: "review", word: "Needs you", text, fix: { action: "check", label: "Check again", text } };
}

/** A write reply ends the spinner, not the uncertainty. Only a current frame can show use.
 * This window cannot establish a terminal no-write or recover an attempt after reopening. */
export function pendingAdds(owner: () => ComputerAccount | undefined, catalog: ReadonlyMap<string, AccountSpace>) {
  function target(space: string) {
    const account = owner(), entry = catalog.get(space);
    return { space, idp: account?.idpUrl, sub: account?.sub, machine: account?.machineId, catalogId: entry?.catalogId, provider: entry?.provider };
  }
  type Target = ReturnType<typeof target>;
  const attempts = new Set<Target>();
  function sameOwner(a: Target, b: Target) {
    return a.idp === b.idp && a.sub === b.sub && a.machine === b.machine;
  }
  function matches(item: Target, now: Target) {
    return item.space === now.space && (!item.idp || !now.idp || item.idp === now.idp || sameProvider(item.idp, now.idp))
      && (!item.sub || !now.sub || item.sub === now.sub) && (!item.machine || !now.machine || item.machine === now.machine)
      && (!item.catalogId || !now.catalogId || item.catalogId === now.catalogId);
  }
  return {
    begin(space: string) {
      const attempt = target(space);
      return () => attempts.add(attempt);
    },
    *spaces() {
      // Do not introduce a missing row from a different or unresolved account.
      if (owner()?.mode !== "account") return;
      for (const item of attempts) {
        const now = target(item.space);
        if (sameOwner(item, now) && matches(item, now)) yield item.space;
      }
    },
    review(space: string) {
      if (!attempts.size) return;
      const now = target(space);
      for (const item of attempts) if (matches(item, now)) {
        return checkRow(sameOwner(item, now) ? "Cotal couldn’t confirm whether this space was added to this computer." : "Cotal couldn’t confirm this space’s status.");
      }
    },
    observe(rows: ReadonlyMap<string, ComputerSpace>, connections: ReadonlyMap<string, string>, managers: unknown) {
      if (owner()?.mode !== "account" || owner()?.hostSupport !== "supported" || !Array.isArray(managers)) return;
      for (const item of attempts) {
        const { space, idp, sub, machine, catalogId } = item, now = target(space), row = rows.get(space);
        if (!idp || !sub || !machine || !catalogId || !sameProvider(idp, item.provider) || !sameProvider(idp, now.provider)
          || !sameOwner(item, now) || catalogId !== now.catalogId) continue;
        if (!row?.desired || row.observed !== "connected" || row.machineService === "local-state-error" || row.removal
          || spacePresentation(row, true).fix || connections.get(space) !== "launch-ready") continue;
        const hosts = managers.filter(host => host?.space === space);
        if (hosts.length === 1 && launchReady(hosts[0]) && !hosts[0].registrationCleanup) attempts.delete(item);
      }
    },
  };
}

/** One decision controls the list, sentence and action. Never turn a failed removal into an Add. */
export function spaceItem(row: ComputerSpace | undefined, state: string, managers: unknown, approval?: string): Item {
  if (!row) return state === "approval-pending"
    ? { group: "using", word: "Reconnecting", text: ROW_COPY.ownerWaiting }
    : { group: "using", word: "Working", text: ROW_COPY.connected };
  const removed = row.observed === "removed on this computer";
  const uncertain = row.machineService === "local-state-error" || row.observed === "local-state-error";
  const review = removed || row.removalNeedsRepair || row.removal || uncertain;
  if (!review && approval !== undefined && !row.withdrawalNeeded && !row.hostingNeedsRepair && !row.serviceIdentityNeedsRepair && closedApproval(row)) {
    return { group: "using", ...closedApprovalView(row, state === "launch-ready", approvalFailure(approval)) };
  }
  const view = spacePresentation(row, state === "launch-ready");
  if (!review) return { group: "using", ...view };
  if (row.removal?.state === "running" || view.fix) return { group: "review", ...view };
  if (removed && !uncertain && !row.removal && !view.word && !removalPending(row.space, managers)) return { group: "removed", text: view.text };
  return checkRow(view.word && !uncertain ? view.text : "Cotal couldn’t confirm that this space was removed from this computer.");
}
