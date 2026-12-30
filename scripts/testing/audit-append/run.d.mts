export type AppendReport = {
  /** Entries whose append returned to its caller without an error. */
  saved: string[];
  /** Entries whose append told its caller that it failed. */
  failed: { id: string; reason: string }[];
};
type Workers = {
  /** TypeScript file that calls `runAppendWorker`. */
  script: string;
  env: Record<string, string>;
  workers: number;
};
export function appendFromManyProcesses(
  input: Workers & { perWorker: number }
): Promise<AppendReport>;
export function appendWithRandomKills(input: Workers & { kills: number }): Promise<AppendReport>;
