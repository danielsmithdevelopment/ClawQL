import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonObjectFile } from "clawql-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { claimForm, forgetOldForms, forgetOldFormsEveryHour, newFormId } from "./one-time-form.js";

const HOUR = 60 * 60 * 1000;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  env = { ...process.env, CLAWQL_HOME: await mkdtemp(join(tmpdir(), "used-forms-")) };
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(env.CLAWQL_HOME!, { recursive: true, force: true });
});

const stored = () => readJsonObjectFile(join(env.CLAWQL_HOME!, "Payments", "used-forms.json"), env);

it("stores the used IDs only, and removes them after 24 hours", async () => {
  const start = Date.now();
  const [first, second] = [newFormId(start), newFormId(start + 5 * HOUR)];
  await claimForm(first, env, start);
  await claimForm(second, env, start + 5 * HOUR);
  expect(await stored()).toEqual({ used: [first, second] });

  await forgetOldForms(env, start + 23 * HOUR);
  expect(await stored()).toEqual({ used: [first, second] });
  await forgetOldForms(env, start + 25 * HOUR);
  expect(await stored()).toEqual({ used: [second] });
  expect(await claimForm(first, env, start + 25 * HOUR)).toBe("too_old");
  expect(await claimForm(second, env, start + 25 * HOUR)).toBe("used");
  await forgetOldForms(env, start + 30 * HOUR);
  expect(await stored()).toEqual({ used: [] });
});

it("writes nothing when no form was used", async () => {
  await forgetOldForms(env);
  expect(await stored()).toBeNull();
});

it("removes old IDs every hour, also when nobody uses a form", async () => {
  const start = Date.now();
  await claimForm(newFormId(start), env, start);
  vi.useFakeTimers({ now: start, toFake: ["setInterval", "clearInterval", "Date"] });
  forgetOldFormsEveryHour(env);
  vi.advanceTimersByTime(25 * HOUR);
  await vi.waitFor(async () => expect(await stored()).toEqual({ used: [] }));
});
