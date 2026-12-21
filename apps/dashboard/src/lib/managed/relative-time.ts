/** Relative check times for Devices. Absolute values stay on hover. */

export function formatRelativeCheckedAt(iso: string, nowMs: number = Date.now()): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "checked at an unknown time";
  const deltaSec = Math.round((nowMs - then) / 1000);
  if (deltaSec < 0) return "checked just now";
  if (deltaSec < 45) return "checked just now";
  const minutes = Math.round(deltaSec / 60);
  if (minutes < 60) {
    return `checked ${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 48) {
    return `checked ${hours} hour${hours === 1 ? "" : "s"} ago`;
  }
  const days = Math.round(hours / 24);
  return `checked ${days} day${days === 1 ? "" : "s"} ago`;
}

export function formatRelativeAge(iso: string, nowMs: number = Date.now()): string {
  return formatRelativeCheckedAt(iso, nowMs).replace(/^checked /, "");
}

export function formatAbsoluteCheckedAt(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return iso;
  return new Date(then).toLocaleString();
}
