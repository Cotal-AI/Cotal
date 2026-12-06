/**
 * `@cotal-ai/artifact-store-s3`: the `s3` artifact store for any S3-compatible service. Importing the
 * package registers it under the `artifact-store` kind. An operator installs it with `cotal ext add`
 * and binds a space to `s3`. Clients then upload and download by short-lived signed link, and no
 * artifact byte passes through the delivery daemon or the broker.
 *
 * The store is opened with one handle, `material`: a reader of this space's `s3-config.json` and
 * `s3-credentials.json`. It never receives a broker connection or an index credential.
 */
import {
  ARTIFACT_STORE_KIND, registry, type ArtifactStore, type ArtifactStoreGuard, type ArtifactStoreHandles, type ArtifactStoreSpace,
} from "@cotal-ai/core";
import { inspectS3Credentials, parseS3Config, parseS3Credentials, S3_CONFIG_KIND, S3_CREDENTIALS_KIND, type S3MaterialReader } from "./config.js";
import { S3DirectStore } from "./store.js";

export { S3_CONFIG_KIND, S3_CREDENTIALS_KIND, S3_ROLES, inspectS3Credentials, parseS3Config, parseS3Credentials } from "./config.js";
export { S3ProofError } from "./proof.js";
export type { S3Config, S3Credentials, S3MaterialReader, S3Role, S3RoleCredentials } from "./config.js";
export { S3DirectStore, SAFE_METADATA, assertSigned } from "./store.js";
export { S3StoreError, type RoleCall } from "./clients.js";
export { spaceSegment, isGeneration } from "./keys.js";
export { listArtifactGenerations, removeArtifactGeneration, type CurrentGeneration, type TeardownOptions } from "./teardown.js";

/** The name a space's binding holds to select this store. */
export const S3_ARTIFACT_STORE = "s3";

/** The block size the store contract requires a store to declare. It has no meaning on the direct path. */
const BLOCK_BYTES = 1024 * 1024;

const directOnly = (what: string): never => {
  throw new Error(`artifact-store-s3: ${what} is not available on a store that takes bytes directly`);
};

function materialOf(handles: ArtifactStoreHandles): S3MaterialReader {
  const m = handles.material;
  if (typeof m !== "function") throw new Error("artifacts: the s3 store needs its \"material\" handle");
  return m as S3MaterialReader;
}

/** One space's `s3` store. The material is read at {@link ArtifactStoreSpace.prove}, which the daemon
 *  runs at every stage, so a rotated key takes effect at the next adoption or restart. */
class S3Space implements ArtifactStoreSpace {
  readonly blockBytes = BLOCK_BYTES;
  private store: S3DirectStore | undefined;

  constructor(private readonly space: string, private readonly material: S3MaterialReader) {}

  /** Undefined until {@link prove} passes. The daemon knows from `s3ArtifactStore.direct` that this
   *  store is direct, and calls nothing on the facet before the stage's proof. */
  get direct(): S3DirectStore | undefined { return this.store; }

  admits(): string | undefined { return undefined; }
  put(): Promise<never> { return directOnly("put"); }
  stat(): Promise<never> { return directOnly("stat"); }
  read(): Promise<never> { return directOnly("read"); }
  removeRecord(): Promise<never> { return directOnly("removeRecord"); }
  removeBytes(): Promise<never> { return directOnly("removeBytes"); }
  digests(): Promise<never> { return directOnly("digests"); }

  /** Read and check the material, build the role clients, and run the bind proof. */
  async prove(guard: ArtifactStoreGuard = () => {}): Promise<void> {
    const config = parseS3Config(await this.material(S3_CONFIG_KIND));
    const credentials = parseS3Credentials(await this.material(S3_CREDENTIALS_KIND));
    const next = new S3DirectStore(config, credentials, this.space);
    try {
      await next.prove("bind", guard);
    } catch (e) {
      next.clients.destroy();
      throw e;
    }
    this.store?.clients.destroy();
    this.store = next;
  }

  close(): void {
    this.store?.clients.destroy();
    this.store = undefined;
  }
}

export const s3ArtifactStore: ArtifactStore = {
  kind: ARTIFACT_STORE_KIND,
  name: S3_ARTIFACT_STORE,
  blockBytes: BLOCK_BYTES,
  direct: true,
  open(space, handles) {
    return new S3Space(space, materialOf(handles));
  },
  async inspect(_space, handles) {
    const material = materialOf(handles);
    const config = parseS3Config(await material(S3_CONFIG_KIND));
    const { roles, credentials } = inspectS3Credentials(await material(S3_CREDENTIALS_KIND));
    return {
      configId: config.configId,
      settings: { endpoint: config.endpoint ?? "", region: config.region, bucket: config.bucket, forcePathStyle: config.forcePathStyle, linkTtlSeconds: config.linkTtlSeconds },
      roles,
      ...(credentials ? { credentials } : {}),
    };
  },
};

registry.register(s3ArtifactStore);
