/**
 * Client-side terminal input ordering queue and monotonic sequence stream state.
 *
 * - `createTerminalInputQueue`: guarantees at most ONE `pty_input` HTTP request
 *   is in flight at a time and joins everything typed while in flight into the
 *   next request in exact order (prevents scrambled fast typing).
 * - `applyTerminalSeqSnapshot`: tracks terminal output strictly by monotonic
 *   `seq` number (never `scrollback.length`) so output continues rendering past
 *   the 256 KiB scrollback cap without ever freezing.
 */

const DEFAULT_MAX_BATCH_BYTES = 16 * 1024;
const utf8Encoder = new TextEncoder();

export type TerminalInputQueue = {
  enqueue(data: string): void;
  flush(): Promise<void>;
  dispose(): void;
};

export type TerminalInputQueueOptions = {
  readonly send: (data: string) => Promise<void>;
  readonly maxBatchBytes?: number;
  readonly onError?: (error: unknown) => void;
};

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function takeUtf8Batch(
  text: string,
  maxBytes: number
): { readonly head: string; readonly tail: string } {
  if (utf8ByteLength(text) <= maxBytes) {
    return { head: text, tail: "" };
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = Math.max(1, lo);
  if (cut < text.length) {
    const prev = text.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      cut = Math.max(1, cut - 1);
    }
  }
  return { head: text.slice(0, cut), tail: text.slice(cut) };
}

export function createTerminalInputQueue(options: TerminalInputQueueOptions): TerminalInputQueue {
  const maxBatchBytes = Math.max(16, Math.floor(options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES));
  let pending = "";
  let inFlight = false;
  let disposed = false;
  let waiters: Array<() => void> = [];

  const notifyIdle = () => {
    if (inFlight || pending.length > 0) return;
    const list = waiters;
    waiters = [];
    for (const resolve of list) resolve();
  };

  const drain = async (): Promise<void> => {
    if (inFlight || disposed) return;
    inFlight = true;
    try {
      while (!disposed && pending.length > 0) {
        const { head, tail } = takeUtf8Batch(pending, maxBatchBytes);
        pending = tail;
        if (!head) break;
        try {
          await options.send(head);
        } catch (error) {
          options.onError?.(error);
        }
      }
    } finally {
      inFlight = false;
      if (!disposed && pending.length > 0) {
        void drain();
      } else {
        notifyIdle();
      }
    }
  };

  return {
    enqueue(data) {
      if (disposed || !data) return;
      pending += data;
      if (!inFlight) {
        void drain();
      }
    },
    flush() {
      if (disposed || (!inFlight && pending.length === 0)) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
    dispose() {
      disposed = true;
      pending = "";
      const list = waiters;
      waiters = [];
      for (const resolve of list) resolve();
    },
  };
}

export type TerminalSeqChunk = {
  readonly seq: number;
  readonly data: string;
};

export type TerminalSeqSnapshot = {
  readonly ptyId: string;
  readonly seq: number;
  readonly scrollback: string;
  readonly chunks?: readonly TerminalSeqChunk[];
  readonly incremental?: boolean;
};

export type TerminalSeqStreamState = {
  ptyId: string | null;
  lastSeq: number;
};

export function createTerminalSeqStreamState(): TerminalSeqStreamState {
  return { ptyId: null, lastSeq: 0 };
}

/**
 * Apply an incoming terminal snapshot strictly by monotonic `seq` number.
 * Never compares `scrollback.length`, so streaming never freezes past 256 KiB.
 */
export function applyTerminalSeqSnapshot(
  state: TerminalSeqStreamState,
  snap: TerminalSeqSnapshot,
  write: (data: string) => void
): number {
  if (state.ptyId !== null && snap.ptyId && state.ptyId !== snap.ptyId) {
    write("\u001bc");
    state.lastSeq = 0;
  }
  if (snap.ptyId) {
    state.ptyId = snap.ptyId;
  }
  if (Array.isArray(snap.chunks)) {
    const ordered = [...snap.chunks].sort((a, b) => a.seq - b.seq);
    for (const chunk of ordered) {
      if (chunk.seq > state.lastSeq) {
        if (chunk.data) write(chunk.data);
        state.lastSeq = chunk.seq;
      }
    }
    if (snap.seq > state.lastSeq) {
      state.lastSeq = snap.seq;
    }
    return state.lastSeq;
  }
  if (snap.incremental) {
    if (snap.seq > state.lastSeq) {
      if (snap.scrollback) write(snap.scrollback);
      state.lastSeq = snap.seq;
    }
    return state.lastSeq;
  }
  // Legacy full-scrollback fallback (still gated by seq, never freezes on cap).
  if (state.lastSeq === 0 && snap.scrollback) {
    write(snap.scrollback);
    state.lastSeq = snap.seq;
  } else if (snap.seq > state.lastSeq && snap.scrollback) {
    write(snap.scrollback);
    state.lastSeq = snap.seq;
  }
  return state.lastSeq;
}
