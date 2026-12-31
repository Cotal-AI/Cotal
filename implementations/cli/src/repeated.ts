import { registry, type Extension } from "@cotal-ai/core";
import { baseProcesses } from "./process-rows.js";
import { historyCommand, inputCommand, psCommand, sendCommand, statusCommand, stopCommand, whoamiCommand, whoCommand } from "./repeated-commands.js";
import { sleepWakeCommands } from "./commands/sleep-wake.js";

/** Registers the repeated commands and this package's process rows, with the hidden command one of them
 *  starts, and no other command. The modules it imports also register the exec endpoint and broker services
 *  and the space catalog consumer. `@cotal-ai/cli` holds the same objects and can be imported before this or
 *  after it. Whichever loads second registers only the entries that are not there yet. */
const registered = new Set<Extension>(registry.all());
registry.register(...[...baseProcesses, sendCommand, historyCommand, stopCommand, ...sleepWakeCommands, psCommand, inputCommand, whoCommand, whoamiCommand, statusCommand].filter((entry) => !registered.has(entry)));
