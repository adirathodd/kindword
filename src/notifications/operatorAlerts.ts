// Operator alerts (SPEC Reliability: "Alerts go to the operator when a send fails, a Google token expires, or the
// review check has not run in 3 hours"; Week 4 gate: "alerts fire on a forced failure"). One email to OPERATOR_EMAIL
// per run, only when something new needs the operator:
// - send_failed: a review request or reminder that failed (audit action "failed" on a review_request, written by
//   src/requests/requests.ts), each failure alerted once. Grouped per location by channel and error code
//   (provider_rejected, outcome_unknown, provider_opted_out).
// - token_expired: a location's Google token marked refresh_failed by review polling (Google answered invalid_grant).
//   Alerted once per failure: a later reconnect and a new failure alert again.
// - review_check_stale: a connected location whose reviews have not been read successfully for 3 hours (since its
//   last successful poll, or since google_connected_at when it has never been polled). This catches a review job that
//   stopped running, lost a setting, or keeps failing for one location. Alerted once per stale period: the next
//   successful poll ends it.
// - owner_email_failed: an owner email (daily digest, low-rating email, monthly report) that failed (audit action
//   "owner_email_failed", written by src/notifications/sendFailures.ts). Owner emails are retried on every run, so a
//   lasting failure fails many times: each location, kind and period (the digest's day, the low-rating email's UTC
//   day, the report's month) is alerted once, with the number of failed attempts and their error codes.
// - opt_out_confirmation_failed: the one confirmation text after an opt-out was not confirmed sent within the 5-minute
//   window, so the optout-confirmations job gave up on it (optout_confirmations.status "expired", src/optout/
//   confirmations.ts). Each such row is alerted once. The opt-out itself is already recorded and honored.
// - send_unrecorded: a review request claimed as sent at least 15 minutes ago whose outcome was never written (no
//   "sent" audit row; audit O-46-1, #94: a database error after the provider call). It may have reached the
//   customer, and its reminder still goes out 3 days later (decided 2026-11-29). Each request is alerted once.
// - purge_overdue: a retention deadline has passed (audit O-59-1, #95): a business offboarded 30 days ago or more
//   still exists, or a location still holds customers whose last visit is more than 12 months and 2 days old (the
//   daily purge plus a day's slack), or a location still holds Google review content 29.5 days or more after it was
//   last fetched that the purge should already have deleted (Google's limit is 30 days). The purge runs once a day
//   and deletes content 29 days after its last fetch, so content that stops being refreshed is normally deleted 29 to
//   30 days after that fetch: age alone would alert about healthy content half the time (audit F-121-1). Content is
//   overdue once a purge run that finished at least 15 minutes after its 29-day mark left it in place, or when the
//   purge job has not run within its 26-hour limit (or never ran). Read from the data, not from the purge's log, so
//   it fires however the purge failed, including a job that stopped running. Alerted again every 7 days while it
//   stays overdue.
// - reply_blocked: Google refused us access when we posted an approved reply (403, or a 404, which Google also answers
//   when access is lost; D-21). Alerted once per location when it first fails, and again only for a reply that fails
//   after another one was posted there through Google (a post the operator records by hand does not show that access
//   works again, audit F-187-2). Refused access found by the review check is token_expired or
//   review_check_stale. The dashboard shows every reply that is not posted (src/operator/dashboard.ts).
// Offboarded businesses are left out, except for purge_overdue: nothing sends or polls for them.
//
// What the email carries: business and location names and IDs, counts, channels and error codes. Never phone
// numbers, email addresses, message text, review text or reviewer names (SPEC hard constraints, FR-19).
//
// Idempotent (SPEC Reliability): the run holds one advisory lock, re-reads what is unalerted, sends with a provider
// idempotency key built from exactly those alerts, and records one audit row per alert in the same transaction. A
// failed send records nothing, so the next run tries again under the same key; a crash between send and commit is
// caught by the key (Resend keeps keys for 24 hours).
import { createHash } from "node:crypto";
import {
  and,
  asc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  min,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db as defaultDb, type Db } from "../db/client";
import {
  auditLog,
  businesses,
  customers,
  jobRuns,
  locations,
  oauthTokens,
  optOutConfirmations,
  replyDrafts,
  reviewRequests,
  reviews,
  visits,
} from "../db/schema";
import { sendOncePerPeriod, type EmailMessage, type EmailProvider } from "../email/provider";
import { escapeHtml as e } from "../ui/escape";
import { OFFBOARDED_RETENTION_DAYS } from "../retention/businesses";
import { customerRetentionCutoff } from "../retention/customers";
import { JOB_MAX_AGE_MS } from "../jobs/status";
import { DEFAULT_MARGIN_MS as REVIEW_PURGE_MARGIN_MS, RETENTION_DAYS as REVIEW_RETENTION_DAYS } from "../reviews/purge";
import { FAILURE_ACTIONS } from "./sendFailures";

export const REVIEW_CHECK_STALE_MS = 3 * 60 * 60 * 1000; // "the review check has not run in 3 hours"
export const UNRECORDED_AFTER_MS = 15 * 60 * 1000; // a run writes the outcome seconds after the claim
const DAY_MS = 24 * 60 * 60 * 1000;
const CUSTOMER_PURGE_SLACK_MS = 2 * DAY_MS;
export const PURGE_REALERT_MS = 7 * DAY_MS;
export const REVIEW_OVERDUE_MS = (REVIEW_RETENTION_DAYS - 0.5) * DAY_MS;
// The purge deletes content this long after its last fetch (29 days).
const REVIEW_PURGE_AFTER_MS = REVIEW_RETENTION_DAYS * DAY_MS - REVIEW_PURGE_MARGIN_MS;
// job_runs records when a run finished; the run's cutoff was taken when it started. Runs end within Vercel's
// 300-second function limit, so a run that finished 15 minutes after content reached 29 days had it in its cutoff.
const PURGE_RUN_SLACK_MS = 15 * 60 * 1000;
const ACTOR = "system:operator_alert";
export const ALERT_ACTIONS = {
  send_failed: "operator_alert_send_failed",
  token_expired: "operator_alert_token_expired",
  review_check_stale: "operator_alert_review_check_stale",
  owner_email_failed: "operator_alert_owner_email_failed",
  confirmation_failed: "operator_alert_opt_out_confirmation_failed",
  send_unrecorded: "operator_alert_send_unrecorded",
  purge_overdue: "operator_alert_purge_overdue",
  reply_blocked: "operator_alert_reply_blocked",
} as const;

export type OperatorAlertDeps = { email: EmailProvider; operatorEmail: string; now?: Date };
export type OperatorAlertResult = {
  sent: number; // 0 or 1: one email per run
  sendFailed: number;
  tokenExpired: number;
  reviewCheckStale: number;
  ownerEmailFailed: number;
  confirmationFailed: number;
  sendUnrecorded: number;
  purgeOverdue: number;
  replyBlocked: number;
};

export type Place = { locationId: string | null; locationName: string | null; businessName: string | null };
export type SendFailure = Place & { auditId: string; requestId: string; channel: string; error: string };
export type TokenExpiry = Place & { tokenId: string; since: Date | null };
export type StaleCheck = Place & { lastPolledAt: Date | null; since: Date };
// One location, kind and period; attempts counts every failed try not yet alerted, errors their distinct codes.
export type OwnerEmailFailure = Place & { kind: string; period: string; attempts: number; errors: string[] };
export type ConfirmationFailure = Place & { confirmationId: string; attempts: number };
export type UnrecordedSend = Place & { requestId: string; channel: string; sentAt: Date };
// kind business: offboarded since `since`, still not deleted. kind customers: `count` customers past the window.
export type PurgeOverdue = Place & {
  kind: "business" | "customers" | "reviews";
  itemId: string;
  since: Date | null;
  count: number;
};
export type ReplyBlocked = Place & { replies: number; since: Date };
export type Alerts = {
  sendFailed: SendFailure[];
  tokenExpired: TokenExpiry[];
  reviewCheckStale: StaleCheck[];
  ownerEmailFailed: OwnerEmailFailure[];
  confirmationFailed: ConfirmationFailure[];
  sendUnrecorded: UnrecordedSend[];
  purgeOverdue: PurgeOverdue[];
  replyBlocked: ReplyBlocked[];
};

type Q = Pick<Db, "select">;
const field = (detail: string | null, key: string) =>
  detail
    ?.split(";")
    .find((p) => p.startsWith(`${key}=`))
    ?.slice(key.length + 1) ?? "unknown";

// Each query below takes `since`: null finds only what the operator has not been emailed about yet (the alert email);
// a date finds every problem for the operator dashboard (FR-18), alerted or not: events from that time on, and
// whatever is still wrong now (Google access, stale review checks, overdue deletions).

// Failed review-request sends not yet alerted. Read from the audit log, so a failure is still reported after its
// customer row was deleted; the location may be gone too (names then show as unknown).
async function sendFailures(q: Q, since: Date | null): Promise<SendFailure[]> {
  const alerted = alias(auditLog, "alerted");
  const rows = await q
    .select({
      auditId: auditLog.id,
      requestId: auditLog.entityId,
      detail: auditLog.detail,
      locationId: auditLog.locationId,
      locationName: locations.name,
      businessName: businesses.name,
      status: businesses.status,
    })
    .from(auditLog)
    .leftJoin(locations, eq(locations.id, auditLog.locationId))
    .leftJoin(businesses, eq(businesses.id, locations.businessId))
    .where(
      and(
        eq(auditLog.entity, "review_request"),
        eq(auditLog.action, "failed"),
        isNotNull(auditLog.entityId),
        or(isNull(businesses.status), ne(businesses.status, "offboarded")),
        since
          ? gte(auditLog.at, since)
          : notExists(
              q
                .select({ x: sql`1` })
                .from(alerted)
                .where(
                  and(
                    eq(alerted.entity, "review_request"),
                    eq(alerted.entityId, auditLog.entityId),
                    eq(alerted.action, ALERT_ACTIONS.send_failed),
                  ),
                ),
            ),
      ),
    )
    .orderBy(asc(auditLog.at), asc(auditLog.id));
  return rows.map((r) => ({
    auditId: r.auditId,
    requestId: r.requestId!,
    channel: field(r.detail, "channel"),
    error: field(r.detail, "error"),
    locationId: r.locationId,
    locationName: r.locationName,
    businessName: r.businessName,
  }));
}

// Google tokens that polling marked refresh_failed and that have no alert since their latest token_revoked failure.
async function tokenExpiries(q: Q, since: Date | null): Promise<TokenExpiry[]> {
  const rows = await q
    .select({
      tokenId: oauthTokens.id,
      locationId: locations.id,
      locationName: locations.name,
      businessName: businesses.name,
    })
    .from(oauthTokens)
    .innerJoin(locations, eq(locations.id, oauthTokens.locationId))
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(
      and(eq(oauthTokens.status, "refresh_failed"), isNull(oauthTokens.revokedAt), ne(businesses.status, "offboarded")),
    )
    .orderBy(asc(locations.id));
  if (!rows.length) return [];
  const ids = rows.map((r) => r.locationId);
  const tokenIds = rows.map((r) => r.tokenId);
  const failedAt = new Map(
    (
      await q
        .select({ locationId: auditLog.locationId, at: max(auditLog.at) })
        .from(auditLog)
        .where(
          and(
            inArray(auditLog.locationId, ids),
            // Both only when Google itself answered, so a later one is a new failure after a reconnect.
            inArray(auditLog.action, ["review_poll_failed", "reply_post_failed"]),
            eq(auditLog.detail, "code=token_revoked"),
          ),
        )
        .groupBy(auditLog.locationId)
    ).map((r) => [r.locationId, r.at]),
  );
  const alertedAt = new Map(
    (
      await q
        .select({ tokenId: auditLog.entityId, at: max(auditLog.at) })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entity, "oauth_token"),
            inArray(auditLog.entityId, tokenIds),
            eq(auditLog.action, ALERT_ACTIONS.token_expired),
          ),
        )
        .groupBy(auditLog.entityId)
    ).map((r) => [r.tokenId, r.at]),
  );
  return rows.flatMap((r) => {
    const failed = failedAt.get(r.locationId) ?? null;
    const last = alertedAt.get(r.tokenId);
    // Already alerted for this failure (or, with no failure on record, alerted at all).
    if (!since && last && (!failed || last >= failed)) return [];
    return [{ ...r, since: failed }];
  });
}

// Connected locations (the same ones review polling reads) with no successful read for REVIEW_CHECK_STALE_MS, and
// no alert yet for this stale period.
async function staleChecks(q: Q, now: Date, shownSince: Date | null): Promise<StaleCheck[]> {
  const rows = await q
    .select({
      locationId: locations.id,
      locationName: locations.name,
      businessName: businesses.name,
      connectedAt: locations.googleConnectedAt,
    })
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
    .orderBy(asc(locations.id));
  if (!rows.length) return [];
  const ids = rows.map((r) => r.locationId);
  const latest = async (action: string) =>
    new Map(
      (
        await q
          .select({ locationId: auditLog.locationId, at: max(auditLog.at) })
          .from(auditLog)
          .where(
            and(
              inArray(auditLog.locationId, ids),
              eq(auditLog.entity, "location"),
              inArray(auditLog.entityId, ids),
              eq(auditLog.action, action),
            ),
          )
          .groupBy(auditLog.locationId)
      ).map((r) => [r.locationId, r.at]),
    );
  const polled = await latest("reviews_polled");
  const alerted = await latest(ALERT_ACTIONS.review_check_stale);
  return rows.flatMap((r) => {
    const lastPolledAt = polled.get(r.locationId) ?? null;
    // A location never read and with no connection time counts from the epoch: it has never been checked.
    const since = [lastPolledAt, r.connectedAt].reduce<Date>((a, b) => (b && b > a ? b : a), new Date(0));
    if (now.getTime() - since.getTime() < REVIEW_CHECK_STALE_MS) return [];
    const last = alerted.get(r.locationId);
    if (!shownSince && last && last > since) return []; // already alerted for this stale period
    const place = { locationId: r.locationId, locationName: r.locationName, businessName: r.businessName };
    return [{ ...place, lastPolledAt, since }];
  });
}

// Owner email failures whose location, kind and period has no alert yet. The alert row's detail is the failure
// row's "kind=…;period=…" prefix, so later failures for an alerted period are left out.
async function ownerEmailFailures(q: Q, since: Date | null): Promise<OwnerEmailFailure[]> {
  const alerted = alias(auditLog, "alerted");
  const rows = await q
    .select({
      detail: auditLog.detail,
      locationId: auditLog.locationId,
      locationName: locations.name,
      businessName: businesses.name,
    })
    .from(auditLog)
    .leftJoin(locations, eq(locations.id, auditLog.locationId))
    .leftJoin(businesses, eq(businesses.id, locations.businessId))
    .where(
      and(
        eq(auditLog.entity, "location"),
        eq(auditLog.action, FAILURE_ACTIONS.owner_email),
        isNotNull(auditLog.locationId),
        or(isNull(businesses.status), ne(businesses.status, "offboarded")),
        since
          ? gte(auditLog.at, since)
          : notExists(
              q
                .select({ x: sql`1` })
                .from(alerted)
                .where(
                  and(
                    eq(alerted.locationId, auditLog.locationId),
                    eq(alerted.action, ALERT_ACTIONS.owner_email_failed),
                    sql`starts_with(${auditLog.detail}, ${alerted.detail} || ';')`,
                  ),
                ),
            ),
      ),
    )
    .orderBy(asc(auditLog.at), asc(auditLog.id));
  const groups = new Map<string, OwnerEmailFailure>();
  for (const r of rows) {
    const kind = field(r.detail, "kind");
    const period = field(r.detail, "period");
    const key = `${r.locationId}|${kind}|${period}`;
    const g = groups.get(key) ?? {
      locationId: r.locationId,
      locationName: r.locationName,
      businessName: r.businessName,
      kind,
      period,
      attempts: 0,
      errors: [],
    };
    g.attempts++;
    const error = field(r.detail, "error");
    if (!g.errors.includes(error)) g.errors.push(error);
    groups.set(key, g);
  }
  return [...groups.values()];
}

// Opt-out confirmations the job gave up on (expired: not confirmed sent within 5 minutes) with no alert yet. The
// alert row's entity_id is the confirmation row's id.
async function confirmationFailures(q: Q, since: Date | null): Promise<ConfirmationFailure[]> {
  const c = optOutConfirmations;
  const rows = await q
    .select({
      confirmationId: c.id,
      attempts: c.attempts,
      locationId: c.locationId,
      locationName: locations.name,
      businessName: businesses.name,
    })
    .from(c)
    .leftJoin(locations, eq(locations.id, c.locationId))
    .leftJoin(businesses, eq(businesses.id, locations.businessId))
    .where(
      and(
        eq(c.status, "expired"),
        or(isNull(businesses.status), ne(businesses.status, "offboarded")),
        since
          ? gte(c.createdAt, since)
          : notExists(
              q
                .select({ x: sql`1` })
                .from(auditLog)
                .where(
                  and(
                    eq(auditLog.entity, "optout_confirmation"),
                    eq(auditLog.entityId, c.id),
                    eq(auditLog.action, ALERT_ACTIONS.confirmation_failed),
                  ),
                ),
            ),
      ),
    )
    .orderBy(asc(c.createdAt), asc(c.id));
  return rows;
}

// Requests claimed (status sent) at least UNRECORDED_AFTER_MS ago with no "sent" audit row and no alert yet. A failed
// or retried send changes the status, so only a lost outcome write leaves this shape.
async function unrecordedSends(q: Q, now: Date, since: Date | null): Promise<UnrecordedSend[]> {
  const rows = await q
    .select({
      requestId: reviewRequests.id,
      channel: reviewRequests.channel,
      sentAt: reviewRequests.sentAt,
      locationId: locations.id,
      locationName: locations.name,
      businessName: businesses.name,
    })
    .from(reviewRequests)
    .innerJoin(visits, eq(visits.id, reviewRequests.visitId))
    .innerJoin(locations, eq(locations.id, visits.locationId))
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(
      and(
        eq(reviewRequests.status, "sent"),
        isNotNull(reviewRequests.sentAt),
        lte(reviewRequests.sentAt, new Date(now.getTime() - UNRECORDED_AFTER_MS)),
        since ? gte(reviewRequests.sentAt, since) : undefined,
        ne(businesses.status, "offboarded"),
        notExists(
          q
            .select({ x: sql`1` })
            .from(auditLog)
            .where(
              and(
                eq(auditLog.entity, "review_request"),
                eq(auditLog.entityId, reviewRequests.id),
                inArray(auditLog.action, since ? ["sent"] : ["sent", ALERT_ACTIONS.send_unrecorded]),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(reviewRequests.sentAt), asc(reviewRequests.id));
  return rows.map((r) => ({ ...r, sentAt: r.sentAt! }));
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

// Businesses past the offboarding deadline, and locations holding customers past the 12-month window or review content
// near Google's 30-day limit, each without an alert of that kind in the last 7 days.
async function overduePurges(q: Q, now: Date, since: Date | null): Promise<PurgeOverdue[]> {
  const recently = new Date(now.getTime() - PURGE_REALERT_MS);
  const alertedRecently = (
    entity: string,
    id: typeof businesses.id | typeof locations.id,
    kind: PurgeOverdue["kind"],
  ) =>
    since
      ? undefined
      : notExists(
          q
            .select({ x: sql`1` })
            .from(auditLog)
            .where(
              and(
                eq(auditLog.entity, entity),
                eq(auditLog.entityId, id),
                eq(auditLog.action, ALERT_ACTIONS.purge_overdue),
                gt(auditLog.at, recently),
                sql`starts_with(${auditLog.detail}, ${`kind=${kind}`})`,
              ),
            ),
        );
  const stuck = await q
    .select({ itemId: businesses.id, businessName: businesses.name, since: businesses.offboardedAt })
    .from(businesses)
    .where(
      and(
        eq(businesses.status, "offboarded"),
        lte(businesses.offboardedAt, new Date(now.getTime() - OFFBOARDED_RETENTION_DAYS * DAY_MS)),
        alertedRecently("business", businesses.id, "business"),
      ),
    )
    .orderBy(asc(businesses.offboardedAt), asc(businesses.id));
  const cutoff = new Date(customerRetentionCutoff(now).getTime() - CUSTOMER_PURGE_SLACK_MS);
  const lastVisit = q
    .select({ customerId: visits.customerId, at: max(visits.visitAt).as("last_visit_at") })
    .from(visits)
    .groupBy(visits.customerId)
    .as("last_visit");
  const old = await q
    .select({
      itemId: locations.id,
      locationName: locations.name,
      businessName: businesses.name,
      count: sql<number>`count(*)::int`,
    })
    .from(customers)
    .innerJoin(lastVisit, eq(lastVisit.customerId, customers.id))
    .innerJoin(locations, eq(locations.id, customers.locationId))
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(
      and(
        lte(lastVisit.at, cutoff),
        ne(businesses.status, "offboarded"),
        alertedRecently("location", locations.id, "customers"),
      ),
    )
    .groupBy(locations.id, locations.name, businesses.name)
    .orderBy(asc(locations.id));
  // Offboarded businesses included: their review content is under Google's limit until the business is deleted.
  const [purge] = await q.select({ at: jobRuns.lastRunAt }).from(jobRuns).where(eq(jobRuns.name, "purge"));
  const stopped = !purge || now.getTime() - purge.at.getTime() > JOB_MAX_AGE_MS.purge;
  // Stopped: anything at 29.5 days. Running: only what the last run should have deleted.
  const missedBy = Math.min(
    now.getTime() - REVIEW_OVERDUE_MS,
    stopped ? Infinity : purge.at.getTime() - PURGE_RUN_SLACK_MS - REVIEW_PURGE_AFTER_MS,
  );
  const unpurged = await q
    .select({
      itemId: locations.id,
      locationName: locations.name,
      businessName: businesses.name,
      count: sql<number>`count(*)::int`,
    })
    .from(reviews)
    .innerJoin(locations, eq(locations.id, reviews.locationId))
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(and(lte(reviews.fetchedAt, new Date(missedBy)), alertedRecently("location", locations.id, "reviews")))
    .groupBy(locations.id, locations.name, businesses.name)
    .orderBy(asc(locations.id));
  return [
    ...stuck.map((b) => ({
      kind: "business" as const,
      itemId: b.itemId,
      since: b.since,
      count: 1,
      locationId: null,
      locationName: null,
      businessName: b.businessName,
    })),
    ...old.map((l) => ({
      kind: "customers" as const,
      itemId: l.itemId,
      since: null,
      count: l.count,
      locationId: l.itemId,
      locationName: l.locationName,
      businessName: l.businessName,
    })),
    ...unpurged.map((l) => ({
      kind: "reviews" as const,
      itemId: l.itemId,
      since: null,
      count: l.count,
      locationId: l.itemId,
      locationName: l.locationName,
      businessName: l.businessName,
    })),
  ];
}

// Locations where Google refused us access to post an approved reply that is still not posted, not yet alerted.
async function blockedReplies(q: Q): Promise<ReplyBlocked[]> {
  const rows = await q
    .select({
      locationId: locations.id,
      locationName: locations.name,
      businessName: businesses.name,
      first: min(auditLog.at),
    })
    .from(auditLog)
    .innerJoin(replyDrafts, eq(replyDrafts.id, auditLog.entityId))
    .innerJoin(locations, eq(locations.id, replyDrafts.locationId))
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(
      and(
        eq(auditLog.entity, "reply_draft"),
        eq(auditLog.action, "reply_post_failed"),
        inArray(auditLog.detail, ["code=no_access", "code=not_found"]),
        inArray(replyDrafts.status, ["approved", "failed"]),
        gte(auditLog.at, replyDrafts.approvedAt),
        ne(businesses.status, "offboarded"),
      ),
    )
    .groupBy(replyDrafts.id, locations.id, locations.name, businesses.name)
    .orderBy(asc(locations.id));
  if (!rows.length) return [];
  const latest = async (action: string, extra?: SQL) =>
    new Map(
      (
        await q
          .select({ locationId: auditLog.locationId, at: max(auditLog.at) })
          .from(auditLog)
          .where(
            and(
              inArray(
                auditLog.locationId,
                rows.map((r) => r.locationId),
              ),
              eq(auditLog.action, action),
              extra,
            ),
          )
          .groupBy(auditLog.locationId)
      ).map((r) => [r.locationId, r.at!]),
    );
  const alerted = await latest(ALERT_ACTIONS.reply_blocked);
  const posted = await latest("reply_posted", or(isNull(auditLog.detail), ne(auditLog.detail, "via=manual")));
  const out = new Map<string, ReplyBlocked>();
  for (const { first, ...place } of rows) {
    const last = alerted.get(place.locationId);
    const worked = posted.get(place.locationId);
    if (last && (first! <= last || !worked || worked <= last)) continue;
    const g = out.get(place.locationId) ?? { ...place, replies: 0, since: first! };
    g.replies++;
    if (first! < g.since) g.since = first!;
    out.set(place.locationId, g);
  }
  return [...out.values()];
}

async function find(now: Date, q: Q, since: Date | null): Promise<Alerts> {
  return {
    sendFailed: await sendFailures(q, since),
    tokenExpired: await tokenExpiries(q, since),
    reviewCheckStale: await staleChecks(q, now, since),
    ownerEmailFailed: await ownerEmailFailures(q, since),
    confirmationFailed: await confirmationFailures(q, since),
    sendUnrecorded: await unrecordedSends(q, now, since),
    purgeOverdue: await overduePurges(q, now, since),
    replyBlocked: since ? [] : await blockedReplies(q), // the dashboard counts every unposted reply itself
  };
}
// What the operator has not been emailed about yet.
export const findAlerts = (now: Date, q: Q = defaultDb) => find(now, q, null);
// Every problem since `since`, and everything still wrong now, emailed or not (the operator dashboard, FR-18).
export const findProblems = (now: Date, since: Date, q: Q = defaultDb) => find(now, q, since);

const total = (a: Alerts) =>
  a.sendFailed.length +
  a.tokenExpired.length +
  a.reviewCheckStale.length +
  a.ownerEmailFailed.length +
  a.confirmationFailed.length +
  a.sendUnrecorded.length +
  a.purgeOverdue.length +
  a.replyBlocked.length;
export const placeLabel = (p: Place) =>
  p.locationId
    ? `${p.businessName ?? "Unknown business"} (${p.locationName ?? "unknown location"}, location ${p.locationId})`
    : "No location on record";
const hours = (from: Date, to: Date) => Math.floor((to.getTime() - from.getTime()) / (60 * 60 * 1000));
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ERROR_LABEL: Record<string, string> = {
  provider_rejected: "refused by the provider",
  outcome_unknown: "outcome unknown (may have reached the customer; no more retries)",
  provider_opted_out: "customer had opted out at the provider (now suppressed)",
  carrier_undelivered: "accepted, then reported undelivered by the carrier (sent by email instead when possible)",
};

const OWNER_EMAIL_LABEL: Record<string, string> = {
  digest: "daily digest",
  low_rating: "low-rating email",
  monthly_report: "monthly report",
};

export type ProblemSection = { title: string; items: string[] };
// Lines for the email and the operator dashboard, grouped and counted; no personal data. once: the email's note that
// a problem is reported only once, which is not true of the dashboard.
export function alertLines(a: Alerts, now: Date, once = true) {
  const sections: ProblemSection[] = [];
  if (a.sendFailed.length) {
    const groups = new Map<string, { place: Place; counts: Map<string, number> }>();
    for (const f of a.sendFailed) {
      const key = f.locationId ?? "";
      const g = groups.get(key) ?? { place: f, counts: new Map() };
      const label = `${f.channel === "sms" ? "text" : f.channel}, ${ERROR_LABEL[f.error] ?? f.error}`;
      g.counts.set(label, (g.counts.get(label) ?? 0) + 1);
      groups.set(key, g);
    }
    sections.push({
      title: `${plural(a.sendFailed.length, "review request send")} failed`,
      items: [...groups.values()].map(
        (g) =>
          `${placeLabel(g.place)}: ${[...g.counts].map(([label, n]) => `${plural(n, "send")} (${label})`).join("; ")}`,
      ),
    });
  }
  if (a.tokenExpired.length)
    sections.push({
      title: `Google access stopped working for ${plural(a.tokenExpired.length, "location")}`,
      items: a.tokenExpired.map(
        (t) =>
          `${placeLabel(t)}: Google refused the saved access${t.since ? ` at ${t.since.toISOString()}` : ""}. Reviews are not read until the owner connects Google again.`,
      ),
    });
  if (a.reviewCheckStale.length)
    sections.push({
      title: `Review check has not run in 3 hours for ${plural(a.reviewCheckStale.length, "location")}`,
      items: a.reviewCheckStale.map(
        (s) =>
          `${placeLabel(s)}: ${
            s.lastPolledAt
              ? `last successful check ${hours(s.lastPolledAt, now)} hours ago (${s.lastPolledAt.toISOString()})`
              : "never checked successfully"
          }. Check the reviews job log and the Google settings.`,
      ),
    });
  if (a.ownerEmailFailed.length)
    sections.push({
      title: `${plural(a.ownerEmailFailed.length, "owner email")} failed`,
      items: a.ownerEmailFailed.map(
        (f) =>
          `${placeLabel(f)}: ${OWNER_EMAIL_LABEL[f.kind] ?? f.kind} for ${f.period}, ${plural(f.attempts, "failed attempt")} (${f.errors.join(", ")}). Retried on every run${once ? `; later failures for the same ${f.kind === "monthly_report" ? "month" : "day"} are not reported again` : ""}.`,
      ),
    });
  if (a.confirmationFailed.length)
    sections.push({
      title: `${plural(a.confirmationFailed.length, "opt-out confirmation text")} failed`,
      items: a.confirmationFailed.map(
        (c) =>
          `${placeLabel(c)}: confirmation not confirmed sent within 5 minutes (${plural(c.attempts, "attempt")}). The opt-out is recorded and honored; nothing more is sent to that number.`,
      ),
    });
  if (a.sendUnrecorded.length)
    sections.push({
      title: `${plural(a.sendUnrecorded.length, "review request send")} with no recorded outcome`,
      items: a.sendUnrecorded.map(
        (u) =>
          `${placeLabel(u)}: ${u.channel === "sms" ? "text" : u.channel} claimed at ${u.sentAt.toISOString()} (request ${u.requestId}); the result was never written, so it may or may not have reached the customer. It is not sent again; its reminder still goes out. Check the job log for send_due_requests_outcome.`,
      ),
    });
  if (a.purgeOverdue.length)
    sections.push({
      title: `Retention deletion overdue for ${plural(a.purgeOverdue.length, "item")}`,
      items: a.purgeOverdue.map((o) =>
        o.kind === "business"
          ? `${o.businessName ?? "Unknown business"} (business ${o.itemId}): offboarded ${o.since?.toISOString() ?? "at an unknown time"}, past the ${OFFBOARDED_RETENTION_DAYS}-day deletion deadline and not yet deleted. Check the purge job log (retention: business failed).`
          : o.kind === "customers"
            ? `${placeLabel(o)}: ${plural(o.count, "customer")} past the 12-month deletion window still stored. Check the purge job log (retention: location failed).`
            : `${placeLabel(o)}: ${plural(o.count, "Google review")} (with their reply drafts) still stored 29.5 days or more after they were last fetched, which the purge should already have deleted. Google's limit is 30 days: check the purge job (purgeExpiredReviews) now.`,
      ),
    });
  if (a.replyBlocked.length)
    sections.push({
      title: `Google refused approved replies for ${plural(a.replyBlocked.length, "location")}`,
      items: a.replyBlocked.map(
        (r) =>
          `${placeLabel(r)}: ${plural(r.replies, "approved reply", "approved replies")} not posted since ${r.since.toISOString()}. Google refused access or could not find the review. Check that Kindword still has access to the profile. We retry for 3 days, then each reply goes back to the owner's inbox.`,
      ),
    });
  return sections;
}

export function operatorAlertEmail(a: Alerts, to: string, now: Date): EmailMessage {
  const sections = alertLines(a, now);
  const n = total(a);
  const head = `${plural(n, "new problem")} for Kindword at ${now.toISOString()}.`;
  const foot =
    "Each problem is reported once; an overdue deletion is reported again every 7 days. Details are in the audit log and the job logs.";
  const text = [head, ...sections.flatMap((s) => ["", `${s.title}:`, ...s.items.map((i) => `- ${i}`)]), "", foot].join(
    "\n",
  );
  const html = `<p>${e(head)}</p>${sections
    .map((s) => `<p>${e(s.title)}:</p><ul>${s.items.map((i) => `<li>${e(i)}</li>`).join("")}</ul>`)
    .join("")}<p>${e(foot)}</p>`;
  // Stable for exactly this set of alerts, so a retried send is not delivered twice.
  const keys = [
    ...a.sendFailed.map((f) => `f:${f.requestId}`),
    ...a.tokenExpired.map((t) => `t:${t.tokenId}:${t.since?.toISOString() ?? ""}`),
    ...a.reviewCheckStale.map((s) => `s:${s.locationId}:${s.since.toISOString()}`),
    ...a.ownerEmailFailed.map((f) => `o:${f.locationId}:${f.kind}:${f.period}`),
    ...a.confirmationFailed.map((c) => `c:${c.confirmationId}`),
    ...a.sendUnrecorded.map((u) => `u:${u.requestId}`),
    ...a.purgeOverdue.map((o) => `p:${o.kind}:${o.itemId}:${utcDay(now)}`),
    ...a.replyBlocked.map((r) => `r:${r.locationId}:${r.since.toISOString()}`),
  ].sort();
  return {
    to,
    fromName: "Kindword",
    subject: `Kindword alert: ${sections.map((s) => s.title).join("; ")}`.slice(0, 200),
    text,
    html,
    headers: {},
    idempotencyKey: `operator-alert/${createHash("sha256").update(keys.join("\n")).digest("hex")}`,
  };
}

// Checks for new problems and emails the operator once about them. Run every hour, on its own schedule so a
// stopped or misconfigured review job is still noticed.
export async function sendOperatorAlerts(deps: OperatorAlertDeps, db: Db = defaultDb): Promise<OperatorAlertResult> {
  const now = deps.now ?? new Date();
  const empty = {
    sent: 0,
    sendFailed: 0,
    tokenExpired: 0,
    reviewCheckStale: 0,
    ownerEmailFailed: 0,
    confirmationFailed: 0,
    sendUnrecorded: 0,
    purgeOverdue: 0,
    replyBlocked: 0,
  };
  if (!total(await findAlerts(now, db))) return empty;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('operator-alerts'))`);
    const a = await findAlerts(now, tx); // re-read under the lock: a concurrent run may have sent them
    if (!total(a)) return empty;
    // The key names this set of problems, but the text has the time, so a retry after a lost answer is always refused.
    await sendOncePerPeriod(deps.email, operatorAlertEmail(a, deps.operatorEmail, now)); // throws: nothing recorded, retried
    const row = (
      locationId: string | null,
      entity: string,
      entityId: string | null,
      action: string,
      detail: string,
    ) => ({
      locationId,
      entity,
      entityId,
      action,
      actor: ACTOR,
      detail,
      at: now,
    });
    await tx
      .insert(auditLog)
      .values([
        ...a.sendFailed.map((f) =>
          row(f.locationId, "review_request", f.requestId, ALERT_ACTIONS.send_failed, `error=${f.error}`),
        ),
        ...a.tokenExpired.map((t) =>
          row(t.locationId, "oauth_token", t.tokenId, ALERT_ACTIONS.token_expired, "code=token_revoked"),
        ),
        ...a.reviewCheckStale.map((s) =>
          row(s.locationId, "location", s.locationId!, ALERT_ACTIONS.review_check_stale, "hours=3"),
        ),
        ...a.ownerEmailFailed.map((f) =>
          row(
            f.locationId,
            "location",
            f.locationId,
            ALERT_ACTIONS.owner_email_failed,
            `kind=${f.kind};period=${f.period}`,
          ),
        ),
        ...a.confirmationFailed.map((c) =>
          row(
            c.locationId,
            "optout_confirmation",
            c.confirmationId,
            ALERT_ACTIONS.confirmation_failed,
            `attempts=${c.attempts}`,
          ),
        ),
        ...a.sendUnrecorded.map((u) =>
          row(u.locationId, "review_request", u.requestId, ALERT_ACTIONS.send_unrecorded, `channel=${u.channel}`),
        ),
        ...a.purgeOverdue.map((o) =>
          row(
            o.locationId,
            o.kind === "business" ? "business" : "location",
            o.itemId,
            ALERT_ACTIONS.purge_overdue,
            o.kind === "business" ? "kind=business" : `kind=${o.kind};count=${o.count}`,
          ),
        ),
        ...a.replyBlocked.map((r) =>
          row(r.locationId, "location", r.locationId, ALERT_ACTIONS.reply_blocked, `replies=${r.replies}`),
        ),
      ]);
    return {
      sent: 1,
      sendFailed: a.sendFailed.length,
      tokenExpired: a.tokenExpired.length,
      reviewCheckStale: a.reviewCheckStale.length,
      ownerEmailFailed: a.ownerEmailFailed.length,
      confirmationFailed: a.confirmationFailed.length,
      sendUnrecorded: a.sendUnrecorded.length,
      purgeOverdue: a.purgeOverdue.length,
      replyBlocked: a.replyBlocked.length,
    };
  });
}
