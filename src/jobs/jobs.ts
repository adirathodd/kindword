// Scheduled background jobs (SPEC Architecture "Jobs", Reliability). Each Vercel Schedule (vercel.json `schedules`)
// publishes a message to the `jobs` queue topic; the private consumer (src/app/api/jobs/route.ts) runs the job the
// message names. Each job builds its outside services from the environment and runs the existing job code.
// A run that fails for a reason a retry can fix is retried with backoff (retryPolicy); a missing setting is not.
//
// Idempotency comes from the job code itself, so overlapping or repeated runs are safe without an extra lock:
// - review-requests: each message row is claimed (FOR UPDATE SKIP LOCKED, marked sent) and committed before the
//   provider is called (src/requests/requests.ts); emails also carry a provider idempotency key.
// - sheet-intake: dedup by the sheet's row ID in visits (src/intake/pollSheet.ts).
// - reviews: unique google_review_id (poll), at most one draft per review (draft), each approved draft locked and
//   re-checked before its one post, and Google keeps one reply per review (post), per-location advisory lock plus
//   audit check plus idempotency key (low-rating email).
// - owner-digest: per-location advisory lock, one audit row per local day, idempotency key.
// - purge: deletes under row locks; a rerun finds nothing left.
// - operator-alerts: one advisory lock, one audit row per alerted problem (or per day, for the replies email),
//   idempotency key.
// - optout-confirmations: each attempt is claimed by a guarded update; an unknown outcome is checked with Twilio
//   before any resend; nothing is sent after 5 minutes (src/optout/confirmations.ts).
//
// Results are counts and short codes only: never phone numbers, emails, message text, review text or names.
import { and, eq, isNotNull, isNull, ne } from "drizzle-orm";
import { draftModelFromEnv } from "../ai/config";
import { db, isPoolUnavailable } from "../db/client";
import { businesses, locations, oauthTokens, sheetSources } from "../db/schema";
import { ResendEmail, resendConfigFromEnv } from "../email/resend";
import { BusinessProfileClient, googleOAuthConfigFromEnv } from "../google/businessProfile";
import { inboxBaseUrl } from "../inbox/auth";
import { GoogleSheetsError, GoogleSheetsReader, googleSheetsConfigFromEnv } from "../intake/googleSheets";
import { pollSheet } from "../intake/pollSheet";
import { sendMonthlyReports } from "../reports/monthly";
import { sendOperatorAlerts } from "../notifications/operatorAlerts";
import { sendRepliesToPostEmail } from "../notifications/repliesToPost";
import { sendDailyDigests, sendLowRatingAlerts } from "../notifications/ownerEmails";
import { purgePendingReceipts, runReviewRequestJobs, sendConfigFromEnv } from "../requests/requests";
import { sendPendingConfirmations } from "../optout/confirmations";
import { purgeOffboardedBusinesses } from "../retention/businesses";
import { purgeExpiredConsentEvidence } from "../retention/consent";
import { purgeExpiredCustomers } from "../retention/customers";
import { purgeExpiredWaitlist } from "../retention/waitlist";
import { draftPendingReviews } from "../reviews/draft";
import { pollReviews } from "../reviews/poll";
import { countUncheckedReplies, postApprovedReplies } from "../reviews/post";
import { purgeExpiredReviews } from "../reviews/purge";
import { TwilioSms, twilioConfigFromEnv } from "../sms/twilio";
import { recordJobGaveUp, recordJobRun } from "./status";

// A missing or malformed setting. Its message names the setting, never its value, so it is safe to log.
export class JobConfigError extends Error {}
function configure<T>(build: () => T): T {
  try {
    return build();
  } catch (e) {
    throw new JobConfigError(e instanceof Error ? e.message : "configuration error");
  }
}

// Every step runs even if an earlier one fails, so one missing service does not stop the others.
type StepResult = Record<string, unknown>;
// retryable: some step failed for a reason other than a missing setting (a timeout, a database error).
export type JobResult = { ok: boolean; retryable: boolean; steps: Record<string, StepResult | { error: string }> };
async function steps(list: Record<string, () => Promise<StepResult>>): Promise<JobResult> {
  const out: JobResult = { ok: true, retryable: false, steps: {} };
  for (const [name, run] of Object.entries(list)) {
    try {
      out.steps[name] = await run();
    } catch (e) {
      out.ok = false;
      if (!(e instanceof JobConfigError)) out.retryable = true;
      // Other errors may echo provider responses, so only their class name is kept.
      out.steps[name] = { error: e instanceof JobConfigError ? e.message : e instanceof Error ? e.name : "unknown" };
    }
  }
  return out;
}

const email = () => new ResendEmail(configure(() => resendConfigFromEnv()));
const operatorEmail = () =>
  configure(() => {
    const v = process.env.OPERATOR_EMAIL?.trim();
    if (!v) throw new Error("OPERATOR_EMAIL missing");
    return v;
  });
const googleTokenSecret = () =>
  configure(() => {
    const s = process.env.GOOGLE_TOKEN_SECRET;
    if (!s || s.length < 32) throw new Error("GOOGLE_TOKEN_SECRET missing or shorter than 32 chars");
    return s;
  });
// The Google settings; null while Google is not set up at all: every setting blank and no location connected (reviews
// are pasted and replies posted by hand, FR-11, FR-15). Partly set or malformed settings, or blank ones while a location
// is connected, still fail and name the setting, so losing them in production is noticed.
const GOOGLE_SETTINGS = ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_TOKEN_SECRET"];
async function googleSetup() {
  if (!GOOGLE_SETTINGS.some((k) => process.env[k]?.trim())) {
    const [connected] = await db
      .select({ id: locations.id })
      .from(locations)
      .innerJoin(businesses, eq(businesses.id, locations.businessId))
      .innerJoin(oauthTokens, eq(oauthTokens.locationId, locations.id))
      .where(
        and(
          isNotNull(locations.googleLocationId),
          eq(oauthTokens.status, "active"),
          isNull(oauthTokens.revokedAt),
          ne(businesses.status, "offboarded"),
        ),
      )
      .limit(1);
    if (!connected) return null;
  }
  return {
    client: new BusinessProfileClient(configure(() => googleOAuthConfigFromEnv())),
    tokenSecret: googleTokenSecret(),
  };
}
const count = <T extends string>(xs: T[]) =>
  xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});

export const JOBS: Record<string, () => Promise<JobResult>> = {
  // FR-2a: every hour. Sheets the operator has not finished configuring report not_configured.
  "sheet-intake": () =>
    steps({
      poll: async () => {
        const reader = new GoogleSheetsReader(configure(() => googleSheetsConfigFromEnv()));
        const sources = await db
          .select({ id: sheetSources.id })
          .from(sheetSources)
          .where(and(isNotNull(sheetSources.attestationId), isNotNull(sheetSources.consentWordingVersion)));
        const outcomes: string[] = [];
        const rows: string[] = [];
        for (const { id } of sources) {
          try {
            const r = await pollSheet(id, reader);
            outcomes.push(r.ok ? "ok" : r.error);
            if (r.ok) rows.push(...r.rows.map((x) => x.status));
          } catch (e) {
            if (isPoolUnavailable(e)) throw e; // database unreachable for every sheet: fail the step (D-11 retry)
            outcomes.push(e instanceof GoogleSheetsError ? e.code : "error"); // one sheet's failure skips only that sheet
          }
        }
        return { sheets: count(outcomes), rows: count(rows) };
      },
    }),

  // FR-5, FR-6: schedule requests and the one reminder, then send what is due inside the 9 a.m. to 8 p.m. window.
  "review-requests": () =>
    steps({
      run: async () => {
        const config = configure(() => sendConfigFromEnv());
        // No Twilio account yet (D-12): emails go out, texts wait. A partly set or malformed Twilio setting still fails.
        const twilioSet = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"].some((k) => process.env[k]?.trim());
        const sms = twilioSet ? new TwilioSms(configure(() => twilioConfigFromEnv())) : null;
        const r = await runReviewRequestJobs({ sms, email: email() }, { config });
        return {
          scheduled: r.scheduled.scheduled,
          reminders: r.reminders.scheduled,
          ...r.sent,
          sms: sms ? "on" : "off",
        };
      },
    }),

  // FR-11, then FR-12 drafts for what polling found, then FR-15 posts of owner-approved replies, then the FR-13
  // low-rating email. Every run reads every review, so a missed run is caught up by the next one. Posting runs after
  // polling so has_reply is fresh when it checks for a reply the owner made on Google.
  reviews: () => {
    // Locations whose poll failed this run; null when the poll step itself failed. Posting needs a fresh has_reply.
    let pollFailed: Set<string> | null = null;
    let googleOff = false; // no Google settings and nothing connected: there is nothing to read or post
    return steps({
      poll: async () => {
        const google = await googleSetup();
        if (!google) {
          googleOff = true;
          return { google: "off" };
        }
        const r = await pollReviews({ source: google.client, tokenSecret: google.tokenSecret });
        pollFailed = new Set(r.failed.map((f) => f.locationId));
        return { locations: r.locations, newReviews: r.newReviews, failed: count(r.failed.map((f) => f.code)) };
      },
      draft: async () => ({ ...(await draftPendingReviews(configure(() => draftModelFromEnv()))) }),
      post: async () => {
        // Nothing is posted, but the run counts toward each reply's 3 days (D-21). Also with Google off: a reply at a
        // location whose access was lost cannot be posted by hand either (D-20), so it must still go back to the owner.
        if (!pollFailed) {
          const failed = count((await countUncheckedReplies()).failed.map((f) => f.code));
          return googleOff ? { google: "off", failed } : { skipped: "poll_failed", failed };
        }
        const poster = new BusinessProfileClient(configure(() => googleOAuthConfigFromEnv()));
        const r = await postApprovedReplies({ poster, tokenSecret: googleTokenSecret(), skipLocationIds: pollFailed });
        return {
          posted: r.posted,
          answered: r.answered,
          failed: count(r.failed.map((f) => f.code)),
          waiting: count(r.waiting.map((f) => f.code)),
        };
      },
      lowRating: async () => ({
        ...(await sendLowRatingAlerts({ email: email(), baseUrl: configure(() => inboxBaseUrl()) })),
      }),
    });
  },

  // FR-13: hourly from 8 to 11 a.m. Eastern; each location gets its digest on the first run at or after DIGEST_HOUR local time.
  "owner-digest": () =>
    steps({
      digest: async () => ({
        ...(await sendDailyDigests({ email: email(), baseUrl: configure(() => inboxBaseUrl()) })),
      }),
    }),

  // FR-22: daily, with a one-day margin inside the 30-day limit. Then the SPEC Security retention rule: customers
  // whose last visit is more than 12 months old, deleted under the importer's per-location lock, and businesses
  // offboarded 29 days ago or more (everything within 30 days of offboarding).
  purge: () =>
    steps({
      purge: async () => {
        const r = await purgeExpiredReviews();
        return { reviews: r.reviews, drafts: r.drafts };
      },
      customers: async () => ({ customers: (await purgeExpiredCustomers()).customers }),
      businesses: async () => ({ businesses: (await purgeOffboardedBusinesses()).businesses }),
      waitlist: async () => ({ ...(await purgeExpiredWaitlist()) }), // D-8: 12 months after the latest request
      consent: async () => ({ ...(await purgeExpiredConsentEvidence()) }), // D-13, O-158-3: 4 or 5 years
      // Delivery receipts that never matched a review request (audit O-66-1): IDs and status only, kept one day.
      receipts: async () => ({ receipts: await purgePendingReceipts() }),
    }),

  // FR-17: hourly from 8 to 11 a.m. Eastern; each location gets last month's report on the first run at or after DIGEST_HOUR local time on
  // the 1st. Idempotent: per-location advisory lock, one audit row per month (month only), idempotency key.
  "monthly-report": () =>
    steps({
      report: async () => {
        const google = await googleSetup();
        return {
          ...(google ? {} : { google: "off" }), // own figures only (FR-17)
          ...(await sendMonthlyReports({
            email: email(),
            google: google && { source: google.client, tokenSecret: google.tokenSecret },
            baseUrl: configure(() => inboxBaseUrl()),
          })),
        };
      },
    }),

  // SPEC Reliability: alert the operator when a send fails, a Google token expires, or the review check has not run
  // in 3 hours. Every hour, on its own schedule so a stopped or misconfigured reviews job is still noticed.
  // Then the FR-15 email about replies to post by hand, at most once a day.
  "operator-alerts": () =>
    steps({
      alerts: async () => ({ ...(await sendOperatorAlerts({ email: email(), operatorEmail: operatorEmail() })) }),
      repliesToPost: async () => ({
        ...(await sendRepliesToPostEmail({
          email: email(),
          operatorEmail: operatorEmail(),
          baseUrl: configure(() => inboxBaseUrl()),
        })),
      }),
    }),

  // FR-8, Flow 2 step 4 (audit F-9-2): the inbound webhook publishes this job with a 100 s delay when its confirmation
  // send fails; the hourly schedule only marks anything left over as expired.
  "optout-confirmations": () =>
    steps({
      send: async () => {
        const r = await sendPendingConfirmations(new TwilioSms(configure(() => twilioConfigFromEnv())));
        if (r.open > 0) throw new ConfirmationsOpenError();
        return { ...r };
      },
    }),
};

// Thrown while an opt-out confirmation is still open inside its 5 minutes, so retryPolicy redelivers in 30 s, then
// 1 and 2 min, and every confirmation is sent or expired within its window.
export class ConfirmationsOpenError extends Error {}

// The message a static schedule publishes (Vercel Schedules, topic target). Only `name` is used: it is the
// schedule's key in vercel.json, which matches a key of JOBS.
export type ScheduleMessage = { name?: unknown; executionId?: unknown; scheduledAt?: unknown };

export class JobFailedError extends Error {} // message: the job name only

// Runs the job a schedule message names. Returning acknowledges the message; throwing hands it to retryPolicy.
// Every job is idempotent, so a redelivery, a retry or a run overlapping the next tick never sends twice.
// metadata comes from the queue: on the last delivery, a failure is recorded for the operator dashboard (FR-18).
export async function runScheduled(message: ScheduleMessage, metadata?: { deliveryCount: number }): Promise<void> {
  const name = typeof message?.name === "string" ? message.name : "";
  const run = Object.hasOwn(JOBS, name) ? JOBS[name] : undefined;
  if (!run) {
    console.error("job: unknown schedule name"); // a vercel.json schedule with no job here; retrying cannot help
    return;
  }
  const result = await run();
  // For the outside "jobs ran" check (src/jobs/status.ts). Losing this row only makes the check see the run late, so
  // a failure to record it never fails or retries the job.
  await recordJobRun(name, result.ok).catch((e) =>
    console.error(`job ${name}: run not recorded (${e instanceof Error ? e.name : "unknown"})`),
  );
  const line = `job ${name}: ${result.ok ? "ok" : "failed"} ${JSON.stringify(result.steps)}`;
  if (result.ok) return void console.log(line);
  console.error(line);
  // Only missing settings failed: a retry would fail the same way, and the next scheduled run tries again.
  if (!result.retryable) return;
  if (metadata && metadata.deliveryCount >= MAX_DELIVERIES)
    await recordJobGaveUp(name).catch((e) =>
      console.error(`job ${name}: giving up not recorded (${e instanceof Error ? e.name : "unknown"})`),
    );
  throw new JobFailedError(name);
}

// Backoff 30 s, 1, 2, 4, 8 min; after MAX_DELIVERIES the message is dropped and the next scheduled run picks the
// work up (every job reads its whole backlog each run).
export const MAX_DELIVERIES = 6;
export function retryPolicy(error: unknown, metadata: { deliveryCount: number }) {
  const job = error instanceof JobFailedError ? error.message : "unknown";
  if (metadata.deliveryCount >= MAX_DELIVERIES) {
    console.error(`job ${job}: giving up after ${metadata.deliveryCount} deliveries`);
    return { acknowledge: true as const };
  }
  return { afterSeconds: 30 * 2 ** (metadata.deliveryCount - 1) };
}
