/**
 * Shared runner pairing types for T07. Storage and routes land in T07.
 */

export type RunnerCapabilities = {
  agents: { id: string; label: string; available: boolean; reason: string | null }[];
  projects: { id: string; name: string }[];
  sandbox: "seatbelt" | "none";
  localModel: { httpsUrl: string; modelId: string; ready: boolean } | null;
  runnerVersion: string;
  protocolVersion: number;
  files?: boolean;
  terminal?: boolean;
  preview?: boolean;
  rewind?: boolean;
  diffs?: boolean;
  pullRequests?: boolean;
};

export type RunnerRecord = {
  id: string;
  ownerUserId: string;
  label: string;
  platform: "darwin" | "linux";
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  capabilities: RunnerCapabilities | null;
};

export type PairingCode = {
  codeHash: string;
  ownerUserId: string;
  expiresAt: string;
  usedAt: string | null;
};
