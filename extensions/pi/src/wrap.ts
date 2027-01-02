import { piPackages } from "./pi-packages.js";

let wrapTextWithAnsi: typeof import("@earendil-works/pi-tui").wrapTextWithAnsi;

/** Reads Pi's wrapper. A component draws only after this. */
export async function readyToWrap(): Promise<void> {
  ({ wrapTextWithAnsi } = await piPackages().tui());
}

/**
 * Pi TUI component for static Cotal text.
 *
 * Pi's renderer requires every returned line to fit the `width` column budget.
 * Use the host's own ANSI/grapheme-aware wrapper so Cotal and Pi cannot disagree
 * about the width of emoji, CJK, combining marks, or styled text.
 */
export function wrapped(line: string): { render(width: number): string[]; invalidate(): void } {
  return {
    invalidate(): void {},
    render(width: number): string[] {
      return wrapTextWithAnsi(line, Math.max(1, width));
    },
  };
}
