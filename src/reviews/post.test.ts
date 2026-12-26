// Runs against the Postgres in DATABASE_URL. Fake data only; Google is a fake ReplyPoster.
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import {
  GoogleReviewsError,
  type GoogleReview,
  type ReplyPoster,
  type ReviewSourceLocation,
} from "../google/businessProfile";
import { encryptRefreshToken } from "../google/tokenCrypto";
import { POST_BATCH, RETRY_MS, countUncheckedReplies, postApprovedReplies } from "./post";
import { pollReviews } from "./poll";

const SECRET = "test-only-google-token-secret-0123456789";
const NOW = new Date();

const onGoogle = (reviewId: string, reply?: string): GoogleReview => ({
  reviewId,
  rating: 5,
  comment: "Fixed the leak fast.",
  reviewerName: "Sam Example",
  createdAt: NOW,
  hasReply: reply !== undefined,
  replyComment: reply ?? null,
});
type PostCall = { location: ReviewSourceLocation; reviewId: string; comment: string };
class FakePoster implements ReplyPoster {
  calls: PostCall[] = [];
  // Per Google review ID: an error to throw (once, or always).
  constructor(private readonly failures = new Map<string, { error: Error; times?: number }>()) {}
  async postReply(location: ReviewSourceLocation, reviewId: string, comment: string) {
    this.calls.push({ location, reviewId, comment });
    const f = this.failures.get(reviewId);
    if (f && (f.times === undefined || f.times-- > 0)) throw f.error;
    await new Promise((r) => setTimeout(r, 5)); // lets an overlapping run reach the same draft
  }
  // The review as Google shows it just before the post: no reply, unless the test sets one.
  replies = new Map<string, string>();
  reads: string[] = [];
  async getReview(_location: ReviewSourceLocation, reviewId: string) {
    this.reads.push(reviewId);
    return onGoogle(reviewId, this.replies.get(reviewId));
  }
  for = (reviewId: string) => this.calls.filter((c) => c.reviewId === reviewId);
}

const businessIds: string[] = [];
const locationIds: string[] = [];
let n = 0;
async function account(businessId: string, over: Partial<typeof s.ownerAccounts.$inferInsert> = {}) {
  const email = `post-${businessId}@example.com`;
  const [a] = await db
    .insert(s.ownerAccounts)
    .values({
      businessId,
      name: "Pat Example",
      email,
      normalizedEmail: email,
      passwordHash: "x",
      emailVerifiedAt: NOW,
      termsVersion: "test",
      termsAcceptedAt: NOW,
      ...over,
    })
    .returning();
  return a;
}
async function location(
  opts: {
    status?: (typeof s.businessStatus.enumValues)[number];
    token?: "active" | "revoked" | "none" | "garbled";
    login?: "verified" | "unverified" | "disabled" | "none"; // the business's own sign-up login (D-20)
  } = {},
) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: "Post Test Plumbing", vertical: "plumbing", status: opts.status ?? "live" })
    .returning();
  businessIds.push(b.id);
  const login = opts.login ?? "verified";
  if (login !== "none")
    await account(b.id, {
      emailVerifiedAt: login === "unverified" ? null : NOW,
      disabledAt: login === "disabled" ? NOW : null,
    });
  const googleLocationId = `accounts/88/locations/${Date.now()}${++n}`;
  const [l] = await db
    .insert(s.locations)
    .values({
      businessId: b.id,
      name: "Main",
      timezone: "America/New_York",
      reviewLink: "https://g.page/r/p",
      googleLocationId,
    })
    .returning();
  locationIds.push(l.id);
  const token = opts.token ?? "active";
  if (token !== "none")
    await db.insert(s.oauthTokens).values({
      locationId: l.id,
      encryptedRefreshToken: token === "garbled" ? "v1.garbled" : encryptRefreshToken(`rt-${l.id}`, l.id, SECRET),
      scopes: ["https://www.googleapis.com/auth/business.manage"],
      ...(token === "revoked" ? { revokedAt: NOW, status: "revoked" as const } : {}),
    });
  const [session] = await db
    .insert(s.ownerSessions)
    .values({
      locationId: l.id,
      ownerEmail: "owner@example.com",
      loginTokenHash: `post-test-${l.id}`,
      tokenExpiresAt: NOW,
    })
    .returning();
  return { businessId: b.id, locationId: l.id, googleLocationId, sessionId: session.id };
}

type Loc = Awaited<ReturnType<typeof location>>;
async function draft(
  l: Loc,
  opts: {
    status?: (typeof s.draftStatus.enumValues)[number];
    finalText?: string;
    hasReply?: boolean;
    googleReviewId?: string;
  } = {},
) {
  const googleReviewId = opts.googleReviewId ?? `R${Date.now()}x${++n}`;
  const [r] = await db
    .insert(s.reviews)
    .values({
      locationId: l.locationId,
      googleReviewId,
      rating: 5,
      text: "Fixed the leak fast.",
      reviewerName: "Sam Example",
      hasReply: opts.hasReply ?? false,
    })
    .returning();
  const status = opts.status ?? "approved";
  const approved = status === "approved" || status === "posted";
  const [d] = await db
    .insert(s.replyDrafts)
    .values({
      reviewId: r.id,
      locationId: l.locationId,
      draftText: "Thanks for choosing us!",
      finalText: approved ? (opts.finalText ?? "Thanks for choosing us!") : null,
      status,
      model: "test-model",
      promptVersion: 1,
      ...(approved ? { approvedSessionId: l.sessionId, approvedAt: NOW } : {}),
      ...(status === "posted" ? { postedAt: NOW } : {}),
    })
    .returning();
  return { draftId: d.id, reviewId: r.id, googleReviewId };
}

const draftRow = async (id: string) => (await db.select().from(s.replyDrafts).where(eq(s.replyDrafts.id, id)))[0];
const auditOf = (draftId: string) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.entity, "reply_draft"), eq(s.auditLog.entityId, draftId)));
const run = (poster: ReplyPoster, extra: Partial<Parameters<typeof postApprovedReplies>[0]> = {}) =>
  postApprovedReplies({ poster, tokenSecret: SECRET, now: NOW, ...extra });

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
// Drafts a test leaves approved would otherwise fill the next test's batch.
afterEach(async () => {
  if (locationIds.length)
    await db
      .update(s.replyDrafts)
      .set({ status: "rejected" })
      .where(and(eq(s.replyDrafts.status, "approved"), inArray(s.replyDrafts.locationId, locationIds)));
});
afterAll(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("postApprovedReplies", () => {
  it("posts an approved draft's final text with the location's token, marks it posted and audits IDs only", async () => {
    const l = await location();
    const d = await draft(l, { finalText: "Edited by the owner: thank you!" });
    const poster = new FakePoster();
    const res = await run(poster);

    expect(poster.for(d.googleReviewId)).toEqual([
      {
        location: { googleLocationId: l.googleLocationId, refreshToken: `rt-${l.locationId}` },
        reviewId: d.googleReviewId,
        comment: "Edited by the owner: thank you!",
      },
    ]);
    expect(await draftRow(d.draftId)).toMatchObject({ status: "posted", postedAt: NOW });
    expect(res.posted).toBeGreaterThanOrEqual(1);

    const audit = await auditOf(d.draftId);
    const posted = audit.filter((a) => a.action === "reply_posted");
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ locationId: l.locationId, actor: "system:reply_post", at: NOW });
    for (const a of audit) expect(a.detail ?? "").not.toMatch(/thank|leak|Sam|rt-/i);
  });

  it("never posts a draft the owner has not approved, or one already posted", async () => {
    const l = await location();
    const others = await Promise.all(
      (["draft", "awaiting_owner", "held", "rejected", "failed", "posted"] as const).map((status) =>
        draft(l, { status }),
      ),
    );
    const poster = new FakePoster();
    await run(poster);
    for (const d of others) expect(poster.for(d.googleReviewId)).toEqual([]);
    expect((await draftRow(others[2].draftId)).status).toBe("held");
  });

  it("posts each draft once across repeated and overlapping runs", async () => {
    const l = await location();
    const d = await draft(l);
    const poster = new FakePoster();
    await Promise.all([run(poster), run(poster), run(poster)]);
    await run(poster);
    expect(poster.for(d.googleReviewId)).toHaveLength(1);
    expect((await auditOf(d.draftId)).filter((a) => a.action === "reply_posted")).toHaveLength(1);
  });

  it("never posts over a reply already on Google; the review poll closes or settles the draft (D-6)", async () => {
    const l = await location();
    const d = await draft(l, { hasReply: true });
    const poster = new FakePoster();
    const res = await run(poster);
    expect(poster.for(d.googleReviewId)).toEqual([]);
    expect(await draftRow(d.draftId)).toMatchObject({ status: "approved", postedAt: null });
    expect(res.waiting).toContainEqual({ draftId: d.draftId, code: "has_reply" });
    expect((await auditOf(d.draftId)).map((a) => a.action)).toEqual([]);
  });

  it("posts only for live businesses with a connected location, leaving other drafts approved", async () => {
    const offboarded = await draft(await location({ status: "offboarded" }));
    const onboarding = await draft(await location({ status: "onboarding" }));
    const paused = await draft(await location({ status: "paused" }));
    const revoked = await draft(await location({ token: "revoked" }));
    const none = await draft(await location({ token: "none" }));
    const poster = new FakePoster();
    await run(poster);
    for (const d of [offboarded, onboarding, paused, revoked, none]) {
      expect(poster.for(d.googleReviewId)).toEqual([]);
      expect((await draftRow(d.draftId)).status).toBe("approved");
    }
  });

  it("posts only with a recorded authorization: a confirmed sign-up login or a linked login with a reference (D-20)", async () => {
    const poster = new FakePoster();
    for (const login of ["none", "unverified", "disabled"] as const) {
      const d = await draft(await location({ login }));
      expect((await run(poster)).waiting).toContainEqual({ draftId: d.draftId, code: "no_authorization" });
      expect(await draftRow(d.draftId)).toMatchObject({ status: "approved", postedAt: null });
      expect(await auditOf(d.draftId)).toHaveLength(0);
    }
    expect(poster.calls).toHaveLength(0);

    // A business the operator added: another business's owner covers it only through a link with a reference.
    const own = await location({ login: "none" });
    const login = await account(own.businessId, { emailVerifiedAt: null });
    const added = await location({ login: "none" });
    const [mine, theirs] = [await draft(own), await draft(added)];
    await run(poster);
    expect(poster.calls).toHaveLength(0);
    await db
      .insert(s.accountBusinesses)
      .values({ accountId: login.id, businessId: added.businessId, authorizationRef: "DOC-1" });
    await run(poster);
    expect(poster.calls.map((c) => c.reviewId)).toEqual([theirs.googleReviewId]);
    expect((await draftRow(mine.draftId)).status).toBe("approved"); // the reference is for the linked business only
  });

  it("stops posting as soon as the business is paused, even in the middle of a run", async () => {
    const l = await location();
    const [first, second] = [await draft(l), await draft(l)];
    // Replies go out in approval order; with the same approval time for both, either could be first.
    await db
      .update(s.replyDrafts)
      .set({ approvedAt: new Date(NOW.getTime() - 1000) })
      .where(eq(s.replyDrafts.id, first.draftId));
    const [{ businessId }] = await db
      .select({ businessId: s.locations.businessId })
      .from(s.locations)
      .where(eq(s.locations.id, l.locationId));
    const real = db.transaction.bind(db);
    const events: string[] = [];
    // The operator pauses (FOR UPDATE, as in src/operator/status.ts) while the first reply is on its way to Google.
    let pausing: Promise<unknown> | undefined;
    const pause = () =>
      real(async (tx) => {
        await tx.select().from(s.businesses).where(eq(s.businesses.id, businessId)).for("update");
        await tx.update(s.businesses).set({ status: "paused" }).where(eq(s.businesses.id, businessId));
      }).then(() => events.push("paused"));
    const poster: ReplyPoster = {
      getReview: async (_l, id) => onGoogle(id),
      postReply: async () => {
        pausing ??= pause();
        await new Promise((r) => setTimeout(r, 100));
        events.push("posted");
      },
    };
    let posts = 0;
    const spy = vi.spyOn(db, "transaction").mockImplementation(async (...a: Parameters<typeof real>) => {
      if (++posts === 2) await pausing; // the pause shows as done before the second draft's turn
      return real(...a);
    });
    const r = await run(poster);
    spy.mockRestore();
    expect(events).toEqual(["posted", "paused"]); // the pause waited for the open post, and nothing went out after it
    expect(r.waiting).toContainEqual({ draftId: second.draftId, code: "not_live" });
    expect((await draftRow(first.draftId)).status).toBe("posted");
  });

  it("never posts to a review pasted by hand, and leaves its reply approved to post by hand (FR-11)", async () => {
    const l = await location();
    const d = await draft(l, { googleReviewId: `manual:${l.locationId}` });
    const fake = new FakePoster();
    const r = await run(fake);
    expect(fake.calls).toEqual([]);
    expect([...r.failed, ...r.waiting].filter((x) => x.draftId === d.draftId)).toEqual([]);
    expect((await draftRow(d.draftId)).status).toBe("approved");
  });

  it("keeps the draft approved and marks the token when Google says access was revoked", async () => {
    const l = await location();
    const d = await draft(l, { googleReviewId: `REVOKED${Date.now()}` });
    const poster = new FakePoster(
      new Map([[d.googleReviewId, { error: new GoogleReviewsError(401, "token_revoked", false) }]]),
    );
    const res = await run(poster);
    expect((await draftRow(d.draftId)).status).toBe("approved");
    const [token] = await db.select().from(s.oauthTokens).where(eq(s.oauthTokens.locationId, l.locationId));
    expect(token.status).toBe("refresh_failed");
    expect(res.waiting).toContainEqual({ draftId: d.draftId, code: "token_revoked" });
    expect((await auditOf(d.draftId)).find((a) => a.action === "reply_post_failed")?.detail).toBe("code=token_revoked");
  });

  it("leaves a draft approved after a transient failure, and the next run posts it", async () => {
    const l = await location();
    const d = await draft(l, { googleReviewId: `FLAKY${Date.now()}` });
    const poster = new FakePoster(
      new Map([[d.googleReviewId, { error: new GoogleReviewsError(503, "http_error", true), times: 1 }]]),
    );
    const first = await run(poster);
    expect((await draftRow(d.draftId)).status).toBe("approved");
    expect(first.waiting).toContainEqual({ draftId: d.draftId, code: "http_error" });
    await run(poster);
    expect(poster.for(d.googleReviewId)).toHaveLength(2);
    expect((await draftRow(d.draftId)).status).toBe("posted");
  });

  it("marks a draft failed when Google refuses it for good", async () => {
    const l = await location();
    const cases = ["rejected", "invalid_reply", "invalid_review"] as const;
    const drafts = await Promise.all(cases.map((c) => draft(l, { googleReviewId: `${c}x${Date.now()}` })));
    const poster = new FakePoster(
      new Map(drafts.map((d, i) => [d.googleReviewId, { error: new GoogleReviewsError(400, cases[i], false) }])),
    );
    const res = await run(poster);
    for (const [i, d] of drafts.entries()) {
      expect(await draftRow(d.draftId)).toMatchObject({ status: "failed", postedAt: null });
      expect(res.failed).toContainEqual({ draftId: d.draftId, code: cases[i] });
    }
  });

  it("leaves drafts approved when the stored token cannot be read", async () => {
    const l = await location({ token: "garbled" });
    const d = await draft(l);
    const poster = new FakePoster();
    const res = await run(poster);
    expect(poster.for(d.googleReviewId)).toEqual([]);
    expect((await draftRow(d.draftId)).status).toBe("approved");
    expect(res.waiting).toContainEqual({ draftId: d.draftId, code: "token_unreadable" });
  });

  it("treats an unexpected error as transient", async () => {
    const l = await location();
    const d = await draft(l, { googleReviewId: `ODD${Date.now()}` });
    const poster = new FakePoster(new Map([[d.googleReviewId, { error: new TypeError("boom") }]]));
    const res = await run(poster);
    expect((await draftRow(d.draftId)).status).toBe("approved");
    expect(res.waiting).toContainEqual({ draftId: d.draftId, code: "error" });
  });

  it("skips a draft whose review a running poll is updating, so it never posts over a reply that poll just saw", async () => {
    const l = await location();
    const d = await draft(l);
    const poster = new FakePoster();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // A concurrent poll records the owner's new Google reply and has not committed yet.
    const poll = db.transaction(async (tx) => {
      await tx.update(s.reviews).set({ hasReply: true }).where(eq(s.reviews.id, d.reviewId));
      locked();
      await held;
    });
    await isLocked;
    const res = await run(poster);
    release();
    await poll;
    expect(poster.for(d.googleReviewId)).toEqual([]);
    expect(await draftRow(d.draftId)).toMatchObject({ status: "approved", postedAt: null });
    expect(res.posted).toBe(0);
  });

  it("never posts a second time once Google shows a reply after an unrecorded post; the poll settles it", async () => {
    const l = await location();
    const d = await draft(l, { googleReviewId: `LOST${Date.now()}` });
    // Google stored the reply, but the answer never arrived (timeout).
    const poster = new FakePoster(
      new Map([[d.googleReviewId, { error: new GoogleReviewsError(0, "timeout", true), times: 1 }]]),
    );
    await run(poster);
    expect((await draftRow(d.draftId)).status).toBe("approved");
    // The next poll sees a reply on Google: the poster leaves the draft to the poll (src/reviews/poll.ts).
    await db.update(s.reviews).set({ hasReply: true }).where(eq(s.reviews.id, d.reviewId));
    const res = await run(poster);
    expect(await draftRow(d.draftId)).toMatchObject({ status: "approved", postedAt: null });
    expect(res.waiting).toContainEqual({ draftId: d.draftId, code: "has_reply" });
    expect(poster.for(d.googleReviewId)).toHaveLength(1);
    expect((await auditOf(d.draftId)).filter((a) => a.action === "reply_post_attempt")).toHaveLength(1);
  });

  it("keeps a draft approved when Google answers 404 (lost access looks the same as a deleted review)", async () => {
    const l = await location();
    const d = await draft(l, { googleReviewId: `GONE${Date.now()}` });
    const poster = new FakePoster(
      new Map([[d.googleReviewId, { error: new GoogleReviewsError(404, "not_found", false) }]]),
    );
    const res = await run(poster);
    expect((await draftRow(d.draftId)).status).toBe("approved");
    expect(res.waiting).toContainEqual({ draftId: d.draftId, code: "not_found" });
  });

  it("drafts stuck at a location Google refuses never starve other locations", async () => {
    const stuck = await location();
    for (let i = 0; i < POST_BATCH + 1; i++) await draft(stuck);
    const ok = await location();
    const d = await draft(ok);
    const poster = new FakePoster();
    const postReply = poster.postReply.bind(poster);
    poster.postReply = async (loc, reviewId, comment) => {
      if (loc.googleLocationId === stuck.googleLocationId) {
        poster.calls.push({ location: loc, reviewId, comment });
        throw new GoogleReviewsError(403, "no_access", false);
      }
      return postReply(loc, reviewId, comment);
    };
    const res = await run(poster);
    expect(poster.calls.filter((c) => c.location.googleLocationId === stuck.googleLocationId)).toHaveLength(1);
    expect((await draftRow(d.draftId)).status).toBe("posted");
    expect(res.waiting.filter((w) => w.code === "no_access")).toHaveLength(POST_BATCH + 1);
  });

  it("skips locations whose poll failed in this run", async () => {
    const l = await location();
    const d = await draft(l);
    const poster = new FakePoster();
    const res = await run(poster, { skipLocationIds: new Set([l.locationId]) });
    expect(poster.for(d.googleReviewId)).toEqual([]);
    expect((await draftRow(d.draftId)).status).toBe("approved");
    expect(res.waiting).toContainEqual({ draftId: d.draftId, code: "poll_failed" });
  });

  it("stops starting new posts when the time budget is used up", async () => {
    const l = await location();
    const a = await draft(l);
    const b = await draft(l);
    let t = 0;
    const poster = new FakePoster();
    const res = await run(poster, { budgetMs: 1000, clock: () => (t += 600) });
    const called = [a, b].filter((d) => poster.for(d.googleReviewId).length > 0);
    expect(called).toHaveLength(1);
    expect(res.waiting.filter((w) => w.code === "time_budget").map((w) => w.draftId)).toContain(
      [a, b].find((d) => !called.includes(d))!.draftId,
    );
  });

  it("audits an unreadable token once per location per run", async () => {
    const l = await location({ token: "garbled" });
    await draft(l);
    await draft(l);
    await run(new FakePoster());
    const rows = await db
      .select()
      .from(s.auditLog)
      .where(
        and(
          eq(s.auditLog.locationId, l.locationId),
          eq(s.auditLog.action, "reply_post_failed"),
          eq(s.auditLog.detail, "code=token_unreadable"),
        ),
      );
    expect(rows).toHaveLength(1);
  });
});

describe("a reply that keeps failing (D-21)", () => {
  const later = (ms: number) => new Date(NOW.getTime() + ms);
  const refuse = (d: { googleReviewId: string }, code: string) =>
    new FakePoster(new Map([[d.googleReviewId, { error: new GoogleReviewsError(403, code, false) }]]));
  const actions = async (id: string) => (await auditOf(id)).map((a) => a.action);

  it("is retried for 3 days, then goes back to the owner and is not tried again", async () => {
    const d = await draft(await location());
    const poster = refuse(d, "no_access");
    await run(poster);
    await run(poster, { now: later(RETRY_MS - 1) });
    expect(poster.for(d.googleReviewId)).toHaveLength(2);
    expect((await draftRow(d.draftId)).status).toBe("approved");

    const res = await run(poster, { now: later(RETRY_MS) });
    expect(await draftRow(d.draftId)).toMatchObject({ status: "failed", postedAt: null });
    expect(res.failed).toContainEqual({ draftId: d.draftId, code: "no_access" });
    expect(res.waiting.filter((w) => w.draftId === d.draftId)).toEqual([]);
    await run(poster, { now: later(2 * RETRY_MS) });
    expect(poster.for(d.googleReviewId)).toHaveLength(3);
    expect((await actions(d.draftId)).filter((a) => a === "reply_returned_to_owner")).toHaveLength(1);
  });

  it("gets another 3 days once the owner approves it again", async () => {
    const d = await draft(await location());
    const poster = refuse(d, "timeout");
    await run(poster);
    await run(poster, { now: later(RETRY_MS) });
    const again = later(RETRY_MS + 1000);
    await db
      .update(s.replyDrafts)
      .set({ status: "approved", approvedAt: again })
      .where(eq(s.replyDrafts.id, d.draftId));
    await run(poster, { now: later(RETRY_MS + 2000) });
    expect((await draftRow(d.draftId)).status).toBe("approved");
    await run(poster, { now: later(2 * RETRY_MS + 2000) });
    expect((await draftRow(d.draftId)).status).toBe("failed");
  });

  it("goes back too when Google is never called: revoked access, a failed review check, or a blocked location", async () => {
    const gone = await location();
    const revoked = await draft(gone);
    await db
      .update(s.oauthTokens)
      .set({ status: "refresh_failed" })
      .where(eq(s.oauthTokens.locationId, gone.locationId));
    const unread = await location();
    const unchecked = await draft(unread);
    const shut = await location();
    const pair = [await draft(shut), await draft(shut)];
    const poster = new FakePoster(
      new Map(pair.map((d) => [d.googleReviewId, { error: new GoogleReviewsError(403, "no_access", false) }])),
    );
    const extra = { skipLocationIds: new Set([unread.locationId]) };
    const all = [revoked, unchecked, ...pair];
    await run(poster, extra);
    await run(poster, extra);
    for (const d of all) expect((await draftRow(d.draftId)).status).toBe("approved");
    // The first time is recorded once, not on every run.
    for (const d of [revoked, unchecked]) expect(await actions(d.draftId)).toEqual(["reply_post_blocked"]);
    await run(poster, { ...extra, now: later(RETRY_MS) });
    for (const d of all) expect((await draftRow(d.draftId)).status).toBe("failed");
    expect(poster.for(revoked.googleReviewId)).toEqual([]);
    expect(poster.for(unchecked.googleReviewId)).toEqual([]);
  });

  // Audit F-187-1: "Runs in which Google is never called count too (the review check failed, ...)".
  it("goes back too when the whole review check keeps failing, without posting or changing anything else", async () => {
    const d = await draft(await location());
    const noLogin = await draft(await location({ login: "none" }));
    const paused = await draft(await location({ status: "paused" }));
    const mine = (r: { draftId: string }[]) => r.filter((x) => x.draftId === d.draftId);
    await countUncheckedReplies({ now: NOW });
    const early = await countUncheckedReplies({ now: later(RETRY_MS - 1) });
    expect(mine(early.waiting)).toEqual([{ draftId: d.draftId, code: "poll_failed" }]);
    expect((await draftRow(d.draftId)).status).toBe("approved");
    expect(await actions(d.draftId)).toEqual(["reply_post_blocked"]);

    const res = await countUncheckedReplies({ now: later(RETRY_MS) });
    expect(res.posted).toBe(0);
    expect(mine(res.failed)).toEqual([{ draftId: d.draftId, code: "poll_failed" }]);
    expect(await draftRow(d.draftId)).toMatchObject({ status: "failed", postedAt: null });
    expect(await actions(d.draftId)).not.toContain("reply_post_attempt");
    for (const w of [noLogin, paused]) expect((await draftRow(w.draftId)).status).toBe("approved");
  });

  it("is still posted when the review check works again inside the 3 days", async () => {
    const d = await draft(await location());
    await countUncheckedReplies({ now: NOW });
    const poster = new FakePoster();
    await run(poster, { now: later(RETRY_MS / 2) });
    expect(poster.for(d.googleReviewId)).toHaveLength(1);
    expect((await draftRow(d.draftId)).status).toBe("posted");
  });

  it("does not run out while it only waits for an authorization or for the business to be live", async () => {
    const noLogin = await draft(await location({ login: "none" }));
    const paused = await draft(await location({ status: "paused" }));
    await run(new FakePoster());
    await run(new FakePoster(), { now: later(2 * RETRY_MS) });
    for (const d of [noLogin, paused]) {
      expect((await draftRow(d.draftId)).status).toBe("approved");
      expect(await actions(d.draftId)).toEqual([]);
    }
  });

  // Owner decision 2026-12-24 (A-187-1): a pause does not stop the 3 days once they have started.
  it("keeps running out during a pause once it has failed: goes back at the next failure, not while paused", async () => {
    const l = await location();
    const d = await draft(l);
    const poster = refuse(d, "no_access");
    const setStatus = (status: "live" | "paused") =>
      db.update(s.businesses).set({ status }).where(eq(s.businesses.id, l.businessId));
    await run(poster);
    await setStatus("paused");
    await run(poster, { now: later(RETRY_MS + 1000) });
    expect(poster.for(d.googleReviewId)).toHaveLength(1);
    expect((await draftRow(d.draftId)).status).toBe("approved");

    await setStatus("live");
    await run(poster, { now: later(RETRY_MS + 2000) });
    expect(poster.for(d.googleReviewId)).toHaveLength(2);
    expect(await draftRow(d.draftId)).toMatchObject({ status: "failed", postedAt: null });
  });

  it("is marked posted when the review check later finds our text on Google after all", async () => {
    const l = await location();
    const d = await draft(l);
    const poster = refuse(d, "timeout");
    await run(poster);
    await run(poster, { now: later(RETRY_MS) });
    expect((await draftRow(d.draftId)).status).toBe("failed");
    const review = onGoogle(d.googleReviewId, "Thanks for choosing us!");
    await pollReviews({
      source: {
        listReviews: async (x: ReviewSourceLocation) => (x.googleLocationId === l.googleLocationId ? [review] : []),
      },
      tokenSecret: SECRET,
      now: later(RETRY_MS + 1000),
    });
    expect((await draftRow(d.draftId)).status).toBe("posted");
  });
});

describe("reading the review again just before posting (D-21)", () => {
  it("does not replace a reply the owner wrote after the review check: the draft is closed", async () => {
    const d = await draft(await location());
    const poster = new FakePoster();
    poster.replies.set(d.googleReviewId, "Thank you Sam, from the owner.");
    const res = await run(poster);
    expect(poster.for(d.googleReviewId)).toEqual([]);
    expect(res.answered).toBe(1);
    expect(await draftRow(d.draftId)).toMatchObject({ status: "answered_on_google", postedAt: null });
    const [r] = await db.select().from(s.reviews).where(eq(s.reviews.id, d.reviewId));
    expect(r.hasReply).toBe(true);
    const audit = await auditOf(d.draftId);
    expect(audit.map((a) => [a.action, a.detail])).toEqual([["closed", "reason=answered_on_google"]]);
    await run(poster);
    expect(poster.reads.filter((id) => id === d.googleReviewId)).toHaveLength(1);
  });

  it("closes the draft too when the owner wrote the same text themselves, as we never tried to post it", async () => {
    const d = await draft(await location());
    const poster = new FakePoster();
    poster.replies.set(d.googleReviewId, "Thanks for choosing us!");
    await run(poster);
    expect((await draftRow(d.draftId)).status).toBe("answered_on_google");
  });

  it("marks our own earlier post, whose answer was lost, as posted without posting again", async () => {
    const d = await draft(await location());
    const poster = new FakePoster(
      new Map([[d.googleReviewId, { error: new GoogleReviewsError(0, "timeout", true), times: 1 }]]),
    );
    await run(poster);
    poster.replies.set(d.googleReviewId, "Thanks for choosing us!");
    expect((await run(poster)).posted).toBe(1);
    expect(poster.for(d.googleReviewId)).toHaveLength(1);
    expect(await draftRow(d.draftId)).toMatchObject({ status: "posted", postedAt: NOW });
  });

  it("posts nothing when the review cannot be read, and tries again on the next run", async () => {
    const d = await draft(await location());
    const poster = new FakePoster();
    const read = vi.spyOn(poster, "getReview").mockRejectedValueOnce(new GoogleReviewsError(503, "http_error", true));
    const res = await run(poster);
    expect(poster.for(d.googleReviewId)).toEqual([]);
    expect(res.waiting).toContainEqual({ draftId: d.draftId, code: "http_error" });
    expect((await auditOf(d.draftId)).map((a) => a.action)).toEqual(["reply_post_failed"]); // no attempt was made
    read.mockRestore();
    await run(poster);
    expect((await draftRow(d.draftId)).status).toBe("posted");
  });
});

describe("postApprovedReplies when the database pool times out (D-11)", () => {
  const timeout = () => new Error("timeout exceeded when trying to connect");
  const failures = async (id: string) => (await auditOf(id)).filter((a) => a.action === "reply_post_failed");

  it("fails the run at the first draft instead of waiting out the timeout for each one", async () => {
    const l = await location();
    const drafts = [await draft(l), await draft(l), await draft(l)];
    const poster = new FakePoster();
    const spy = vi.spyOn(db, "transaction").mockRejectedValue(timeout() as never);
    onTestFinished(() => spy.mockRestore());

    await expect(run(poster)).rejects.toThrow(timeout().message);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(poster.reads).toEqual([]);
    expect(poster.calls).toEqual([]);

    spy.mockRestore();
    await run(poster);
    for (const d of drafts) {
      expect((await draftRow(d.draftId)).status).toBe("posted");
      expect(poster.for(d.googleReviewId)).toHaveLength(1);
    }
  });

  it("fails the run, posts nothing and counts no failed try when the post attempt cannot be recorded", async () => {
    const l = await location();
    const drafts = [await draft(l), await draft(l), await draft(l)];
    const poster = new FakePoster();
    // The attempt is the only write made outside the draft's transaction, on a second pool connection.
    const spy = vi.spyOn(db, "insert").mockImplementation(() => {
      throw timeout();
    });
    onTestFinished(() => spy.mockRestore());

    await expect(run(poster)).rejects.toThrow(timeout().message);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(poster.reads).toHaveLength(1);
    expect(poster.calls).toEqual([]);

    spy.mockRestore();
    for (const d of drafts) {
      expect((await draftRow(d.draftId)).status).toBe("approved");
      expect(await failures(d.draftId)).toEqual([]); // does not start the 3 days (D-21)
    }
    await run(poster);
    for (const d of drafts) {
      expect((await draftRow(d.draftId)).status).toBe("posted");
      expect(poster.for(d.googleReviewId)).toHaveLength(1);
    }
  });
});
