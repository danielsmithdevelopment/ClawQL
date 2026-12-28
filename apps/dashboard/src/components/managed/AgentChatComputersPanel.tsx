"use client";

import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  fetchManagedPairedComputers,
  issueManagedComputerPairingCode,
  renameManagedComputer,
  revokeManagedComputer,
  type ManagedPairedComputer,
} from "@/lib/managed/client";

function lastSeenLabel(computer: ManagedPairedComputer): string {
  if (computer.online) return "online";
  if (!computer.lastSeenAt) return "last seen never";
  return `last seen ${computer.lastSeenAt}`;
}

function sandboxLabel(computer: ManagedPairedComputer): string {
  const sandbox = computer.capabilities?.sandbox;
  if (sandbox === "seatbelt") return "Sandboxed";
  if (sandbox === "none") return "Not sandboxed";
  return "Sandbox unknown";
}

function availableAgents(computer: ManagedPairedComputer): string {
  const agents = computer.capabilities?.agents ?? [];
  const ready = agents.filter((agent) => agent.available).map((agent) => agent.label);
  if (ready.length === 0) return "No agents reported yet";
  return ready.join(", ");
}

function remainingLabel(expiresAt: string, nowMs: number): string {
  const left = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(left) || left <= 0) return "expired";
  const total = Math.ceil(left / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export function AgentChatComputersPanel() {
  const [computers, setComputers] = useState<readonly ManagedPairedComputer[]>([]);
  const [pairing, setPairing] = useState<{
    code: string;
    expiresAt: string;
    command: string;
    issuedAt: number;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameLabel, setRenameLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const applyListed = useCallback((listed: readonly ManagedPairedComputer[]) => {
    setComputers(listed);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void fetchManagedPairedComputers()
        .then((listed) => {
          if (!cancelled) applyListed(listed);
        })
        .catch(() => {
          if (!cancelled)
            setError(
              "Could not load computers. Check your connection and wait a moment or reload to try again."
            );
        });
    };
    load();
    const poll = window.setInterval(load, 3000);
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.clearInterval(tick);
    };
  }, [applyListed]);

  const pairingReady =
    pairing !== null &&
    computers.some(
      (row) => row.mine && row.online && Date.parse(row.createdAt) >= pairing.issuedAt - 1000
    );
  if (pairingReady) {
    setPairing(null);
    setCopied(false);
  }
  const visiblePairing = pairingReady ? null : pairing;

  return (
    <section
      className="rounded-xl bg-card p-4 ring-1 ring-foreground/10 lg:col-span-2"
      data-testid="agent-chat-computers"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-medium">Your computers</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Coding agents run on a computer you connect. Ontologiql servers never run that code.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          className="w-full sm:w-auto"
          data-testid="agent-chat-connect-computer"
          onClick={() => {
            setError(null);
            setCopied(false);
            void issueManagedComputerPairingCode()
              .then((issued) => {
                setPairing({ ...issued, issuedAt: Date.now() });
              })
              .catch((err: unknown) => {
                setError(err instanceof Error ? err.message : "Could not create a pairing code");
              });
          }}
        >
          Connect a computer
        </Button>
      </div>

      {error ? (
        <p className="mt-3 text-sm text-destructive" data-testid="agent-chat-computers-error">
          {error}
        </p>
      ) : null}

      {visiblePairing ? (
        <div
          className="mt-3 rounded-lg border bg-background p-3"
          data-testid="agent-chat-pairing-command"
        >
          <p className="text-xs text-muted-foreground">
            Run this command on your computer. The code expires in{" "}
            <span data-testid="agent-chat-pairing-countdown">
              {remainingLabel(visiblePairing.expiresAt, nowMs)}
            </span>
            .
          </p>
          <pre className="mt-2 max-w-full overflow-x-hidden whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs [overflow-wrap:anywhere]">
            {visiblePairing.command}
          </pre>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-2 w-full sm:w-auto"
            data-testid="agent-chat-copy-pairing-command"
            onClick={() => {
              void navigator.clipboard
                .writeText(visiblePairing.command)
                .then(() => setCopied(true));
            }}
          >
            {copied ? "Copied" : "Copy command"}
          </Button>
        </div>
      ) : null}

      <ul className="mt-3 flex flex-col gap-3">
        {computers.length === 0 ? (
          <li className="text-sm text-muted-foreground">No computers connected yet.</li>
        ) : (
          computers.map((computer) => (
            <li
              key={computer.id}
              className="rounded-lg border p-3"
              data-testid={`agent-chat-computer-${computer.id}`}
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{computer.label}</p>
                  <p className="text-xs text-muted-foreground">
                    {lastSeenLabel(computer)}
                    {computer.mine ? "" : ` · owner ${computer.ownerUserId}`}
                  </p>
                  <p className="text-xs text-muted-foreground">{availableAgents(computer)}</p>
                  <p className="text-xs text-muted-foreground">{sandboxLabel(computer)}</p>
                </div>
                <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
                  {computer.mine ? (
                    renameId === computer.id ? (
                      <form
                        className="flex w-full flex-col gap-2 sm:flex-row"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void renameManagedComputer({
                            runnerId: computer.id,
                            label: renameLabel,
                          })
                            .then(() => fetchManagedPairedComputers())
                            .then((listed) => setComputers(listed))
                            .then(() => {
                              setRenameId(null);
                              setRenameLabel("");
                            })
                            .catch((err: unknown) => {
                              setError(err instanceof Error ? err.message : "Could not rename");
                            });
                        }}
                      >
                        <input
                          className="h-8 w-full min-w-0 rounded-md border bg-background px-2 text-sm"
                          value={renameLabel}
                          maxLength={60}
                          onChange={(event) => setRenameLabel(event.target.value)}
                          data-testid="agent-chat-rename-computer-input"
                        />
                        <Button
                          type="submit"
                          size="sm"
                          variant="outline"
                          className="w-full sm:w-auto"
                        >
                          Save
                        </Button>
                      </form>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="w-full sm:w-auto"
                        data-testid="agent-chat-rename-computer"
                        onClick={() => {
                          setRenameId(computer.id);
                          setRenameLabel(computer.label);
                        }}
                      >
                        Rename
                      </Button>
                    )
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="w-full sm:w-auto"
                    data-testid="agent-chat-disconnect-computer"
                    onClick={() => {
                      void revokeManagedComputer({ runnerId: computer.id })
                        .then(() => fetchManagedPairedComputers())
                        .then((listed) => setComputers(listed))
                        .catch((err: unknown) => {
                          setError(err instanceof Error ? err.message : "Could not disconnect");
                        });
                    }}
                  >
                    Disconnect
                  </Button>
                </div>
              </div>
            </li>
          ))
        )}
      </ul>
    </section>
  );
}
