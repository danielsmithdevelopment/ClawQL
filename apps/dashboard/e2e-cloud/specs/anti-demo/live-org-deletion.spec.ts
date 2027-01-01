/**
 * Deleting an org, on the real screens of a production console.
 * DEL-06 (the passkey path), DEL-08, DEL-13 and DEL-15 in docs/release/cloud-behavioral-test-plan.md.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { KEPT_AFTER_ORG_DELETE } from "../../../src/lib/managed/org-delete-kept-copy";
import { filesHolding, startLiveConsole, type LiveConsole } from "../../helpers/live-console";

let live: LiveConsole;

test.beforeAll(async () => {
  live = await startLiveConsole("org_live_deletion");
});

test.afterAll(async () => {
  await live?.close();
});

test("an admin deletes the org with a passkey, sees what stays and which computer is off, and a member can still sign in", async ({
  browser,
}) => {
  const ana = await live.addPerson({ userId: "user-ana", name: "Ana Admin", role: "Org admin" });
  const max = await live.addPerson({ userId: "user-max", name: "Max Member", role: "Member" });
  const admin = await live.open(browser, ana, { passkey: true });
  const { page } = admin;

  await page.goto("/memory");
  await page.getByTestId("memory-upload-input").setInputFiles({
    name: "deletion-canary.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("deletioncanaryword"),
  });
  await expect(page.getByText("deletioncanaryword").first()).toBeVisible();
  expect(await filesHolding(live.home, "deletioncanaryword")).not.toEqual([]);

  // Pair a computer through the console and runner routes, then make it look switched off.
  const issued = await page.request.post("/api/managed/runners", {
    data: { action: "issue_code" },
    headers: { origin: live.origin },
  });
  expect(issued.ok(), await issued.text()).toBe(true);
  const { code } = (await issued.json()) as { code: string };
  const paired = await page.request.post("/api/runner/v1/pair", {
    data: { code, label: "Ana's laptop", platform: "darwin", runnerVersion: "8.0.0" },
    headers: { origin: live.origin },
  });
  expect(paired.ok(), await paired.text()).toBe(true);
  const runner = (await paired.json()) as { runnerId: string; token: string };
  const runnersFile = path.join(live.orgHome, "Dashboard", "runners.json");
  const runners = await readFile(runnersFile, "utf8");
  await writeFile(
    runnersFile,
    runners.replace(/"lastSeenAt":\s*"[^"]+"/g, '"lastSeenAt": "2026-01-01T00:00:00.000Z"')
  );
  const runnerHome = await mkdtemp(path.join(tmpdir(), "clawql-live-runner-"));
  const localCopy = path.join(runnerHome, "runner", "checkpoints", "acs_live.json");
  await mkdir(path.dirname(localCopy), { recursive: true });
  await writeFile(localCopy, "{}");

  await page.goto("/profile");
  await page.getByTestId("profile-add-key").click();
  await expect(page.getByTestId("profile-security-key").first()).toBeVisible();

  await page.goto("/settings");
  await expect(page.getByTestId("org-switcher")).toContainText("Live Org");
  await page.getByTestId("settings-nav").getByRole("button", { name: "Advanced" }).click();
  const kept = page.getByTestId("settings-delete-org-kept");
  await expect(kept).toContainText("What stays after you delete Live Org");
  for (const item of KEPT_AFTER_ORG_DELETE) {
    await expect(kept).toContainText(item.title);
    await expect(kept).toContainText(item.detail);
  }

  await page.getByTestId("settings-delete-org").click();
  await expect(page.getByTestId("settings-delete-org-message")).toHaveText("Deletion complete");
  await expect(page.getByTestId("settings-delete-org-computers-status")).toContainText(
    "Ana's laptop — waiting to connect"
  );
  await expect(page.getByTestId("settings-delete-org-offline-computers")).toContainText(
    "Ana's laptop"
  );
  expect(await filesHolding(live.home, "deletioncanaryword")).toEqual([]);

  // The computer comes back on. Its client removes the local copies and is then signed out.
  const { runCloudClient, writeRunnerCredentials } = await import("clawql-agents");
  const credentials = { ...runner, url: live.origin, label: "Ana's laptop" };
  const env = { ...process.env, CLAWQL_HOME: runnerHome };
  writeRunnerCredentials(credentials, env);
  await expect(
    runCloudClient({ credentials, env, runnerVersion: "8.0.0", log: () => undefined })
  ).rejects.toThrow();
  expect(existsSync(localCopy)).toBe(false);
  expect(existsSync(path.join(runnerHome, "runner", "credentials.json"))).toBe(false);
  await rm(runnerHome, { recursive: true, force: true });

  const member = await live.open(browser, max);
  const pageErrors: string[] = [];
  member.page.on("pageerror", (error) => pageErrors.push(error.message));
  for (const route of ["/", "/documents", "/memory", "/agent-chat"]) {
    const response = await member.page.goto(route, { waitUntil: "networkidle" });
    expect(response?.status(), route).toBeLessThan(500);
    await expect(member.page.getByTestId("org-deleted")).toContainText("Live Org was deleted");
    await expect(member.page.getByTestId("org-switcher")).toHaveCount(0);
  }
  await member.page.getByTestId("org-deleted-sign-out").click();
  await expect(member.page).toHaveURL(/\/login/);
  expect(pageErrors).toEqual([]);
});
