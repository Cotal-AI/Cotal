import "./exec-endpoint/service-adapter.js";
import "./lib/broker-service.js";
import { registry } from "@cotal-ai/core";
import { NATS_PIDFILE, type LocalProcess } from "@cotal-ai/workspace";
import { AUTH_PROCESS } from "./lib/auth-proc.js";
import { MANAGER_PROCESS } from "./lib/manager-proc.js";

// The runtime rows name their pidfile through the workspace constants, which are `{space}`
// TEMPLATES like `auth-service.{space}.pid` already was. A copied literal here is the defect this
// closes: the manager and the daemon write one name and status/down looked up another.
const baseProcesses: LocalProcess[] = [
  MANAGER_PROCESS,
  AUTH_PROCESS,
  {
    kind: "local-process",
    name: "nats",
    label: "nats-server",
    order: 100,
    pidFile: NATS_PIDFILE,
    stopLast: true,
    clearsMesh: true,
  },
];
registry.register(...baseProcesses);
