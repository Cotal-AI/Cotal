/** Run the console's channel delete (`deleteChannel` of @cotal-ai/workspace/control) the way the console calls it: the mesh is resolved
 *  from the folder it runs in, with no explicit credentials. Prints its answer as one JSON line. Not shipped: this file lives under `smoke/`. */
import { deleteChannel } from "@cotal-ai/workspace/control";

const [space, channel] = process.argv.slice(2);
console.log(JSON.stringify(await deleteChannel({ space }, channel!)));
