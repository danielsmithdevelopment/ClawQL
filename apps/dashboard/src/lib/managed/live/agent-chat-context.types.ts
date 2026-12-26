export type BuildTurnContextInput = {
  readonly orgId: string;
  /** Thread owner when the sender is the thread owner; null searches org notes only. */
  readonly userId: string | null;
  readonly sessionId: string;
  readonly query: string;
  readonly attachedNotePaths: readonly string[];
  readonly destination: "cloud-model" | "local-model" | "runner-agent";
  readonly provider: string | null;
  readonly env: NodeJS.ProcessEnv;
  /** T15 step 6: when false, skip memory recall for this turn. Defaults to true. */
  readonly memoryEnabled?: boolean;
};

export type BuildTurnContextResult = {
  readonly contextText: string | null;
  readonly sources: import("@/lib/managed/live/agent-session-journal").TurnSource[];
  readonly withheld: number;
  readonly error: string | null;
  readonly usedLocalOnly: boolean;
  readonly usedPrivateNote: boolean;
  readonly sessionIfcLabels: readonly string[];
};
