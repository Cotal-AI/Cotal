import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homebrewNode } from "./homebrew-node.js";
import { linkedCheckout, linkedLinuxRuntime } from "./runtime-layout.js";

// The shipped Windows addons import symbols from node.exe.
export const retainedManagerNode = (root: string): string => join(root, process.platform === "win32" ? "node.exe" : "cotal-node");

export function retainedManagerRuntime(source: string, entry: string, logicalEntry: string | undefined, independent: boolean, appRuntime: boolean, retain: (source: string, logicalEntry?: string) => Promise<string>): Promise<{ node: string; entry: string }> | undefined {
  if (independent && (linkedLinuxRuntime() || linkedCheckout())) return;
  const retainDesktop = appRuntime && (independent || process.platform === "darwin" || process.platform === "linux");
  if (retainDesktop || (!appRuntime && independent && (logicalEntry || process.platform === "win32"))) {
    return retain(source, logicalEntry ?? entry).then(launcher => {
      const copy = retainedManagerNode(dirname(launcher));
      // Beside a program that runs on Homebrew's Node.js there is no copy of it.
      return { node: existsSync(copy) ? copy : homebrewNode(process.execPath) ?? copy, entry: launcher };
    });
  }
}
