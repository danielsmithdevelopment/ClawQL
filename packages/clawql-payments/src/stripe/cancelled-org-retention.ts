/**
 * 90-day read-only window after paid access ends.
 * Emails on day 1, 60 and 83. Deletion stays off until T35 is merged.
 * If the day 83 reminder could not be sent, do not delete; alert Daniel.
 */
import { Effect } from "effect";
import { getOrg, listOrgs, patchOrgBilling } from "../credits/org.js";
import {
  CANCELLED_ORG_DELETION_ENABLED,
  loadOrgBillingAccess,
  READ_ONLY_RETENTION_DAYS,
} from "../plans/org-billing-access.js";
import {
  claimCancelledOrgReminderEffect,
  markCancelledOrgReminderSentEffect,
  releaseCancelledOrgReminderClaimEffect,
} from "./cancelled-org-reminder-claim.js";

export type RetentionEmailSender = (input: {
  readonly orgId: string;
  readonly toEmail: string;
  readonly day: 1 | 60 | 83;
  readonly deletionAtUnix: number;
}) => Promise<{ ok: boolean; error?: string }>;

export type CancelledOrgRetentionResult = {
  readonly remindersSent: readonly { orgId: string; day: number }[];
  readonly deletedOrgIds: readonly string[];
  readonly alerts: readonly string[];
};

const REMINDER_DAYS = [1, 60, 83] as const;

/** Minimum days after the day-83 email before deletion may run (T35 still gates deletion). */
export const DELETION_MIN_DAYS_AFTER_DAY_83_REMINDER = 7;

function reminderDayDue(elapsedDays: number, sent: readonly number[]): 1 | 60 | 83 | null {
  for (const day of REMINDER_DAYS) {
    if (elapsedDays >= day && !sent.includes(day)) return day;
  }
  return null;
}

export async function runCancelledOrgRetention(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly nowUnix: number;
  readonly sendEmail: RetentionEmailSender;
}): Promise<CancelledOrgRetentionResult> {
  const env = input.env ?? process.env;
  const orgs = await listOrgs(env);
  const remindersSent: { orgId: string; day: number }[] = [];
  const deletedOrgIds: string[] = [];
  const alerts: string[] = [];

  for (const org of orgs) {
    const access = await loadOrgBillingAccess(org.orgId, {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: String(input.nowUnix),
    });
    if (!access.readOnly || access.readOnlySinceUnix == null || access.deletionAtUnix == null) {
      continue;
    }
    const elapsedDays = Math.floor((input.nowUnix - access.readOnlySinceUnix) / 86400);
    const sent = org.reminderDaysSent ?? [];
    const due = reminderDayDue(elapsedDays, sent);
    if (due != null) {
      const claimed = await Effect.runPromise(
        claimCancelledOrgReminderEffect({
          orgId: org.orgId,
          readOnlySinceUnix: access.readOnlySinceUnix,
          day: due,
          nowUnix: input.nowUnix,
          env,
        })
      );
      if (claimed) {
        const toEmail =
          org.members.find((m) => m.orgRole === "billing_admin")?.email?.trim() ||
          org.members[0]?.email?.trim() ||
          "";
        const result = await input.sendEmail({
          orgId: org.orgId,
          toEmail,
          day: due,
          deletionAtUnix: access.deletionAtUnix,
        });
        if (result.ok) {
          await Effect.runPromise(
            markCancelledOrgReminderSentEffect({
              orgId: org.orgId,
              readOnlySinceUnix: access.readOnlySinceUnix,
              day: due,
              nowUnix: input.nowUnix,
              env,
            })
          );
          await patchOrgBilling(
            {
              orgId: org.orgId,
              reminderDaysSent: [...sent, due],
              reminder83Failed: false,
              ...(due === 83 ? { reminder83SentAtUnix: input.nowUnix } : {}),
            },
            env
          );
          remindersSent.push({ orgId: org.orgId, day: due });
        } else {
          await Effect.runPromise(
            releaseCancelledOrgReminderClaimEffect({
              orgId: org.orgId,
              readOnlySinceUnix: access.readOnlySinceUnix,
              day: due,
              env,
            })
          );
          if (due === 83) {
            await patchOrgBilling({ orgId: org.orgId, reminder83Failed: true }, env);
            alerts.push(
              `Day 83 reminder failed for org ${org.orgId}: ${result.error ?? "send failed"}. Do not delete; alert Daniel.`
            );
          }
        }
      }
    }

    const refreshed = await getOrg(org.orgId, env);
    let readyToDelete = input.nowUnix >= access.deletionAtUnix;
    const day83SentAt = refreshed?.reminder83SentAtUnix;
    if (day83SentAt != null) {
      const earliestDelete = day83SentAt + DELETION_MIN_DAYS_AFTER_DAY_83_REMINDER * 86400;
      if (input.nowUnix < earliestDelete) {
        readyToDelete = false;
      }
    }
    if (!readyToDelete) continue;
    if (refreshed?.reminder83Failed || !(refreshed?.reminderDaysSent ?? []).includes(83)) {
      alerts.push(
        `Day 83 reminder was not sent for org ${org.orgId}. Do not delete; alert Daniel.`
      );
      continue;
    }
    if (!CANCELLED_ORG_DELETION_ENABLED) {
      alerts.push(
        `Org ${org.orgId} is past the ${READ_ONLY_RETENTION_DAYS}-day window. Deletion stays off until T35 is merged.`
      );
      continue;
    }
  }

  return { remindersSent, deletedOrgIds, alerts };
}
