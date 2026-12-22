// The hooks module's saved state. Claude Code checks every `$.state` key the module names against
// this contract and refuses to load a module that uses an undeclared one.
/** This session's hold under an app host (`hooks/hold.js`): one attempt per hold from a connect to
 *  its release, the host process it was taken in, and the running hold's background task. */
export type Hold = {
  held: boolean;
  session: string;
  attempt?: number;
  host?: { pid: number; start: string };
  task?: string;
};

export type ReloadInventory = { digest: string; count: number };
export type Reload =
  | {
      v: 1;
      phase: "running";
      session: string;
      id: string;
      route: string;
      command: "reload-plugins";
      args: "";
      before: ReloadInventory;
      at: number;
    }
  | {
      v: 1;
      phase: "handoff";
      session: string;
      id: string;
      route: string;
      command: "reload-plugins";
      args: "";
      before: ReloadInventory;
      at: number;
      claim: string;
      after?: ReloadInventory;
      changed?: boolean;
    };

declare module 'claude-code' {
  interface PluginState {
    cotal: {
      hold: Hold;
      reload: { pending?: Reload };
    };
  }
}
