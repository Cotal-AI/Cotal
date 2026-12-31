/**
 * The texts of a session's user messages, newest page first. They tell which messages a session holds from a turn that
 * failed: OpenCode keeps a prompt it took also when the model then fails (measured on 1.19.6 and 2.6.7).
 */
import type { OpenCodeMessageWithParts } from "./agui-source.js";
import type { OpenCode2MessagePage } from "./agui-source2.js";

/** 1.x lists a whole session in one answer. */
export async function* userTexts1(read: () => Promise<OpenCodeMessageWithParts[]>): AsyncGenerator<string[]> {
  yield (await read()).filter((m) => m.info.role === "user")
    .map((m) => m.parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n"));
}

/** 2.x lists it page by page. */
export async function* userTexts2(page: (next: string | undefined) => Promise<OpenCode2MessagePage>): AsyncGenerator<string[]> {
  const read = new Set<string>();
  let next: string | undefined;
  do {
    const { data, cursor } = await page(next);
    yield data.filter((m) => m.type === "user").map((m) => m.text ?? "");
    next = cursor.next ?? undefined;
    if (next && read.has(next)) throw new Error("OpenCode listed the same messages again");
    if (next) read.add(next);
  } while (next);
}
