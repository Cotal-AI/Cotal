import { daemonWaitLineStart } from "../daemon/update-generation.js";

/** Whether output holds the line an update prints while it waits for the daemon, for any version. Every smoke check that looks for that line uses this. */
export const printsWaitLine = (output: string): boolean => output.includes(daemonWaitLineStart);
