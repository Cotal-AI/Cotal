import { rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { channelBucket } from "@cotal-ai/core";

/** A broker connection that loses the registry entry delete of one named channel while armed: in a child started with `env`, and in this process through `inProcess`. */
export function registryDeleteFault(directory: string, space: string) {
  const marker = join(directory, "drop-registry-delete.marker"), preload = join(directory, "drop-registry-delete.cjs");
  const publish = (channel: string) => `$KV.${channelBucket(space)}.${channel} `;
  writeFileSync(preload, `const { Socket } = require("node:net");
const { existsSync, readFileSync } = require("node:fs");
const write = Socket.prototype.write;
Socket.prototype.write = function (chunk, ...rest) {
  if (!existsSync(${JSON.stringify(marker)}) || !Buffer.from(chunk).includes(readFileSync(${JSON.stringify(marker)}, "utf8"))) return write.call(this, chunk, ...rest);
  const done = rest.at(-1);
  if (typeof done === "function") done();
  return true;
};
`);
  return {
    env: { NODE_OPTIONS: `--require ${preload}` },
    arm: (channel: string) => writeFileSync(marker, publish(channel)),
    disarm: () => rmSync(marker, { force: true }),
    inProcess(channel: string) {
      const write = Socket.prototype.write;
      Socket.prototype.write = function (this: Socket, chunk: never, ...rest: never[]) {
        if (!Buffer.from(chunk).includes(publish(channel))) return write.call(this, chunk, ...rest);
        const done = rest.at(-1) as unknown;
        if (typeof done === "function") done();
        return true;
      } as typeof write;
      return () => { Socket.prototype.write = write; };
    },
  };
}
