/** What a start of a space that serves files adds before it renders the broker's configuration (SPEC 13.2),
 *  for a suite that renders its own. */
import { ARTIFACTS_ENDPOINT, createRequestAccount, importRequestAccount, type BrokerAuth, type SecretStore, type SpaceAccountAuth, type SpaceAuth } from "@cotal-ai/core";
import { saveRequestAccount } from "@cotal-ai/workspace";

/** Make the request account and give each copy of the space's trust the claim that imports it. Returns the
 *  account for the configuration's preload, and its record's writer for the store the signer holder uses. */
export async function withRequestAccount(broker: Pick<BrokerAuth, "operator">, ...trust: [SpaceAccountAuth | SpaceAuth, ...(SpaceAccountAuth | SpaceAuth)[]]): Promise<{ extraAccounts: { pub: string; jwt: string }[]; save: (store: SecretStore) => Promise<void> }> {
  const requests = await createRequestAccount(broker, trust[0].space, [ARTIFACTS_ENDPOINT]);
  const jwt = await importRequestAccount(broker, trust[0].account.jwt, requests);
  for (const t of trust) t.account.jwt = jwt;
  return { extraAccounts: [{ pub: requests.account.pub, jwt: requests.account.jwt }], save: (store) => saveRequestAccount(store, requests) };
}
