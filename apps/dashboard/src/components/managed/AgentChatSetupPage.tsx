"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { AgentChatAutomationsPanel } from "@/components/managed/AgentChatAutomationsPanel";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { PageChrome } from "@/components/managed/PageChrome";
import { Button } from "@/components/ui/button";
import {
  addManagedAgentChatRunner,
  fetchManagedAgentChat,
  fetchManagedAgentChatRepositories,
  fetchManagedAgentChatRunners,
  registerManagedAgentChatAcpAgent,
  setManagedAgentChatRepositoryCommands,
  setManagedAgentChatRepositoryIncludePaths,
  setManagedAgentChatRepositoryMcp,
  type ManagedAgentChatProvider,
  type ManagedAgentChatRepository,
} from "@/lib/managed/client";

function registeredRepositories(
  repositories: readonly ManagedAgentChatRepository[]
): readonly ManagedAgentChatRepository[] {
  return repositories.filter((row) => row.id);
}

function fillRepositoryFields(repository: ManagedAgentChatRepository | undefined): {
  setupCommand: string;
  checkCommand: string;
  startCommand: string;
  includePathsText: string;
  mcpName: string;
  mcpUrlOrCommand: string;
  skillPathsText: string;
  skillAllowlistText: string;
} {
  const firstMcp = repository?.mcpServers?.[0];
  return {
    setupCommand: repository?.setupCommand ?? "",
    checkCommand: repository?.checkCommand ?? "",
    startCommand: repository?.startCommand ?? "",
    includePathsText: (repository?.includePaths ?? []).join("\n"),
    mcpName: firstMcp?.name ?? "",
    mcpUrlOrCommand: firstMcp?.url ?? firstMcp?.command ?? "",
    skillPathsText: (repository?.skillPaths ?? []).join("\n"),
    skillAllowlistText: (repository?.skillAllowlist ?? []).join("\n"),
  };
}

export function AgentChatSetupPage() {
  const managedSession = useManagedSession();
  const canRunShell = /admin|owner/i.test(managedSession.role);
  const [providers, setProviders] = useState<ManagedAgentChatProvider[]>([]);
  const [repositories, setRepositories] = useState<readonly ManagedAgentChatRepository[]>([]);
  const [runners, setRunners] = useState<
    readonly { id: string; label: string; url: string; reachable: boolean }[]
  >([]);
  const [repositoryId, setRepositoryId] = useState("");
  const [setupCommand, setSetupCommand] = useState("");
  const [checkCommand, setCheckCommand] = useState("");
  const [includePathsText, setIncludePathsText] = useState("");
  const [startCommand, setStartCommand] = useState("");
  const [mcpName, setMcpName] = useState("");
  const [mcpUrlOrCommand, setMcpUrlOrCommand] = useState("");
  const [skillPathsText, setSkillPathsText] = useState("");
  const [skillAllowlistText, setSkillAllowlistText] = useState("");
  const [runnerLabel, setRunnerLabel] = useState("");
  const [runnerUrl, setRunnerUrl] = useState("");
  const [acpAgentName, setAcpAgentName] = useState("");
  const [acpLaunchCommand, setAcpLaunchCommand] = useState("");
  const [registeringAcp, setRegisteringAcp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const registered = registeredRepositories(repositories);
  const selectedRepositoryId = repositoryId || registered[0]?.id || "";

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      fetchManagedAgentChat(),
      fetchManagedAgentChatRepositories(),
      fetchManagedAgentChatRunners(),
    ])
      .then(([chat, listed, hosts]) => {
        if (cancelled) return;
        setProviders(chat.providers ?? []);
        const nextRepos = listed.repositories ?? [];
        setRepositories(nextRepos);
        setRunners(hosts);
        const first = registeredRepositories(nextRepos)[0];
        if (first?.id) {
          setRepositoryId(first.id);
          const fields = fillRepositoryFields(first);
          setSetupCommand(fields.setupCommand);
          setCheckCommand(fields.checkCommand);
          setStartCommand(fields.startCommand);
          setIncludePathsText(fields.includePathsText);
          setMcpName(fields.mcpName);
          setMcpUrlOrCommand(fields.mcpUrlOrCommand);
          setSkillPathsText(fields.skillPathsText);
          setSkillAllowlistText(fields.skillAllowlistText);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setError("Could not load Agent Chat setup.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function applyRepository(nextId: string) {
    setRepositoryId(nextId);
    const fields = fillRepositoryFields(registered.find((row) => row.id === nextId));
    setSetupCommand(fields.setupCommand);
    setCheckCommand(fields.checkCommand);
    setStartCommand(fields.startCommand);
    setIncludePathsText(fields.includePathsText);
    setMcpName(fields.mcpName);
    setMcpUrlOrCommand(fields.mcpUrlOrCommand);
    setSkillPathsText(fields.skillPathsText);
    setSkillAllowlistText(fields.skillAllowlistText);
  }

  return (
    <PageChrome
      crumbs={["Agent Chat", "Setup"]}
      title="Agent Chat setup"
      description="Runners, schedules, repository commands, MCP servers, and extra ACP agents live here so the thread stays readable."
      actions={
        <Link href="/agent-chat" className="text-sm text-sky-700 hover:underline">
          Back to threads
        </Link>
      }
    >
      {error ? (
        <p className="mb-3 text-sm text-destructive" data-testid="agent-chat-setup-error">
          {error}
        </p>
      ) : null}
      {saved ? (
        <p className="mb-3 text-sm text-muted-foreground" data-testid="agent-chat-setup-saved">
          {saved}
        </p>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10 lg:col-span-2"
          data-testid="agent-chat-local-inference"
        >
          <h2 className="text-sm font-medium">Local inference</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Register one HTTPS clawql-inference endpoint for this organization. Hermes and
            OpenClaw stay behind that URL; they are not coding-agent providers here.
          </p>
          <Link
            href="/local-inference"
            className="mt-3 inline-block text-sm text-sky-700 hover:underline"
            data-testid="agent-chat-local-inference-link"
          >
            Open local inference onboarding
          </Link>
        </section>

        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="agent-chat-runners"
        >
          <h2 className="text-sm font-medium">Runners</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            A reachable runner owns the terminal, hosted browser, and remote checkout. An
            unreachable host stays listed and does not pretend to be ready.
          </p>
          <ul className="mt-3 flex flex-col gap-1">
            {runners.length === 0 ? (
              <li className="text-sm text-muted-foreground">No runner hosts recorded yet.</li>
            ) : (
              runners.map((runner) => (
                <li key={runner.id} className="text-sm">
                  {runner.label}
                  <span className="text-muted-foreground">
                    {" "}
                    · {runner.reachable ? "reachable" : "unreachable"} · {runner.url}
                  </span>
                </li>
              ))
            )}
          </ul>
          <form
            className="mt-3 flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setError(null);
              setSaved(null);
              void addManagedAgentChatRunner({ label: runnerLabel, url: runnerUrl })
                .then(() => fetchManagedAgentChatRunners())
                .then((hosts) => {
                  setRunners(hosts);
                  setRunnerLabel("");
                  setRunnerUrl("");
                  setSaved("Runner saved.");
                })
                .catch((err: unknown) => {
                  setError(err instanceof Error ? err.message : "Could not add runner");
                });
            }}
          >
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Runner label
              <input
                className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                value={runnerLabel}
                onChange={(event) => setRunnerLabel(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Runner URL
              <input
                className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                value={runnerUrl}
                onChange={(event) => setRunnerUrl(event.target.value)}
              />
            </label>
            <Button type="submit" size="sm" variant="outline">
              Add runner
            </Button>
          </form>
        </section>

        <section className="rounded-xl bg-card p-4 ring-1 ring-foreground/10">
          <AgentChatAutomationsPanel
            canManage={canRunShell}
            repositories={repositories}
            providers={providers}
          />
        </section>

        {canRunShell ? (
          <section
            className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
            data-testid="agent-chat-acp-hatch"
          >
            <h2 className="text-sm font-medium">Register an ACP agent</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              The agent appears in the picker only when the launch command is on PATH. A missing
              command stays unavailable.
            </p>
            <div className="mt-3 flex flex-col gap-2">
              <label
                className="flex flex-col gap-1 text-xs text-muted-foreground"
                htmlFor="agent-chat-acp-name"
              >
                ACP agent name
                <input
                  id="agent-chat-acp-name"
                  data-testid="agent-chat-acp-name"
                  className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                  value={acpAgentName}
                  onChange={(event) => setAcpAgentName(event.target.value)}
                />
              </label>
              <label
                className="flex flex-col gap-1 text-xs text-muted-foreground"
                htmlFor="agent-chat-acp-command"
              >
                ACP launch command
                <input
                  id="agent-chat-acp-command"
                  data-testid="agent-chat-acp-command"
                  className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                  value={acpLaunchCommand}
                  onChange={(event) => setAcpLaunchCommand(event.target.value)}
                />
              </label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="agent-chat-register-acp"
                disabled={registeringAcp || !acpAgentName.trim() || !acpLaunchCommand.trim()}
                onClick={() => {
                  void (async () => {
                    setRegisteringAcp(true);
                    setError(null);
                    setSaved(null);
                    try {
                      await registerManagedAgentChatAcpAgent({
                        name: acpAgentName.trim(),
                        command: acpLaunchCommand.trim(),
                      });
                      setAcpAgentName("");
                      setAcpLaunchCommand("");
                      const chat = await fetchManagedAgentChat();
                      setProviders(chat.providers ?? []);
                      setSaved("ACP agent registered.");
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not register ACP agent");
                    } finally {
                      setRegisteringAcp(false);
                    }
                  })();
                }}
              >
                {registeringAcp ? "Registering…" : "Register ACP agent"}
              </Button>
            </div>
          </section>
        ) : null}

        <section className="rounded-xl bg-card p-4 ring-1 ring-foreground/10 lg:col-span-2">
          <h2 className="text-sm font-medium">Repository commands</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Setup, check, start, include paths, MCP servers, and skill paths are stored on the org
            repository. They are never read from the checkout.
          </p>
          {registered.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">
              Register a repository from a new thread before storing commands.
            </p>
          ) : (
            <label className="mt-3 flex max-w-md flex-col gap-1 text-xs text-muted-foreground">
              Repository
              <select
                className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                value={selectedRepositoryId}
                onChange={(event) => applyRepository(event.target.value)}
                data-testid="agent-chat-setup-repository"
              >
                {registered.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.fullName}
                  </option>
                ))}
              </select>
            </label>
          )}

          {selectedRepositoryId ? (
            <div className="mt-4 grid gap-4 lg:grid-cols-2">
              <form
                className="flex flex-col gap-2"
                data-testid="agent-chat-repo-commands"
                onSubmit={(event) => {
                  event.preventDefault();
                  setError(null);
                  setSaved(null);
                  void setManagedAgentChatRepositoryCommands({
                    repositoryId: selectedRepositoryId,
                    setupCommand,
                    checkCommand,
                    startCommand,
                  })
                    .then(() =>
                      setManagedAgentChatRepositoryIncludePaths({
                        repositoryId: selectedRepositoryId,
                        includePaths: includePathsText,
                      })
                    )
                    .then(() => fetchManagedAgentChatRepositories())
                    .then((listed) => {
                      setRepositories(listed.repositories ?? []);
                      setSaved("Repository commands saved.");
                    })
                    .catch((err: unknown) => {
                      setError(err instanceof Error ? err.message : "Could not store commands");
                    });
                }}
              >
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  Setup command
                  <input
                    className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                    value={setupCommand}
                    onChange={(event) => setSetupCommand(event.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  Check command
                  <input
                    className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                    value={checkCommand}
                    onChange={(event) => setCheckCommand(event.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  Start command
                  <input
                    className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                    value={startCommand}
                    onChange={(event) => setStartCommand(event.target.value)}
                    data-testid="agent-chat-start-command"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  Include paths
                  <textarea
                    className="min-h-20 rounded-md border bg-background px-2 py-1 text-sm text-foreground"
                    value={includePathsText}
                    onChange={(event) => setIncludePathsText(event.target.value)}
                    data-testid="agent-chat-include-paths"
                  />
                  <span>
                    One relative path per line, for example .env.local. Copied only; never run.
                  </span>
                </label>
                <Button type="submit" size="sm" variant="outline">
                  Save commands
                </Button>
              </form>

              <form
                className="flex flex-col gap-2"
                data-testid="agent-chat-repo-mcp"
                onSubmit={(event) => {
                  event.preventDefault();
                  setError(null);
                  setSaved(null);
                  const target = mcpUrlOrCommand.trim();
                  const mcpServers =
                    mcpName.trim() && target
                      ? [
                          target.startsWith("http://") || target.startsWith("https://")
                            ? { name: mcpName.trim(), url: target }
                            : { name: mcpName.trim(), command: target },
                        ]
                      : [];
                  void setManagedAgentChatRepositoryMcp({
                    repositoryId: selectedRepositoryId,
                    mcpServers,
                    skillPaths: skillPathsText
                      .split("\n")
                      .map((line) => line.trim())
                      .filter(Boolean),
                    skillAllowlist: skillAllowlistText
                      .split("\n")
                      .map((line) => line.trim())
                      .filter(Boolean),
                  })
                    .then(() => fetchManagedAgentChatRepositories())
                    .then((listed) => {
                      setRepositories(listed.repositories ?? []);
                      setSaved("MCP servers and skills saved.");
                    })
                    .catch((err: unknown) => {
                      setError(err instanceof Error ? err.message : "Could not store MCP servers");
                    });
                }}
              >
                <p className="text-xs text-muted-foreground">
                  Customer MCP servers stay Outside gateway. ClawQL does not enforce NativeToolGate
                  on a server the gateway never saw. A command must name a program on PATH, with no
                  shell metacharacters. Commands and skill paths are stored by the org and never
                  read from the checkout. Skills stay hidden from launch nav.
                </p>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  MCP server name
                  <input
                    className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                    value={mcpName}
                    onChange={(event) => setMcpName(event.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  MCP URL or command
                  <input
                    className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                    value={mcpUrlOrCommand}
                    onChange={(event) => setMcpUrlOrCommand(event.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  Skill paths
                  <textarea
                    className="min-h-16 rounded-md border bg-background px-2 py-1 text-sm text-foreground"
                    value={skillPathsText}
                    onChange={(event) => setSkillPathsText(event.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  Skill allowlist
                  <textarea
                    className="min-h-16 rounded-md border bg-background px-2 py-1 text-sm text-foreground"
                    value={skillAllowlistText}
                    onChange={(event) => setSkillAllowlistText(event.target.value)}
                  />
                </label>
                <Button type="submit" size="sm" variant="outline">
                  Save MCP and skills
                </Button>
              </form>
            </div>
          ) : null}
        </section>
      </div>
    </PageChrome>
  );
}
