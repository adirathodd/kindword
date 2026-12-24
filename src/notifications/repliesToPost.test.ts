// The operator's daily email about replies to post by hand (SPEC FR-15 manual-posting fallback). Runs against the
// Postgres in DATABASE_URL. Fake data only. Other test files may leave replies waiting in the shared database, so the
// tests look only for the businesses they add.
import { and, eq, inArray, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import type { EmailMessage, EmailProvider } from "../email/provider";
import { ResendSendError } from "../email/resend";
import { sendRepliesToPostEmail } from "./repliesToPost";

const BASE = "https://app.example.test";
const OPERATOR = "operator@example.test";
// The audit log is append-only, so each test gets its own December 10, in a random far-off year.
let YEAR = 0;
let NOW = new Date(0);
const dec = (day: number, utcTime: string) => new Date(`${YEAR}-12-${day}T${utcTime}:00Z`);
const ACTION = "operator_replies_to_post_sent";

class FakeEmail implements EmailProvider {
  sent: EmailMessage[] = [];
  failNext = false;
  async send(m: EmailMessage) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("provider down");
    }
    this.sent.push(m);
  }
}

let n = 0;
const businessIds: string[] = [];
async function waiting({ authorized = true, status = "live" as "live" | "paused", replies = 1 } = {}) {
  const name = `Reply Email <Test> ${++n}`;
  const [b] = await db.insert(s.businesses).values({ name, vertical: "roofing", status }).returning();
  businessIds.push(b.id);
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Nutley", reviewLink: "https://g.page/r/t", timezone: "America/New_York" })
    .returning();
  const [session] = await db
    .insert(s.ownerSessions)
    .values({
      locationId: l.id,
      ownerEmail: "o@example.test",
      loginTokenHash: `reply-email-${l.id}`,
      tokenExpiresAt: NOW,
    })
    .returning();
  if (authorized)
    await db.insert(s.ownerAccounts).values({
      businessId: b.id,
      name: "Pat Owner",
      email: `reply-email-${b.id}@example.test`,
      normalizedEmail: `reply-email-${b.id}@example.test`,
      passwordHash: "not-a-real-hash",
      termsVersion: "test",
      termsAcceptedAt: NOW,
      emailVerifiedAt: NOW,
    });
  for (let i = 0; i < replies; i++) {
    const [r] = await db
      .insert(s.reviews)
      .values({
        locationId: l.id,
        googleReviewId: `manual:reply-email-${l.id}-${i}`,
        rating: 4,
        text: "Secret review text",
        reviewerName: "Robin Reviewer",
        fetchedAt: new Date(NOW.getTime() - i * 24 * 60 * 60 * 1000),
      })
      .returning();
    await db.insert(s.replyDrafts).values({
      reviewId: r.id,
      locationId: l.id,
      draftText: "Secret reply text",
      finalText: "Secret reply text",
      status: "approved",
      model: "fake",
      promptVersion: 1,
      approvedSessionId: session.id,
      approvedAt: NOW,
    });
  }
  return { businessId: b.id, locationId: l.id, name };
}
const run = (email: FakeEmail, now = NOW) =>
  sendRepliesToPostEmail({ email, operatorEmail: OPERATOR, baseUrl: BASE, now });
const sendRows = () =>
  db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.action, ACTION), like(s.auditLog.detail, `day=${YEAR}-%`)));

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
});
beforeEach(() => {
  YEAR = 2100 + Math.floor(Math.random() * 7000);
  NOW = dec(10, "13:30"); // 8:30 a.m. Eastern
});
afterEach(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds.splice(0)));
});
afterAll(async () => {
  await db.$client.end();
});

describe("sendRepliesToPostEmail", () => {
  it("names each location with its count, earliest post-by day and link, and no review content", async () => {
    const t = await waiting({ replies: 2 });
    const email = new FakeEmail();
    expect((await run(email)).sent).toBe(1);
    const [m] = email.sent;
    expect(m.to).toBe(OPERATOR);
    // Two replies, the older review read on December 9: 28 full days later is January 6.
    expect(m.text).toContain(
      `- ${t.name} (Nutley): 2 approved replies, post by ${YEAR + 1}-01-06: ${BASE}/operator/businesses/${t.businessId}/locations/${t.locationId}/replies`,
    );
    expect(m.html).toContain(t.name.replace("<Test>", "&lt;Test&gt;"));
    for (const secret of ["Secret", "Robin", "example.test>"]) expect(JSON.stringify(m)).not.toContain(secret);
    expect(await sendRows()).toMatchObject([{ locationId: null, entityId: null, detail: `day=${YEAR}-12-10` }]);
  });

  it("sends at most one a day, also when runs overlap, and again the next day while a reply waits", async () => {
    await waiting();
    const email = new FakeEmail();
    await Promise.all([run(email), run(email), run(email)]);
    await waiting(); // a later approval waits for tomorrow's email
    await run(email, dec(11, "04:30")); // 11:30 p.m. Eastern, still December 10
    expect(email.sent).toHaveLength(1);
    await run(email, dec(11, "12:30")); // 7:30 a.m.
    expect(email.sent).toHaveLength(1);
    await run(email, dec(11, "13:30"));
    expect(email.sent).toHaveLength(2);
    expect(email.sent[1].idempotencyKey).not.toBe(email.sent[0].idempotencyKey);
  });

  it("leaves out a business with no written authorization, one that is not live and one whose Google access was removed", async () => {
    const unauthorized = await waiting({ authorized: false });
    const paused = await waiting({ status: "paused" });
    const removed = await waiting();
    await db.insert(s.oauthTokens).values({
      locationId: removed.locationId,
      encryptedRefreshToken: "x",
      scopes: ["business.manage"],
      status: "refresh_failed",
    });
    const alone = new FakeEmail();
    await run(alone);
    for (const m of alone.sent)
      for (const t of [unauthorized, paused, removed]) expect(m.text).not.toContain(t.businessId);
    const ok = await waiting();
    const email = new FakeEmail();
    await run(email, dec(11, "13:30"));
    expect(email.sent[0].text).toContain(ok.businessId);
    for (const t of [unauthorized, paused, removed]) expect(email.sent[0].text).not.toContain(t.businessId);
  });

  it("records nothing when the send fails, and tries again under the same key", async () => {
    await waiting();
    const email = new FakeEmail();
    email.failNext = true;
    await expect(run(email)).rejects.toThrow("provider down");
    expect(await sendRows()).toEqual([]);
    expect((await run(email, dec(10, "14:30"))).sent).toBe(1);
    expect(email.sent[0].idempotencyKey).toBe(`operator-replies-to-post/${YEAR}-12-10`);
  });

  it("counts the day as sent when Resend says this day's email already went out with other content", async () => {
    await waiting();
    let tries = 0;
    const refusing = (code: string): EmailProvider => ({
      async send() {
        tries++;
        throw new ResendSendError(409, code, true);
      },
    });
    const go = (code: string, now = NOW) =>
      sendRepliesToPostEmail({ email: refusing(code), operatorEmail: OPERATOR, baseUrl: BASE, now });
    await expect(go("concurrent_idempotent_requests")).rejects.toThrow("409"); // still in flight: try again
    expect(await sendRows()).toEqual([]);
    await go("invalid_idempotent_request");
    expect(await sendRows()).toHaveLength(1);
    await go("invalid_idempotent_request", dec(10, "14:30"));
    expect(tries).toBe(2);
  });

  it("sends nothing when no reply is waiting", async () => {
    // Every waiting reply in the shared database is put aside inside a transaction that is rolled back.
    const email = new FakeEmail();
    await db
      .transaction(async (tx) => {
        await tx.update(s.replyDrafts).set({ status: "rejected" }).where(eq(s.replyDrafts.status, "approved"));
        const r = await sendRepliesToPostEmail(
          { email, operatorEmail: OPERATOR, baseUrl: BASE, now: NOW },
          tx as unknown as typeof db,
        );
        expect(r).toEqual({ sent: 0, replies: 0 });
        throw new Error("rollback");
      })
      .catch((e) => expect(String(e)).toContain("rollback"));
    expect(email.sent).toEqual([]);
  });
});
