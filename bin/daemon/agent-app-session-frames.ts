import { TextDecoder } from "node:util";

/** Read bounded request frames from an app-owned pipe. There is one iterator for the whole
 * session, so reads and approval answers arriving in the same OS chunk stay in order. */
export async function* agentAppSessionFrames(input: AsyncIterable<Uint8Array>, maxFrameBytes: number): AsyncGenerator<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const frame = Buffer.alloc(maxFrameBytes);
  let used = 0;
  try {
    for await (const chunk of input) {
      let from = 0;
      while (from < chunk.byteLength) {
        const end = chunk.indexOf(10, from);
        const length = (end === -1 ? chunk.byteLength : end) - from;
        if (used + length > maxFrameBytes) throw new Error("The agent app request is too large.");
        frame.set(chunk.subarray(from, from + length), used);
        used += length;
        if (end === -1) break;
        let parsed: unknown;
        try { parsed = JSON.parse(decoder.decode(frame.subarray(0, used))); }
        catch { throw new Error("The agent app request is invalid."); }
        frame.fill(0, 0, used);
        used = 0;
        from = end + 1;
        yield parsed;
        parsed = undefined;
      }
    }
    if (used !== 0) throw new Error("The agent app request ended before the frame was complete.");
  } finally { frame.fill(0, 0, used); }
}
