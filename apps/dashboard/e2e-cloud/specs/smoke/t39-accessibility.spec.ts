import AxeBuilder from "@axe-core/playwright";
import { expect, test, type BrowserContext } from "@playwright/test";

const AUTH_COOKIE = {
  name: "clawql-supabase-access-token",
  value: "anti-demo-empty-org-token",
  path: "/",
};

const MANAGED_ROUTES = [
  "/",
  "/agent-chat",
  "/agent-chat/setup",
  "/sessions",
  "/review",
  "/documents",
  "/memory",
  "/connections",
  "/audit",
  "/team",
  "/usage",
  "/devices",
  "/local-inference",
  "/settings",
  "/profile",
  "/secrets",
  "/login",
  "/auth/reset",
] as const;

const VIEWPORTS = [
  { name: "phone-380", width: 380, height: 844 },
  { name: "tablet-768", width: 768, height: 1024 },
  { name: "desktop-1440", width: 1440, height: 900 },
] as const;

async function attachSessionCookie(context: BrowserContext, baseURL: string) {
  const url = new URL(baseURL);
  await context.addCookies([
    {
      ...AUTH_COOKIE,
      domain: url.hostname,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

test.describe("T39 automated accessibility, responsive overflow, 44px targets, and chat UX", () => {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`zero serious/critical axe-core WCAG 2.1 AA violations in ${colorScheme} mode`, async ({
      browser,
      baseURL,
    }) => {
      const origin = baseURL ?? "http://127.0.0.1:3044";
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme,
      });
      await attachSessionCookie(context, origin);
      const page = await context.newPage();
      const failures: string[] = [];

      for (const route of MANAGED_ROUTES) {
        const res = await page.goto(`${origin}${route}`, { waitUntil: "networkidle" });
        expect(res?.status(), `${route} returned unexpected status`).toBeLessThan(400);
        await page.waitForTimeout(200);
        const results = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
          .analyze();
        const serious = results.violations.filter(
          (v) => v.impact === "serious" || v.impact === "critical"
        );
        for (const v of serious) {
          const sample = v.nodes[0]?.html?.slice(0, 140) ?? "";
          failures.push(
            `[${colorScheme}] ${route} — ${v.id} (${v.impact}): ${v.help} (${v.nodes.length} node(s)) :: ${sample}`
          );
        }
      }

      await context.close();
      expect(failures, failures.join("\n")).toEqual([]);
    });
  }

  for (const vp of VIEWPORTS) {
    test(`zero horizontal overflow and >=44px interactive buttons at ${vp.name}`, async ({
      browser,
      baseURL,
    }) => {
      const origin = baseURL ?? "http://127.0.0.1:3044";
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
      });
      await attachSessionCookie(context, origin);
      const page = await context.newPage();
      const overflowFailures: string[] = [];
      const tinyButtonFailures: string[] = [];

      for (const route of MANAGED_ROUTES) {
        const res = await page.goto(`${origin}${route}`, { waitUntil: "networkidle" });
        expect(res?.status(), `${route} returned unexpected status`).toBeLessThan(400);
        await page.waitForTimeout(150);

        const metrics = await page.evaluate(() => {
          const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
          const smallButtons: string[] = [];
          for (const btn of Array.from(document.querySelectorAll("button"))) {
            const rect = btn.getBoundingClientRect();
            const style = window.getComputedStyle(btn);
            if (
              rect.width === 0 ||
              rect.height === 0 ||
              style.visibility === "hidden" ||
              style.display === "none" ||
              btn.classList.contains("sr-only") ||
              btn.hasAttribute("inert")
            ) {
              continue;
            }
            if (rect.height < 43.5) {
              const label =
                btn.getAttribute("aria-label") ||
                btn.getAttribute("data-testid") ||
                btn.textContent?.trim().slice(0, 30) ||
                "button";
              smallButtons.push(`${label} (${Math.round(rect.height)}px)`);
            }
          }
          return { docOverflow, smallButtons };
        });

        if (metrics.docOverflow > 1) {
          overflowFailures.push(`${vp.name} ${route}: horizontal overflow +${metrics.docOverflow}px`);
        }
        for (const small of metrics.smallButtons) {
          tinyButtonFailures.push(`${vp.name} ${route}: button <44px: ${small}`);
        }
      }

      await context.close();
      expect(overflowFailures, overflowFailures.join("\n")).toEqual([]);
      expect(tinyButtonFailures, tinyButtonFailures.join("\n")).toEqual([]);
    });
  }

  test("offline banner appears when browser goes offline and clears online", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL ?? "http://127.0.0.1:3044";
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await attachSessionCookie(context, origin);
    const page = await context.newPage();

    await page.goto(`${origin}/`, { waitUntil: "networkidle" });
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect(page.getByTestId("managed-offline-banner")).toBeVisible();
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByTestId("managed-offline-banner")).toBeHidden();
    await context.close();
  });

  test("500-message Agent Chat renders Markdown/code/tables and scrolling up is not pulled down by streaming tokens", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL ?? "http://127.0.0.1:3044";
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block",
    });
    await attachSessionCookie(context, origin);
    const page = await context.newPage();

    const messages = Array.from({ length: 500 }, (_, i) => ({
      id: `m_${i}`,
      role: i % 2 === 0 ? "operator" : "agent",
      text:
        i === 499
          ? [
              "## Verification report",
              "",
              "| Check | Result |",
              "| --- | --- |",
              "| Scroll lock | **Pass** |",
              "| Markdown table | Pass |",
              "",
              "```ts",
              "export const sticky = true;",
              "```",
            ].join("\n")
          : `Message #${i + 1} in the 500-message long thread test.`,
      at: new Date(Date.UTC(2026, 11, 27, 12, 0, i % 60)).toISOString(),
    }));

    const mockSession = {
      id: "sess_t39_500",
      title: "500-message streaming verification",
      status: "working",
      providerId: "openai",
      providerLabel: "OpenAI",
      modelId: "gpt-4.1",
      updatedAt: new Date(Date.UTC(2026, 11, 27, 12, 10, 0)).toISOString(),
      messages,
      activity: [],
      changes: [],
    };

    await page.route(/\/api\/managed\/agent-chat(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      const url = new URL(route.request().url());
      if (url.searchParams.has("diffScope")) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ scope: "turn", changes: [], truncated: false, source: "live" }),
        });
        return;
      }
      if (url.searchParams.get("listRepos") === "1") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ repositories: [], source: "live" }),
        });
        return;
      }
      if (url.searchParams.get("guestLinks") === "1") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ links: [], source: "live" }),
        });
        return;
      }
      const wantsSingle = url.searchParams.has("sessionId");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...(wantsSingle ? { session: mockSession } : { sessions: [mockSession] }),
          providers: [
            {
              id: "openai",
              label: "OpenAI",
              kind: "cloud-model",
              available: true,
              models: ["gpt-4.1"],
            },
          ],
          hostExecution: false,
        }),
      });
    });

    // Stream progressive partial reply chunks over SSE
    await page.route(/\/api\/managed\/agent-chat\/stream(?:\?.*)?$/, async (route) => {
      const sse = [
        `data: ${JSON.stringify({ type: "update", status: "working", partial: "Streaming token chunk 1...\n" })}\n\n`,
        `data: ${JSON.stringify({ type: "update", status: "working", partial: "Streaming token chunk 1...\nStreaming token chunk 2...\n".repeat(10) })}\n\n`,
      ].join("");
      await route.fulfill({
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        },
        body: sse,
      });
    });

    await page.goto(`${origin}/agent-chat`, { waitUntil: "networkidle" });
    await expect(page.getByTestId("agent-chat-markdown-table")).toBeVisible();
    await expect(page.getByTestId("agent-chat-code-block")).toBeVisible();
    await expect(page.getByTestId("agent-chat-code-copy")).toBeVisible();

    const viewport = page.getByTestId("agent-chat-scroll-viewport");
    await expect(viewport).toBeVisible();

    // Scroll up away from the bottom via mouse wheel
    const box = await viewport.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.wheel(0, -1200);
    await page.waitForTimeout(250);

    const scrolledUpTop = await viewport.evaluate((el) => el.scrollTop);
    const followingAfterScrollUp = await viewport.getAttribute("data-following-bottom");
    expect(followingAfterScrollUp).toBe("false");

    // Simulate incoming streaming tokens growing the DOM content height
    await viewport.evaluate((el) => {
      const content = el.querySelector("[data-slot='message-scroller-content']");
      if (content) {
        const div = document.createElement("div");
        div.style.height = "600px";
        div.textContent = "Incoming streamed chunk";
        content.appendChild(div);
      }
    });
    await page.waitForTimeout(300);

    const topAfterStreaming = await viewport.evaluate((el) => el.scrollTop);
    expect(Math.abs(topAfterStreaming - scrolledUpTop)).toBeLessThan(20);
    expect(await viewport.getAttribute("data-following-bottom")).toBe("false");

    await context.close();
  });
});
