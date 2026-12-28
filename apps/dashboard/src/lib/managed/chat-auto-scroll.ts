/**
 * Sticky-bottom auto-scroll state machine for Agent Chat streaming threads.
 *
 * Guarantees that once a user scrolls up away from the bottom (via wheel,
 * touch, keyboard, or dragging the scrollbar thumb), incoming streaming tokens
 * never pull the viewport back down until the user returns to the bottom or
 * explicitly clicks "Scroll to end".
 */

export type ChatAutoScrollMetrics = {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
};

export type ChatAutoScrollState = {
  readonly followingBottom: boolean;
  readonly lastScrollTop: number;
};

export const DEFAULT_STICKY_BOTTOM_THRESHOLD_PX = 24;

export function distanceFromBottom(metrics: ChatAutoScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

export function isNearBottom(
  metrics: ChatAutoScrollMetrics,
  thresholdPx: number = DEFAULT_STICKY_BOTTOM_THRESHOLD_PX
): boolean {
  return distanceFromBottom(metrics) <= thresholdPx;
}

export function createInitialChatAutoScrollState(scrollTop = 0): ChatAutoScrollState {
  return { followingBottom: true, lastScrollTop: scrollTop };
}

/**
 * Transitions sticky-bottom state on a scroll event.
 * Any upward movement immediately pauses auto-scroll, even if rapid streaming
 * recently scrolled programmatically.
 */
export function reduceChatAutoScrollOnScroll(
  state: ChatAutoScrollState,
  metrics: ChatAutoScrollMetrics,
  options?: {
    readonly thresholdPx?: number;
    readonly userInitiated?: boolean;
  }
): ChatAutoScrollState {
  const thresholdPx = options?.thresholdPx ?? DEFAULT_STICKY_BOTTOM_THRESHOLD_PX;
  const movedUp = metrics.scrollTop < state.lastScrollTop - 1;
  const nearBottom = isNearBottom(metrics, thresholdPx);

  if (movedUp && !nearBottom) {
    return { followingBottom: false, lastScrollTop: metrics.scrollTop };
  }
  if (options?.userInitiated && !nearBottom) {
    return { followingBottom: false, lastScrollTop: metrics.scrollTop };
  }
  if (nearBottom) {
    return { followingBottom: true, lastScrollTop: metrics.scrollTop };
  }
  return { followingBottom: state.followingBottom, lastScrollTop: metrics.scrollTop };
}

/**
 * Called when new streaming tokens or messages grow the content height.
 * Returns whether the viewport should scroll to the new bottom.
 */
export function shouldAutoScrollOnStreamUpdate(state: ChatAutoScrollState): boolean {
  return state.followingBottom;
}

/** Explicit user action (e.g. clicking "Scroll to end" or sending a new prompt). */
export function resumeChatAutoScroll(metrics: ChatAutoScrollMetrics): ChatAutoScrollState {
  const bottomScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  return { followingBottom: true, lastScrollTop: bottomScrollTop };
}
