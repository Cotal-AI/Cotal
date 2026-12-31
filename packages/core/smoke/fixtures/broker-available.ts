import { spawnSync } from "node:child_process";
import { BROKER_FLOOR } from "../../src/broker-floor.js";

/** Why a cell that needs a real nats-server cannot run here, or undefined when it can. */
export function brokerUnavailable(): string | undefined {
  const found = spawnSync("nats-server", ["--version"], { encoding: "utf8" });
  const floor = `${BROKER_FLOOR.major}.${BROKER_FLOOR.minor}`;
  const version = /v(\d+)\.(\d+)\./.exec(found.stdout ?? "");
  if (!version) return `no nats-server ${floor} or newer on PATH`;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major > BROKER_FLOOR.major || major === BROKER_FLOOR.major && minor >= BROKER_FLOOR.minor
    ? undefined : `nats-server ${major}.${minor} on PATH is older than ${floor}`;
}
