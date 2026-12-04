import { dirname, join } from "node:path";
import { usesLinkedLinuxRuntime } from "./runtime-layout.js";

// The shipped Windows addons import symbols from node.exe.
export const retainedManagerNode = (root: string): string => join(root, process.platform === "win32" ? "node.exe" : "cotal-node");

export function retainedManagerRuntime(source: string, entry: string, logicalEntry: string | undefined, independent: boolean, appRuntime: boolean, retain: (source: string, logicalEntry?: string) => Promise<string>): Promise<{ node: string; entry: string }> | undefined {
  if (independent && usesLinkedLinuxRuntime()) return;
  if (appRuntime && (independent || process.platform === "darwin" || process.platform === "linux")) {
    return retain(source).then(root => ({ node: retainedManagerNode(root), entry: join(root, "runtime", "dist", "cotal.js") }));
  }
  if (!appRuntime && independent && (logicalEntry || process.platform === "win32")) {
    return retain(source, logicalEntry ?? entry).then(launcher => ({ node: retainedManagerNode(dirname(launcher)), entry: launcher }));
  }
}
