/**
 * In-process Cloud Agent Chat turn control.
 * Stop and queue coordination for a running session. Not a second runner.
 */

type LiveTurn = {
  stop: boolean;
  cancel: (() => Promise<void>) | null;
};

const live = new Map<string, LiveTurn>();

export function beginLiveTurn(sessionId: string): void {
  live.set(sessionId, { stop: false, cancel: null });
}

export function attachLiveCancel(sessionId: string, cancel: () => Promise<void>): void {
  const current = live.get(sessionId);
  if (!current) {
    live.set(sessionId, { stop: false, cancel });
    return;
  }
  current.cancel = cancel;
  if (current.stop) void cancel();
}

export function liveTurnStopped(sessionId: string): boolean {
  return live.get(sessionId)?.stop === true;
}

/** True while a turn is registered in this process (Track D3/D4 restart detect). */
export function hasLiveTurn(sessionId: string): boolean {
  return live.has(sessionId);
}

export async function requestLiveStop(sessionId: string): Promise<boolean> {
  const current = live.get(sessionId);
  if (!current) return false;
  current.stop = true;
  if (current.cancel) await current.cancel();
  return true;
}

export function endLiveTurn(sessionId: string): void {
  live.delete(sessionId);
}
