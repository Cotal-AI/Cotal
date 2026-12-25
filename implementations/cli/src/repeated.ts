import { registry } from "@cotal-ai/core";
import { baseProcesses } from "./process-rows.js";
import { historyCommand, inputCommand, psCommand, sendCommand, stopCommand, whoamiCommand, whoCommand } from "./repeated-commands.js";

/** Registers the repeated commands and this package's process rows, with the hidden command one of them
 *  starts, and no other command. The modules it imports also register the exec endpoint and broker services
 *  and the space catalog consumer. `@cotal-ai/cli` can be imported after this and registers the rest. */
registry.register(...baseProcesses, sendCommand, historyCommand, stopCommand, psCommand, inputCommand, whoCommand, whoamiCommand);
