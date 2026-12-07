/**
 * Issue #12355: a failed lookup of one space's broker host says that space cannot be reached. It never
 * says the whole computer has no internet connection. "Offline" is only for a computer with no usable
 * network interface, which is read from the interface table with no query to any host.
 * The lookup here is the system resolver, with `.invalid` hosts that can never resolve.
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { lostConnection } from "../daemon/lost-connection.js";

const { check, finish } = createSuite();
const down = "broker.cotal-scope.invalid", alsoDown = "second.cotal-scope.invalid";
const usable = () => true, unusable = () => false;
const failing = (code: string) => (_host: string) => Promise.reject(Object.assign(new Error(code), { code }));

const one = await lostConnection(`nats://${down}:4222`, undefined, usable);
check("S1 one broker host that does not resolve is that space being unreachable", one.state === "unreachable", one);
check("S2 the reason names the host and the code, for Details", one.reason.includes(down) && /ENOTFOUND/.test(one.reason), one);

const both = await lostConnection(`nats://${down}:4222,nats://${alsoDown}:4222`, undefined, usable);
check("S3 every broker of the one space failing to resolve is still that space being unreachable", both.state === "unreachable" && both.reason.includes(down), both);

const again = await lostConnection(`nats://${down}:4222`, failing("EAI_AGAIN"), usable);
check("S4 a lookup that keeps failing with a different code is the same answer, with the code", again.state === "unreachable" && again.reason.includes("EAI_AGAIN"), again);

const stalled = await lostConnection(`nats://${down}:4222`, () => new Promise(() => {}), usable);
check("S5 a lookup that does not finish is the space being unreachable", stalled.state === "unreachable" && stalled.reason.includes("ETIMEOUT"), stalled);

const ip = await lostConnection("nats://192.0.2.1:4222", failing("ENOTFOUND"), usable);
check("S6 a broker at an address is unreachable, with no lookup", ip.state === "unreachable" && ip.reason.includes("192.0.2.1"), ip);

const noNetwork = await lostConnection(`nats://${down}:4222`, undefined, unusable);
const noNetworkIp = await lostConnection("nats://192.0.2.1:4222", undefined, unusable);
check("S7 a computer with no usable network interface is offline, for a name and for an address", noNetwork.state === "offline" && noNetworkIp.state === "offline", { noNetwork, noNetworkIp });

const up = await lostConnection("tls://localhost:4222", undefined, usable);
check("S8 a host that resolves is the space not answering", up.state === "unreachable" && up.reason.includes("localhost"), up);

finish();
