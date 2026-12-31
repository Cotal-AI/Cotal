import { Store } from "../lib/store";
import { matches, type SpaceRow } from "../space-rows";
import type { Context } from "./context";

/** Keeps a text on this computer under a name. It may refuse. */
export type Keeper = Pick<Storage, "getItem" | "setItem">;
export interface HiddenSpace { readonly space: string; readonly provider?: string; readonly catalogId?: string }
export interface HiddenState {
  readonly spaces: readonly HiddenSpace[];
  /** They stand on the page below the others. */
  readonly open: boolean;
}

const KEY = "hidden-spaces";
/** The same short name can mean another space under another sign-in, or later on. */
const same = (a: HiddenSpace, b: HiddenSpace): boolean => a.space === b.space && matches(a, b);

/** What was kept. A text that makes no sense hides nothing. */
function kept(keeper: Keeper | undefined): HiddenSpace[] {
  try {
    const saved: unknown = JSON.parse(keeper?.getItem(KEY) ?? "[]");
    return !Array.isArray(saved) ? [] : saved.flatMap(item => {
      const { space, provider, catalogId } = (item ?? {}) as Record<string, unknown>;
      return typeof space !== "string" ? [] : [{ space, ...(typeof provider === "string" ? { provider } : {}), ...(typeof catalogId === "string" ? { catalogId } : {}) }];
    });
  } catch { return []; }
}

/** The spaces the person took off this computer's list. Only one that is off stays away, and nothing changes in the space itself. */
export class Hidden extends Store<HiddenState> {
  constructor(private readonly app: Pick<Context, "tell">, private readonly keeper?: Keeper) { super({ spaces: kept(keeper), open: false }); }

  has(row: Pick<SpaceRow, "space" | "provider" | "catalogId" | "group">): boolean { return row.group === "other" && this.get().spaces.some(item => same(item, row)); }

  hide({ space, provider, catalogId }: HiddenSpace): void {
    const one = { space, ...(provider ? { provider } : {}), ...(catalogId ? { catalogId } : {}) };
    this.keep([...this.get().spaces.filter(item => !same(item, one)), one]);
  }

  show(row: HiddenSpace): void { this.keep(this.get().spaces.filter(item => !same(item, row))); }

  toggle(): void { this.set({ open: !this.get().open }); }

  /** One that is in use here belongs on the list, also after it is turned off again. */
  used(rows: readonly SpaceRow[]): void {
    const { spaces } = this.get(), left = spaces.filter(item => !rows.some(row => row.group === "using" && same(item, row)));
    if (left.length < spaces.length) this.keep(left);
  }

  private keep(spaces: readonly HiddenSpace[]): void {
    this.set({ spaces, open: this.get().open && spaces.length > 0 });
    try { this.keeper?.setItem(KEY, JSON.stringify(spaces)); }
    catch { this.app.tell("Cotal couldn't save which spaces are hidden. After a restart, the list is as it was before.", true); }
  }
}
