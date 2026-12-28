"use client";

import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  createManagedAgentChatAutomation,
  fetchManagedAgentChatAutomations,
  type ManagedAgentChatAutomation,
  type ManagedAgentChatAutomationTrigger,
  type ManagedAgentChatProvider,
  type ManagedAgentChatRepository,
} from "@/lib/managed/client";

export function AgentChatAutomationsPanel(props: {
  readonly canManage: boolean;
  readonly repositories: readonly ManagedAgentChatRepository[];
  readonly providers: readonly ManagedAgentChatProvider[];
}) {
  const [automations, setAutomations] = useState<readonly ManagedAgentChatAutomation[]>([]);
  const [triggers, setTriggers] = useState<readonly ManagedAgentChatAutomationTrigger[]>([]);
  const [kind, setKind] = useState<"schedule" | "webhook">("schedule");
  const [name, setName] = useState("");
  const [repositoryId, setRepositoryId] = useState("");
  const [providerId, setProviderId] = useState("");
  const [modelId, setModelId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [intervalMinutes, setIntervalMinutes] = useState("60");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const registered = props.repositories.filter((row) => row.id);
  const selectedRepositoryId = repositoryId || registered[0]?.id || "";
  const selectedProviderId = providerId || props.providers[0]?.id || "";
  const selectedProvider =
    props.providers.find((row) => row.id === selectedProviderId) ?? props.providers[0] ?? null;
  const selectedModelId = modelId || selectedProvider?.models[0] || "Agent default";

  useEffect(() => {
    let cancelled = false;
    void fetchManagedAgentChatAutomations()
      .then((res) => {
        if (cancelled) return;
        setAutomations(res.automations ?? []);
        setTriggers(res.triggers ?? []);
      })
      .catch(() => {
        if (cancelled) return;
        setAutomations([]);
        setTriggers([]);
        setError(
          "Could not load schedules and webhooks. Check your connection and reload the page to try again."
        );
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div data-testid="agent-chat-automations">
      <p className="text-sm font-medium">Schedules and webhooks</p>
      <p className="mt-1 text-xs text-muted-foreground">
        Bound to one repository and one agent. Schedules fire in this console process. The poller
        starts when an admin loads or saves automations, and a console restart stops it. A schedule
        that came due while the poller was stopped fires once on the next tick after it starts
        again.
      </p>
      {automations.length === 0 ? (
        <p
          className="mt-2 text-xs text-muted-foreground"
          data-testid="agent-chat-automations-empty"
        >
          No schedules or webhooks yet.
        </p>
      ) : (
        <ul className="mt-2 flex flex-col gap-1" data-testid="agent-chat-automations-list">
          {automations.map((row) => (
            <li key={row.id} className="text-xs">
              <span className="font-medium">{row.name}</span>
              <span className="text-muted-foreground">
                {" "}
                · {row.kind} · {row.providerId}
              </span>
              {row.kind === "webhook" && row.webhookPath?.includes("token=") ? (
                <p
                  className="truncate text-muted-foreground"
                  data-testid={`agent-chat-webhook-${row.id}`}
                >
                  {row.webhookPath}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {triggers.length > 0 ? (
        <ul className="mt-2 flex flex-col gap-1" data-testid="agent-chat-automation-triggers">
          {triggers
            .slice(-3)
            .reverse()
            .map((row) => (
              <li key={row.id} className="truncate text-xs text-muted-foreground">
                {row.source} · {row.status}
                {row.reason ? ` · ${row.reason}` : ""}
              </li>
            ))}
        </ul>
      ) : null}
      {props.canManage ? (
        <form
          className="mt-2 flex flex-col gap-1"
          data-testid="agent-chat-automation-form"
          onSubmit={(event) => {
            event.preventDefault();
            setBusy(true);
            setError(null);
            const minutes = Number(intervalMinutes);
            void createManagedAgentChatAutomation({
              kind,
              name,
              repositoryId: selectedRepositoryId,
              providerId: selectedProviderId,
              modelId: selectedModelId,
              prompt,
              intervalMs: kind === "schedule" ? Math.max(1, minutes) * 60_000 : undefined,
            })
              .then(() => fetchManagedAgentChatAutomations())
              .then((res) => {
                setAutomations(res.automations ?? []);
                setTriggers(res.triggers ?? []);
                setPrompt("");
                setName("");
              })
              .catch((err: unknown) => {
                setError(err instanceof Error ? err.message : "Could not create automation");
              })
              .finally(() => setBusy(false));
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Kind
            <select
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
              value={kind}
              onChange={(event) =>
                setKind(event.target.value === "webhook" ? "webhook" : "schedule")
              }
              data-testid="agent-chat-automation-kind"
            >
              <option value="schedule">Schedule</option>
              <option value="webhook">Webhook</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Name
            <input
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Repository
            <select
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
              value={selectedRepositoryId}
              onChange={(event) => setRepositoryId(event.target.value)}
              data-testid="agent-chat-automation-repo"
            >
              {registered.length === 0 ? (
                <option value="">Register a repository first</option>
              ) : null}
              {registered.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.fullName}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Agent
            <select
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
              value={selectedProviderId}
              onChange={(event) => {
                const next = event.target.value;
                setProviderId(next);
                const provider = props.providers.find((row) => row.id === next);
                setModelId(provider?.models[0] ?? "Agent default");
              }}
              data-testid="agent-chat-automation-agent"
            >
              {props.providers.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Model
            <select
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
              value={selectedModelId}
              onChange={(event) => setModelId(event.target.value)}
            >
              {(selectedProvider?.models ?? ["Agent default"]).map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </label>
          {kind === "schedule" ? (
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Interval minutes
              <input
                className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                type="number"
                min={1}
                value={intervalMinutes}
                onChange={(event) => setIntervalMinutes(event.target.value)}
                data-testid="agent-chat-automation-interval"
              />
            </label>
          ) : null}
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Prompt for each run
            <textarea
              className="min-h-14 rounded-md border bg-background px-2 py-1 text-sm text-foreground"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              data-testid="agent-chat-automation-prompt"
            />
          </label>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={busy || !selectedRepositoryId}
          >
            {kind === "schedule" ? "Create schedule" : "Create webhook"}
          </Button>
          {error ? (
            <p className="text-xs text-destructive" data-testid="agent-chat-automation-error">
              {error}
            </p>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}
