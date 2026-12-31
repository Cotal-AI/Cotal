/** Typed surface of `_fixture-space.mjs` for `tsc -p tsconfig.smoke.json`. */
export interface FixtureSpaceManager {
  readonly instanceId: string;
  readonly pid: number;
  readonly state: string;
  readonly connectors: Array<{ readonly agent: string; readonly state: string; readonly reason?: string }>;
}

export interface FixtureSpace {
  readonly space: string;
  readonly participant: string;
  /** The fixture broker's native URL, its auth service public face, the space's sentinel creds and
   *  the signed-in fixture person's derived owner. */
  readonly servers: string;
  readonly publicUrl: string;
  /** The address that the fixture person is signed in at on this computer. */
  readonly idpUrl: string;
  readonly sentinelCreds: string;
  readonly owner: string;
  readonly member: string;
  /** A fresh IdP token for the fixture person, as `/exchange` takes it. */
  idpToken(asMember?: boolean): Promise<string>;
  /** Write one interactive actor row for the fixture person into the space's own ledger. */
  grant(actor: string, scope: readonly string[], asMember?: boolean): void;
  changeScope(actor: string, scope: readonly string[]): void;
  /** Remove one interactive actor row of the fixture person. */
  revoke(actor: string): void;
  openPeer(): Promise<{ unicast(to: string, text: string): Promise<unknown> }>;
  close(): Promise<void>;
  startManager(): Promise<FixtureSpaceManager>;
  call(args: readonly string[]): Promise<unknown>;
}

export function createFixtureSpace(options: {
  root: string;
  machineHome: string;
  runtime: string;
  node: string;
  env: NodeJS.ProcessEnv;
  seatBearerSeconds?: number;
  /** `rejected` answers the token read with 401, as for a session that ended. */
  beforeIdpToken?: () => Promise<void | "rejected">;
  ownerJwtLifetime?: string;
  signInAs?: () => "owner" | "member";
}): Promise<FixtureSpace>;
