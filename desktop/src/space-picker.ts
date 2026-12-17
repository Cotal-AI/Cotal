import { sameProvider, type AccountSpace, type ComputerAccount } from "./model";
import type { spaceItem } from "./space-list";

export function pickerScope(account: ComputerAccount | undefined): string {
  return JSON.stringify([account?.idpUrl, account?.sub, account?.machineId, account?.mode, account?.hostSupport]);
}

type Target = { group: ReturnType<typeof spaceItem>["group"] | "unknown" | "new"; entry?: AccountSpace; refused: boolean };

/** A catalog refresh grants no choice. A changed target must be selected again, even if its label stayed the same. */
export function spacePicker(select: HTMLSelectElement, account: () => ComputerAccount | undefined, target: (space: string) => Target | undefined) {
  const message = document.getElementById("no-other-spaces")!;
  // A deferred status can be superseded before the catalog arrives. Remember even a temporary account change.
  let scope: string | null | undefined;
  let choice: string | undefined;
  function observe(owner: ComputerAccount | undefined): void {
    if (scope !== undefined && scope !== pickerScope(owner)) scope = null;
  }

  function offer(space: string) {
    const owner = account();
    if (!space || scope !== pickerScope(owner)) return;
    const item = target(space);
    if (!item?.entry?.provider || owner?.mode === "sign-in-required" || owner?.mode === "signed-out") return;
    const { provider, catalogId } = item.entry;
    if (owner?.idpUrl && !sameProvider(owner.idpUrl, provider)) return;
    if (item.group === "removed") {
      if (!(owner?.mode === "account" && owner.hostSupport === "supported" && owner.idpUrl && owner.sub && catalogId)) return;
    } else if (item.group !== "new" || item.refused) return;
    return { route: item.group === "removed" ? "restore" : "setup", key: JSON.stringify([space, provider, catalogId, item.group]) };
  }
  function selected() {
    const current = offer(select.value);
    if (current && current.key === choice) return current.route;
  }
  function reset(): void {
    choice = scope = undefined;
    select.value = "";
    message.textContent = "";
  }
  function sync(): void {
    if (scope === undefined) return;
    if (scope !== pickerScope(account())) {
      scope = null;
      choice = undefined;
      if (select.options.length !== 1 || select.options[0]?.value) select.replaceChildren(new Option("Choose a space", ""));
      message.textContent = "The account changed. Refresh spaces to choose again.";
      return;
    }
    let available = 0;
    for (const option of select.options) {
      if (!option.value) continue;
      option.disabled = !offer(option.value);
      if (!option.disabled) available++;
    }
    if (!selected()) {
      choice = undefined;
      select.value = "";
    }
    message.textContent = available ? "" : "No spaces are available to add.";
  }
  return {
    reset, sync, selected, observe,
    syncDefaults(allowed: (space: string) => boolean) {
      for (const option of select.options) option.disabled = !!option.value && !allowed(option.value);
      if (select.selectedOptions[0]?.disabled) select.value = "";
    },
    choose() { choice = offer(select.value)?.key; },
    async refresh(load: () => Promise<void>) {
      reset();
      scope = pickerScope(account());
      try {
        await load();
        sync();
      } catch (error) {
        reset();
        select.replaceChildren(new Option("Choose a space", ""));
        message.textContent = "Could not refresh the space list. Select Refresh spaces to try again.";
        throw error;
      }
    },
  };
}
