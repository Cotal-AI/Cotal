/** Run the console's channel delete (`deleteChannel` of @cotal-ai/workspace/control) in a child process of its own, so a smoke
 *  controls its working folder, and print its answer as one JSON line. Not shipped: this file lives under `smoke/`. */
import { deleteChannel } from "@cotal-ai/workspace/control";

const [server, space, creds, channel] = process.argv.slice(2);
console.log(JSON.stringify(await deleteChannel({ server, space, creds }, channel!)));
