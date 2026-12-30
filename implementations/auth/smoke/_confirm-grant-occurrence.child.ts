/** A second process that finds a grant without a confirmed occurrence while the suite is between the two writes of it. */
import { once } from "node:events";
import { confirmGrantOccurrence, grantOccurrenceConfirmed, type ActorRow } from "../src/ledger.js";

const dir = process.argv[2]!;
// Waits until the message is out: the call after it can block this process on the grant lock.
const say = (message: string | boolean) => new Promise<void>((sent, failed) => { process.send!(message, (error: Error | null) => error ? failed(error) : sent()); });
await say("ready");
const row = (await once(process, "message"))[0] as ActorRow;
await say(grantOccurrenceConfirmed(dir, row));
await say(confirmGrantOccurrence(dir, row));
process.disconnect!();
