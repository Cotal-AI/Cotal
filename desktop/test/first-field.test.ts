/** A form that opens with the focus in its field: the form is drawn first, and the field gets the focus right after. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { useFirstField } from "../src/lib/use-app.ts";
import { settle } from "./stage.ts";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const Form = () => createElement("input", { ref: useFirstField() });

for (const closed of [false, true]) test(closed ? "a form that closed before it was drawn takes no focus" : "the field gets the focus once the form is drawn", async () => {
  const { window } = new JSDOM("<button></button><div id='root'></div>"), { document } = window as { document: Document };
  const frames = new Map<number, () => void>();
  const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: (draw: () => void) => { frames.set(frames.size + 1, draw); return frames.size; }, cancelAnimationFrame: (id: number) => { frames.delete(id); } };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const root = createRoot(document.getElementById("root")!), pressed = document.querySelector("button")!;
  try {
    pressed.focus();
    await act(async () => { root.render(createElement(Form)); });
    const field = document.querySelector("input")!;
    assert.ok(field.isConnected && document.activeElement === pressed, "the form is there, and nothing else has happened to the focus");
    assert.equal(frames.size, 1);
    if (closed) await act(async () => { root.render(null); });
    for (const draw of frames.values()) draw();
    assert.equal(document.activeElement, pressed, "the frame itself is not held up");
    await new Promise(resolve => setTimeout(resolve, 5));
    await settle();
    assert.equal(document.activeElement, closed ? pressed : field);
  } finally {
    await act(async () => { root.unmount(); });
    window.close();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
