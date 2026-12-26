export type BuildTurnContextInput = {
  readonly orgId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly query: string;
  readonly attachedNotePaths: readonly string[];
  readonly destination: "cloud-model" | "local-model" | "runner-agent";
  readonly provider: string | null;
  readonly env: NodeJS.ProcessEnv;
};

export type BuildTurnContextResult = {
  readonly contextText: string | null;
  readonly sources: import("@/lib/managed/live/agent-session-journal").TurnSource[];
  readonly withheld: number;
  readonly error: string | null;
};