/** What a pinned caller is told, before anything is sent to a Manager, while a kept Manager is replaced. */

/** The broker refuses the connection of a pinned caller: the instance is not registered at that moment. */
const connectRefused = /could not connect to manager instance \S+: the broker refused all \d+ attempts, so nothing was sent to the manager/;

/** The auth service refuses the credential exchange one step earlier, for the same state. */
const exchangeRefused = /^(?:✗ )?signed in, but the exchange for actor "[^"]+" \(view "manager-caller"\) was refused: manager instance \S+ is not registered$/;

/** True for a refusal that left the Manager untouched, so the start may be sent again. Any other text is not one. */
export function refusedBeforeSend(text: string): boolean {
  return connectRefused.test(text) || exchangeRefused.test(text);
}
