// Runs against the Postgres in DATABASE_URL. Fake data only: example.test emails, made-up reviews.
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import type { EmailMessage, EmailProvider } from "../email/provider";
import { ResendSendError } from "../email/resend";
import {
  DIGEST_HOUR,
  localDayAndHour,
  lowRatingIdempotencyKey,
  sendDailyDigests,
  sendLowRatingAlerts,
} from "./ownerEmails";

const BASE = "https://app.example.test";
const HOUR = 60 * 60 * 1000;
// 15:00 UTC = 10:00 a.m. in New York (EST, after the November change), past the 8 a.m. digest hour.
const NOW = new Date("2026-11-25T15:00:00Z");

class FakeEmail implements EmailProvider {
  sent: EmailMessage[] = [];
  failNext = 0;
  async send(m: EmailMessage) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("provider down");
    }
    this.sent.push(m);
  }
}

const businessIds: string[] = [];
let n = 0;
async function tenant(
  opts: {
    ownerEmail?: string | null;
    status?: (typeof s.businessStatus.enumValues)[number];
    timezone?: string;
    disabledAccount?: boolean;
  } = {},
) {
  const [b] = await db
    .insert(s.businesses)
    .values({
      name: "Digest Test Plumbing",
      vertical: "plumbing",
      ownerEmail: opts.ownerEmail === undefined ? " Owner@Example.test " : opts.ownerEmail,
      status: opts.status ?? "live",
    })
    .returning();
  businessIds.push(b.id);
  const [l] = await db
    .insert(s.locations)
    .values({
      businessId: b.id,
      name: "Main St",
      timezone: opts.timezone ?? "America/New_York",
      reviewLink: "https://g.page/r/t",
    })
    .returning();
  if (opts.disabledAccount !== undefined)
    await db.insert(s.ownerAccounts).values({
      businessId: b.id,
      name: "Owner",
      email: `owner-${b.id}@example.test`,
      normalizedEmail: `owner-${b.id}@example.test`,
      passwordHash: "x",
      termsVersion: "2026-11-23",
      termsAcceptedAt: NOW,
      disabledAt: opts.disabledAccount ? NOW : null,
    });
  return l.id;
}

async function review(locationId: string, opts: { rating?: number; hasReply?: boolean; id?: string } = {}) {
  const [r] = await db
    .insert(s.reviews)
    .values({
      ...(opts.id ? { id: opts.id } : {}),
      locationId,
      googleReviewId: `digest-test-${locationId}-${n++}`,
      rating: opts.rating ?? 5,
      text: "Secret review text from Pat Reviewer.",
      reviewerName: "Pat Reviewer",
      hasReply: opts.hasReply ?? false,
      fetchedAt: NOW,
    })
    .returning();
  return r.id;
}

async function draft(
  locationId: string,
  opts: {
    status?: (typeof s.draftStatus.enumValues)[number];
    createdAt?: Date;
    rating?: number;
    draftText?: string;
  } = {},
) {
  const reviewId = await review(locationId, { rating: opts.rating });
  const [d] = await db
    .insert(s.replyDrafts)
    .values({
      reviewId,
      locationId,
      draftText: opts.draftText ?? "Secret reply text, thank you Pat.",
      status: opts.status ?? "awaiting_owner",
      model: "test",
      promptVersion: 1,
      createdAt: opts.createdAt ?? new Date(NOW.getTime() - 2 * HOUR),
    })
    .returning();
  return { draftId: d.id, reviewId };
}

const audit = (locationId: string, action: string) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.locationId, locationId), eq(s.auditLog.action, action)));

const to = (email: FakeEmail, locationId: string) => email.sent.filter((m) => m.idempotencyKey?.includes(locationId));

let email: FakeEmail;
beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
beforeEach(() => {
  email = new FakeEmail();
});
afterAll(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("localDayAndHour", () => {
  it("uses the location's zone, including daylight saving", () => {
    expect(localDayAndHour(new Date("2026-11-25T04:30:00Z"), "America/New_York")).toEqual({
      day: "2026-11-24",
      hour: 23,
    });
    expect(localDayAndHour(new Date("2026-07-01T12:00:00Z"), "America/New_York")).toEqual({
      day: "2026-07-01",
      hour: 8,
    });
  });
});

describe("sendDailyDigests", () => {
  it("sends one digest a day listing waiting drafts, marks the overdue ones, and carries no review content", async () => {
    const loc = await tenant();
    await draft(loc, { rating: 5, createdAt: new Date(NOW.getTime() - 3 * HOUR) });
    await draft(loc, { rating: 1, status: "held", createdAt: new Date(NOW.getTime() - 50 * HOUR) });
    await draft(loc, { status: "approved" }); // not waiting for the owner
    await draft(loc, { status: "rejected" });

    await sendDailyDigests({ email, baseUrl: BASE, now: NOW });
    const mine = to(email, loc);
    expect(mine).toHaveLength(1);
    const m = mine[0];
    expect(m.to).toBe("owner@example.test");
    expect(m.idempotencyKey).toBe(`owner-digest/${loc}/2026-11-25`);
    expect(m.subject).toBe("2 replies waiting for you: Digest Test Plumbing (1 overdue)");
    expect(m.text).toContain("2 replies are waiting for your approval at Digest Test Plumbing (Main St), 1 overdue");
    expect(m.text).toContain("- 5-star review, waiting 3 hours");
    expect(m.text).toContain("- 1-star review, waiting 2 days, needs extra care, overdue");
    expect(m.text).toContain(`Open your reply inbox: ${BASE}/inbox?location=${loc}`);
    expect(m.text).toContain("Nothing is posted until you approve it.");
    expect(m.html).toContain(`<a href="${BASE}/inbox?location=${loc}">`);
    for (const body of [m.text, m.html, m.subject]) {
      expect(body).not.toMatch(/Secret|Pat/);
    }
    expect(await audit(loc, "owner_digest_sent")).toMatchObject([
      { entity: "location", entityId: loc, detail: "day=2026-11-25", actor: "system:owner_email" },
    ]);

    // Later runs the same local day send nothing; the next day sends again while drafts still wait.
    await sendDailyDigests({ email, baseUrl: BASE, now: new Date(NOW.getTime() + 5 * HOUR) });
    expect(to(email, loc)).toHaveLength(1);
    await sendDailyDigests({ email, baseUrl: BASE, now: new Date(NOW.getTime() + 24 * HOUR) });
    expect(to(email, loc).map((x) => x.idempotencyKey)).toEqual([
      `owner-digest/${loc}/2026-11-25`,
      `owner-digest/${loc}/2026-11-26`,
    ]);
  });

  it("lists an approved reply that was not posted, without calling it overdue (D-21)", async () => {
    const loc = await tenant();
    await draft(loc, { status: "failed", createdAt: new Date(NOW.getTime() - 5 * 24 * HOUR) });
    await sendDailyDigests({ email, baseUrl: BASE, now: NOW });
    const [m] = to(email, loc);
    expect(m.text).toContain("- 5-star review, approved but not posted to Google, please check it");
    expect(m.subject).not.toContain("overdue");
  });

  it("says when the owner has to write the reply because the AI could not", async () => {
    const loc = await tenant();
    await draft(loc, { status: "held", rating: 1, draftText: "" });
    await sendDailyDigests({ email, baseUrl: BASE, now: NOW });
    const [m] = to(email, loc);
    expect(m.text).toContain("- 1-star review, waiting 2 hours, needs you to write the reply\n");
    expect(m.text).not.toContain("needs extra care");
  });

  it("sends nothing on days without waiting drafts", async () => {
    const loc = await tenant();
    await draft(loc, { status: "posted" });
    await draft(loc, { status: "approved" });
    await sendDailyDigests({ email, baseUrl: BASE, now: NOW });
    expect(to(email, loc)).toHaveLength(0);
    expect(await audit(loc, "owner_digest_sent")).toHaveLength(0);
  });

  it("waits for the digest hour in the location's own time zone", async () => {
    const ny = await tenant();
    const la = await tenant({ timezone: "America/Los_Angeles" }); // 7 a.m. there
    await draft(ny);
    await draft(la);
    await sendDailyDigests({ email, baseUrl: BASE, now: NOW });
    expect(to(email, ny)).toHaveLength(1);
    expect(to(email, la)).toHaveLength(0);
    await sendDailyDigests({ email, baseUrl: BASE, now: new Date(NOW.getTime() + HOUR) });
    expect(to(email, la)).toHaveLength(1);
    expect(DIGEST_HOUR).toBe(8);
  });

  it("skips offboarded businesses, disabled accounts and businesses with no owner email", async () => {
    const off = await tenant({ status: "offboarded" });
    const disabled = await tenant({ disabledAccount: true });
    const noEmail = await tenant({ ownerEmail: null });
    const enabled = await tenant({ disabledAccount: false, status: "onboarding" });
    for (const l of [off, disabled, noEmail, enabled]) await draft(l);
    await sendDailyDigests({ email, baseUrl: BASE, now: NOW });
    expect(to(email, off)).toHaveLength(0);
    expect(to(email, disabled)).toHaveLength(0);
    expect(to(email, noEmail)).toHaveLength(0);
    expect(to(email, enabled)).toHaveLength(1);
  });

  it("retries a failed send on the next run under the same key, without stopping other locations", async () => {
    const a = await tenant();
    const b = await tenant();
    await draft(a);
    await draft(b);
    email.failNext = 1;
    const first = await sendDailyDigests({ email, baseUrl: BASE, now: NOW });
    expect(first.failed).toBeGreaterThanOrEqual(1);
    const failedLoc = to(email, a).length ? b : a;
    const okLoc = failedLoc === a ? b : a;
    expect(to(email, okLoc)).toHaveLength(1);
    expect(await audit(failedLoc, "owner_digest_sent")).toHaveLength(0);
    // Recorded for operator alerts: the location, the local day and an error code only.
    const failures = await audit(failedLoc, "owner_email_failed");
    expect(failures.map((f) => [f.entity, f.entityId, f.detail])).toEqual([
      ["location", failedLoc, "kind=digest;period=2026-11-25;error=Error"],
    ]);
    expect(await audit(okLoc, "owner_email_failed")).toHaveLength(0);

    await sendDailyDigests({ email, baseUrl: BASE, now: new Date(NOW.getTime() + HOUR) });
    expect(to(email, failedLoc)).toHaveLength(1);
    expect(to(email, failedLoc)[0].idempotencyKey).toBe(`owner-digest/${failedLoc}/2026-11-25`);
    expect(to(email, okLoc)).toHaveLength(1);
  });

  it("counts the day as sent when a lost answer is followed by a changed retry", async () => {
    const loc = await tenant();
    await draft(loc);
    const all = new FakeResend();
    const mine = { loseNext: true }; // only this location's answer is lost
    const resend: EmailProvider = {
      async send(m) {
        if (m.idempotencyKey?.includes(loc)) [all.loseNext, mine.loseNext] = [mine.loseNext, false];
        await all.send(m);
      },
    };
    await sendDailyDigests({ email: resend, baseUrl: BASE, now: NOW });
    expect(await audit(loc, "owner_digest_sent")).toHaveLength(0);
    for (const h of [1, 2])
      // the text says how long a reply has waited, so it differs every hour
      await sendDailyDigests({ email: resend, baseUrl: BASE, now: new Date(NOW.getTime() + h * HOUR) });
    expect(all.delivered.filter((m) => m.idempotencyKey?.includes(loc))).toHaveLength(1);
    expect(await audit(loc, "owner_digest_sent")).toHaveLength(1);
    expect(await audit(loc, "owner_email_failed")).toHaveLength(1); // the first try only
  });

  it("sends once when two runs race", async () => {
    const loc = await tenant();
    await draft(loc);
    await Promise.all([
      sendDailyDigests({ email, baseUrl: BASE, now: NOW }),
      sendDailyDigests({ email, baseUrl: BASE, now: NOW }),
    ]);
    expect(to(email, loc)).toHaveLength(1);
    expect(await audit(loc, "owner_digest_sent")).toHaveLength(1);
  });

  it("records a bad time zone as a failure for the UTC day, with the provider's codes kept short", async () => {
    const loc = await tenant();
    // The locations_timezone_valid trigger (#67) rejects the zone, so bypass it to stand in for a row stored before it.
    await db.transaction(async (tx) => {
      await tx.execute(sql`alter table locations disable trigger locations_timezone_valid`);
      await tx.update(s.locations).set({ timezone: "Not/AZone" }).where(eq(s.locations.id, loc));
      await tx.execute(sql`alter table locations enable trigger locations_timezone_valid`);
    });
    await draft(loc);
    expect((await sendDailyDigests({ email, baseUrl: BASE, now: NOW })).failed).toBeGreaterThanOrEqual(1);
    expect((await audit(loc, "owner_email_failed")).map((f) => f.detail)).toEqual([
      "kind=digest;period=2026-11-25;error=bad_time_zone",
    ]);
  });

  it("escapes business and location names in the HTML", async () => {
    const loc = await tenant();
    await db.update(s.locations).set({ name: "<b>Main</b>" }).where(eq(s.locations.id, loc));
    await draft(loc);
    await sendDailyDigests({ email, baseUrl: BASE, now: NOW });
    const m = to(email, loc)[0];
    expect(m.html).toContain("&lt;b&gt;Main&lt;/b&gt;");
    expect(m.html).not.toContain("<b>Main</b>");
  });
});

// Resend's idempotency: a key it has seen with the same payload replays the first send (nothing new is delivered);
// with a different payload it answers 409, which resend.ts retries and then reports as a failure.
class FakeResend implements EmailProvider {
  seen = new Map<string, string>();
  delivered: EmailMessage[] = [];
  refused = 0;
  loseNext = false;
  async send(m: EmailMessage) {
    const key = m.idempotencyKey!;
    const body = JSON.stringify([m.to, m.fromName, m.subject, m.text, m.html, m.headers]);
    const earlier = this.seen.get(key);
    if (earlier !== undefined && earlier !== body) {
      this.refused++;
      throw new ResendSendError(409, "invalid_idempotent_request", true);
    }
    if (earlier === undefined) {
      this.seen.set(key, body);
      this.delivered.push(m);
    }
    if (this.loseNext) {
      this.loseNext = false;
      throw new Error("timeout"); // accepted, but the answer never reached us
    }
  }
}

describe("sendLowRatingAlerts", () => {
  it("emails once about a new review of 2 stars or lower, with no review content", async () => {
    const loc = await tenant();
    const low = await review(loc, { rating: 2 });
    await review(loc, { rating: 3 });
    await review(loc, { rating: 1, hasReply: true }); // already answered on Google

    await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW });
    const mine = to(email, loc);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      to: "owner@example.test",
      subject: "New 2-star review: Digest Test Plumbing",
    });
    expect(mine[0].idempotencyKey).toBe(lowRatingIdempotencyKey(loc, [low], mine[0]));
    expect(mine[0].idempotencyKey).toMatch(new RegExp(`^low-rating/${loc}/[0-9a-f]{64}$`));
    expect(mine[0].text).toContain("A new 2-star review for Digest Test Plumbing (Main St) needs a reply.");
    expect(mine[0].text).toContain(`${BASE}/inbox?location=${loc}`);
    for (const body of [mine[0].text, mine[0].html]) expect(body).not.toMatch(/Secret|Pat/);
    expect(await audit(loc, "low_rating_email_sent")).toMatchObject([{ entity: "review", entityId: low }]);

    await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW });
    expect(to(email, loc)).toHaveLength(1);
  });

  it("batches the low-rated reviews found in one run into one email per location", async () => {
    const loc = await tenant();
    await review(loc, { rating: 1 });
    await review(loc, { rating: 2 });
    await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW });
    const mine = to(email, loc);
    expect(mine).toHaveLength(1);
    expect(mine[0].subject).toBe("2 new low-rated reviews: Digest Test Plumbing");
    expect(mine[0].text).toContain("- 1-star review");
    expect(mine[0].text).toContain("- 2-star review");
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(2);

    // A later low review gets its own email; the earlier ones are not repeated.
    await review(loc, { rating: 1 });
    await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW });
    expect(to(email, loc)).toHaveLength(2);
    expect(to(email, loc)[1].subject).toBe("New 1-star review: Digest Test Plumbing");
  });

  it("skips reviews the owner already handled, and owners who cannot be emailed", async () => {
    const loc = await tenant();
    await draft(loc, { rating: 1, status: "rejected" });
    await draft(loc, { rating: 2, status: "approved" });
    const off = await tenant({ status: "offboarded" });
    await review(off, { rating: 1 });
    const disabled = await tenant({ disabledAccount: true });
    await review(disabled, { rating: 1 });
    await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW });
    expect(to(email, loc)).toHaveLength(0);
    expect(to(email, off)).toHaveLength(0);
    expect(to(email, disabled)).toHaveLength(0);
  });

  it("retries after a provider failure and sends once when runs race", async () => {
    await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW }); // flush other tests' leftovers
    const loc = await tenant();
    await review(loc, { rating: 1 });
    email.failNext = 1;
    expect(await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW })).toEqual({ sent: 0, failed: 1 });
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(0);
    expect((await audit(loc, "owner_email_failed")).map((f) => f.detail)).toEqual([
      "kind=low_rating;period=2026-11-25;error=Error",
    ]);
    await Promise.all([
      sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW }),
      sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW }),
    ]);
    expect(to(email, loc)).toHaveLength(1);
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(1);
  });

  it("gives a retry that covers more reviews its own key, so the provider does not refuse it (audit O-40-2)", async () => {
    await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW }); // flush other tests' leftovers
    const resend = new FakeResend();
    const loc = await tenant();
    // Eight low-rated reviews whose IDs sort first, then one more whose ID sorts last: joined and cut to 256
    // characters, both sets gave the same key.
    const early = (id: string) => `0${id.slice(1)}`;
    for (let i = 0; i < 8; i++) await review(loc, { rating: 1, id: early(randomUUID()) });
    resend.loseNext = true;
    expect(await sendLowRatingAlerts({ email: resend, baseUrl: BASE, now: NOW })).toEqual({ sent: 0, failed: 1 });
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(0);

    await review(loc, { rating: 2, id: `f${randomUUID().slice(1)}` });
    expect(await sendLowRatingAlerts({ email: resend, baseUrl: BASE, now: NOW })).toEqual({ sent: 1, failed: 0 });
    const mine = resend.delivered.filter((m) => m.idempotencyKey?.includes(loc));
    expect(mine.map((m) => m.subject)).toEqual([
      "8 new low-rated reviews: Digest Test Plumbing",
      "9 new low-rated reviews: Digest Test Plumbing",
    ]);
    expect(new Set(mine.map((m) => m.idempotencyKey)).size).toBe(2);
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(9);
  });

  // A send whose outcome was lost, then a change to the email before the retry: the retry must not reuse the key
  // with a different body (Resend: 409 for 24 hours, the owner's alert held back).
  async function lostSendThen(change: (loc: string, reviewIds: string[]) => Promise<void>) {
    await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW }); // flush other tests' leftovers
    const resend = new FakeResend();
    const loc = await tenant();
    const ids = [await review(loc, { rating: 1 }), await review(loc, { rating: 2 })];
    resend.loseNext = true;
    expect(await sendLowRatingAlerts({ email: resend, baseUrl: BASE, now: NOW })).toEqual({ sent: 0, failed: 1 });
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(0);
    await change(loc, ids);
    const second = await sendLowRatingAlerts({ email: resend, baseUrl: BASE, now: NOW });
    return { loc, ids, resend, second, mine: resend.delivered.filter((m) => m.idempotencyKey?.includes(loc)) };
  }

  it("sends the alert on the next run when the business is renamed after a lost send", async () => {
    const { loc, resend, second, mine } = await lostSendThen(async (loc) => {
      const [l] = await db.select().from(s.locations).where(eq(s.locations.id, loc));
      await db.update(s.businesses).set({ name: "Renamed Plumbing" }).where(eq(s.businesses.id, l.businessId));
    });
    expect(second).toEqual({ sent: 1, failed: 0 });
    expect(resend.refused).toBe(0);
    expect(mine.map((m) => m.subject)).toEqual([
      "2 new low-rated reviews: Digest Test Plumbing",
      "2 new low-rated reviews: Renamed Plumbing",
    ]);
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(2);
  });

  it("sends the alert on the next run when the location is renamed after a lost send", async () => {
    const { loc, resend, second, mine } = await lostSendThen(async (loc) => {
      await db.update(s.locations).set({ name: "Elm St" }).where(eq(s.locations.id, loc));
    });
    expect(second).toEqual({ sent: 1, failed: 0 });
    expect(resend.refused).toBe(0);
    expect(mine).toHaveLength(2);
    expect(mine[1].text).toContain("(Elm St)");
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(2);
  });

  it("sends the alert on the next run when a rating changes but stays at 2 stars or lower after a lost send", async () => {
    const { loc, ids, resend, second, mine } = await lostSendThen(async (_loc, ids) => {
      await db.update(s.reviews).set({ rating: 2 }).where(eq(s.reviews.id, ids[0])); // as pollReviews overwrites it
    });
    expect(second).toEqual({ sent: 1, failed: 0 });
    expect(resend.refused).toBe(0);
    expect(mine.map((m) => m.text.match(/- \d-star review/g))).toEqual([
      ["- 1-star review", "- 2-star review"],
      ["- 2-star review", "- 2-star review"],
    ]);
    expect(await audit(loc, "low_rating_email_sent")).toMatchObject(
      expect.arrayContaining(ids.map((id) => expect.objectContaining({ entityId: id }))),
    );
  });

  it("an unchanged retry after a lost send reuses its key and is delivered once", async () => {
    const { loc, resend, second, mine } = await lostSendThen(async () => {});
    expect(second).toEqual({ sent: 1, failed: 0 });
    expect(resend.refused).toBe(0);
    expect(mine).toHaveLength(1); // the provider replayed the first send
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(2);
    expect(await sendLowRatingAlerts({ email: resend, baseUrl: BASE, now: NOW })).toEqual({ sent: 0, failed: 0 });
  });

  it("keeps the same email when a review poll only changes the order the reviews are read in", async () => {
    const { loc, ids, resend, second, mine } = await lostSendThen(async (_loc, ids) => {
      // pollReviews sets fetched_at on every review it sees; read order follows it
      await db
        .update(s.reviews)
        .set({ fetchedAt: new Date(NOW.getTime() + HOUR) })
        .where(eq(s.reviews.id, ids[0]));
      await db.update(s.reviews).set({ fetchedAt: NOW }).where(eq(s.reviews.id, ids[1]));
    });
    expect(second).toEqual({ sent: 1, failed: 0 });
    expect(resend.refused).toBe(0);
    expect(mine).toHaveLength(1);
    expect(mine[0].text).toContain("- 1-star review\n- 2-star review");
    expect(await audit(loc, "low_rating_email_sent")).toHaveLength(ids.length);
  });
});

describe("lowRatingIdempotencyKey", () => {
  const loc = randomUUID();
  const ids = Array.from({ length: 30 }, () => randomUUID());
  const m = {
    to: "owner@example.test",
    fromName: "Kindword",
    subject: "2 new low-rated reviews: Test Plumbing",
    text: "text",
    html: "<p>html</p>",
    headers: { "X-A": "1", "X-B": "2" },
  };

  it("is the same for the same reviews in any order, and within Resend's 256-character limit", () => {
    const key = lowRatingIdempotencyKey(loc, ids, m);
    expect(lowRatingIdempotencyKey(loc, [...ids].reverse(), m)).toBe(key);
    expect(lowRatingIdempotencyKey(loc, [...ids, ids[0]], m)).toBe(key);
    expect(lowRatingIdempotencyKey(loc, ids, { ...m, headers: { "X-B": "2", "X-A": "1" } })).toBe(key);
    expect(key).toMatch(new RegExp(`^low-rating/${loc}/[0-9a-f]{64}$`));
    expect(key.length).toBeLessThanOrEqual(256);
  });

  it("differs for any other set of reviews, including sets that start with the same IDs, and per location", () => {
    const sorted = [...ids].sort();
    const keys = new Set([
      lowRatingIdempotencyKey(loc, sorted, m),
      lowRatingIdempotencyKey(loc, sorted.slice(0, 29), m),
      lowRatingIdempotencyKey(loc, sorted.slice(0, 6), m),
      lowRatingIdempotencyKey(loc, sorted.slice(1), m),
      lowRatingIdempotencyKey(randomUUID(), sorted, m),
    ]);
    expect(keys.size).toBe(5);
  });

  it("differs when anything Resend compares for a repeated key changes", () => {
    const key = lowRatingIdempotencyKey(loc, ids, m);
    const changed = [
      { ...m, to: "other@example.test" },
      { ...m, fromName: "Kindword Ops" },
      { ...m, subject: "2 new low-rated reviews: Renamed Plumbing" },
      { ...m, text: "text." },
      { ...m, html: "<p>html.</p>" },
      { ...m, headers: { "X-A": "1" } },
    ].map((x) => lowRatingIdempotencyKey(loc, ids, x));
    expect(new Set([key, ...changed]).size).toBe(changed.length + 1);
  });

  it("does not put the recipient or the email's wording in the key itself", () => {
    const key = lowRatingIdempotencyKey(loc, ids, m);
    expect(key).not.toMatch(/example|Plumbing|html|@/i);
  });
});

describe("owner emails when the database pool times out (D-11)", () => {
  const poolGone = () => {
    const spy = vi
      .spyOn(db, "transaction")
      .mockRejectedValue(new Error("timeout exceeded when trying to connect") as never);
    onTestFinished(() => spy.mockRestore());
    return spy;
  };

  it("the digest run fails at the first location instead of trying every location", async () => {
    const a = await tenant();
    const b = await tenant();
    await draft(a);
    await draft(b);
    const spy = poolGone();
    await expect(sendDailyDigests({ email, baseUrl: BASE, now: NOW })).rejects.toThrow(
      "timeout exceeded when trying to connect",
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(email.sent).toEqual([]);
    // Not recorded as an owner-email failure (that is for the email provider), so no misleading operator alert.
    for (const loc of [a, b]) expect(await audit(loc, "owner_email_failed")).toEqual([]);
    spy.mockRestore();
    await sendDailyDigests({ email, baseUrl: BASE, now: NOW });
    expect(to(email, a)).toHaveLength(1);
    expect(to(email, b)).toHaveLength(1);
  });

  it("the low-rating run fails at the first location instead of trying every location", async () => {
    const a = await tenant();
    const b = await tenant();
    await review(a, { rating: 1 });
    await review(b, { rating: 2 });
    const spy = poolGone();
    await expect(sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW })).rejects.toThrow(
      "timeout exceeded when trying to connect",
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(email.sent).toEqual([]);
    for (const loc of [a, b]) expect(await audit(loc, "owner_email_failed")).toEqual([]);
    spy.mockRestore();
    await sendLowRatingAlerts({ email, baseUrl: BASE, now: NOW });
    expect(to(email, a)).toHaveLength(1);
    expect(to(email, b)).toHaveLength(1);
  });
});
