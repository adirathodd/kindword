// Consent evidence retention (SPEC Security, Retention; D-13, decided 2026-11-29; a lawyer should check). TCPA claims
// can be brought up to 4 years after a text, and the sender must prove consent, so:
// - consent_evidence rows (copied out of the customer row when a text is claimed, src/requests/requests.ts) are
//   deleted 4 years after their last text. They have no foreign keys, so the 12-month customer purge and the
//   offboarding purge leave them alone.
// - sms_opt_ins rows (hosted opt-in page, FR-23) are deleted 4 years after the last text to that number at that
//   location, or 4 years after the consent if it was never texted. They still go with their business on offboarding:
//   a number we texted already has its own consent_evidence row. The opt-out confirmation text counts as a text
//   (owner 2026-11-30, audit F-133-1): it moves consent_evidence.last_text_at (src/optout/confirmations.ts), and an
//   opt-in with no consent_evidence row is kept 4 years after an opt-out texted to that location, whose confirmation
//   (ours or Twilio's) goes out within CONFIRM_WINDOW_SECONDS of it and never later.
// Idempotent: a rerun finds nothing left. Returns counts only.
import { and, eq, gt, inArray, lte, notExists, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { consentEvidence, smsOptIns, suppressionList } from "../db/schema";
import { CONFIRM_WINDOW_SECONDS } from "../optout/confirmations";
import { withDeletionMark } from "../optout/deletionBlock";

export const CONSENT_RETENTION_YEARS = 4;

// `now` minus 4 calendar years, in UTC.
export function consentRetentionCutoff(now: Date): Date {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - CONSENT_RETENTION_YEARS);
  return cutoff;
}

export async function purgeExpiredConsentEvidence(opts: { now?: Date } = {}, db: Db = defaultDb) {
  const cutoff = consentRetentionCutoff(opts.now ?? new Date());
  const optIns = await db
    .delete(smsOptIns)
    .where(
      and(
        lte(smsOptIns.consentAt, cutoff),
        notExists(
          db
            .select({ one: sql`1` })
            .from(consentEvidence)
            .where(
              and(
                eq(consentEvidence.locationId, smsOptIns.locationId),
                eq(consentEvidence.normalizedPhone, smsOptIns.normalizedPhone),
                gt(consentEvidence.lastTextAt, cutoff),
              ),
            ),
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(suppressionList)
            .where(
              and(
                eq(suppressionList.locationId, smsOptIns.locationId),
                eq(suppressionList.channel, "sms"),
                eq(suppressionList.address, smsOptIns.normalizedPhone),
                inArray(suppressionList.source, ["customer_sms", withDeletionMark("customer_sms")]),
                gt(suppressionList.createdAt, new Date(cutoff.getTime() - CONFIRM_WINDOW_SECONDS * 1000)),
              ),
            ),
        ),
      ),
    )
    .returning({ id: smsOptIns.id });
  const evidence = await db
    .delete(consentEvidence)
    .where(lte(consentEvidence.lastTextAt, cutoff))
    .returning({ id: consentEvidence.id });
  return { consentEvidence: evidence.length, optIns: optIns.length };
}
