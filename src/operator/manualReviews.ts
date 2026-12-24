// Manual review paste: the fallback for Google review polling (SPEC FR-11 "support manual paste as a fallback";
// Integrations, Google Business Profile API fallback). Until Google grants API access, or for a location that is not
// connected, the operator copies a new, unanswered review from the business's Google profile into the operator area.
// It is stored exactly like a polled review (src/reviews/poll.ts), so everything downstream works unchanged:
// - the drafting job writes a draft for it (src/reviews/draft.ts; skipped while the business is paused), the owner
//   approves it in the inbox (FR-13, FR-14), and a review of 2 stars or lower gets the immediate owner email;
// - it is purged 30 days after it was pasted (fetched_at, FR-22, src/reviews/purge.ts), with its drafts.
// Only what Google shows is kept: star rating, reviewer name, review text and the date. A pasted review gets a
// synthetic google_review_id ("manual:" plus a SHA-256 of the location and those fields), so pasting the same review
// twice stores it once, and the poll, which only matches Google's own IDs, never touches it.
// Refused: an offboarded business (its data is being deleted), a location the poll reads (it has a Google location ID
// and an active token: the poll already fetches its reviews, and a pasted copy would be drafted twice), and a review
// that already has a reply on Google (nothing would use it; the poll does not store those either).
// The audit row carries IDs only (action fetched, detail source=manual), never review text or reviewer names, and
// nothing here logs. Rating averages and review counts are never computed or stored.
import { createHash } from "node:crypto";
import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, locations, oauthTokens, replyDrafts, reviews } from "../db/schema";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import type { Fields } from "./businesses";

export const MANUAL_REVIEW_PREFIX = "manual:";
export const MAX_REVIEW_TEXT = 4000; // Google's review text limit is shorter; formFields cuts posts at 5000
export const MAX_REVIEWER_NAME = 200; // same cap as the poll

export type ManualReviewInput = {
  rating: number;
  reviewerName: string | null;
  text: string | null;
  postedOn: Date | null; // the day Google shows, stored at 12:00 UTC so it displays as that day everywhere
};
export type ManualReviewErrors = Partial<Record<"rating" | "reviewerName" | "text" | "postedOn" | "noReply", string>>;
type Parsed = { ok: true; value: ManualReviewInput } | { ok: false; errors: ManualReviewErrors };

// Control characters other than tab and line breaks are dropped: Postgres refuses a NUL in text, and the failed insert's
// error would quote the review text and name (audit F-159-1).
const controls = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
const clean = (s: string) => controls(s.replace(/\r\n?/g, "\n")).trim();
const oneLine = (s: string) => controls(s).replace(/\s+/g, " ").trim();
const DAY_MS = 86_400_000;

// YYYY-MM-DD or US M/D/YYYY (the same date forms as CSV and Sheet intake, FR-2a); a real calendar day only.
export function parseReviewDate(s: string): Date | null {
  const t = s.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  const [y, m, d] = iso ? [+iso[1], +iso[2], +iso[3]] : us ? [+us[3], +us[1], +us[2]] : [NaN, NaN, NaN];
  if (!Number.isInteger(y)) return null;
  const date = new Date(Date.UTC(y, m - 1, d, 12));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date;
}

export function parseManualReview(f: Fields, now: Date = new Date()): Parsed {
  const errors: ManualReviewErrors = {};
  const r = f.get("rating");
  const rating = /^[1-5]$/.test(r) ? Number(r) : null;
  if (rating === null) errors.rating = "Choose the star rating the review shows, 1 to 5.";
  const reviewerName = oneLine(f.get("reviewerName")) || null;
  if (reviewerName && reviewerName.length > MAX_REVIEWER_NAME)
    errors.reviewerName = `Keep the name under ${MAX_REVIEWER_NAME} characters.`;
  const text = clean(f.get("text")) || null;
  if (text && text.length > MAX_REVIEW_TEXT) errors.text = `Keep the review text under ${MAX_REVIEW_TEXT} characters.`;
  let postedOn: Date | null = null;
  const rawDate = f.get("postedOn").trim();
  if (rawDate) {
    postedOn = parseReviewDate(rawDate);
    // A day ahead of UTC is allowed: in the location's time zone it may already be tomorrow.
    if (!postedOn || postedOn.getTime() > now.getTime() + DAY_MS || postedOn.getUTCFullYear() < 2000)
      errors.postedOn = "Enter the date as YYYY-MM-DD or M/D/YYYY, no later than today.";
  }
  if (f.get("noReply") !== "yes") errors.noReply = "Paste only a review the business has not replied to on Google.";
  if (Object.keys(errors).length || rating === null) return { ok: false, errors };
  return { ok: true, value: { rating, reviewerName, text, postedOn } };
}

// Same review, same ID, so a second paste is a no-op: the location, rating, reviewer name (case-insensitive) and the
// text with its whitespace collapsed, so a re-paste with other line breaks or spacing still matches. The date counts
// only for a review with no text: it is optional and often missing on the first paste, but it tells apart two
// star-only reviews with the same rating and name.
export function manualReviewId(locationId: string, r: ManualReviewInput) {
  const text = oneLine(r.text ?? "");
  const day = !text && r.postedOn ? r.postedOn.toISOString().slice(0, 10) : "";
  const h = createHash("sha256")
    .update(JSON.stringify([locationId, r.rating, (r.reviewerName ?? "").toLowerCase(), text, day]))
    .digest("hex");
  return MANUAL_REVIEW_PREFIX + h;
}

export type ManualReviewTarget = {
  businessId: string;
  businessName: string;
  status: string;
  locationId: string;
  locationName: string;
  polled: boolean; // the poll reads this location, so pasting is refused
  // Not polled now, but tied to Google (a Google location ID or a token that failed or was revoked): once reconnected,
  // the poll reads its reviews again, so the page warns that a pasted one will then get a second draft.
  googleLinked: boolean;
  accessRemoved: boolean; // Google access was given and then lost, so no reply is posted, by hand either (D-20)
};

// A location the poll reads: the same test as pollReviews' targets (Google location ID and an active, unrevoked token).
// locationId may be another table's column, for use inside exists() (./manualPosts.ts).
export const polledLocation = (db: Pick<Db, "select">, locationId: string | typeof replyDrafts.locationId) =>
  db
    .select({ id: oauthTokens.id })
    .from(oauthTokens)
    .innerJoin(locations, eq(locations.id, oauthTokens.locationId))
    .where(
      and(
        eq(oauthTokens.locationId, locationId),
        isNotNull(locations.googleLocationId),
        eq(oauthTokens.status, "active"),
        isNull(oauthTokens.revokedAt),
      ),
    )
    .limit(1);

// A location whose Google access was given and then lost: its token was revoked, or Google refused it (refresh_failed).
// Posting stops for it, by hand too, until the owner reconnects (D-20). A location that was never connected has no token.
export const accessRemoved = (db: Pick<Db, "select">, locationId: string | typeof locations.id) =>
  db
    .select({ id: oauthTokens.id })
    .from(oauthTokens)
    .where(
      and(
        eq(oauthTokens.locationId, locationId),
        or(ne(oauthTokens.status, "active"), isNotNull(oauthTokens.revokedAt)),
      ),
    )
    .limit(1);

// The business and location the page is for, or null when either is missing or the location is another business's.
export async function manualReviewTarget(
  businessId: string,
  locationId: string,
  db: Db = defaultDb,
): Promise<ManualReviewTarget | null> {
  if (!UUID_RE.test(businessId) || !UUID_RE.test(locationId)) return null;
  const [t] = await db
    .select({
      businessId: businesses.id,
      businessName: businesses.name,
      status: businesses.status,
      locationId: locations.id,
      locationName: locations.name,
      googleLocationId: locations.googleLocationId,
    })
    .from(locations)
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)));
  if (!t) return null;
  const { googleLocationId, ...rest } = t;
  const polled = (await polledLocation(db, locationId)).length > 0;
  const token = await db
    .select({ id: oauthTokens.id })
    .from(oauthTokens)
    .where(eq(oauthTokens.locationId, locationId))
    .limit(1);
  return {
    ...rest,
    polled,
    googleLinked: !polled && (googleLocationId !== null || token.length > 0),
    accessRemoved: (await accessRemoved(db, locationId)).length > 0,
  };
}

export type PasteResult =
  | { ok: true; reviewId: string; paused: boolean } // paused: drafting waits until the business is resumed
  | { ok: false; reason: "not_found" | "offboarded" | "polled" | "duplicate" };

export async function pasteReview(
  session: OperatorSession,
  businessId: string,
  locationId: string,
  input: ManualReviewInput,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<PasteResult> {
  if (!UUID_RE.test(businessId) || !UUID_RE.test(locationId)) return { ok: false, reason: "not_found" };
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    // A share lock on the business: an offboarding that commits first is seen here, and one that starts later waits
    // until this review is stored (like intake, FR-20).
    const [biz] = await tx
      .select({ status: businesses.status })
      .from(businesses)
      .innerJoin(locations, eq(locations.businessId, businesses.id))
      .where(and(eq(businesses.id, businessId), eq(locations.id, locationId)))
      .for("share", { of: businesses });
    if (!biz) return { ok: false, reason: "not_found" } as const;
    if (biz.status === "offboarded") return { ok: false, reason: "offboarded" } as const;
    if ((await polledLocation(tx, locationId)).length) return { ok: false, reason: "polled" } as const;
    const [added] = await tx
      .insert(reviews)
      .values({
        locationId,
        googleReviewId: manualReviewId(locationId, input),
        rating: input.rating,
        text: input.text,
        reviewerName: input.reviewerName,
        postedAt: input.postedOn,
        fetchedAt: now,
        hasReply: false,
      })
      .onConflictDoNothing({ target: reviews.googleReviewId })
      .returning({ id: reviews.id });
    if (!added) return { ok: false, reason: "duplicate" } as const;
    await tx.insert(auditLog).values({
      locationId,
      entity: "review",
      entityId: added.id,
      action: "fetched",
      actor: `operator_session:${session.sessionId}`,
      detail: "source=manual",
      at: now,
    });
    return { ok: true, reviewId: added.id, paused: biz.status === "paused" } as const;
  });
}
