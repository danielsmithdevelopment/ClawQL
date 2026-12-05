import type { SyncProvider } from "./types.js";

export type SyncProviderProfile = {
  id: SyncProvider;
  label: string;
  defaultEndpoint?: string;
  defaultRegion?: string;
  /** S3 API path-style (R2 + GCS interop); AWS S3 uses virtual-hosted. */
  forcePathStyle: boolean;
  /**
   * PutObject If-Match / If-None-Match are reliable (P9 concurrent push).
   * GCS S3 interop may ignore or 501 these headers — refuse conditional writes.
   */
  supportsConditionalPut: boolean;
};

export const SYNC_PROVIDER_PROFILES: Record<SyncProvider, SyncProviderProfile> = {
  r2: {
    id: "r2",
    label: "Cloudflare R2",
    defaultRegion: "auto",
    forcePathStyle: true,
    supportsConditionalPut: true,
  },
  s3: {
    id: "s3",
    label: "Amazon S3",
    forcePathStyle: false,
    supportsConditionalPut: true,
  },
  gcs: {
    id: "gcs",
    label: "Google Cloud Storage",
    defaultEndpoint: "https://storage.googleapis.com",
    defaultRegion: "auto",
    forcePathStyle: true,
    // XML API PutObject often ignores or rejects If-Match / If-None-Match.
    supportsConditionalPut: false,
  },
};

export function syncProviderProfile(provider: SyncProvider): SyncProviderProfile {
  return SYNC_PROVIDER_PROFILES[provider];
}
