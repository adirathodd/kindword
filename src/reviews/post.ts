// Posting owner-approved replies to Google (SPEC FR-15, FR-14 "nothing posts without approval", Flow 3 step 4).
// Only a draft the owner approved (status approved, approved_at set by src/inbox/inbox.ts) is ever posted, and only
// its final text (the owner's edit, or the draft they approved unchanged). Nothing is approved here.
// - Locations: a Google location ID, an active unrevoked token and a live business. Onboarding and paused businesses
//   wait (FR-24: nothing is sent before the operator switches the business to live; see D-7), offboarded ones are
//   never posted for (FR-20). The job skips locations whose review poll failed in the same run (skipLocationIds), and
//   posts nothing at all when polling failed as a whole (countUncheckedReplies), so has_reply is never older than the
//   last hourly poll.
//   The business status is read again under a lock before each post, like the send claim (F-158-1): a pause or
//   offboarding waits for an open post or is seen by it, so nothing is posted once it shows as done.
// - Written authorization (D-20, owner 2026-12-23): a post needs the business's recorded authorization, which is either
//   its own sign-up login (it accepted the terms, which authorize posting, and confirmed its email) or a login the
//   operator linked with a reference to the signed document (D-18). Without one, replies stay approved. A disabled
//   login does not count.
// - A review the operator pasted by hand (FR-11 fallback) has no Google review ID, so it is never posted to, even once
//   its location is connected: the draft stays approved, to be posted by hand.
// - Idempotent (SPEC Reliability): each draft is locked (FOR UPDATE SKIP LOCKED) and re-checked as approved and
//   unposted before Google is called, so overlapping runs never post the same draft twice. Google keeps one reply per
//   review and a repeated post replaces it with the same text. Before each call a reply_post_attempt audit row is
//   committed on its own, so if Google stored the reply but we never marked the draft posted (a crash, a timeout, a
//   database error), the next review poll sees our text on Google and the attempt, and marks the draft posted.
// - A review that already has a reply on Google (has_reply) is never posted to: posting could replace a reply the
//   owner wrote on Google themselves (D-6). The review poll (src/reviews/poll.ts) settles such a draft: posted when
//   Google's reply is this draft's text and an attempt of ours is recorded, answered_on_google otherwise.
//   The poll can be minutes old by the time we post, so the review is read from Google again just before each post
//   (D-21). If it has a reply by then, nothing is posted and the draft is settled here the same way. If it cannot be
//   read, nothing is posted either; that counts as a failed try. A reply the owner writes in the moment between that
//   read and our post can still be replaced: Google offers no "only if there is no reply yet".
// - Failures: Google refusing this reply for good (rejected, invalid_reply, invalid_review) marks the draft failed,
//   which puts it back in the owner's inbox (D-21, src/inbox/inbox.ts) to edit and approve again.
//   Anything a later run or a reconnect can fix (timeouts, 5xx, revoked access, no access, a 404, a token we cannot
//   read, a database error) leaves it approved for the next run; a revoked grant also marks the token refresh_failed,
//   like a poll. A 404 stays approved because Google also answers 404 when access to the location is lost; a review
//   deleted on Google is purged within 30 days (FR-22), which deletes its draft.
//   Such a reply is tried for RETRY_MS from its first failure after the owner's approval, then marked failed too, so
//   it goes back to the owner as not posted. A reply we could not even try (the review check failed, access already
//   lost earlier in the run or in an earlier one) counts as failing: its first time is recorded as
//   reply_post_blocked. Waiting for an authorization, for the business to be live or for the next batch is not.
// - Each run stops taking new drafts after POST_BUDGET_MS so a slow Google cannot run the job past its time limit.
// Audit rows carry IDs and short codes only, never reply text, review text, names or tokens.
import { and, asc, eq, exists, gte, inArray, isNotNull, isNull, lte, min, notLike, or, sql } from "drizzle-orm";
import { db as defaultDb, isPoolUnavailable, type Db } from "../db/client";
import {
  accountBusinesses,
  auditLog,
  businesses,
  locations,
  oauthTokens,
  ownerAccounts,
  replyDrafts,
  reviews,
} from "../db/schema";
import { GoogleReviewsError, REPLY_REFUSED, type GoogleReview, type ReplyPoster } from "../google/businessProfile";
import { decryptRefreshToken } from "../google/tokenCrypto";
import { settleAnswered } from "./poll";
import { MANUAL_REVIEW_PREFIX } from "../operator/manualReviews";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
const ACTOR = "system:reply_post";
// Replies tried with Google per run (each reads the review, then posts); the rest wait an hour for the next one.
// Counted in replies tried, not drafts read, so drafts stuck
// at a location Google refuses (403, revoked) cannot fill the batch and starve every other location.
export const POST_BATCH = 25;
export const POST_BUDGET_MS = 60_000; // no new draft is started after this; one draft can take about two minutes more
export const RETRY_MS = 3 * 24 * 60 * 60 * 1000; // D-21: then the reply goes back to the owner
export const POST_FAILURE_ACTIONS = ["reply_post_failed", "reply_post_blocked"];
// Reasons to wait that are not failures. has_reply: the review poll settles the draft.
const NOT_FAILURES = new Set(["no_authorization", "not_live", "time_budget", "batch_full", "has_reply"]);

export type PostDeps = {
  poster: ReplyPoster;
  tokenSecret: string;
  now?: Date;
  skipLocationIds?: Pick<ReadonlySet<string>, "has">; // locations whose poll failed in this run: has_reply may be stale
  clock?: () => number; // milliseconds, for the time budget
  budgetMs?: number;
};
export type PostOutcome = { draftId: string; code: string };
export type PostResult = {
  posted: number;
  answered: number; // already had a reply on Google: closed, not posted
  failed: PostOutcome[]; // marked failed: back in the owner's inbox, not posted unless approved again
  waiting: PostOutcome[]; // still approved: the next run tries again
};

// Whether the business on the row has authorized us in writing to post its replies (D-20).
const authorizedToPost = (db: Pick<Db, "select">) =>
  exists(
    db
      .select({ x: sql`1` })
      .from(ownerAccounts)
      .leftJoin(
        accountBusinesses,
        and(eq(accountBusinesses.accountId, ownerAccounts.id), eq(accountBusinesses.businessId, businesses.id)),
      )
      .where(
        and(
          isNull(ownerAccounts.disabledAt),
          or(
            and(eq(ownerAccounts.businessId, businesses.id), isNotNull(ownerAccounts.emailVerifiedAt)),
            isNotNull(accountBusinesses.authorizationRef),
          ),
        ),
      ),
  );

// Of the replies that could not be posted in this run, records the first failure of each since its approval, and marks
// failed the ones failing for RETRY_MS. Returns those drafts' IDs.
async function giveUp(stuck: (PostOutcome & { locationId: string })[], now: Date, db: Db): Promise<Set<string>> {
  if (!stuck.length) return new Set();
  const ids = stuck.map((s) => s.draftId);
  const first = new Map(
    (
      await db
        .select({ id: replyDrafts.id, at: min(auditLog.at) })
        .from(replyDrafts)
        .innerJoin(
          auditLog,
          and(
            eq(auditLog.entity, "reply_draft"),
            eq(auditLog.entityId, replyDrafts.id),
            inArray(auditLog.action, POST_FAILURE_ACTIONS),
            gte(auditLog.at, replyDrafts.approvedAt),
          ),
        )
        .where(inArray(replyDrafts.id, ids))
        .groupBy(replyDrafts.id)
    ).map((r) => [r.id, r.at!]),
  );
  const row = (s: (typeof stuck)[number], action: string) => ({
    locationId: s.locationId,
    entity: "reply_draft",
    entityId: s.draftId,
    action,
    actor: ACTOR,
    detail: `code=${s.code}`,
    at: now,
  });
  const fresh = stuck.filter((s) => !first.has(s.draftId));
  if (fresh.length) await db.insert(auditLog).values(fresh.map((s) => row(s, "reply_post_blocked")));

  const cutoff = new Date(now.getTime() - RETRY_MS);
  const old = stuck.filter((s) => (first.get(s.draftId) ?? now) <= cutoff);
  if (!old.length) return new Set();
  return db.transaction(async (tx) => {
    // Still approved, by the same approval: another run may have posted it, or the poll settled it.
    const returned = await tx
      .update(replyDrafts)
      .set({ status: "failed" })
      .where(
        and(
          inArray(
            replyDrafts.id,
            old.map((s) => s.draftId),
          ),
          eq(replyDrafts.status, "approved"),
          isNull(replyDrafts.postedAt),
          lte(replyDrafts.approvedAt, cutoff),
        ),
      )
      .returning({ id: replyDrafts.id });
    const done = new Set(returned.map((r) => r.id));
    if (done.size)
      await tx
        .insert(auditLog)
        .values(old.filter((s) => done.has(s.draftId)).map((s) => row(s, "reply_returned_to_owner")));
    return done;
  });
}

const neverCalled = () => Promise.reject(new Error("no Google call without a review check"));

// For a run whose whole review check failed (a missing setting, a database error): no location's has_reply is fresh, so
// Google is never called, but the run still counts toward the retry limit (D-21, audit F-187-1). Without it, replies
// would wait with no limit, and the owner would never hear, for as long as the check stays down.
export const countUncheckedReplies = (opts: { now?: Date } = {}, db: Db = defaultDb): Promise<PostResult> =>
  postApprovedReplies(
    {
      poster: { getReview: neverCalled, postReply: neverCalled },
      tokenSecret: "", // no token is read: every location is skipped first
      skipLocationIds: { has: () => true },
      now: opts.now,
    },
    db,
  );

export async function postApprovedReplies(deps: PostDeps, db: Db = defaultDb): Promise<PostResult> {
  const now = deps.now ?? new Date();
  const clock = deps.clock ?? Date.now;
  const deadline = clock() + (deps.budgetMs ?? POST_BUDGET_MS);
  const due = await db
    .select({
      draftId: replyDrafts.id,
      locationId: replyDrafts.locationId,
      businessId: businesses.id,
      googleLocationId: locations.googleLocationId,
      tokenId: oauthTokens.id,
      tokenStatus: oauthTokens.status,
      encrypted: oauthTokens.encryptedRefreshToken,
      authorized: sql<boolean>`${authorizedToPost(db)}`,
    })
    .from(replyDrafts)
    .innerJoin(reviews, eq(reviews.id, replyDrafts.reviewId))
    .innerJoin(locations, eq(locations.id, replyDrafts.locationId))
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .innerJoin(oauthTokens, eq(oauthTokens.locationId, locations.id))
    .where(
      and(
        eq(replyDrafts.status, "approved"),
        isNotNull(replyDrafts.approvedAt),
        isNull(replyDrafts.postedAt),
        isNotNull(locations.googleLocationId),
        // refresh_failed: Google refused our access. Nothing is posted, but the retry limit still runs.
        inArray(oauthTokens.status, ["active", "refresh_failed"]),
        isNull(oauthTokens.revokedAt),
        eq(businesses.status, "live"),
        notLike(reviews.googleReviewId, `${MANUAL_REVIEW_PREFIX}%`),
      ),
    )
    .orderBy(asc(replyDrafts.approvedAt));

  const result: PostResult = { posted: 0, answered: 0, failed: [], waiting: [] };
  const tokens = new Map<string, string | null>(); // decrypted once per location per run
  const blocked = new Map<string, string>(); // location -> code, for the rest of this run (no access, revoked or unreadable token)
  let calls = 0;

  for (const d of due) {
    const wait = (code: string) => result.waiting.push({ draftId: d.draftId, code });
    if (!d.authorized) {
      wait("no_authorization");
      continue;
    }
    if (d.tokenStatus !== "active") {
      wait("token_revoked");
      continue;
    }
    if (deps.skipLocationIds?.has(d.locationId)) {
      wait("poll_failed");
      continue;
    }
    const block = blocked.get(d.locationId);
    if (block) {
      wait(block);
      continue;
    }
    if (clock() >= deadline) {
      wait("time_budget");
      continue;
    }
    if (calls >= POST_BATCH) {
      wait("batch_full");
      continue;
    }
    const audit = (tx: Db | Tx, action: string, detail: string | null) =>
      tx.insert(auditLog).values({
        locationId: d.locationId,
        entity: "reply_draft",
        entityId: d.draftId,
        action,
        actor: ACTOR,
        detail,
        at: now,
      });

    if (!tokens.has(d.locationId))
      tokens.set(d.locationId, decryptRefreshToken(d.encrypted, d.locationId, deps.tokenSecret));
    const refreshToken = tokens.get(d.locationId);
    if (!refreshToken) {
      // Wrong GOOGLE_TOKEN_SECRET or a damaged row: fix the configuration. One audit row per location per run.
      await audit(db, "reply_post_failed", "code=token_unreadable");
      blocked.set(d.locationId, "token_unreadable");
      wait("token_unreadable");
      continue;
    }

    type Outcome = { kind: "posted" } | { kind: "answered" } | { kind: "failed" | "waiting"; code: string } | null;
    let outcome: Outcome;
    try {
      outcome = await db.transaction(async (tx): Promise<Outcome> => {
        // Re-check under the lock: still approved and unposted. A row another run holds is skipped, not waited for.
        const [row] = await tx
          .select({
            finalText: replyDrafts.finalText,
            draftText: replyDrafts.draftText,
            googleReviewId: reviews.googleReviewId,
            hasReply: reviews.hasReply,
          })
          .from(replyDrafts)
          .innerJoin(reviews, and(eq(reviews.id, replyDrafts.reviewId), eq(reviews.locationId, replyDrafts.locationId)))
          .where(
            and(
              eq(replyDrafts.id, d.draftId),
              eq(replyDrafts.status, "approved"),
              isNotNull(replyDrafts.approvedAt),
              isNull(replyDrafts.postedAt),
            ),
          )
          // The review row too: a poll that is recording a new Google reply on it holds that row, so this draft waits
          // for the next run instead of posting over the owner's reply (D-6).
          .for("update", { of: [replyDrafts, reviews], skipLocked: true });
        if (!row) return null;
        // Held until this post is recorded; while a status change holds the row, the draft waits for the next run.
        const [business] = await tx
          .select({ status: businesses.status })
          .from(businesses)
          .where(eq(businesses.id, d.businessId))
          .for("key share", { skipLocked: true });
        if (business?.status !== "live") return { kind: "waiting", code: "not_live" };

        const fail = async (code: string) => {
          await tx.update(replyDrafts).set({ status: "failed" }).where(eq(replyDrafts.id, d.draftId));
          await audit(tx, "reply_post_failed", `code=${code}`);
          return { kind: "failed", code } as const;
        };

        // A reply is already on Google: never post over it (D-6). The review poll settles the draft: posted when the
        // reply is ours (an earlier run reached Google but could not record it), answered_on_google otherwise.
        if (row.hasReply) return { kind: "waiting", code: "has_reply" };

        const at = { googleLocationId: d.googleLocationId!, refreshToken };
        let onGoogle: GoogleReview;
        calls++;
        try {
          onGoogle = await deps.poster.getReview(at, row.googleReviewId);
          if (!onGoogle.hasReply) {
            // Committed on its own connection before the post, so it survives a rollback of this transaction.
            await audit(db, "reply_post_attempt", null);
            await deps.poster.postReply(at, row.googleReviewId, row.finalText ?? row.draftText);
          }
        } catch (e) {
          const code = e instanceof GoogleReviewsError ? e.code : "error";
          if (REPLY_REFUSED.has(code)) return fail(code);
          // No access to the location (403) fails the same way for its other drafts: skip them this run.
          if (code === "no_access") blocked.set(d.locationId, code);
          if (code === "token_revoked") {
            blocked.set(d.locationId, "token_revoked");
            await tx
              .update(oauthTokens)
              .set({ status: "refresh_failed" })
              .where(and(eq(oauthTokens.id, d.tokenId), eq(oauthTokens.status, "active")));
          }
          await audit(tx, "reply_post_failed", `code=${code}`);
          return { kind: "waiting", code };
        }

        if (onGoogle.hasReply) {
          await tx
            .update(reviews)
            .set({ hasReply: true })
            .where(and(eq(reviews.locationId, d.locationId), eq(reviews.googleReviewId, row.googleReviewId)));
          const replies = new Map([[row.googleReviewId, onGoogle.replyComment ?? null]]);
          const ours = await settleAnswered(tx, d.locationId, replies, { now, actor: ACTOR, via: "reread" });
          return ours ? { kind: "posted" } : { kind: "answered" };
        }

        await tx.update(replyDrafts).set({ status: "posted", postedAt: now }).where(eq(replyDrafts.id, d.draftId));
        await audit(tx, "reply_posted", null);
        return { kind: "posted" };
      });
    } catch (e) {
      // No connection at all: stop the run rather than wait 10 seconds per remaining draft (src/db/client.ts).
      if (isPoolUnavailable(e)) throw e;
      // A database error: this draft stays approved (its attempt row lets the next run finish it), the rest go on.
      outcome = { kind: "waiting", code: "error" };
    }
    // Counted only after the transaction committed.
    if (outcome?.kind === "posted") result.posted++;
    else if (outcome?.kind === "answered") result.answered++;
    else if (outcome?.kind === "failed") result.failed.push({ draftId: d.draftId, code: outcome.code });
    else if (outcome) wait(outcome.code);
  }

  const places = new Map(due.map((d) => [d.draftId, d.locationId]));
  const gaveUp = await giveUp(
    result.waiting.filter((w) => !NOT_FAILURES.has(w.code)).map((w) => ({ ...w, locationId: places.get(w.draftId)! })),
    now,
    db,
  );
  result.failed.push(...result.waiting.filter((w) => gaveUp.has(w.draftId)));
  result.waiting = result.waiting.filter((w) => !gaveUp.has(w.draftId));
  return result;
}
