"use client";

import { useEffect, useRef } from "react";

import {
  attachManagedAgentChatTerminal,
  readManagedAgentChatTerminal,
  resizeManagedAgentChatTerminal,
  writeManagedAgentChatTerminal,
} from "@/lib/managed/client";

export function AgentChatTerminal({ sessionId }: { readonly sessionId: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!hostRef.current) return;
    let disposed = false;
    let seq = 0;
    let written = 0;
    let term: {
      dispose: () => void;
      write: (data: string) => void;
      onData: (cb: (data: string) => void) => { dispose: () => void };
      cols: number;
      rows: number;
    } | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let observer: ResizeObserver | null = null;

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
      if (snap.scrollback) {
        terminal.write(snap.scrollback);
        written = snap.scrollback.length;
      }
      seq = snap.seq;

      terminal.onData((data) => {
        void writeManagedAgentChatTerminal({ sessionId, data }).catch(() => undefined);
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
        void readManagedAgentChatTerminal({ sessionId, afterSeq: seq })
          .then((next) => {
            if (disposed) return;
            seq = next.seq;
            if (next.scrollback.length < written) {
              terminal.write("\u001bc");
              written = 0;
            }
            if (next.scrollback.length > written) {
              terminal.write(next.scrollback.slice(written));
              written = next.scrollback.length;
            }
          })
          .catch(() => undefined);
      }, 80);
    })();

    return () => {
      disposed = true;
      if (poll) clearInterval(poll);
      observer?.disconnect();
      term?.dispose();
    };
  }, [sessionId]);

  return (
    <div
      ref={hostRef}
      data-testid="agent-chat-xterm"
      className="min-h-56 flex-1 overflow-hidden rounded-md border bg-black p-1"
    />
  );
}
