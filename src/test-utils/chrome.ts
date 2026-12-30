/** Drives an installed Chrome over its own debugging socket, so tests need no browser package. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CHROME = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => path && existsSync(path));

type Message = {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, never>;
  readonly result?: Record<string, never>;
  readonly error?: { readonly message: string };
};

export type ChromePage = {
  /** Browser errors since the page was opened, such as a policy that blocked a form. */
  readonly errors: string[];
  readonly open: (url: string) => Promise<void>;
  readonly run: <T>(script: string) => Promise<T>;
  /** Waits until the script gives a true value. */
  readonly until: (script: string) => Promise<void>;
};

async function connect(address: string) {
  const socket = new WebSocket(address);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("Could not connect to Chrome"));
  });
  const waiting = new Map<number, (message: Message) => void>();
  const listeners: ((message: Message) => void)[] = [];
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as Message;
    if (message.id === undefined) listeners.forEach((listener) => listener(message));
    else waiting.get(message.id)?.(message);
  };
  let lastId = 0;
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<Record<string, never>>((resolve, reject) => {
      const id = (lastId += 1);
      waiting.set(id, ({ error, result }) => {
        waiting.delete(id);
        if (error) reject(new Error(`${method}: ${error.message}`));
        else resolve(result ?? {});
      });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  return { send, listeners };
}

export async function openChrome(): Promise<{ page: ChromePage; close: () => Promise<void> }> {
  if (!CHROME) throw new Error("Chrome was not found. Set CHROME_PATH.");
  const profile = await mkdtemp(join(tmpdir(), "chrome-test-"));
  const chrome = spawn(
    CHROME,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--disable-background-networking",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  const address = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${output}`)), 30_000);
    chrome.once("error", reject);
    chrome.stderr.on("data", (chunk) => {
      output += String(chunk);
      const match = /DevTools listening on (ws:\S+)/.exec(output);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[1]!);
    });
  });
  const { send, listeners } = await connect(address);
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const attached = await send("Target.attachToTarget", { targetId, flatten: true });
  const call = (method: string, params?: object) => send(method, params, attached.sessionId);

  const errors: string[] = [];
  /** By loader, so that a late event of the page before does not count. */
  const loaded = new Set<string>();
  listeners.push(({ method, params }) => {
    if (method === "Page.lifecycleEvent") {
      const event = params as unknown as { name: string; loaderId: string };
      if (event.name === "load") loaded.add(event.loaderId);
    }
    const entry = (params as { entry?: { level: string; text: string; url?: string } } | undefined)
      ?.entry;
    if (method !== "Log.entryAdded" || entry?.level !== "error") return;
    // Chrome asks every site for this file.
    if (!entry.url?.endsWith("/favicon.ico")) errors.push(entry.text);
  });
  await call("Page.enable");
  await call("Page.setLifecycleEventsEnabled", { enabled: true });
  await call("Log.enable");
  await call("Runtime.enable");

  const wait = async (what: string, done: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 10_000; !(await done());) {
      if (Date.now() > end) throw new Error(`Timed out: ${what}\n${errors.join("\n")}`);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  };
  const run = async <T>(script: string): Promise<T> => {
    const { result, exceptionDetails } = (await call("Runtime.evaluate", {
      expression: script,
      awaitPromise: true,
      returnByValue: true,
      // Counts as a click by a person, which some browser features need.
      userGesture: true,
    })) as { result: { value?: T }; exceptionDetails?: { text: string } };
    if (exceptionDetails) throw new Error(`${script}: ${exceptionDetails.text}`);
    return result.value as T;
  };
  return {
    page: {
      errors,
      run,
      open: async (url) => {
        errors.length = 0;
        const { loaderId } = await call("Page.navigate", { url });
        await wait(`load ${url}`, () => loaded.has(loaderId!));
      },
      // The script can fail while one page is being replaced by the next.
      until: (script) => wait(script, () => run<boolean>(`Boolean(${script})`).catch(() => false)),
    },
    close: async () => {
      const ended = new Promise((resolve) => chrome.once("exit", resolve));
      await send("Browser.close").catch(() => {});
      await ended;
      // A helper process of Chrome can still be writing here.
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
        () => {}
      );
    },
  };
}
