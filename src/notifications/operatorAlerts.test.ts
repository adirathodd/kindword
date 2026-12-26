// Runs against the Postgres in DATABASE_URL. Fake data only: example.test addresses, made-up IDs.
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import type { EmailMessage, EmailProvider } from "../email/provider";
import { ResendSendError } from "../email/resend";
import { TwilioSendError } from "../sms/twilio";
import { ALERT_ACTIONS, PURGE_REALERT_MS, REVIEW_CHECK_STALE_MS, sendOperatorAlerts } from "./operatorAlerts";
import { purgeExpiredReviews } from "../reviews/purge";
import { recordOwnerEmailFailure, type OwnerEmailKind } from "./sendFailures";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-11-26T15:00:00Z");
const at = (hoursFromNow: number) => new Date(NOW.getTime() + hoursFromNow * HOUR);
const OPERATOR = "operator@example.test";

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
async function location(
  opts: {
    status?: (typeof s.businessStatus.enumValues)[number];
    token?: (typeof s.oauthStatus.enumValues)[number] | null;
    connectedAt?: Date | null;
  } = {},
) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: `Alert Test Plumbing ${n++}`, vertical: "plumbing", status: opts.status ?? "live" })
    .returning();
  businessIds.push(b.id);
  const token = opts.token === undefined ? null : opts.token;
  const [l] = await db
    .insert(s.locations)
    .values({
      businessId: b.id,
      name: "Main St",
      timezone: "America/New_York",
      reviewLink: "https://g.page/r/t",
      googleLocationId: token ? `locations/${n}` : null,
      googleConnectedAt: opts.connectedAt === undefined ? null : opts.connectedAt,
    })
    .returning();
  let tokenId: string | null = null;
  if (token) {
    const [t] = await db
      .insert(s.oauthTokens)
      .values({ locationId: l.id, encryptedRefreshToken: "x", scopes: ["business.manage"], status: token })
      .returning();
    tokenId = t.id;
  }
  return { locationId: l.id, businessName: b.name, tokenId };
}

const audit = (
  locationId: string | null,
  entity: string,
  entityId: string,
  action: string,
  detail: string | null,
  when: Date,
) => db.insert(s.auditLog).values({ locationId, entity, entityId, action, actor: "test", detail, at: when });

const failedSend = (locationId: string | null, channel: "sms" | "email", error: string, when = at(-1)) => {
  const id = randomUUID();
  return audit(locationId, "review_request", id, "failed", `attempt=1;channel=${channel};error=${error}`, when).then(
    () => id,
  );
};
const polled = (locationId: string, when: Date) =>
  audit(locationId, "location", locationId, "reviews_polled", null, when);

const ownerEmailFailed = (locationId: string, kind: OwnerEmailKind, period: string, when: Date, error?: unknown) =>
  recordOwnerEmailFailure({ locationId, kind, period, error: error ?? new Error("provider down"), at: when });

const run = (email: FakeEmail, now = NOW) => sendOperatorAlerts({ email, operatorEmail: OPERATOR, now });
// The purge job's last finished run (job_runs), which the review-content alert reads.
const purgeRan = (when: Date) =>
  db
    .insert(s.jobRuns)
    .values({ name: "purge", lastRunAt: when, lastResult: "ok" })
    .onConflictDoUpdate({ target: s.jobRuns.name, set: { lastRunAt: when, lastResult: "ok" } });

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
});
// Other test files leave audit rows and locations behind in the shared database. Alert everything that exists now,
// at a time after every test's clock, so each test sees only what it seeds.
beforeEach(async () => {
  await run(new FakeEmail(), at(24 * 30));
});
afterAll(async () => {
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
  await db.$client.end();
});

// A claimed request (status sent) for a new customer at the location; `recorded` adds the outcome's "sent" audit row.
async function claimedRequest(locationId: string, sentAt: Date, recorded = false) {
  const [l] = await db.select().from(s.locations).where(eq(s.locations.id, locationId));
  const [c] = await db
    .insert(s.customers)
    .values({
      locationId,
      businessId: l.businessId,
      email: `u${n}@example.test`,
      normalizedEmail: `u${n++}@example.test`,
    })
    .returning();
  const [v] = await db
    .insert(s.visits)
    .values({ customerId: c.id, locationId, visitAt: sentAt, source: "csv", externalVisitId: randomUUID() })
    .returning();
  const [rr] = await db
    .insert(s.reviewRequests)
    .values({ visitId: v.id, scheduledFor: sentAt, sentAt, channel: "email", status: "sent", attempt: 1 })
    .returning();
  if (recorded) await audit(locationId, "review_request", rr.id, "sent", "attempt=1;channel=email", sentAt);
  return { requestId: rr.id, customerId: c.id };
}

describe("unrecorded send outcomes (O-46-1)", () => {
  it("alerts once about a claimed send whose outcome was never written, after 15 minutes", async () => {
    const { locationId } = await location();
    const lost = await claimedRequest(locationId, at(-1));
    await claimedRequest(locationId, at(-1), true); // outcome recorded: fine
    await claimedRequest(locationId, new Date(NOW.getTime() - 5 * 60 * 1000)); // too recent: a run may be mid-send
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, sendUnrecorded: 1 });
    expect(email.sent[0].text).toContain(`request ${lost.requestId}`);
    expect(email.sent[0].text).toContain("may or may not have reached the customer");
    expect(email.sent[0].text).not.toContain("@example.test");
    expect(await run(email)).toMatchObject({ sent: 0 });
  });
});

describe("overdue retention deletions (O-59-1)", () => {
  it("alerts about a business still stored 30 days after offboarding, again after 7 days", async () => {
    const { locationId } = await location({ status: "offboarded" });
    const [l] = await db.select().from(s.locations).where(eq(s.locations.id, locationId));
    // The trigger sets offboarded_at on the status change; move it back past the deadline.
    await db
      .update(s.businesses)
      .set({ offboardedAt: new Date(NOW.getTime() - 31 * 24 * HOUR) })
      .where(eq(s.businesses.id, l.businessId));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, purgeOverdue: 1 });
    expect(email.sent[0].text).toContain(`business ${l.businessId}): offboarded`);
    const mentions = (m?: EmailMessage) => !!m?.text.includes(`business ${l.businessId})`);
    const nextDay = new FakeEmail();
    await run(nextDay, at(24));
    expect(mentions(nextDay.sent[0])).toBe(false);
    const nextWeek = new FakeEmail();
    await run(nextWeek, new Date(NOW.getTime() + PURGE_REALERT_MS + HOUR));
    expect(mentions(nextWeek.sent[0])).toBe(true);
  });

  it("alerts about customers past the 12-month window, counted per location, with no personal data", async () => {
    const { locationId } = await location();
    const old = new Date("2025-11-01T12:00:00Z"); // more than 12 months and 2 days before NOW
    await claimedRequest(locationId, old, true);
    await claimedRequest(locationId, old, true);
    await claimedRequest(locationId, at(-24), true); // recent: kept
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, purgeOverdue: 1 });
    expect(email.sent[0].text).toContain(`location ${locationId}): 2 customers past the 12-month deletion window`);
    expect(email.sent[0].text).not.toContain("@example.test");
  });
});

describe("overdue review-content purge (Google's 30-day limit)", () => {
  it("alerts 29.5 days after a fetch, per location, apart from a customer alert there, with no review text", async () => {
    const { locationId } = await location();
    const review = (daysAgo: number) =>
      db.insert(s.reviews).values({
        locationId,
        googleReviewId: `alert-${randomUUID()}`,
        rating: 5,
        text: "Secret review words",
        reviewerName: "Sam Reviewer",
        fetchedAt: new Date(NOW.getTime() - daysAgo * 24 * HOUR),
      });
    await purgeRan(at(-1)); // a daily purge run after all three passed 29 days
    await review(29.75);
    await review(29.6);
    await review(29); // not yet: the purge deletes it at 29 days, alert from 29.5
    await claimedRequest(locationId, new Date("2025-11-01T12:00:00Z"), true); // also an overdue customer
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, purgeOverdue: 2 });
    const text = email.sent[0].text;
    expect(text).toContain(`location ${locationId}): 2 Google reviews (with their reply drafts) still stored`);
    expect(text).toContain(`location ${locationId}): 1 customer past the 12-month deletion window`);
    expect(text).not.toContain("Secret review words");
    expect(text).not.toContain("Sam Reviewer");
    expect(await run(email, at(1))).toMatchObject({ sent: 0 });
  });
});

// Audit F-121-1: the purge runs once a day (06:30 UTC) and deletes content 29 days after its last fetch, so content
// that stops being refreshed is normally deleted anywhere from 29 to just under 30 days after that fetch.
describe("review-content alert follows the daily purge (audit F-121-1)", () => {
  const RUN = new Date("2026-11-26T06:31:00Z"); // today's purge run finished
  const review = (locationId: string, fetchedAt: Date) =>
    db
      .insert(s.reviews)
      .values({ locationId, googleReviewId: `alert-${randomUUID()}`, rating: 4, text: "t", fetchedAt })
      .returning({ id: s.reviews.id });
  const mentions = (email: FakeEmail, locationId: string) =>
    email.sent.some((m) => m.text.includes(`location ${locationId}): 1 Google review`));

  it("stays quiet about content today's purge was not yet due to delete, which the next run deletes in time", async () => {
    const { locationId } = await location();
    await purgeRan(RUN);
    // 29 days after this fetch is 2026-11-26T08:00Z, after today's run; 29.5 days is 20:00Z.
    const fetchedAt = new Date("2026-10-28T08:00:00Z");
    const [r] = await review(locationId, fetchedAt);
    const email = new FakeEmail();
    await run(email, at(7)); // 22:00Z, 29.58 days after the fetch
    expect(mentions(email, locationId)).toBe(false);
    const next = new Date("2026-11-27T06:30:00Z");
    await purgeExpiredReviews({ now: next });
    expect(await db.select().from(s.reviews).where(eq(s.reviews.id, r.id))).toEqual([]);
    expect(next.getTime() - fetchedAt.getTime()).toBeLessThan(30 * 24 * HOUR); // within Google's limit
  });

  it("alerts about content a purge run after its 29-day mark left in place", async () => {
    const { locationId } = await location();
    await purgeRan(RUN);
    await review(locationId, new Date("2026-10-27T20:00:00Z")); // 29 days passed at 2026-11-25T20:00Z
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1 });
    expect(mentions(email, locationId)).toBe(true);
  });

  it("alerts at 29.5 days when the purge job has stopped running", async () => {
    const { locationId } = await location();
    await purgeRan(new Date(NOW.getTime() - 3 * 24 * HOUR));
    await review(locationId, new Date(NOW.getTime() - 29.6 * 24 * HOUR));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1 });
    expect(mentions(email, locationId)).toBe(true);
  });

  it("alerts at 29.5 days when the purge job has never run", async () => {
    const { locationId } = await location();
    await db.delete(s.jobRuns).where(eq(s.jobRuns.name, "purge"));
    await review(locationId, new Date(NOW.getTime() - 29.6 * 24 * HOUR));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1 });
    expect(mentions(email, locationId)).toBe(true);
  });
});

describe("nothing to report", () => {
  it("sends nothing and records nothing", async () => {
    const email = new FakeEmail();
    expect(await run(email)).toEqual({
      sent: 0,
      sendFailed: 0,
      tokenExpired: 0,
      reviewCheckStale: 0,
      ownerEmailFailed: 0,
      confirmationFailed: 0,
      sendUnrecorded: 0,
      purgeOverdue: 0,
      replyBlocked: 0,
    });
    expect(email.sent).toEqual([]);
  });
});

describe("failed sends", () => {
  it("emails the operator once, grouped per location, with codes and counts and no personal data", async () => {
    const { locationId, businessName } = await location();
    const a = await failedSend(locationId, "sms", "provider_rejected");
    const b = await failedSend(locationId, "sms", "provider_rejected");
    const c = await failedSend(locationId, "email", "outcome_unknown");
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, sendFailed: 3 });
    expect(email.sent).toHaveLength(1);
    const m = email.sent[0];
    expect(m.to).toBe(OPERATOR);
    expect(m.subject).toContain("3 review request sends failed");
    expect(m.text).toContain(`${businessName} (Main St, location ${locationId})`);
    expect(m.text).toContain("2 sends (text, refused by the provider)");
    expect(m.text).toContain("1 send (email, outcome unknown");
    expect(m.html).toContain("<ul>");
    expect(m.idempotencyKey).toMatch(/^operator-alert\/[0-9a-f]{64}$/);
    for (const body of [m.text, m.html, m.subject]) expect(body).not.toMatch(/@|\+1\d{10}/);

    const rows = await db
      .select({ entityId: s.auditLog.entityId, detail: s.auditLog.detail })
      .from(s.auditLog)
      .where(and(eq(s.auditLog.action, ALERT_ACTIONS.send_failed), inArray(s.auditLog.entityId, [a, b, c])));
    expect(rows).toHaveLength(3);

    expect(await run(email, at(1))).toMatchObject({ sent: 0 }); // each failure is reported once
    expect(email.sent).toHaveLength(1);
  });

  it("reports a later failure in a new email", async () => {
    const { locationId } = await location();
    await failedSend(locationId, "sms", "outcome_unknown");
    const email = new FakeEmail();
    await run(email);
    await failedSend(locationId, "email", "provider_rejected", at(0.5));
    expect(await run(email, at(1))).toMatchObject({ sent: 1, sendFailed: 1 });
    expect(email.sent[1].text).toContain("1 send (email, refused by the provider)");
    expect(email.sent[1].idempotencyKey).not.toBe(email.sent[0].idempotencyKey);
  });

  it("still reports a failure whose location was deleted, and skips offboarded businesses", async () => {
    const off = await location({ status: "offboarded" });
    await failedSend(off.locationId, "sms", "provider_rejected");
    await failedSend(randomUUID(), "sms", "provider_rejected"); // location row gone
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, sendFailed: 1 });
    expect(email.sent[0].text).toContain("Unknown business (unknown location");
    expect(email.sent[0].text).not.toContain(off.businessName);
  });

  it("records nothing when the email provider fails, and retries with the same idempotency key", async () => {
    const { locationId } = await location();
    await failedSend(locationId, "sms", "provider_rejected");
    const email = new FakeEmail();
    email.failNext = 1;
    await expect(run(email)).rejects.toThrow("provider down");
    expect(await run(email, at(0.25))).toMatchObject({ sent: 1, sendFailed: 1 });
    expect(email.sent).toHaveLength(1);
    const again = new FakeEmail();
    // Other test files share the database, so only this failure's absence is checked.
    expect(await run(again, at(0.5))).toMatchObject({ sendFailed: 0 });
  });

  it("counts the alert as sent when its first try went out but the answer was lost", async () => {
    const { locationId } = await location();
    const id = await failedSend(locationId, "sms", "provider_rejected");
    const alerted = () =>
      db
        .select({ id: s.auditLog.id })
        .from(s.auditLog)
        .where(and(eq(s.auditLog.action, ALERT_ACTIONS.send_failed), eq(s.auditLog.entityId, id)));
    // Like Resend: the first try is accepted but times out; the same key with another body (the time has moved) is a 409.
    const accepted = new Map<string, string>();
    const resend: EmailProvider = {
      async send(m) {
        const first = accepted.get(m.idempotencyKey!);
        if (first === undefined) {
          accepted.set(m.idempotencyKey!, m.text);
          throw new ResendSendError(0, "timeout", true);
        }
        if (first !== m.text) throw new ResendSendError(409, "invalid_idempotent_request", true);
      },
    };
    const go = (now: Date) => sendOperatorAlerts({ email: resend, operatorEmail: OPERATOR, now });
    await expect(go(NOW)).rejects.toThrow("timeout"); // unknown outcome: nothing recorded, tried again
    expect(await alerted()).toHaveLength(0);
    await go(at(1));
    expect(await alerted()).toHaveLength(1);
    expect(accepted.size).toBe(1);

    const later = new FakeEmail(); // a day on Resend has forgotten the key: a second copy would go out
    expect(await run(later, at(25))).toMatchObject({ sendFailed: 0 });
  });

  it("sends one email when two runs overlap", async () => {
    const { locationId } = await location();
    await failedSend(locationId, "email", "provider_rejected");
    const email = new FakeEmail();
    const results = await Promise.all([run(email), run(email)]);
    expect(results.map((r) => r.sent).sort()).toEqual([0, 1]);
    expect(email.sent).toHaveLength(1);
  });
});

describe("failed owner emails", () => {
  it("reports each location, kind and period once, with attempts and codes and no personal data", async () => {
    const { locationId, businessName } = await location();
    await ownerEmailFailed(locationId, "digest", "2026-11-26", at(-3));
    await ownerEmailFailed(locationId, "digest", "2026-11-26", at(-2), new TwilioSendError(503, null));
    await ownerEmailFailed(locationId, "digest", "2026-11-26", at(-1));
    await ownerEmailFailed(locationId, "monthly_report", "2026-10", at(-1));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, ownerEmailFailed: 2 });
    const m = email.sent[0];
    expect(m.subject).toContain("2 owner emails failed");
    expect(m.text).toContain(
      `${businessName} (Main St, location ${locationId}): daily digest for 2026-11-26, 3 failed attempts (Error, sms_status_503)`,
    );
    expect(m.text).toContain("monthly report for 2026-10, 1 failed attempt (Error)");
    expect(m.text).toContain("later failures for the same month are not reported again");
    for (const body of [m.text, m.html, m.subject]) expect(body).not.toMatch(/@|\+1\d{10}/);

    const rows = await db
      .select({ detail: s.auditLog.detail, entityId: s.auditLog.entityId })
      .from(s.auditLog)
      .where(and(eq(s.auditLog.locationId, locationId), eq(s.auditLog.action, ALERT_ACTIONS.owner_email_failed)));
    expect(rows.map((r) => r.detail).sort()).toEqual([
      "kind=digest;period=2026-11-26",
      "kind=monthly_report;period=2026-10",
    ]);
    expect(rows.every((r) => r.entityId === locationId)).toBe(true);

    // The digest keeps failing on later runs that day: not reported again. The next day's failure is.
    await ownerEmailFailed(locationId, "digest", "2026-11-26", at(0.5));
    expect(await run(email, at(1))).toMatchObject({ sent: 0 });
    await ownerEmailFailed(locationId, "digest", "2026-11-27", at(20));
    expect(await run(email, at(21))).toMatchObject({ sent: 1, ownerEmailFailed: 1 });
    expect(email.sent[1].text).toContain("daily digest for 2026-11-27, 1 failed attempt");
  });

  it("keeps kinds and locations apart, and a period that is a prefix of another does not hide it", async () => {
    const a = await location();
    const b = await location();
    await ownerEmailFailed(a.locationId, "low_rating", "2026-11-26", at(-1));
    const email = new FakeEmail();
    await run(email);
    await ownerEmailFailed(a.locationId, "digest", "2026-11-26", at(-0.5)); // same day, other kind
    await ownerEmailFailed(b.locationId, "low_rating", "2026-11-26", at(-0.5)); // same kind and day, other location
    await ownerEmailFailed(a.locationId, "monthly_report", "2026-1", at(-0.5));
    await run(email, at(0.25));
    await ownerEmailFailed(a.locationId, "monthly_report", "2026-11", at(0.5)); // "2026-1" alerted; this is not it
    expect(await run(email, at(1))).toMatchObject({ sent: 1, ownerEmailFailed: 1 });
    expect(email.sent[0].text).toContain("low-rating email for 2026-11-26");
    expect(email.sent[1].text).toContain("3 new problems"); // a's digest, b's low-rating email, a's "2026-1" report
    expect(email.sent[2].text).toContain("monthly report for 2026-11,");
    expect(new Set(email.sent.map((m) => m.idempotencyKey)).size).toBe(3);
  });

  it("skips offboarded businesses and still reports a location that was deleted", async () => {
    const off = await location({ status: "offboarded" });
    await ownerEmailFailed(off.locationId, "digest", "2026-11-26", at(-1));
    await ownerEmailFailed(randomUUID(), "digest", "2026-11-26", at(-1));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, ownerEmailFailed: 1 });
    expect(email.sent[0].text).toContain("Unknown business (unknown location");
    expect(email.sent[0].text).not.toContain(off.businessName);
  });

  it("records nothing when the alert email fails, and reports it on the next run", async () => {
    const { locationId } = await location();
    await ownerEmailFailed(locationId, "digest", "2026-11-26", at(-1));
    const email = new FakeEmail();
    email.failNext = 1;
    await expect(run(email)).rejects.toThrow("provider down");
    expect(await run(email, at(0.25))).toMatchObject({ sent: 1, ownerEmailFailed: 1 });
  });
});

// An opt-out whose one confirmation the optout-confirmations job gave up on (src/optout/confirmations.ts).
let confirmationN = 0;
async function expiredConfirmation(locationId: string | null, attempts = 2, status = "expired") {
  const address = `+1201555${String(1000 + (confirmationN++ % 9000)).padStart(4, "0")}`;
  const [sup] = await db
    .insert(s.suppressionList)
    .values({ locationId, channel: "sms", address: `${address}-${randomUUID()}`, source: "test" })
    .returning();
  await db
    .insert(s.optOutConfirmations)
    .values({ suppressionId: sup.id, locationId, fromNumber: "+12015550100", status, attempts });
}

describe("failed opt-out confirmations", () => {
  it("reports each failure once, with the code, the opt-out kept, and no phone number", async () => {
    const { locationId, businessName } = await location();
    await expiredConfirmation(locationId, 3);
    await expiredConfirmation(null, 1); // texted a number no location uses
    await expiredConfirmation(locationId, 1, "sent"); // sent: not a failure
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, confirmationFailed: 2 });
    const m = email.sent[0];
    expect(m.subject).toContain("2 opt-out confirmation texts failed");
    expect(m.text).toContain(
      `${businessName} (Main St, location ${locationId}): confirmation not confirmed sent within 5 minutes (3 attempts)`,
    );
    expect(m.text).toContain("No location on record: confirmation not confirmed sent within 5 minutes (1 attempt)");
    expect(m.text).toContain("The opt-out is recorded and honored");
    for (const body of [m.text, m.html, m.subject]) expect(body).not.toMatch(/@|\+1\d{10}/);
    expect(await run(email, at(1))).toMatchObject({ sent: 0 });

    await expiredConfirmation(locationId);
    expect(await run(email, at(2))).toMatchObject({ sent: 1, confirmationFailed: 1 });
  });

  it("skips offboarded businesses", async () => {
    const off = await location({ status: "offboarded" });
    await expiredConfirmation(off.locationId);
    expect(await run(new FakeEmail())).toMatchObject({ sent: 0 });
  });
});

describe("expired Google access", () => {
  it("alerts once per failure, and again after a reconnect fails", async () => {
    const { locationId, tokenId, businessName } = await location({ token: "refresh_failed" });
    await audit(locationId, "location", locationId, "review_poll_failed", "code=token_revoked", at(-2));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, tokenExpired: 1, reviewCheckStale: 0 });
    expect(email.sent[0].subject).toContain("Google access stopped working for 1 location");
    expect(email.sent[0].text).toContain(`${businessName} (Main St, location ${locationId}): Google refused`);
    expect(await run(email, at(1))).toMatchObject({ sent: 0 });

    // The owner reconnects (same row back to active), then Google refuses again.
    await db.update(s.oauthTokens).set({ status: "active" }).where(eq(s.oauthTokens.id, tokenId!));
    await polled(locationId, at(2));
    await db.update(s.oauthTokens).set({ status: "refresh_failed" }).where(eq(s.oauthTokens.id, tokenId!));
    await audit(locationId, "location", locationId, "review_poll_failed", "code=token_revoked", at(2.5));
    expect(await run(email, at(3))).toMatchObject({ sent: 1, tokenExpired: 1 });
  });

  it("ignores revoked tokens, active tokens and offboarded businesses", async () => {
    const revoked = await location({ token: "revoked" });
    await audit(revoked.locationId, "location", revoked.locationId, "review_poll_failed", "code=token_revoked", at(-2));
    const off = await location({ token: "refresh_failed", status: "offboarded" });
    await audit(off.locationId, "location", off.locationId, "review_poll_failed", "code=token_revoked", at(-2));
    const ok = await location({ token: "active" });
    await polled(ok.locationId, at(-0.25));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 0 });
  });
});

describe("review check not run in 3 hours", () => {
  it("alerts when the last successful check is over 3 hours old, once per stale period", async () => {
    const { locationId } = await location({ token: "active", connectedAt: at(-48) });
    await polled(locationId, at(-3.5));
    // A failed poll is not a check that ran successfully.
    await audit(locationId, "location", locationId, "review_poll_failed", "code=unavailable", at(-0.25));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, reviewCheckStale: 1 });
    expect(email.sent[0].subject).toContain("Review check has not run in 3 hours for 1 location");
    expect(email.sent[0].text).toContain("last successful check 3 hours ago");
    expect(await run(email, at(5))).toMatchObject({ sent: 0 });

    // Polling recovers, then stops again: a new stale period, a new alert.
    await polled(locationId, at(6));
    expect(await run(email, at(8))).toMatchObject({ sent: 0 });
    expect(await run(email, at(6 + REVIEW_CHECK_STALE_MS / HOUR))).toMatchObject({ sent: 1, reviewCheckStale: 1 });
  });

  it("does not alert while checks are recent", async () => {
    const { locationId } = await location({ token: "active", connectedAt: at(-48) });
    await polled(locationId, at(-2.9));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 0 });
  });

  it("counts a location never checked from when Google was connected", async () => {
    const fresh = await location({ token: "active", connectedAt: at(-1) });
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 0 });
    expect(await run(email, at(2.5))).toMatchObject({ sent: 1, reviewCheckStale: 1 });
    expect(email.sent[0].text).toContain(`location ${fresh.locationId}): never checked successfully`);
  });

  it("leaves out locations without Google, with a failed or revoked token, or offboarded", async () => {
    await location({ connectedAt: at(-48) });
    await location({ token: "revoked", connectedAt: at(-48) });
    await location({ token: "active", connectedAt: at(-48), status: "offboarded" });
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 0 });
  });

  it("combines every kind of new problem in one email", async () => {
    const stale = await location({ token: "active", connectedAt: at(-10) });
    const expired = await location({ token: "refresh_failed" });
    await audit(expired.locationId, "location", expired.locationId, "review_poll_failed", "code=token_revoked", at(-1));
    await failedSend(stale.locationId, "sms", "provider_opted_out");
    await ownerEmailFailed(stale.locationId, "digest", "2026-11-26", at(-1));
    await expiredConfirmation(expired.locationId);
    const email = new FakeEmail();
    expect(await run(email)).toEqual({
      sent: 1,
      sendFailed: 1,
      tokenExpired: 1,
      reviewCheckStale: 1,
      ownerEmailFailed: 1,
      confirmationFailed: 1,
      sendUnrecorded: 0,
      purgeOverdue: 0,
      replyBlocked: 0,
    });
    expect(email.sent[0].text).toContain("5 new problems for Kindword");
    expect(email.sent[0].text).toContain("customer had opted out at the provider");
  });
});

describe("approved replies Google refuses (D-21)", () => {
  async function reply(locationId: string, code: string, when: Date) {
    const [r] = await db
      .insert(s.reviews)
      .values({ locationId, googleReviewId: `blocked-${randomUUID()}`, rating: 5, text: "Secret review" })
      .returning();
    const [session] = await db
      .insert(s.ownerSessions)
      .values({ locationId, ownerEmail: "o@example.test", loginTokenHash: randomUUID(), tokenExpiresAt: when })
      .returning();
    const [d] = await db
      .insert(s.replyDrafts)
      .values({
        reviewId: r.id,
        locationId,
        draftText: "Secret reply",
        status: "approved",
        model: "fake",
        promptVersion: 1,
        approvedAt: when,
        approvedSessionId: session.id,
      })
      .returning();
    await audit(locationId, "reply_draft", d.id, "reply_post_failed", `code=${code}`, when);
    return d.id;
  }

  it("emails the operator once per location, and again only after a reply went through in between", async () => {
    const l = await location();
    await reply(l.locationId, "timeout", at(-5)); // not about access: on the dashboard only
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 0 });

    const first = await reply(l.locationId, "no_access", at(-4));
    await reply(l.locationId, "no_access", at(-3));
    expect(await run(email)).toMatchObject({ sent: 1, replyBlocked: 1 });
    expect(email.sent[0].text).toContain("2 approved replies not posted");
    expect(email.sent[0].text).not.toMatch(/Secret/);

    // The same replies fail again, and a new one fails in the same outage: no new email.
    await audit(l.locationId, "reply_draft", first, "reply_post_failed", "code=no_access", at(1));
    await reply(l.locationId, "no_access", at(1));
    expect(await run(email, at(2))).toMatchObject({ sent: 0 });

    await audit(l.locationId, "reply_draft", randomUUID(), "reply_posted", null, at(3));
    expect(await run(email, at(4))).toMatchObject({ sent: 1, replyBlocked: 1 }); // the one never reported
    await reply(l.locationId, "not_found", at(5));
    expect(await run(email, at(6))).toMatchObject({ sent: 0 });
  });

  // Audit F-187-2: only a post through Google shows that access came back.
  it("does not email again after a reply the operator recorded as posted by hand, but does after one we posted", async () => {
    const l = await location();
    await reply(l.locationId, "no_access", at(-4));
    const email = new FakeEmail();
    expect(await run(email)).toMatchObject({ sent: 1, replyBlocked: 1 });
    await audit(l.locationId, "reply_draft", randomUUID(), "reply_posted", "via=manual", at(1));
    await reply(l.locationId, "no_access", at(2));
    expect(await run(email, at(3))).toMatchObject({ sent: 0 });

    await audit(l.locationId, "reply_draft", randomUUID(), "reply_posted", "via=poll", at(4)); // reached Google
    await reply(l.locationId, "no_access", at(5));
    expect(await run(email, at(6))).toMatchObject({ sent: 1 });
  });
});
