import "./process-rows.js";
import { registry } from "@cotal-ai/core";
import { historyCommand, inputCommand, psCommand, sendCommand, statusCommand, stopCommand, whoamiCommand, whoCommand } from "./repeated-commands.js";

/** Registers the repeated commands and this package's process rows, and no other command. A process
 *  imports this or `@cotal-ai/cli`, which registers the same commands and refuses a second claim. */
registry.register(sendCommand, historyCommand, stopCommand, psCommand, inputCommand, whoCommand, whoamiCommand, statusCommand);
