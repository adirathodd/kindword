// Manual review paste (SPEC FR-11 fallback): parsing, storage like a polled review, the refusals, and that drafting,
// the poll and the 30-day purge treat a pasted review like any other. Runs against the Postgres in DATABASE_URL.
// Fake data only.
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import type { DraftModel } from "../ai/provider";
import type { EmailMessage, EmailProvider } from "../email/provider";
import { sendLowRatingAlerts } from "../notifications/ownerEmails";
import { draftPendingReviews } from "../reviews/draft";
import { purgeExpiredReviews } from "../reviews/purge";
import {
  MANUAL_REVIEW_PREFIX,
  manualReviewId,
  manualReviewTarget,
  parseManualReview,
  parseReviewDate,
  pasteReview,
  type ManualReviewInput,
} from "./manualReviews";

const SESSION = { sessionId: "00000000-0000-4000-8000-0000000000aa" };
const NOW = new Date("2026-12-02T15:00:00Z");
const businessIds: string[] = [];

const fields = (o: Record<string, string>) => ({
  get: (k: string) => o[k] ?? "",
  all: (k: string) => (o[k] === undefined ? [] : [o[k]]),
});
const good = (over: Record<string, string> = {}) =>
  fields({
    rating: "4",
    reviewerName: "Pat Q.",
    text: "Fast and tidy work.",
    postedOn: "2026-11-30",
    noReply: "yes",
    ...over,
  });

async function setup(
  status: "onboarding" | "live" | "paused" | "offboarded" = "live",
  name = "Manual Paste Test Co",
  ownerEmail: string | null = null,
) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name, vertical: "plumbing", status, ownerEmail })
    .returning({ id: s.businesses.id });
  businessIds.push(b.id);
  const [l] = await db
    .insert(s.locations)
    .values({
      businessId: b.id,
      name: "Paterson",
      reviewLink: "https://g.page/r/manual/review",
      timezone: "America/New_York",
    })
    .returning({ id: s.locations.id });
  return { businessId: b.id, locationId: l.id };
}
const input = (over: Partial<ManualReviewInput> = {}): ManualReviewInput => ({
  rating: 4,
  reviewerName: "Pat Q.",
  text: "Fast and tidy work.",
  postedOn: new Date("2026-11-30T12:00:00Z"),
  ...over,
});

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("parseReviewDate", () => {
  it("reads YYYY-MM-DD and M/D/YYYY as that calendar day at 12:00 UTC", () => {
    expect(parseReviewDate("2026-11-30")?.toISOString()).toBe("2026-11-30T12:00:00.000Z");
    expect(parseReviewDate("3/7/2026")?.toISOString()).toBe("2026-03-07T12:00:00.000Z");
    expect(parseReviewDate(" 12/01/2026 ")?.toISOString()).toBe("2026-12-01T12:00:00.000Z");
  });
  it("refuses impossible days and other forms", () => {
    for (const bad of ["2026-02-30", "13/1/2026", "2026/11/30", "30-11-2026", "yesterday", "2026-1-5", "1/5/26"])
      expect(parseReviewDate(bad)).toBeNull();
  });
});

describe("parseManualReview", () => {
  it("trims, keeps line breaks in the text and turns empty optional fields into null", () => {
    expect(parseManualReview(good({ reviewerName: "  Pat   Q. ", text: " Line one\r\nLine two  " }), NOW)).toEqual({
      ok: true,
      value: {
        rating: 4,
        reviewerName: "Pat Q.",
        text: "Line one\nLine two",
        postedOn: new Date("2026-11-30T12:00:00Z"),
      },
    });
    expect(parseManualReview(good({ reviewerName: " ", text: "", postedOn: "" }), NOW)).toEqual({
      ok: true,
      value: { rating: 4, reviewerName: null, text: null, postedOn: null },
    });
  });

  it("names each bad field", () => {
    const r = parseManualReview(
      good({
        rating: "6",
        reviewerName: "x".repeat(201),
        text: "y".repeat(4001),
        postedOn: "2026-12-04",
        noReply: "",
      }),
      NOW,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(Object.keys(r.errors).sort()).toEqual(["noReply", "postedOn", "rating", "reviewerName", "text"]);
  });

  it("needs a rating of 1 to 5 and accepts tomorrow's date (ahead of UTC in no US zone, but harmless)", () => {
    for (const rating of ["", "0", "4.5", " 3", "five"])
      expect(parseManualReview(good({ rating }), NOW).ok).toBe(false);
    for (const rating of ["1", "5"]) expect(parseManualReview(good({ rating }), NOW).ok).toBe(true);
    expect(parseManualReview(good({ postedOn: "2026-12-03" }), NOW).ok).toBe(true);
    expect(parseManualReview(good({ postedOn: "1999-12-31" }), NOW).ok).toBe(false);
  });
});

describe("manualReviewId", () => {
  it("is stable for the same review and differs when any copied field or the location differs", () => {
    const loc = "00000000-0000-4000-8000-000000000001";
    const id = manualReviewId(loc, input());
    expect(id.startsWith(MANUAL_REVIEW_PREFIX)).toBe(true);
    expect(id).toMatch(/^manual:[0-9a-f]{64}$/);
    expect(manualReviewId(loc, input())).toBe(id);
    for (const over of [{ rating: 5 }, { reviewerName: null }, { text: "Other" }])
      expect(manualReviewId(loc, input(over))).not.toBe(id);
    expect(manualReviewId("00000000-0000-4000-8000-000000000002", input())).not.toBe(id);
  });

  it("matches a re-paste with other spacing, name case or a date added later", () => {
    const loc = "00000000-0000-4000-8000-000000000001";
    const id = manualReviewId(loc, input());
    for (const over of [
      { text: "Fast  and\ntidy   work." },
      { reviewerName: "PAT Q." },
      { postedOn: null },
      { postedOn: new Date("2026-11-29T12:00:00Z") },
    ])
      expect(manualReviewId(loc, input(over))).toBe(id);
  });

  it("tells apart two star-only reviews with the same rating and name by their date", () => {
    const loc = "00000000-0000-4000-8000-000000000001";
    const a = manualReviewId(loc, input({ text: null }));
    expect(manualReviewId(loc, input({ text: null, postedOn: new Date("2026-11-01T12:00:00Z") }))).not.toBe(a);
    expect(manualReviewId(loc, input({ text: "  " }))).toBe(a);
  });
});

describe("pasteReview", () => {
  it("stores the review like a polled one, unanswered and dated now for the purge, with an IDs-only audit row", async () => {
    const { businessId, locationId } = await setup();
    const r = await pasteReview(SESSION, businessId, locationId, input(), { now: NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [row] = await db.select().from(s.reviews).where(eq(s.reviews.id, r.reviewId));
    expect(row).toMatchObject({
      locationId,
      googleReviewId: manualReviewId(locationId, input()),
      rating: 4,
      text: "Fast and tidy work.",
      reviewerName: "Pat Q.",
      postedAt: new Date("2026-11-30T12:00:00Z"),
      fetchedAt: NOW,
      hasReply: false,
      language: null,
    });
    const audit = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, r.reviewId));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      locationId,
      entity: "review",
      action: "fetched",
      actor: `operator_session:${SESSION.sessionId}`,
      detail: "source=manual",
    });
    expect(JSON.stringify(audit)).not.toMatch(/Pat|tidy/);
  });

  it("stores the same review once: a second paste is a duplicate and adds no audit row", async () => {
    const { businessId, locationId } = await setup();
    const first = await pasteReview(SESSION, businessId, locationId, input(), { now: NOW });
    const again = await pasteReview(SESSION, businessId, locationId, input(), { now: NOW });
    expect(first.ok).toBe(true);
    expect(again).toEqual({ ok: false, reason: "duplicate" });
    const rows = await db.select({ id: s.reviews.id }).from(s.reviews).where(eq(s.reviews.locationId, locationId));
    expect(rows).toHaveLength(1);
    const audit = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.locationId, locationId), eq(s.auditLog.action, "fetched")));
    expect(audit).toHaveLength(1);
    // A different review at the same location is its own row.
    expect((await pasteReview(SESSION, businessId, locationId, input({ rating: 2 }), { now: NOW })).ok).toBe(true);
  });

  it("accepts onboarding and paused businesses, and refuses an offboarded one", async () => {
    for (const status of ["onboarding", "paused"] as const) {
      const { businessId, locationId } = await setup(status);
      expect((await pasteReview(SESSION, businessId, locationId, input(), { now: NOW })).ok).toBe(true);
    }
    const off = await setup("offboarded");
    expect(await pasteReview(SESSION, off.businessId, off.locationId, input(), { now: NOW })).toEqual({
      ok: false,
      reason: "offboarded",
    });
    expect(await db.select().from(s.reviews).where(eq(s.reviews.locationId, off.locationId))).toHaveLength(0);
  });

  it("refuses a location the poll reads, but not one whose token is revoked, failed or has no Google location ID", async () => {
    const polled = await setup();
    await db
      .update(s.locations)
      .set({ googleLocationId: "locations/123" })
      .where(eq(s.locations.id, polled.locationId));
    await db
      .insert(s.oauthTokens)
      .values({ locationId: polled.locationId, encryptedRefreshToken: "x", scopes: ["business.manage"] });
    expect(await pasteReview(SESSION, polled.businessId, polled.locationId, input(), { now: NOW })).toEqual({
      ok: false,
      reason: "polled",
    });
    expect(await manualReviewTarget(polled.businessId, polled.locationId)).toMatchObject({
      polled: true,
      googleLinked: false,
    });

    await db
      .update(s.oauthTokens)
      .set({ status: "refresh_failed" })
      .where(eq(s.oauthTokens.locationId, polled.locationId));
    expect(await manualReviewTarget(polled.businessId, polled.locationId)).toMatchObject({
      polled: false,
      googleLinked: true, // the page warns about a second draft after reconnecting
    });
    expect((await pasteReview(SESSION, polled.businessId, polled.locationId, input(), { now: NOW })).ok).toBe(true);

    const noGoogleId = await setup();
    await db
      .insert(s.oauthTokens)
      .values({ locationId: noGoogleId.locationId, encryptedRefreshToken: "x", scopes: ["business.manage"] });
    expect((await pasteReview(SESSION, noGoogleId.businessId, noGoogleId.locationId, input(), { now: NOW })).ok).toBe(
      true,
    );

    const revoked = await setup();
    await db
      .update(s.locations)
      .set({ googleLocationId: "locations/456" })
      .where(eq(s.locations.id, revoked.locationId));
    await db.insert(s.oauthTokens).values({
      locationId: revoked.locationId,
      encryptedRefreshToken: "x",
      scopes: ["business.manage"],
      revokedAt: NOW,
    });
    expect((await pasteReview(SESSION, revoked.businessId, revoked.locationId, input(), { now: NOW })).ok).toBe(true);
  });

  it("does not find a location through another business, or malformed IDs", async () => {
    const a = await setup();
    const b = await setup();
    expect(await pasteReview(SESSION, a.businessId, b.locationId, input(), { now: NOW })).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await manualReviewTarget(a.businessId, b.locationId)).toBeNull();
    expect(await pasteReview(SESSION, "nope", a.locationId, input(), { now: NOW })).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await manualReviewTarget(a.businessId, "nope")).toBeNull();
  });
});

describe("a pasted review downstream", () => {
  const model: DraftModel = {
    model: "fake-model",
    writeReply: vi.fn(async () => "Thank you for the kind words, Pat. We are glad the work went well."),
    classifyReview: vi.fn(async () => []),
  };

  it("gets a draft for the owner like a polled review, unless the business is paused", async () => {
    const live = await setup("live", "Manual Paste Test Drafting");
    const paused = await setup("paused", "Manual Paste Test Drafting Paused");
    const a = await pasteReview(SESSION, live.businessId, live.locationId, input({ text: "Great job." }), { now: NOW });
    const p = await pasteReview(SESSION, paused.businessId, paused.locationId, input({ text: "Great." }), { now: NOW });
    if (!a.ok || !p.ok) throw new Error("paste failed");
    for (const l of [live, paused]) await draftPendingReviews(model, { now: NOW, locationId: l.locationId });
    const drafts = await db
      .select({ reviewId: s.replyDrafts.reviewId, status: s.replyDrafts.status })
      .from(s.replyDrafts)
      .where(inArray(s.replyDrafts.reviewId, [a.reviewId, p.reviewId]));
    expect(drafts).toEqual([{ reviewId: a.reviewId, status: "awaiting_owner" }]);
  });

  it("is drafted once the paused business is resumed", async () => {
    const { businessId, locationId } = await setup("paused");
    const r = await pasteReview(SESSION, businessId, locationId, input(), { now: NOW });
    expect(r).toMatchObject({ ok: true, paused: true });
    if (!r.ok) return;
    await draftPendingReviews(model, { now: NOW, locationId });
    expect(await db.select().from(s.replyDrafts).where(eq(s.replyDrafts.reviewId, r.reviewId))).toHaveLength(0);
    await db.update(s.businesses).set({ status: "live" }).where(eq(s.businesses.id, businessId));
    await draftPendingReviews(model, { now: NOW, locationId });
    expect(await db.select().from(s.replyDrafts).where(eq(s.replyDrafts.reviewId, r.reviewId))).toHaveLength(1);
  });

  it("gets the owner's immediate email when it has 2 stars or fewer, with no review text or name", async () => {
    const { businessId, locationId } = await setup("live", "Manual Paste Test Low", "owner-paste@example.test");
    const r = await pasteReview(
      SESSION,
      businessId,
      locationId,
      input({ rating: 1, text: "Never again.", reviewerName: "Quinlan Z." }),
      {
        now: NOW,
      },
    );
    if (!r.ok) throw new Error("paste failed");
    const sent: EmailMessage[] = [];
    const email: EmailProvider = { send: async (m: EmailMessage) => void sent.push(m) };
    await sendLowRatingAlerts({ email, baseUrl: "https://app.example.test", now: NOW });
    const mine = sent.filter((m) => m.idempotencyKey?.includes(locationId));
    expect(mine).toHaveLength(1);
    expect(mine[0].to).toBe("owner-paste@example.test");
    expect(JSON.stringify(mine[0])).not.toMatch(/Never again|Quinlan/);
  });

  it("is purged with its drafts 30 days after it was pasted", async () => {
    const { businessId, locationId } = await setup();
    const pastedAt = new Date(NOW.getTime() - 31 * 86_400_000);
    const r = await pasteReview(SESSION, businessId, locationId, input(), { now: pastedAt });
    if (!r.ok) throw new Error("paste failed");
    await draftPendingReviews(model, { now: pastedAt, locationId });
    expect(await db.select().from(s.replyDrafts).where(eq(s.replyDrafts.reviewId, r.reviewId))).toHaveLength(1);
    await purgeExpiredReviews({ now: NOW });
    expect(await db.select().from(s.reviews).where(eq(s.reviews.id, r.reviewId))).toHaveLength(0);
    expect(await db.select().from(s.replyDrafts).where(eq(s.replyDrafts.reviewId, r.reviewId))).toHaveLength(0);
  });
});
