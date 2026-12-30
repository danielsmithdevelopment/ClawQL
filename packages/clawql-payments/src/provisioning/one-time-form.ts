/**
 * A form that works once. Its ID is made with the page, and the first request that uses it
 * claims it. A refresh or a double click then finds it used.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { updateJsonObject } from "clawql-core";
import { resolvePaymentsDir } from "../config/paths.js";

/** After this time the page must be opened again. Used IDs can then be forgotten. */
const FORM_LIFETIME_MS = 24 * 60 * 60 * 1000;

export function newFormId(now = Date.now()): string {
  return `${now}-${randomUUID()}`;
}

function madeAt(formId: string): number {
  return /^\d{13}-[0-9a-f-]{36}$/.test(formId) ? Number(formId.slice(0, 13)) : 0;
}

export async function claimForm(
  formId: string,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now()
): Promise<"claimed" | "used" | "too_old"> {
  const isOpen = (id: string) => madeAt(id) > now - FORM_LIFETIME_MS && madeAt(id) <= now + 60_000;
  if (!isOpen(formId)) return "too_old";
  let claimed = false;
  await updateJsonObject(
    join(resolvePaymentsDir(env), "used-forms.json"),
    (current) => {
      const used = Array.isArray(current?.used) ? (current.used as string[]).filter(isOpen) : [];
      claimed = !used.includes(formId);
      return { used: claimed ? [...used, formId] : used };
    },
    env
  );
  return claimed ? "claimed" : "used";
}
