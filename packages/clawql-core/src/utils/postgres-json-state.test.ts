import { describe, expect, it } from "vitest";

import {
  isPathInsideHome,
  orgIdFromStatePath,
  resolveStateNamespace,
  shouldUsePostgresJsonState,
} from "./postgres-json-state.js";

describe("postgres json state path helpers", () => {
  it("takes org_id from the orgs/<id>/ part of the path", () => {
    expect(orgIdFromStatePath("/home/clawql/orgs/org-a/Auth/api-keys.json", "/home/clawql")).toBe(
      "org-a"
    );
    expect(
      orgIdFromStatePath("/home/clawql/agents/registry/orgs/org-b/instances.json", "/home/clawql")
    ).toBe("org-b");
  });

  it("leaves org_id empty for stores that are not under orgs/<id>/", () => {
    expect(orgIdFromStatePath("/home/clawql/Auth/identities.json", "/home/clawql")).toBeNull();
    expect(orgIdFromStatePath("/home/clawql/Payments/payments.json", "/home/clawql")).toBeNull();
  });

  it("treats a path inside CLAWQL_HOME as in-home and a temp path as outside", () => {
    expect(isPathInsideHome("/home/clawql/Auth/identities.json", "/home/clawql")).toBe(true);
    expect(isPathInsideHome("/tmp/other/store.json", "/home/clawql")).toBe(false);
  });

  it("does not switch to Postgres when CLAWQL_STATE_DATABASE_URL is unset", () => {
    expect(
      shouldUsePostgresJsonState("/home/clawql/Auth/identities.json", {
        CLAWQL_HOME: "/home/clawql",
      })
    ).toBe(false);
  });

  it("keeps vault secret files on disk even when the database URL is set", () => {
    const env = {
      CLAWQL_HOME: "/home/clawql",
      CLAWQL_STATE_DATABASE_URL: "postgres://clawql_state_app@127.0.0.1/clawql_state",
    };
    expect(shouldUsePostgresJsonState("/home/clawql/vault/providers.json", env)).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/vault/connection-secrets.json", env)).toBe(
      false
    );
    expect(shouldUsePostgresJsonState("/home/clawql/vault/secrets-manager.json", env)).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/vault/connection-secrets.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/Connections/oauth-pending.json", env)).toBe(
      false
    );
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Connections/oauth-pending.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/Payments/step-up-totp.json", env)).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Payments/step-up-totp.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/Payments/payments.json", env)).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Payments/payments.json", env)).toBe(
      false
    );
    expect(shouldUsePostgresJsonState("/home/clawql/Auth/push-devices.json", env)).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Auth/push-devices.json", env)).toBe(
      false
    );
    expect(
      shouldUsePostgresJsonState("/home/clawql/Dashboard/agent-chat-automations.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-automations.json",
        env
      )
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/sources.json", env)).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/orgs/org-a/sources.json", env)).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/pending-sources/psp_abcdefgh.json", env)).toBe(
      false
    );
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/pending-sources/psp_abcdefgh.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/mcp-events/subscriptions.json", env)).toBe(
      false
    );
    expect(
      shouldUsePostgresJsonState("/home/clawql/.clawql/mcp-events/subscriptions.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/mcp-events/subscriptions.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Payments/pending-actions/act_1.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Payments/pending-actions/act_1.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/pending-executions/pex_1.json", env)).toBe(
      false
    );
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/pending-executions/pex_1.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Dashboard/approve-challenges/abcd.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/approve-challenges/abcd.json",
        env
      )
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Dashboard/agent-checkpoints/acs_1/ckpt_1.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/Dashboard/agent-checkpoints/acs_1/tip-snapshot.json",
        env
      )
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-checkpoints/acs_1/ckpt_1.json",
        env
      )
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/density-bags/bag_00000001_abcd.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/density-bags/bag_00000001_abcd.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/Dashboard/agent-sessions.json", env)).toBe(
      true
    );
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Dashboard/agent-sessions.json", env)
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Dashboard/agent-sessions/acs_1.json", env)
    ).toBe(true);
    expect(shouldUsePostgresJsonState("/home/clawql/Payments/money-requests.json", env)).toBe(
      false
    );
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Payments/money-requests.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/Dashboard/repositories.json", env)).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Dashboard/repositories.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/Dashboard/acp-agents.json", env)).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Dashboard/acp-agents.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/Payments/org-credits.json", env)).toBe(true);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Payments/org-credits.json", env)
    ).toBe(true);
    expect(shouldUsePostgresJsonState("/home/clawql/.clawql/path-map.json", env)).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/Memory/.clawql/path-map.json", env)).toBe(
      false
    );
    expect(shouldUsePostgresJsonState("/home/clawql/orgs/org-a/.clawql/path-map.json", env)).toBe(
      false
    );
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Memory/.clawql/path-map.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/runner-channel/rnr_0123456789abcdef/commands.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/runner-channel/rnr_0123456789abcdef/events-cursor.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-partials/acs_1.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-cloud-turn/acs_1.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/Dashboard/agent-chat-control-results/ctrl_0123456789abcdef.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-control-results/ctrl_0123456789abcdef.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-control-results/sub/ctrl_1.json",
        env
      )
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Dashboard/agent-chat-terminals/acs_1.json", env)
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-terminals/acs_1.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-terminals/sub/acs_1.json",
        env
      )
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-terminal-chunks/acs_1/pty_1_1.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-terminal-chunks/acs_1/nested/pty_1_1.json",
        env
      )
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-terminal-cleanup/acs_1.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/Dashboard/agent-chat-terminal-cleanup-index/acs_1.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-terminal-cleanup/sub/acs_1.json",
        env
      )
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Payments/credits-balances/org_a.json", env)
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Payments/credits-history/org_a/cred_1.json", env)
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Payments/credits-transfers/xfer_1.json", env)
    ).toBe(true);
    expect(shouldUsePostgresJsonState("/home/clawql/Auth/identities.json", env)).toBe(true);
    expect(shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Dashboard/settings.json", env)).toBe(
      true
    );
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Dashboard/data-policy.json", env)
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-private-threads.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/support-impersonation.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/support-impersonation-audit.json",
        env
      )
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/managed-audit-runtime.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/Dashboard/runner-channel-watch/rnr_0123456789abcdef.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Dashboard/runner-channel-watch.json", env)
    ).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Dashboard/rate-limit/org-export.json", env)
    ).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/Web/webhook-rate-limit.json", env)).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Connections/secrets-generation.json", env)
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState("/home/clawql/orgs/org-a/Connections/secrets-generation.json", env)
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/org-exports/exp_abc123.json",
        env
      )
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Dashboard/org-exports/exp_abc123.json", env)
    ).toBe(true);
    expect(shouldUsePostgresJsonState("/home/clawql/notes.json", env)).toBe(false);
    expect(shouldUsePostgresJsonState("/home/clawql/orgs/org-a/store.json", env)).toBe(false);
    expect(
      shouldUsePostgresJsonState("/home/clawql/Dashboard/console-sessions/user.json", env)
    ).toBe(true);
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/console-sessions/user.json",
        env
      )
    ).toBe(true);
    expect(shouldUsePostgresJsonState("/home/clawql/Dashboard/pi-agent/models.json", env)).toBe(
      false
    );
  });

  it("uses CLAWQL_STATE_HOME when set and falls back to CLAWQL_HOME", () => {
    expect(resolveStateNamespace({ CLAWQL_HOME: "/tmp/server-a" })).toBe("/tmp/server-a");
    expect(
      resolveStateNamespace({
        CLAWQL_HOME: "/tmp/server-a",
        CLAWQL_STATE_HOME: "cluster-shared",
      })
    ).toBe("cluster-shared");
    expect(
      resolveStateNamespace({
        CLAWQL_HOME: "/tmp/server-b",
        CLAWQL_STATE_HOME: "cluster-shared",
      })
    ).toBe("cluster-shared");
  });
});
