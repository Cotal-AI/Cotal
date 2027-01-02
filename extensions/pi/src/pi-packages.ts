/**
 * Pi's own packages, as Cotal's program reaches them. Pi's extension loader finds them under these names, and so does Node where they are
 * installed beside Cotal. A program that Node loads for `entry.ts` finds neither, so that entry lends it the loader's.
 */
export interface PiPackages {
  tui(): Promise<typeof import("@earendil-works/pi-tui")>;
  codingAgent(): Promise<typeof import("@earendil-works/pi-coding-agent")>;
  ai(): Promise<typeof import("@earendil-works/pi-ai")>;
}

let packages: PiPackages = {
  tui: () => import("@earendil-works/pi-tui"),
  codingAgent: () => import("@earendil-works/pi-coding-agent"),
  ai: () => import("@earendil-works/pi-ai"),
};

export const piPackages = (): PiPackages => packages;
export const lendPiPackages = (lent: PiPackages): void => { packages = lent; };
