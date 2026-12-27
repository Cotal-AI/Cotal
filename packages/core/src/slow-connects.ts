import net from "node:net";

/** Node tries the addresses of a host one after the other and cancels each attempt but the last after 250 ms. Where
 *  connecting takes longer, or the process is held up that long, and the last address has no route, as an IPv6 address
 *  on an IPv4 line, every attempt is lost and the host cannot be reached at all. This gives each address 2.5 seconds,
 *  so three fit into the 10 seconds Node's fetch has to connect. A limit other than 250 ms, set with
 *  `--network-family-autoselection-attempt-timeout`, stays. A runtime without this limit has none to raise. */
export function allowSlowConnects(): void {
  if (net.getDefaultAutoSelectFamilyAttemptTimeout?.() === 250) net.setDefaultAutoSelectFamilyAttemptTimeout(2_500);
}
