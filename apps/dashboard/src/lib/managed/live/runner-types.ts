/**
 * Shared runner pairing types for T07. Storage and routes land in T07.
 */

export type RunnerRecord = {
  id: string;
  ownerUserId: string;
  label: string;
  platform: "darwin" | "linux";
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  capabilities: {
    agents: { id: string; label: string; available: boolean; reason: string | null }[];
    projects: { id: string; name: string }[];
    sandbox: "seatbelt" | "none";
    localModel: { httpsUrl: string; modelId: string; ready: boolean } | null;
    runnerVersion: string;
    protocolVersion: number;
    workspaceControl?: {
      rewind: boolean;
      pullRequest: boolean;
      files: boolean;
    };
  } | null;
};

export type PairingCode = {
  codeHash: string;
  ownerUserId: string;
  expiresAt: string;
  usedAt: string | null;
};
