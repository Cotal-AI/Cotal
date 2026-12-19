/** Exercise the scripted provider over HTTP with one image in the current turn or its history. */
import { createSuite } from "@cotal-ai/smoke-kit";
import { redPng } from "./cells.js";
import { startMockProvider } from "./mock-provider.js";

const { check, finish } = createSuite();
const data = redPng();
const url = `data:image/png;base64,${data}`;
const provider = await startMockProvider(["mock"]);
try {
  for (const [path, image] of [
    ["responses", { type: "input_image", image_url: url }],
    ["chat/completions", { type: "image_url", image_url: { url } }],
    ["messages", { type: "image", source: { type: "base64", media_type: "image/png", data } }],
  ] as const) {
    const text = (value: string) => ({ type: path === "responses" ? "input_text" : "text", text: value });
    const user = (...content: unknown[]) => ({ role: "user", content });
    // Interactive Claude Code sends the image as a Read result, not in the original prompt.
    if (path === "messages") {
      const prompt = user(text("[Image 1: /fixture/red.png]"));
      const read = user({ type: "tool_result", tool_use_id: "read", content: [image] });
      for (const [name, messages, current] of [
        ["current Read image", [prompt, read], true],
        ["prior Read image", [prompt, read, user(text("ECHO:FRESH"))], false],
      ] as const) {
        const response = await fetch(`${provider.url}/${path}`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "mock", messages }),
        });
        const reply = await response.text();
        const seen = provider.requests().at(-1);
        check(`${path}: ${name}`, response.ok && seen?.images === 1 && seen.lastImages === 0 && seen.toolResult === current
          && reply.includes("IMAGE-SEEN red") === current && reply.includes("FRESH") === !current);
      }
    }
    for (const [name, messages, last, images] of [
      ["image alone", [user(text("ECHO:PRIOR")), user(image)], "", 1],
      ["captioned image", [user(text("describe"), image)], "describe", 1],
      ["image in history", [user(image), user(text("ECHO:FRESH"))], "ECHO:FRESH", 0],
    ] as const) {
      const response = await fetch(`${provider.url}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock", [path === "responses" ? "input" : "messages"]: messages }),
      });
      const reply = await response.text();
      const seen = provider.requests().at(-1);
      check(`${path}: ${name}`, response.ok && seen?.images === 1 && seen.lastImages === images && seen.last === last
        && !reply.includes("PRIOR") && reply.includes("IMAGE-SEEN red") === (images === 1));
    }
  }
} finally {
  await provider.close();
}
finish();
