/**
 * `clawql resume <executionId>` — approve (or decline) a parked mandate execute.
 * `--decline` denies it once. With `--block`, the same call is also refused for the rest of the
 * session that asked. It ends when that session ends, or with `--unblock <executionId>`.
 * Approve records an operator principal on HUMAN_APPROVAL (never via MCP).
 */

import { Effect } from "effect";
import { liftPendingBlock, resumeClawqlExecution } from "clawql-api";
import { resolveOperatorPrincipalEffect } from "clawql-api/sources";

export async function runResume(options: {
  executionId?: string;
  decline?: boolean;
  block?: boolean;
  unblock?: boolean;
  home?: string;
}): Promise<number> {
  const executionId = options.executionId?.trim();
  if (!executionId) {
    console.error(
      "Usage: clawql resume <executionId> | resume --decline [--block] <executionId> | resume --unblock <executionId>"
    );
    return 1;
  }
  if (options.block && !options.decline) {
    console.error("--block works only together with --decline");
    return 1;
  }

  if (options.home) {
    process.env.CLAWQL_HOME = options.home;
  }

  try {
    const tier = process.env.CLAWQL_TIER?.trim().toLowerCase() || "standard";
    if (tier === "regulated" && !options.decline) {
      console.error(
        "CLAWQL_TIER=regulated refuses CLI approve and unblock — use the console with a signed-in human. Decline still works here."
      );
      return 1;
    }
    const inHarness =
      process.env.CLAWQL_IN_HARNESS?.trim() === "1" ||
      Boolean(process.env.CLAWQL_HARNESS_ID?.trim());
    if (inHarness && !options.decline) {
      console.error(
        "clawql resume approve or unblock is refused inside a harness/agent shell (audit R12/Y4). Decline still works here."
      );
      return 1;
    }
    const approvedBy = await Effect.runPromise(resolveOperatorPrincipalEffect());
    if (options.unblock) {
      await liftPendingBlock(executionId, { home: options.home, liftedBy: approvedBy });
      console.log(JSON.stringify({ ok: true, status: "unblocked", executionId }));
      return 0;
    }
    const content = await resumeClawqlExecution({
      executionId,
      decision: options.decline ? "decline" : "approve",
      blockSession: options.block,
      approvedBy,
      channel: "operator",
      home: options.home,
    });
    const text = content[0]?.text ?? "";
    console.log(text);
    try {
      const parsed = JSON.parse(text) as { ok?: boolean; status?: string; error?: string };
      if (
        parsed.ok === false ||
        parsed.status === "blocked" ||
        parsed.status === "mandate_required"
      ) {
        return 1;
      }
      if (typeof parsed.error === "string" && parsed.ok !== true && parsed.status !== "declined") {
        return 1;
      }
    } catch {
      /* print raw */
    }
    return 0;
  } catch (e: unknown) {
    console.error(e instanceof Error ? e.message : e);
    return 1;
  }
}
