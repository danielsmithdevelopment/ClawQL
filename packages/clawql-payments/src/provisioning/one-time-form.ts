/**
 * A form that works once. Its ID is made with the page, and the first request that uses it
 * claims it. A refresh or a double click then finds it used.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { resolvePaymentsDir } from "../config/paths.js";

const HOUR = 60 * 60 * 1000;
/** After this time the page must be opened again. Used IDs can then be forgotten. */
const FORM_LIFETIME_MS = 24 * HOUR;

export function newFormId(now = Date.now()): string {
  return `${now}-${randomUUID()}`;
}

function madeAt(formId: string): number {
  return /^\d{13}-[0-9a-f-]{36}$/.test(formId) ? Number(formId.slice(0, 13)) : 0;
}

function isOpen(formId: string, now: number): boolean {
  return madeAt(formId) > now - FORM_LIFETIME_MS && madeAt(formId) <= now + 60_000;
}

function usedForms(stored: Record<string, unknown> | null): string[] {
  return Array.isArray(stored?.used) ? (stored.used as string[]) : [];
}

const storePath = (env: NodeJS.ProcessEnv) => join(resolvePaymentsDir(env), "used-forms.json");

export async function claimForm(
  formId: string,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now()
): Promise<"claimed" | "used" | "too_old"> {
  if (!isOpen(formId, now)) return "too_old";
  let claimed = false;
  await updateJsonObject(
    storePath(env),
    (current) => {
      const used = usedForms(current).filter((id) => isOpen(id, now));
      claimed = !used.includes(formId);
      return { used: claimed ? [...used, formId] : used };
    },
    env
  );
  return claimed ? "claimed" : "used";
}

/** Removes the IDs of forms that are too old to be used again. */
export async function forgetOldForms(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now()
): Promise<void> {
  const isOld = (id: string) => !isOpen(id, now);
  // Only look first, so that nothing is written when there is nothing to remove.
  if (!usedForms(await readJsonObjectFile(storePath(env), env)).some(isOld)) return;
  await updateJsonObject(
    storePath(env),
    (current) => ({ used: usedForms(current).filter((id) => !isOld(id)) }),
    env
  );
}

/** A claim also removes old IDs. This does it when nobody uses the page any more. */
export function forgetOldFormsEveryHour(env: NodeJS.ProcessEnv): void {
  const timer = setInterval(() => {
    void forgetOldForms(env).catch((cause: unknown) => {
      console.error(
        `[payments] old form IDs were not removed: ${cause instanceof Error ? cause.message : String(cause)}`
      );
    });
  }, HOUR);
  timer.unref();
}
