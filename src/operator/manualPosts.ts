// Posting an approved reply by hand: the fallback for posting to Google (SPEC Integrations, Google Business Profile
// API: "Owner approves in the app; operator pastes the reply into Google by hand"; FR-14, FR-15, Week 3 gate). The
// operator copies the reply the owner approved, posts it from the business's Google profile, and records it here.
// Nothing here calls Google, and nothing here can approve or change a reply.
// - Listed: an approved, unposted reply that nothing posts automatically. That is a review the operator pasted
//   (./manualReviews.ts; Google's ID for it is unknown), or any review of a location the poll does not read (no Google
//   location ID, or no active, unrevoked token). A review read from a connected location is left to FR-15's posting.
// - Only while the business is live: nothing reaches customers before that or during a pause (FR-24, D-7).
// - Only with the business's recorded written authorization, the same one automatic posting needs (D-20, owner
//   2026-12-23; ../reviews/authorization.ts). Without it a reply is counted, but never shown or recorded.
// - Not while the location's Google access is removed (D-20: removing it withdraws the authorization): its replies are
//   on hold, by hand too, until the owner reconnects. They are counted, but never shown or recorded.
// - Two outcomes, each recorded once under a lock:
//   posted    the reply is on Google: the draft becomes posted, so it shows as Posted in the owner's inbox and counts
//             in the monthly report (FR-17);
//   answered  the business had already replied on Google itself: the draft is closed as answered_on_google, as the
//             poll does for a connected location (D-6), so nobody posts over the owner's reply.
//   Either way the review now has a reply on Google (has_reply).
// Audit rows carry IDs and fixed words only, never review text, reviewer names or reply text, and nothing here logs.
import { and, asc, count, eq, exists, isNotNull, isNull, like, min, not, or, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, locations, replyDrafts, reviews } from "../db/schema";
import { UUID_RE } from "../web/request";
import { authorizedToPost } from "../reviews/authorization";
import { DEFAULT_MARGIN_MS, RETENTION_DAYS } from "../reviews/purge";
import type { OperatorSession } from "./auth";
import { MANUAL_REVIEW_PREFIX, accessRemoved, polledLocation } from "./manualReviews";

export type ReplyToPost = {
  draftId: string;
  rating: number;
  reviewerName: string | null;
  reviewText: string | null;
  reviewPostedAt: Date | null;
  approvedAt: Date | null;
  postBy: Date; // the last full day before the review and this reply are deleted (FR-22)
  reply: string; // exactly what the owner approved
};

// Approved replies that wait for the operator, whatever the business's status. Needs reply_drafts joined with reviews.
const waitsForOperator = (db: Pick<Db, "select">) =>
  and(
    eq(replyDrafts.status, "approved"),
    isNotNull(replyDrafts.approvedAt),
    isNull(replyDrafts.postedAt),
    eq(reviews.hasReply, false),
    or(
      like(reviews.googleReviewId, `${MANUAL_REVIEW_PREFIX}%`),
      not(exists(polledLocation(db, replyDrafts.locationId))),
    ),
  );
const reviewOfDraft = and(eq(reviews.id, replyDrafts.reviewId), eq(reviews.locationId, replyDrafts.locationId));

// The purge may take a review from this long after its last fetch; one day less is always a full day to post in.
const POST_BY_MS = (RETENTION_DAYS - 1) * 24 * 60 * 60 * 1000 - DEFAULT_MARGIN_MS;

// Whether the business has authorized us in writing to post its replies (D-20).
export async function postingAuthorized(businessId: string, db: Db = defaultDb): Promise<boolean> {
  const rows = await db
    .select({ id: businesses.id })
    .from(businesses)
    .where(and(eq(businesses.id, businessId), authorizedToPost(db)));
  return rows.length > 0;
}

// Oldest approval first. The caller has checked that the location belongs to the business on the page, and the page
// shows them only for a live business with an authorization (./manualPostsPage.ts).
export async function repliesToPost(locationId: string, db: Db = defaultDb): Promise<ReplyToPost[]> {
  const rows = await db
    .select({
      draftId: replyDrafts.id,
      rating: reviews.rating,
      reviewerName: reviews.reviewerName,
      reviewText: reviews.text,
      reviewPostedAt: reviews.postedAt,
      approvedAt: replyDrafts.approvedAt,
      fetchedAt: reviews.fetchedAt,
      finalText: replyDrafts.finalText,
      draftText: replyDrafts.draftText,
    })
    .from(replyDrafts)
    .innerJoin(reviews, reviewOfDraft)
    .where(and(eq(replyDrafts.locationId, locationId), waitsForOperator(db)))
    .orderBy(asc(replyDrafts.approvedAt), asc(replyDrafts.id));
  return rows.map(({ finalText, draftText, fetchedAt, ...r }) => ({
    ...r,
    postBy: new Date(fetchedAt.getTime() + POST_BY_MS),
    reply: finalText ?? draftText,
  }));
}

export type RepliesWaiting = {
  businessId: string;
  businessName: string;
  locationId: string;
  locationName: string;
  replies: number;
  postBy: Date; // the earliest of their post-by days
  authorized: boolean; // false: they wait for a written authorization (D-20) and cannot be posted
  accessRemoved: boolean; // true: they are on hold until the owner reconnects Google (D-20)
};

// Live businesses' locations with replies to post, for the business list, the business page and the operator's daily
// email (src/notifications/repliesToPost.ts). Counts and names only.
export async function repliesWaiting(
  businessId?: string,
  db: Pick<Db, "select"> = defaultDb,
): Promise<RepliesWaiting[]> {
  const rows = await db
    .select({
      businessId: businesses.id,
      businessName: businesses.name,
      locationId: locations.id,
      locationName: locations.name,
      replies: count(replyDrafts.id),
      oldestFetch: min(reviews.fetchedAt),
      authorized: sql<boolean>`${authorizedToPost(db)}`,
      accessRemoved: sql<boolean>`${exists(accessRemoved(db, locations.id))}`,
    })
    .from(replyDrafts)
    .innerJoin(reviews, reviewOfDraft)
    .innerJoin(locations, eq(locations.id, replyDrafts.locationId))
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(
      and(
        eq(businesses.status, "live"),
        businessId === undefined ? undefined : eq(businesses.id, businessId),
        waitsForOperator(db),
      ),
    )
    .groupBy(businesses.id, locations.id)
    .orderBy(asc(businesses.name), asc(locations.name), asc(locations.id));
  return rows.map(({ oldestFetch, ...r }) => ({ ...r, postBy: new Date(oldestFetch!.getTime() + POST_BY_MS) }));
}

export type PostOutcome = "posted" | "answered";
export type RecordResult =
  // not_found: no such location of this business. not_live: the business is not live. not_authorized:
  // no written authorization on record (D-20). access_removed: Google access was removed (D-20). not_waiting: no such reply here,
  // or it was already recorded, closed or purged, or its location is connected to Google now.
  { ok: true } | { ok: false; reason: "not_found" | "not_live" | "not_authorized" | "access_removed" | "not_waiting" };

export async function recordManualPost(
  session: OperatorSession,
  businessId: string,
  locationId: string,
  draftId: string,
  outcome: PostOutcome,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<RecordResult> {
  if (!UUID_RE.test(businessId) || !UUID_RE.test(locationId)) return { ok: false, reason: "not_found" };
  if (!UUID_RE.test(draftId)) return { ok: false, reason: "not_waiting" };
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    // A share lock on the business, like the review paste: a pause or offboarding that commits first is seen here.
    const [biz] = await tx
      .select({ status: businesses.status, authorized: sql<boolean>`${authorizedToPost(tx)}` })
      .from(businesses)
      .innerJoin(locations, eq(locations.businessId, businesses.id))
      .where(and(eq(businesses.id, businessId), eq(locations.id, locationId)))
      .for("share", { of: businesses });
    if (!biz) return { ok: false, reason: "not_found" } as const;
    if (biz.status !== "live") return { ok: false, reason: "not_live" } as const;
    if (!biz.authorized) return { ok: false, reason: "not_authorized" } as const;
    if ((await accessRemoved(tx, locationId)).length) return { ok: false, reason: "access_removed" } as const;
    // The review first, then its draft: the order the poll and the purge take them in. A second submit waits on the
    // review and then finds the draft already recorded.
    const [review] = await tx
      .select({ id: reviews.id })
      .from(reviews)
      .innerJoin(replyDrafts, reviewOfDraft)
      .where(and(eq(replyDrafts.id, draftId), eq(replyDrafts.locationId, locationId)))
      .for("update", { of: reviews });
    if (!review) return { ok: false, reason: "not_waiting" } as const;
    const [draft] = await tx
      .select({ id: replyDrafts.id })
      .from(replyDrafts)
      .innerJoin(reviews, reviewOfDraft)
      .where(and(eq(replyDrafts.id, draftId), eq(replyDrafts.locationId, locationId), waitsForOperator(tx)))
      .for("update", { of: replyDrafts });
    if (!draft) return { ok: false, reason: "not_waiting" } as const;

    await tx
      .update(replyDrafts)
      .set(outcome === "posted" ? { status: "posted", postedAt: now } : { status: "answered_on_google" })
      .where(eq(replyDrafts.id, draftId));
    await tx.update(reviews).set({ hasReply: true }).where(eq(reviews.id, review.id));
    await tx.insert(auditLog).values({
      locationId,
      entity: "reply_draft",
      entityId: draftId,
      action: outcome === "posted" ? "reply_posted" : "closed",
      actor: `operator_session:${session.sessionId}`,
      detail: outcome === "posted" ? "via=manual" : "reason=answered_on_google",
      at: now,
    });
    return { ok: true } as const;
  });
}
