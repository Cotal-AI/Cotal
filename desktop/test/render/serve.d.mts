import type { Server } from "node:http";

export function serveDist(root: string, headers: Record<string, string>, extra?: Record<string, string | Uint8Array>): Promise<Server>;
