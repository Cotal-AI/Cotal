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

declare module 'claude-code' {
  interface PluginState {
    cotal: {
      hold: Hold;
      modelSwitch: { session: string; model?: string; effort?: string };
      /** The conversation that last read the seat's Operating Model and limits, and the section it got.
       *  `session` is empty after a compaction, so the next prompt reads them again. */
      standing: { session: string; text?: string };
    };
  }
}
