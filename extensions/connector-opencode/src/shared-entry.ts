// The directory OpenCode loads for a shared server exports just its own plugin.
const { default: plugin }: typeof import("./plugin.entry.js") =
  await import(new URL("../plugin/index.js", import.meta.url).href);
export default plugin.sharedPlugin;
