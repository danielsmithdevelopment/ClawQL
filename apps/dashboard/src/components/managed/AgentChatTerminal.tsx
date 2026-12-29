"use client";

import { useEffect, useRef, useState } from "react";

import {
  attachManagedAgentChatTerminal,
  readManagedAgentChatTerminal,
  resizeManagedAgentChatTerminal,
  writeManagedAgentChatTerminal,
} from "@/lib/managed/client";
import {
  applyTerminalSeqSnapshot,
  createTerminalInputQueue,
  createTerminalSeqStreamState,
} from "@/lib/managed/terminal-input-queue";

export function AgentChatTerminal({
  sessionId,
  onClosed,
}: {
  readonly sessionId: string;
  readonly onClosed?: (reason: string | null) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const onClosedRef = useRef(onClosed);
  const [closedNotice, setClosedNotice] = useState<string | null>(null);

  useEffect(() => {
    onClosedRef.current = onClosed;
  }, [onClosed]);

  useEffect(() => {
    if (!hostRef.current) return;
    let disposed = false;
    let readInFlight = false;
    const streamState = createTerminalSeqStreamState();
    const inputQueue = createTerminalInputQueue({
      send: (data) => writeManagedAgentChatTerminal({ sessionId, data }).then(() => undefined),
    });
    let term: {
      dispose: () => void;
      write: (data: string) => void;
      onData: (cb: (data: string) => void) => { dispose: () => void };
      cols: number;
      rows: number;
    } | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let observer: ResizeObserver | null = null;

    const markClosed = (reason: string | null) => {
      if (poll) {
        clearInterval(poll);
        poll = null;
      }
      inputQueue.dispose();
      setClosedNotice(reason || "Terminal closed.");
      onClosedRef.current?.(reason);
    };

    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      await import("@xterm/xterm/css/xterm.css");
      if (disposed || !hostRef.current) return;
      const terminal = new Terminal({
        convertEol: true,
        cursorBlink: true,
        fontSize: 12,
        scrollback: 5000,
      });
      const fitAddon = new FitAddon();
      terminal.loadAddon(fitAddon);
      terminal.open(hostRef.current);
      fitAddon.fit();
      term = terminal;

      const snap = await attachManagedAgentChatTerminal({
        sessionId,
        cols: terminal.cols,
        rows: terminal.rows,
      });
      if (disposed) return;
      setClosedNotice(null);
      applyTerminalSeqSnapshot(streamState, snap, (chunk) => terminal.write(chunk));
      if (!snap.alive) {
        markClosed(snap.closedReason ?? null);
        return;
      }

      terminal.onData((data) => {
        inputQueue.enqueue(data);
      });

      const syncSize = () => {
        fitAddon.fit();
        void resizeManagedAgentChatTerminal({
          sessionId,
          cols: terminal.cols,
          rows: terminal.rows,
        }).catch(() => undefined);
      };
      observer = new ResizeObserver(() => syncSize());
      observer.observe(hostRef.current);
      syncSize();

      poll = setInterval(() => {
        if (readInFlight || disposed) return;
        readInFlight = true;
        void readManagedAgentChatTerminal({ sessionId, afterSeq: streamState.lastSeq })
          .then((next) => {
            if (disposed) return;
            applyTerminalSeqSnapshot(streamState, next, (chunk) => terminal.write(chunk));
            if (!next.alive) {
              markClosed(next.closedReason ?? null);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            readInFlight = false;
          });
      }, 50);
    })().catch((error: unknown) => {
      if (disposed) return;
      markClosed(error instanceof Error ? error.message : "The terminal could not start.");
    });

    return () => {
      disposed = true;
      if (poll) clearInterval(poll);
      inputQueue.dispose();
      observer?.disconnect();
      term?.dispose();
    };
  }, [sessionId]);

  return (
    <div className="flex min-h-56 flex-1 flex-col gap-1">
      <div
        ref={hostRef}
        data-testid="agent-chat-xterm"
        className="min-h-56 flex-1 overflow-hidden rounded-md border bg-black p-1"
      />
      {closedNotice ? (
        <p className="text-xs text-muted-foreground" data-testid="agent-chat-terminal-closed">
          {closedNotice}
        </p>
      ) : null}
    </div>
  );
}
