// Runs against the Postgres in DATABASE_URL. Fake data only: 555-01xx numbers, example.test emails. No live sends.
import { and, eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { GET as clickGET, HEAD as clickHEAD } from "../app/r/[id]/route";
import { GET as unsubGET, POST as unsubPOST } from "../app/u/[token]/route";
import { db } from "../db/client";
import { ResendEmail } from "../email/resend";
import * as s from "../db/schema";
import type { EmailMessage, EmailProvider } from "../email/provider";
import type { InboundSms, SmsProvider } from "../sms/provider";
import { optOutEmail, unsubscribeToken } from "../optout/optout";
import { TwilioSms } from "../sms/twilio";
import {
  applyPendingReceipts,
  handleReceipt,
  purgePendingReceipts,
  PENDING_RECEIPT_MAX_AGE_MS,
  recordClick,
  runReviewRequestJobs,
  scheduleReminders,
  scheduleReviewRequests,
  sendConfigFromEnv,
  sendDueRequests,
  EMAIL_RETRY_WINDOW_MS,
  type RequestJobOptions,
} from "./requests";

process.env.UNSUBSCRIBE_SECRET ??= "test-only-secret-0123456789abcdef0123";

const PHONE = "+12015550110";
const EMAIL = "pat@example.test";
const NUMBER = "+12015550180";
const BASE = "https://app.example.test";
const config = { baseUrl: BASE, postalAddress: "PO Box 1, Hoboken, NJ 07030" };
const HOUR = 3600_000;
const DAY = 24 * HOUR;

// 10:00 a.m. New York time (EST) on a Monday; requests are due at noon.
const VISIT = new Date("2026-11-23T15:00:00Z");
const DUE = new Date("2026-11-23T17:00:00Z");
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);

class FakeSms implements SmsProvider {
  sent: { from: string; to: string; body: string }[] = [];
  fail = false; // the provider answered and refused the text (SmsProvider contract: refused: true)
  failWith: unknown = null; // any other error, e.g. a timeout after which the text may have gone out
  async parseInbound(): Promise<InboundSms | null> {
    return null;
  }
  async send(from: string, to: string, body: string) {
    if (this.failWith) throw this.failWith;
    // Provider errors can echo the number.
    if (this.fail) throw Object.assign(new Error(`Twilio 21211 invalid 'To' ${to}`), { refused: true });
    this.sent.push({ from, to, body });
    return `SM${this.sent.length}`;
  }
}
class FakeEmail implements EmailProvider {
  sent: EmailMessage[] = [];
  fail = false; // Resend answered and refused the email (refused: true)
  failWith: unknown = null; // any other error, e.g. every attempt timed out
  async send(m: EmailMessage) {
    if (this.failWith) throw this.failWith;
    if (this.fail) throw Object.assign(new Error("resend 422"), { refused: true });
    this.sent.push(m);
    return `em_${this.sent.length}`;
  }
}

let sms: FakeSms;
let email: FakeEmail;
const providers = () => ({ sms, email });
const send = (now: Date, o: RequestJobOptions = {}) => sendDueRequests(providers(), { now, config, ...o });

const businessIds: string[] = [];
async function makeTenant({
  smsNumber = NUMBER as string | null,
  status = "live" as "live" | "onboarding" | "paused" | "offboarded",
} = {}) {
  sms = new FakeSms();
  email = new FakeEmail();
  const [b] = await db.insert(s.businesses).values({ name: "Acme Plumbing", vertical: "plumbing", status }).returning();
  businessIds.push(b.id);
  const [l] = await db
    .insert(s.locations)
    .values({
      businessId: b.id,
      name: "Main",
      timezone: "America/New_York",
      reviewLink: "https://g.page/r/acme/review",
      smsNumber,
    })
    .returning();
  const [a] = await db
    .insert(s.consentAttestations)
    .values({ businessId: b.id, signedAt: new Date(), documentRef: "attest.pdf", listDescription: "signed estimates" })
    .returning();
  const customer = async ({
    phone = PHONE as string | null,
    mail = EMAIL as string | null,
    language = null as string | null,
  } = {}) => {
    const [c] = await db
      .insert(s.customers)
      .values({
        locationId: l.id,
        businessId: b.id,
        language,
        phone,
        normalizedPhone: phone,
        email: mail,
        normalizedEmail: mail,
        ...(phone && {
          consentMethod: "signed_estimate" as const,
          consentWordingVersion: "v1",
          consentAt: new Date("2026-11-01T15:00:00Z"),
          consentEvidenceRef: "estimate-0001.pdf",
          attestationId: a.id,
        }),
      })
      .returning();
    return c.id;
  };
  let n = 0;
  const visit = async (customerId: string, visitAt: Date = VISIT) => {
    const [v] = await db
      .insert(s.visits)
      .values({ customerId, locationId: l.id, visitAt, source: "csv", externalVisitId: `v-${++n}` })
      .returning();
    return v.id;
  };
  return { businessId: b.id, locationId: l.id, customer, visit };
}

const requestsOf = (visitId: string) =>
  db.select().from(s.reviewRequests).where(eq(s.reviewRequests.visitId, visitId)).orderBy(s.reviewRequests.attempt);
const one = async (visitId: string) => {
  const rows = await requestsOf(visitId);
  expect(rows).toHaveLength(1);
  return rows[0];
};

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterEach(async () => {
  // Jobs scan every location, so each test removes its tenant to keep later counts exact.
  if (!businessIds.length) return;
  // Consent evidence has no foreign key (it outlives its business, D-13), so it is removed separately.
  await db.delete(s.consentEvidence).where(inArray(s.consentEvidence.businessId, businessIds));
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds.splice(0)));
});
afterAll(() => db.$client.end());

describe("scheduling (FR-5)", () => {
  it("schedules an SMS 2 hours after the visit and sends it when due", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    expect(await scheduleReviewRequests({ now: VISIT })).toEqual({ scheduled: 1, skipped: {} });
    const rr = await one(v);
    expect(rr).toMatchObject({ channel: "sms", attempt: 1, status: "scheduled", scheduledFor: DUE });

    expect(await send(plus(DUE, -60_000))).toMatchObject({ sent: 0 }); // not yet due
    expect(await send(DUE)).toMatchObject({ sent: 1, failed: 0 });
    expect(sms.sent).toEqual([{ from: NUMBER, to: PHONE, body: expect.stringContaining(`${BASE}/r/${rr.id}`) }]);
    expect(sms.sent[0].body).toMatch(/^Acme Plumbing: .*Reply STOP to opt out\.$/);
    expect(await one(v)).toMatchObject({ status: "sent", sentAt: DUE, providerMessageId: "SM1" });
  });

  it("moves a request that would land after 8 p.m. to 9 a.m. the next day", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer(), new Date("2026-11-24T00:30:00Z")); // 7:30 p.m. EST
    await scheduleReviewRequests({ now: VISIT });
    expect((await one(v)).scheduledFor).toEqual(new Date("2026-11-24T14:00:00Z"));
  });

  it("uses a configured delay", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT, delayMs: 4 * HOUR });
    expect((await one(v)).scheduledFor).toEqual(plus(VISIT, 4 * HOUR));
  });

  it("schedules a visit imported late for now, not in the past", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    const now = plus(VISIT, 5 * HOUR);
    await scheduleReviewRequests({ now });
    expect((await one(v)).scheduledFor).toEqual(now);
  });

  it("skips a visit that cannot be asked within 72 hours as stale", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer(), plus(VISIT, -4 * DAY));
    expect(await scheduleReviewRequests({ now: VISIT })).toEqual({ scheduled: 0, skipped: { stale: 1 } });
    expect(await one(v)).toMatchObject({ status: "skipped", skipReason: "stale" });
  });

  it("creates exactly one request per visit however often it runs", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await Promise.all([scheduleReviewRequests({ now: VISIT }), scheduleReviewRequests({ now: VISIT })]);
    await scheduleReviewRequests({ now: VISIT });
    await one(v);
  });

  it("asks every customer whatever the visit (no filtering, FR-10)", async () => {
    const t = await makeTenant();
    const visits = [
      await t.visit(await t.customer()),
      await t.visit(await t.customer({ phone: "+12015550111", mail: null })),
      await t.visit(await t.customer({ phone: null, mail: "sam@example.test" })),
    ];
    expect((await scheduleReviewRequests({ now: VISIT })).scheduled).toBe(3);
    for (const v of visits) expect((await one(v)).status).toBe("scheduled");
  });
});

describe("channel (FR-6)", () => {
  it("emails a customer with no phone, with a working unsubscribe link and postal address", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer({ phone: null }));
    await scheduleReviewRequests({ now: VISIT });
    expect((await one(v)).channel).toBe("email");
    await send(DUE);
    expect(sms.sent).toEqual([]);
    expect(email.sent).toHaveLength(1);
    const m = email.sent[0];
    expect(m).toMatchObject({ to: EMAIL, fromName: "Acme Plumbing" });
    expect(m.text).toContain(`${BASE}/r/${(await one(v)).id}`);
    expect(m.text).toContain(config.postalAddress);
    expect((await one(v)).providerMessageId).toBe("em_1");
    expect(m.idempotencyKey).toBe(`review-request/${(await one(v)).id}`);

    const token = /\/u\/([A-Za-z0-9_-]+)/.exec(m.text)![1];
    const res = await unsubPOST(new Request(`${BASE}/u/${token}`, { method: "POST" }), ctx({ token }));
    expect(res.status).toBe(200);
    const sup = await db
      .select()
      .from(s.suppressionList)
      .where(and(eq(s.suppressionList.channel, "email"), eq(s.suppressionList.address, EMAIL)));
    expect(sup.map((r) => r.locationId).sort()).toEqual([t.locationId, null].sort());
    await db.delete(s.suppressionList).where(eq(s.suppressionList.address, EMAIL));
  });

  it("emails a customer with phone and email while the location has no texting number (10DLC pending)", async () => {
    const t = await makeTenant({ smsNumber: null });
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    expect((await one(v)).channel).toBe("email");
  });

  it("holds a phone-only request until the location can text, then lets it go stale", async () => {
    const t = await makeTenant({ smsNumber: null });
    const v = await t.visit(await t.customer({ mail: null }));
    await scheduleReviewRequests({ now: VISIT });
    expect(await send(DUE)).toMatchObject({ waiting: 1, sent: 0 });
    expect((await one(v)).status).toBe("scheduled");
    expect(await send(plus(VISIT, 73 * HOUR))).toMatchObject({ skipped: { stale: 1 } });
    expect(await one(v)).toMatchObject({ status: "skipped", skipReason: "stale" });
  });

  it("sends emails with no Twilio account configured, and holds texts instead of emailing them (D-12)", async () => {
    const t = await makeTenant();
    const texted = await t.visit(await t.customer({ mail: null }));
    const emailed = await t.visit(await t.customer({ phone: null, mail: "other@example.com" }));
    const both = await t.visit(await t.customer({ phone: "+12015550999", mail: "both@example.com" }));
    await scheduleReviewRequests({ now: VISIT });
    expect((await one(both)).channel).toBe("sms"); // a consented phone is texted, never emailed instead
    expect(await sendDueRequests({ sms: null, email }, { now: DUE, config })).toMatchObject({ sent: 1, waiting: 2 });
    expect(email.sent.map((m) => m.to)).toEqual(["other@example.com"]);
    expect((await one(emailed)).status).toBe("sent");
    for (const v of [texted, both]) expect(await one(v)).toMatchObject({ status: "scheduled", sentAt: null });
    expect(await send(DUE)).toMatchObject({ sent: 2 }); // once Twilio is configured, the held texts go out
    expect(sms.sent).toHaveLength(2);
  });

  it("falls back to email when the text fails, and never sends on both channels", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    sms.fail = true;
    expect(await send(DUE)).toMatchObject({ sent: 0, failed: 1 });
    const [failed, fallback] = await requestsOf(v).then((r) => r.sort((a) => (a.channel === "sms" ? -1 : 1)));
    expect(failed).toMatchObject({ channel: "sms", status: "failed", sentAt: null });
    expect(fallback).toMatchObject({ channel: "email", attempt: 1, status: "scheduled" });

    expect(await send(plus(DUE, 60_000))).toMatchObject({ sent: 1 });
    expect(sms.sent).toEqual([]);
    expect(email.sent).toHaveLength(1);
    expect(await send(plus(DUE, 120_000))).toMatchObject({ sent: 0, failed: 0 });
  });

  // FR-6 "one channel per request, never both": a timeout or lost connection may come after the provider took the
  // text, so the request is marked failed but never sent again by email.
  it.each([
    ["a timeout", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
    ["a network error", new TypeError("fetch failed")],
    ["an ambiguous provider error", Object.assign(new Error("Twilio send failed: status=500"), { refused: false })],
  ])("does not fall back to email after %s (the text may have gone out)", async (_label, error) => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    sms.failWith = error;
    expect(await send(DUE)).toMatchObject({ sent: 0, failed: 1 });
    expect(await send(plus(DUE, 60_000))).toMatchObject({ sent: 0, failed: 0 });
    expect(email.sent).toEqual([]);
    expect((await one(v)).status).toBe("failed");
    const [log] = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.locationId, t.locationId), eq(s.auditLog.action, "failed")));
    expect(log.detail).toBe("attempt=1;channel=sms;error=outcome_unknown");
    expect((await one(v)).outcomeUnknown).toBe(true);
  });

  // FR-8: never message an opted-out phone or email; suppression applies to provider callbacks and future imports.
  it("records a provider opt-out (Twilio 21610) and sends nothing else, not even the email fallback", async () => {
    const t = await makeTenant();
    const c = await t.customer();
    const v = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    sms.failWith = Object.assign(new Error("Twilio send failed: status=400 code=21610"), {
      refused: true,
      recipientOptedOut: true,
    });
    await send(DUE);
    await send(plus(DUE, 60_000));
    expect(email.sent).toEqual([]);
    expect(await one(v)).toMatchObject({ channel: "sms", status: "failed" });
    const rows = await db.select().from(s.suppressionList).where(eq(s.suppressionList.address, PHONE));
    expect(rows.map((r) => r.locationId).sort()).toEqual([t.locationId, null].sort());
    const [cust] = await db.select().from(s.customers).where(eq(s.customers.id, c));
    expect(cust.optedOutAt).not.toBeNull();
    // A later visit is not asked either.
    const v2 = await t.visit(c, plus(VISIT, 100 * DAY));
    await scheduleReviewRequests({ now: plus(VISIT, 100 * DAY) });
    expect(await one(v2)).toMatchObject({ status: "skipped", skipReason: "opted_out" });
    await db.delete(s.suppressionList).where(eq(s.suppressionList.address, PHONE));
  });

  it("marks a failed text with no email as failed, with nothing else sent", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer({ mail: null }));
    await scheduleReviewRequests({ now: VISIT });
    sms.fail = true;
    await send(DUE);
    expect(await one(v)).toMatchObject({ status: "failed" });
  });

  it("writes Spanish when the customer's language is Spanish", async () => {
    const t = await makeTenant();
    await t.visit(await t.customer({ language: "es" }));
    await scheduleReviewRequests({ now: VISIT });
    await send(DUE);
    expect(sms.sent[0].body).toMatch(/reseña en Google/);
    expect(sms.sent[0].body).toMatch(/Reply STOP to opt out\.$/);
  });
});

describe("send-time checks", () => {
  it("re-checks suppression at send time (FR-5, FR-8)", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    await db.insert(s.suppressionList).values({ locationId: null, channel: "sms", address: PHONE, source: "test" });
    try {
      expect(await send(DUE)).toMatchObject({ sent: 0, skipped: { opted_out: 1 } });
      expect(await one(v)).toMatchObject({ status: "skipped", skipReason: "opted_out" });
      expect(sms.sent).toEqual([]);
    } finally {
      await db.delete(s.suppressionList).where(eq(s.suppressionList.address, PHONE));
    }
  });

  it("skips an opted-out customer at scheduling, even when only their other address was suppressed", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await db
      .insert(s.suppressionList)
      .values({ locationId: t.locationId, channel: "email", address: EMAIL, source: "test" });
    expect(await scheduleReviewRequests({ now: VISIT })).toEqual({ scheduled: 0, skipped: { opted_out: 1 } });
    expect((await one(v)).skipReason).toBe("opted_out");
  });

  it("skips a customer flagged opted out", async () => {
    const t = await makeTenant();
    const c = await t.customer();
    await db.update(s.customers).set({ optedOutAt: new Date() }).where(eq(s.customers.id, c));
    await t.visit(c);
    expect((await scheduleReviewRequests({ now: VISIT })).skipped).toEqual({ opted_out: 1 });
  });

  it("sends nothing for a business that is not live", async () => {
    for (const [i, status] of (["onboarding", "paused", "offboarded"] as const).entries()) {
      const t = await makeTenant({ status, smsNumber: `+1201555019${i}` });
      const v = await t.visit(await t.customer());
      await scheduleReviewRequests({ now: VISIT });
      expect(await send(DUE)).toMatchObject({ sent: 0, waiting: 1 });
      expect((await one(v)).status).toBe("scheduled");
      expect(sms.sent).toEqual([]);
      await db.delete(s.businesses).where(eq(s.businesses.id, t.businessId)); // keep the next iteration's counts exact
    }
  });

  it("defers a request picked up after 8 p.m. to 9 a.m. the next day", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    const late = new Date("2026-11-24T01:30:00Z"); // 8:30 p.m. EST
    expect(await send(late)).toMatchObject({ sent: 0, deferred: 1 });
    expect(await one(v)).toMatchObject({ status: "scheduled", scheduledFor: new Date("2026-11-24T14:00:00Z") });
    expect(await send(new Date("2026-11-24T14:00:00Z"))).toMatchObject({ sent: 1 });
  });

  it("skips a request that cannot go out within 72 hours of the visit", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    expect(await send(plus(VISIT, 72 * HOUR + 60_000))).toMatchObject({ skipped: { stale: 1 } });
    expect(await one(v)).toMatchObject({ skipReason: "stale" });
  });

  it("never sends one request twice, even with concurrent runs", async () => {
    const t = await makeTenant();
    await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    const results = await Promise.all([send(DUE), send(DUE), send(DUE)]);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(1);
    await send(plus(DUE, HOUR));
    expect(sms.sent).toHaveLength(1);
  });

  it("refuses to run without its settings and claims nothing", async () => {
    expect(() => sendConfigFromEnv({ MAIL_POSTAL_ADDRESS: "x", UNSUBSCRIBE_SECRET: "x".repeat(32) })).toThrow(
      /APP_BASE_URL/,
    );
    expect(() =>
      sendConfigFromEnv({ APP_BASE_URL: "ftp://x", MAIL_POSTAL_ADDRESS: "x", UNSUBSCRIBE_SECRET: "x".repeat(32) }),
    ).toThrow(/APP_BASE_URL/);
    expect(() => sendConfigFromEnv({ APP_BASE_URL: BASE, UNSUBSCRIBE_SECRET: "x".repeat(32) })).toThrow(
      /MAIL_POSTAL_ADDRESS/,
    );
    expect(() =>
      sendConfigFromEnv({ APP_BASE_URL: BASE, MAIL_POSTAL_ADDRESS: "x", UNSUBSCRIBE_SECRET: "short" }),
    ).toThrow(/UNSUBSCRIBE_SECRET/);
    expect(
      sendConfigFromEnv({
        APP_BASE_URL: `${BASE}/`,
        MAIL_POSTAL_ADDRESS: " PO Box 1 ",
        UNSUBSCRIBE_SECRET: "x".repeat(32),
      }),
    ).toEqual({
      baseUrl: BASE,
      postalAddress: "PO Box 1",
    });

    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    const saved = process.env.APP_BASE_URL;
    delete process.env.APP_BASE_URL;
    try {
      await expect(sendDueRequests(providers(), { now: DUE })).rejects.toThrow(/APP_BASE_URL/);
    } finally {
      if (saved !== undefined) process.env.APP_BASE_URL = saved;
    }
    expect((await one(v)).status).toBe("scheduled");
  });
});

// The real Twilio adapter against a fake Twilio API: which of its errors may fall back to email (FR-6, FR-8).
// F-12-2, F-12-3: a Resend outage or a long rate limit defers the email to a later run instead of failing it for
// good. Uses the real Resend adapter over a fake fetch (no network), so the adapter's own error flags are exercised.
describe("email retry across runs (F-12-2, F-12-3)", () => {
  const MIN = 60_000;
  type Reply = "ok" | "down" | "timeout" | "refused" | { retryAfterS: number };
  function resend(replies: Reply[] | (() => Reply)) {
    const keys: string[] = []; // Idempotency-Key of every HTTP call
    let delivered = 0;
    const next = () => (typeof replies === "function" ? replies() : (replies.shift() ?? "ok"));
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      keys.push(new Headers(init?.headers).get("idempotency-key")!);
      const r = next();
      const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
      if (r === "ok") return res(200, { id: `em_${++delivered}` });
      if (r === "down") return res(503, { name: "internal_server_error" });
      if (r === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (r === "refused") return res(422, { name: "validation_error" });
      return res(429, { name: "rate_limit_exceeded" }, { "retry-after": String(r.retryAfterS) });
    }) as typeof fetch;
    const adapter = new ResendEmail(
      { apiKey: "re_test_0123456789abcdef", fromAddress: "requests@mail.example.test" },
      { fetchImpl, sleep: async () => {} },
    );
    return { adapter, keys, delivered: () => delivered };
  }
  const sendWith = (adapter: ResendEmail, now: Date) => sendDueRequests({ sms, email: adapter }, { now, config });
  const auditOf = (id: string) =>
    db.select().from(s.auditLog).where(eq(s.auditLog.entityId, id)).orderBy(s.auditLog.at);
  const emailOnly = async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer({ phone: null }));
    await scheduleReviewRequests({ now: VISIT });
    return { t, v };
  };

  it("defers an email through an outage longer than the adapter's retries, then sends it once under one key", async () => {
    const { v } = await emailOnly();
    const r = resend(["down", "down", "down"]); // all three in-adapter attempts in the first run
    expect(await sendWith(r.adapter, DUE)).toMatchObject({ sent: 0, failed: 0, retrying: 1 });
    const row = await one(v);
    expect(row).toMatchObject({ status: "scheduled", sentAt: null, sendAttempts: 1, outcomeUnknown: false });
    expect(row.scheduledFor).toEqual(plus(DUE, 15 * MIN));
    expect(row.maybeSentAt).toEqual(DUE); // a 503 may have been accepted
    expect(sms.sent).toHaveLength(0); // never falls back to the other channel

    // While it waits, its link works (it may have gone out) and it counts as asked (FR-7, FR-9).
    const head = await clickHEAD(new Request(`${BASE}/r/${row.id}`, { method: "HEAD" }), ctx({ id: row.id }));
    expect(head.status).toBe(302);

    expect(await sendWith(r.adapter, plus(DUE, 10 * MIN))).toMatchObject({ sent: 0, retrying: 0 }); // not due yet
    expect(await sendWith(r.adapter, plus(DUE, 15 * MIN))).toMatchObject({ sent: 1 });
    expect(await one(v)).toMatchObject({ status: "sent", sendAttempts: 2, providerMessageId: "em_1" });
    expect(r.delivered()).toBe(1);
    expect(new Set(r.keys)).toEqual(new Set([`review-request/${row.id}`])); // same key on every call
    expect(await sendWith(r.adapter, plus(DUE, DAY))).toMatchObject({ sent: 0, retrying: 0 }); // nothing left
    expect((await auditOf(row.id)).map((a) => a.action)).toEqual(["scheduled", "retry_scheduled", "sent"]);
  });

  it("stops after 5 sends and marks the email failed with an unknown outcome", async () => {
    const { v } = await emailOnly();
    const r = resend(() => "timeout");
    let now = DUE;
    for (let i = 1; i <= 4; i++) {
      expect(await sendWith(r.adapter, now)).toMatchObject({ retrying: 1 });
      now = (await one(v)).scheduledFor;
    }
    expect(now).toEqual(plus(DUE, (15 + 30 + 60 + 120) * MIN));
    expect(await sendWith(r.adapter, now)).toMatchObject({ retrying: 0, failed: 1 });
    expect(await one(v)).toMatchObject({ status: "failed", sendAttempts: 5, outcomeUnknown: true, maybeSentAt: DUE });
    expect(r.keys).toHaveLength(15); // 5 sends x 3 adapter attempts, all one key
    expect(new Set(r.keys).size).toBe(1);
    expect(await sendWith(r.adapter, plus(now, DAY))).toMatchObject({ failed: 0, retrying: 0 });
  });

  it("honors a Retry-After longer than the adapter will sleep by deferring the row (F-12-3)", async () => {
    const { v } = await emailOnly();
    const r = resend([{ retryAfterS: 2 * 3600 }]);
    expect(await sendWith(r.adapter, DUE)).toMatchObject({ retrying: 1 });
    expect(r.keys).toHaveLength(1); // no early retry inside the adapter
    const row = await one(v);
    expect(row.scheduledFor).toEqual(plus(DUE, 2 * HOUR));
    expect(row.maybeSentAt).toBeNull(); // a 429 was definitely not sent
    expect(await sendWith(r.adapter, plus(DUE, HOUR))).toMatchObject({ sent: 0 });
    expect(await sendWith(r.adapter, plus(DUE, 2 * HOUR))).toMatchObject({ sent: 1 });
    expect(r.delivered()).toBe(1);
  });

  it("fails a rate-limited email as definitely not sent once its retries run out", async () => {
    const { v } = await emailOnly();
    const r = resend(() => ({ retryAfterS: 60 }));
    let now = DUE;
    for (let i = 0; i < 5; i++) {
      await sendWith(r.adapter, now);
      now = (await one(v)).scheduledFor;
    }
    expect(await one(v)).toMatchObject({ status: "failed", outcomeUnknown: false, maybeSentAt: null });
    const { id } = await one(v);
    expect((await clickGET(new Request(`${BASE}/r/${id}`), ctx({ id }))).status).toBe(404);
  });

  it("keeps the retry inside the 9 a.m. to 8 p.m. window", async () => {
    const { v } = await emailOnly();
    const r = resend(["down", "down", "down"]);
    const evening = new Date("2026-11-24T00:50:00Z"); // 7:50 p.m. New York
    expect(await sendWith(r.adapter, evening)).toMatchObject({ retrying: 1 });
    expect((await one(v)).scheduledFor).toEqual(new Date("2026-11-24T14:00:00Z")); // 9 a.m. next day
  });

  it("does not retry after Resend's idempotency key may have expired; fails as outcome unknown instead", async () => {
    const { t, v } = await emailOnly();
    const r = resend(["timeout", "timeout", "timeout"]);
    await sendWith(r.adapter, DUE);
    await db.update(s.businesses).set({ status: "paused" }).where(eq(s.businesses.id, t.businessId));
    expect(await sendWith(r.adapter, plus(DUE, HOUR))).toMatchObject({ waiting: 1 });
    await db.update(s.businesses).set({ status: "live" }).where(eq(s.businesses.id, t.businessId));
    const late = plus(DUE, EMAIL_RETRY_WINDOW_MS + MIN);
    expect(await sendWith(r.adapter, late)).toMatchObject({ sent: 0, failed: 1 });
    expect(await one(v)).toMatchObject({ status: "failed", outcomeUnknown: true });
    expect(r.keys).toHaveLength(3); // nothing called after the first run
  });

  it("keeps a refused email final, with no retry", async () => {
    const { v } = await emailOnly();
    const r = resend(["refused"]);
    expect(await sendWith(r.adapter, DUE)).toMatchObject({ failed: 1, retrying: 0 });
    expect(await one(v)).toMatchObject({ status: "failed", outcomeUnknown: false, sendAttempts: 1 });
    expect(r.keys).toHaveLength(1);
  });

  it("does not retry a text (Twilio has no idempotency key)", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    sms.failWith = Object.assign(new Error("Twilio send failed: status=503"), { retryable: true });
    expect(await send(DUE)).toMatchObject({ failed: 1, retrying: 0 });
    expect(await one(v)).toMatchObject({ status: "failed", outcomeUnknown: true });
  });
});

describe("Twilio adapter errors (FR-6, FR-8)", () => {
  const twilio = (respond: () => Response | Promise<Response>) => {
    let calls = 0;
    const sms = new TwilioSms(
      { accountSid: "AC" + "0".repeat(32), authToken: "t", webhookUrl: `${BASE}/api/sms/inbound` },
      (async () => {
        calls++;
        return respond();
      }) as unknown as typeof fetch,
      { sleep: async () => {} },
    );
    return { sms, calls: () => calls };
  };
  const run = async (sms: SmsProvider) => {
    await sendDueRequests({ sms, email }, { now: DUE, config });
    await sendDueRequests({ sms, email }, { now: plus(DUE, 60_000), config });
  };

  it("falls back to email when Twilio refuses the text (21211 invalid number)", async () => {
    const t = await makeTenant();
    await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    await run(twilio(() => new Response(JSON.stringify({ code: 21211 }), { status: 400 })).sms);
    expect(email.sent).toHaveLength(1);
  });

  it("does not fall back to email when the Twilio call times out", async () => {
    const t = await makeTenant();
    await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    const tw = twilio(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    await run(tw.sms);
    expect(tw.calls()).toBe(1);
    expect(email.sent).toEqual([]);
  });

  it("does not fall back to email on a Twilio 500, which may come after the text was queued", async () => {
    const t = await makeTenant();
    await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    await run(twilio(() => new Response(JSON.stringify({ code: 20500 }), { status: 500 })).sms);
    expect(email.sent).toEqual([]);
  });

  it("records the opt-out and sends no email when Twilio has the recipient opted out (21610)", async () => {
    const t = await makeTenant();
    await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    await run(twilio(() => new Response(JSON.stringify({ code: 21610 }), { status: 400 })).sms);
    expect(email.sent).toEqual([]);
    const rows = await db.select().from(s.suppressionList).where(eq(s.suppressionList.address, PHONE));
    expect(rows).toHaveLength(2);
    await db.delete(s.suppressionList).where(eq(s.suppressionList.address, PHONE));
  });
});

describe("batching (FR-5, FR-10)", () => {
  it("does not let 200 due requests of a business that is not live starve a live business's request", async () => {
    const held = await makeTenant({ status: "onboarding", smsNumber: "+12015550189" });
    const rows = await db
      .insert(s.customers)
      .values(
        Array.from({ length: 200 }, (_, i) => ({
          locationId: held.locationId,
          businessId: held.businessId,
          email: `c${i}@example.test`,
          normalizedEmail: `c${i}@example.test`,
        })),
      )
      .returning({ id: s.customers.id });
    await db.insert(s.visits).values(
      rows.map((c, i) => ({
        customerId: c.id,
        locationId: held.locationId,
        visitAt: plus(VISIT, -60_000), // due first
        source: "csv" as const,
        externalVisitId: `held-${i}`,
      })),
    );
    const live = await makeTenant(); // replaces the shared fakes
    const v = await live.visit(await live.customer({ mail: null }));
    await scheduleReviewRequests({ now: VISIT }); // the 200 held visits (one batch)
    await scheduleReviewRequests({ now: VISIT }); // the live one
    expect(await send(DUE)).toMatchObject({ sent: 1 });
    expect(await one(v)).toMatchObject({ status: "sent" });
    expect(sms.sent).toHaveLength(1);
  }, 30_000);
});

describe("90-day rule (FR-9)", () => {
  it("does not ask the same customer again within 90 days at a location", async () => {
    const t = await makeTenant();
    const c = await t.customer();
    const first = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    await send(DUE);
    const second = await t.visit(c, plus(VISIT, 30 * DAY));
    expect(await scheduleReviewRequests({ now: plus(VISIT, 30 * DAY) })).toEqual({
      scheduled: 0,
      skipped: { duplicate: 1 },
    });
    expect((await one(second)).skipReason).toBe("duplicate");
    expect((await one(first)).status).toBe("sent");
  });

  it("asks again after 90 days", async () => {
    const t = await makeTenant();
    const c = await t.customer();
    await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    await send(DUE);
    const later = plus(VISIT, 91 * DAY);
    const v = await t.visit(c, later);
    await scheduleReviewRequests({ now: later });
    expect((await one(v)).status).toBe("scheduled");
  });

  it("counts a request that is still due, so two visits the same week get one request", async () => {
    const t = await makeTenant();
    const c = await t.customer();
    await t.visit(c);
    const v2 = await t.visit(c, plus(VISIT, HOUR));
    expect(await scheduleReviewRequests({ now: VISIT })).toEqual({ scheduled: 1, skipped: { duplicate: 1 } });
    expect((await one(v2)).skipReason).toBe("duplicate");
  });

  // F-12-4: a send that may have gone out counts as asked, so the customer is not asked again within 90 days.
  it.each([
    ["an SMS that timed out", "sms"],
    ["an email that timed out on every attempt", "email"],
  ] as const)("counts %s (outcome unknown)", async (_label, ch) => {
    const t = await makeTenant();
    const c = await t.customer(ch === "email" ? { phone: null } : {});
    const first = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (ch === "sms") sms.failWith = timeout;
    else email.failWith = timeout;
    expect(await send(DUE)).toMatchObject({ sent: 0, failed: 1 });
    expect(await one(first)).toMatchObject({ channel: ch, status: "failed", outcomeUnknown: true });

    const later = plus(VISIT, 30 * DAY);
    const second = await t.visit(c, later);
    expect(await scheduleReviewRequests({ now: later })).toEqual({ scheduled: 0, skipped: { duplicate: 1 } });
    expect((await one(second)).skipReason).toBe("duplicate");
  });

  // O-43-1: a send with an unknown outcome is dated by when it may have reached the customer (maybe_sent_at), not by
  // when it was due. Here the text went out 2 days late (for example the business went live late), then timed out.
  it("dates an unknown-outcome send by when it went out, not when it was due", async () => {
    const t = await makeTenant();
    const c = await t.customer({ mail: null });
    const first = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    const late = plus(DUE, 2 * DAY); // noon in New York, still inside the 72-hour stale limit
    sms.failWith = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(await send(late)).toMatchObject({ sent: 0, failed: 1 });
    expect(await one(first)).toMatchObject({ status: "failed", outcomeUnknown: true, maybeSentAt: late });
    sms.failWith = null;

    // Due 89 days after the send went out (91 days after it was due): still within 90 days, so not asked.
    const v89 = await t.visit(c, plus(VISIT, 2 * DAY + 89 * DAY));
    expect(await scheduleReviewRequests({ now: plus(VISIT, 2 * DAY + 89 * DAY) })).toEqual({
      scheduled: 0,
      skipped: { duplicate: 1 },
    });
    expect((await one(v89)).skipReason).toBe("duplicate");

    // Due 91 days after the send went out: asked as usual.
    const v91 = await t.visit(c, plus(VISIT, 2 * DAY + 91 * DAY));
    await scheduleReviewRequests({ now: plus(VISIT, 2 * DAY + 91 * DAY) });
    expect((await one(v91)).status).toBe("scheduled");
  });

  // O-43-1: an email retried through an outage may have reached the customer at its first send (maybe_sent_at), even
  // though it is marked sent at its last one, so the window runs from the first send. The scheduler only schedules
  // forward from now, so in production this lower bound is a safeguard; the test reaches it by scheduling an older
  // visit with an earlier `now`.
  it("counts an email retried through an outage from its first possible send", async () => {
    const t = await makeTenant();
    const c = await t.customer({ phone: null });
    const first = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    email.failWith = Object.assign(new Error("resend 503"), { retryable: true }); // may have been accepted
    expect(await send(DUE)).toMatchObject({ retrying: 1 });
    email.failWith = null;
    const retryAt = (await one(first)).scheduledFor;
    expect(await send(retryAt)).toMatchObject({ sent: 1 });
    expect(await one(first)).toMatchObject({ status: "sent", sentAt: retryAt, maybeSentAt: DUE });

    // An older visit, due 90 days minus 5 minutes before the first send (but more than 90 days before the last).
    const dueEarlier = plus(DUE, -90 * DAY + 5 * 60_000);
    const earlier = await t.visit(c, plus(dueEarlier, -2 * HOUR));
    await scheduleReviewRequests({ now: plus(dueEarlier, -2 * HOUR) });
    expect(await one(earlier)).toMatchObject({ status: "skipped", skipReason: "duplicate" });
  });

  // A-82-1: the last send of an email retried through an outage can go out after the retry was due (sends run every
  // 15 minutes). If that send's outcome is unknown, the request counts until 90 days after it went out, not 90 days
  // after it was due.
  it("counts an email whose last retry had an unknown outcome until 90 days after that retry went out", async () => {
    const t = await makeTenant();
    const c = await t.customer({ phone: null });
    const first = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    email.failWith = Object.assign(new Error("resend 503"), { retryable: true });
    expect(await send(DUE)).toMatchObject({ retrying: 1 });
    const retryAt = (await one(first)).scheduledFor;
    const wentOut = plus(retryAt, 14 * 60_000); // the next run, 14 minutes after the retry was due
    email.failWith = new DOMException("The operation was aborted due to timeout", "TimeoutError"); // final
    expect(await send(wentOut)).toMatchObject({ failed: 1 });
    expect(await one(first)).toMatchObject({
      status: "failed",
      outcomeUnknown: true,
      maybeSentAt: DUE,
      sentAt: null,
      scheduledFor: wentOut,
    });
    email.failWith = null;

    // Due 90 days after the retry was due plus 10 minutes: still 4 minutes inside 90 days of when it went out.
    const dueLater = plus(retryAt, 90 * DAY + 10 * 60_000);
    const later = await t.visit(c, plus(dueLater, -2 * HOUR));
    await scheduleReviewRequests({ now: plus(dueLater, -2 * HOUR) });
    expect(await one(later)).toMatchObject({ status: "skipped", skipReason: "duplicate" });

    // Due just after 90 days from when it went out: asked as usual.
    const dueAfter = plus(wentOut, 90 * DAY + 60_000);
    const after = await t.visit(c, plus(dueAfter, -2 * HOUR));
    await scheduleReviewRequests({ now: plus(dueAfter, -2 * HOUR) });
    expect((await one(after)).status).toBe("scheduled");
  });

  // A-82-1: a refused last retry did not reach the customer, so the request keeps the earlier dates.
  it("keeps the due time of a refused last retry after an earlier send that may have gone out", async () => {
    const t = await makeTenant();
    const c = await t.customer({ phone: null });
    const first = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    email.failWith = Object.assign(new Error("resend 503"), { retryable: true });
    await send(DUE);
    email.failWith = null;
    const retryAt = (await one(first)).scheduledFor;
    email.fail = true;
    expect(await send(plus(retryAt, 14 * 60_000))).toMatchObject({ failed: 1 });
    expect(await one(first)).toMatchObject({
      status: "failed",
      outcomeUnknown: true,
      maybeSentAt: DUE,
      scheduledFor: retryAt,
    });
  });

  it("does not count an email the provider refused", async () => {
    const t = await makeTenant();
    const c = await t.customer({ phone: null });
    const first = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    email.fail = true;
    await send(DUE);
    expect(await one(first)).toMatchObject({ status: "failed", outcomeUnknown: false });
    const later = plus(VISIT, 30 * DAY);
    const second = await t.visit(c, later);
    await scheduleReviewRequests({ now: later });
    expect((await one(second)).status).toBe("scheduled");
  });

  it("does not count a skipped or failed request", async () => {
    const t = await makeTenant();
    const c = await t.customer({ mail: null });
    const old = await t.visit(c, plus(VISIT, -5 * DAY)); // stale
    await scheduleReviewRequests({ now: VISIT });
    expect((await one(old)).skipReason).toBe("stale");
    const v = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    expect((await one(v)).status).toBe("scheduled");
  });

  // F-7-4 (decided 2026-11-26): a duplicate skip is final; the customer's next visit is asked as usual.
  it("keeps a duplicate skip when the request it duplicated fails, and asks the next visit", async () => {
    const t = await makeTenant();
    const c = await t.customer({ mail: null });
    const first = await t.visit(c);
    const second = await t.visit(c, plus(VISIT, HOUR));
    expect(await scheduleReviewRequests({ now: VISIT })).toEqual({ scheduled: 1, skipped: { duplicate: 1 } });
    sms.fail = true;
    await send(DUE);
    expect(await one(first)).toMatchObject({ status: "failed", outcomeUnknown: false });
    sms.fail = false;
    const later = plus(VISIT, 30 * DAY);
    const third = await t.visit(c, later);
    expect(await scheduleReviewRequests({ now: later })).toEqual({ scheduled: 1, skipped: {} });
    expect((await one(second)).skipReason).toBe("duplicate");
    expect((await one(third)).status).toBe("scheduled");
  });

  // T-82-1 (FR-9, decided 2026-11-27): a request that may have reached the customer still counts if it is later
  // skipped. Here the first email send gets a 503 (it may have been accepted), the customer unsubscribes, and the retry
  // is skipped as opted_out. Today an opted-out customer's next visit is skipped as opted_out before the 90-day check
  // runs (FR-8), so this only matters once an opt-out can end (for example a future re-subscribe). The test clears the
  // opt-out (suppression rows and the customer's opted_out_at) to stand in for that, and checks the 90-day rule still
  // sees the skipped request.
  it("counts a request that may have gone out even after its retry is skipped as opted out", async () => {
    // Its own address: the unsubscribe is also platform-wide, which the tenant cleanup does not remove.
    const mail = "unsubscribed-t82@example.test";
    const dropOptOut = () => db.delete(s.suppressionList).where(eq(s.suppressionList.address, mail));
    await dropOptOut(); // in case a killed earlier run left it behind
    onTestFinished(() => dropOptOut().then(() => {}));
    const t = await makeTenant();
    const c = await t.customer({ phone: null, mail });
    const first = await t.visit(c);
    await scheduleReviewRequests({ now: VISIT });
    email.failWith = Object.assign(new Error("resend 503"), { retryable: true }); // may have been accepted
    expect(await send(DUE)).toMatchObject({ retrying: 1 });
    email.failWith = null;
    const retryAt = (await one(first)).scheduledFor;
    expect(await optOutEmail(unsubscribeToken(t.locationId, mail))).toBe("opted_out"); // the email's /u link
    expect(await send(retryAt)).toMatchObject({ sent: 0, skipped: { opted_out: 1 } });
    expect(await one(first)).toMatchObject({ status: "skipped", skipReason: "opted_out", maybeSentAt: DUE });
    expect(email.sent).toHaveLength(0);

    // While the opt-out stands, the next visit is skipped as opted_out (FR-8 comes first).
    const v30 = await t.visit(c, plus(VISIT, 30 * DAY));
    await scheduleReviewRequests({ now: plus(VISIT, 30 * DAY) });
    expect(await one(v30)).toMatchObject({ status: "skipped", skipReason: "opted_out" });

    // Once the opt-out is gone, a visit due 90 days minus 10 minutes after the first possible send is a duplicate.
    await dropOptOut();
    await db.update(s.customers).set({ optedOutAt: null }).where(eq(s.customers.id, c));
    const dueInside = plus(DUE, 90 * DAY - 10 * 60_000);
    const inside = await t.visit(c, plus(dueInside, -2 * HOUR));
    expect(await scheduleReviewRequests({ now: plus(dueInside, -2 * HOUR) })).toEqual({
      scheduled: 0,
      skipped: { duplicate: 1 },
    });
    expect(await one(inside)).toMatchObject({ status: "skipped", skipReason: "duplicate" });

    // Due more than 90 days after both the first send and the skipped retry: asked as usual.
    const dueAfter = plus(retryAt, 90 * DAY + 60_000);
    const after = await t.visit(c, plus(dueAfter, -2 * HOUR));
    await scheduleReviewRequests({ now: plus(dueAfter, -2 * HOUR) });
    expect((await one(after)).status).toBe("scheduled");
  });

  it("applies per location: the same phone at another business is asked", async () => {
    const a = await makeTenant();
    await a.visit(await a.customer());
    const b = await makeTenant({ smsNumber: "+12015550181" });
    const vb = await b.visit(await b.customer());
    expect((await scheduleReviewRequests({ now: VISIT })).scheduled).toBe(2);
    expect((await one(vb)).status).toBe("scheduled");
  });
});

// F-7-5: a location time zone Intl rejects throws in window.ts. It must not stop any other tenant's requests.
describe("a location with a bad stored time zone", () => {
  const BAD = "America/New_Yrok";
  // The locations_timezone_valid trigger now rejects BAD, so these tests bypass it to stand in for a row stored
  // before the trigger existed.
  const storeBadZone = (locationId: string) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`alter table locations disable trigger locations_timezone_valid`);
      await tx.update(s.locations).set({ timezone: BAD }).where(eq(s.locations.id, locationId));
      await tx.execute(sql`alter table locations enable trigger locations_timezone_valid`);
    });

  it("does not stop another location's request from being scheduled", async () => {
    const bad = await makeTenant({ smsNumber: "+12015550182" });
    await storeBadZone(bad.locationId);
    const vBad = await bad.visit(await bad.customer());
    const good = await makeTenant();
    const vGood = await good.visit(await good.customer());
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await scheduleReviewRequests({ now: VISIT })).toEqual({ scheduled: 1, skipped: {}, errors: 1 });
      expect(spy.mock.calls.flat().join(" ")).not.toContain(PHONE);
    } finally {
      spy.mockRestore();
    }
    expect(await requestsOf(vBad)).toEqual([]); // retried on the next run
    expect((await one(vGood)).status).toBe("scheduled");
  });

  it("does not stop another location's request from being sent, and leaves its own row scheduled", async () => {
    const bad = await makeTenant({ smsNumber: "+12015550182" });
    const vBad = await bad.visit(await bad.customer());
    const good = await makeTenant();
    const vGood = await good.visit(await good.customer());
    await scheduleReviewRequests({ now: VISIT });
    await storeBadZone(bad.locationId);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await send(DUE)).toMatchObject({ sent: 1, failed: 0, errors: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(sms.sent).toHaveLength(1);
    expect((await one(vBad)).status).toBe("scheduled");
    expect((await one(vGood)).status).toBe("sent");
  });

  it("does not stop another location's reminder from being scheduled", async () => {
    const bad = await makeTenant({ smsNumber: "+12015550182" });
    await bad.visit(await bad.customer());
    const good = await makeTenant();
    const vGood = await good.visit(await good.customer());
    await scheduleReviewRequests({ now: VISIT });
    await send(DUE);
    await storeBadZone(bad.locationId);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await scheduleReminders({ now: plus(DUE, 3 * DAY) })).toEqual({ scheduled: 1, errors: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await requestsOf(vGood)).toHaveLength(2);
  });
});

describe("the one reminder (FR-5, Flow 2 step 3)", () => {
  async function sentRequest(customer?: Parameters<Awaited<ReturnType<typeof makeTenant>>["customer"]>[0]) {
    const t = await makeTenant();
    const v = await t.visit(await t.customer(customer));
    await scheduleReviewRequests({ now: VISIT });
    await send(DUE);
    return { t, v };
  }

  it("reminds a non-clicker once, 3 days later, on the same channel", async () => {
    const { v } = await sentRequest();
    expect(await scheduleReminders({ now: plus(DUE, 3 * DAY - 60_000) })).toEqual({ scheduled: 0 });
    expect(await scheduleReminders({ now: plus(DUE, 3 * DAY) })).toEqual({ scheduled: 1 });
    const [, reminder] = await requestsOf(v);
    expect(reminder).toMatchObject({ attempt: 2, channel: "sms", scheduledFor: plus(DUE, 3 * DAY) });

    expect(await send(plus(DUE, 3 * DAY))).toMatchObject({ sent: 1 });
    expect(sms.sent).toHaveLength(2);
    expect(sms.sent[1].body).toMatch(/reminder/);
    expect(sms.sent[1].body).toContain(`${BASE}/r/${reminder.id}`);

    // Nothing after that: never a second reminder, never more than 2 messages per job.
    expect(await scheduleReminders({ now: plus(DUE, 30 * DAY) })).toEqual({ scheduled: 0 });
    await send(plus(DUE, 30 * DAY));
    expect(sms.sent).toHaveLength(2);
    expect(await requestsOf(v)).toHaveLength(2);
  });

  it("works with a shortened delay (Gate 1 test)", async () => {
    await sentRequest();
    const o = { reminderDelayMs: 60_000 };
    expect(await scheduleReminders({ now: plus(DUE, 60_000), ...o })).toEqual({ scheduled: 1 });
    expect(await send(plus(DUE, 60_000), o)).toMatchObject({ sent: 1 });
    expect(sms.sent).toHaveLength(2);
  });

  it("keeps the consent behind each text apart from the customer row, outliving its deletion (D-13)", async () => {
    const { t } = await sentRequest();
    const o = { reminderDelayMs: 60_000 };
    await scheduleReminders({ now: plus(DUE, 60_000), ...o });
    await send(plus(DUE, 60_000), o);
    const ev = () => db.select().from(s.consentEvidence).where(eq(s.consentEvidence.locationId, t.locationId));
    const rows = await ev();
    expect(rows).toHaveLength(1); // one row per location, phone and consent time
    expect(rows[0]).toMatchObject({
      businessId: t.businessId,
      businessName: "Acme Plumbing",
      normalizedPhone: PHONE,
      consentMethod: "signed_estimate",
      consentWordingVersion: "v1",
      consentAt: new Date("2026-11-01T15:00:00Z"),
      evidenceRef: "estimate-0001.pdf",
      source: "csv",
      firstTextAt: DUE,
      lastTextAt: plus(DUE, 60_000), // the reminder moved it forward
    });
    expect(Object.keys(rows[0])).not.toContain("email");
    await db.delete(s.businesses).where(eq(s.businesses.id, t.businessId)); // offboarding purge, customer purge
    expect(await ev()).toHaveLength(1);
  });

  it("records no consent evidence for an email request", async () => {
    const { t } = await sentRequest({ phone: null });
    expect(email.sent).toHaveLength(1);
    expect(
      await db.select().from(s.consentEvidence).where(eq(s.consentEvidence.locationId, t.locationId)),
    ).toHaveLength(0);
  });

  it("sends no reminder to a customer who clicked", async () => {
    const { v } = await sentRequest();
    const [rr] = await requestsOf(v);
    expect(await recordClick(rr.id, plus(DUE, HOUR))).toBe("https://g.page/r/acme/review");
    expect(await scheduleReminders({ now: plus(DUE, 4 * DAY) })).toEqual({ scheduled: 0 });
    expect(await requestsOf(v)).toHaveLength(1);
  });

  it("drops a scheduled reminder if the customer clicks before it goes out", async () => {
    const { v } = await sentRequest();
    await scheduleReminders({ now: plus(DUE, 3 * DAY) });
    const [rr] = await requestsOf(v);
    await recordClick(rr.id, plus(DUE, 3 * DAY));
    expect(await send(plus(DUE, 3 * DAY))).toMatchObject({ sent: 0, skipped: { clicked: 1 } });
    expect((await requestsOf(v))[1]).toMatchObject({ status: "skipped", skipReason: "clicked" });
    expect(sms.sent).toHaveLength(1);
  });

  it("sends no reminder to someone who opted out after the request", async () => {
    const { v } = await sentRequest();
    await scheduleReminders({ now: plus(DUE, 3 * DAY) });
    await db.update(s.customers).set({ optedOutAt: new Date() });
    // (only this test's tenant exists; afterEach removes it)
    expect(await send(plus(DUE, 3 * DAY))).toMatchObject({ skipped: { opted_out: 1 } });
    expect((await requestsOf(v))[1].skipReason).toBe("opted_out");
  });

  it("reminds by email after an SMS failure fell back to email, still at most 2 messages", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    sms.fail = true;
    await send(DUE);
    await send(DUE); // fallback email goes out
    expect(await scheduleReminders({ now: plus(DUE, 3 * DAY) })).toEqual({ scheduled: 1 });
    await send(plus(DUE, 3 * DAY));
    expect(email.sent).toHaveLength(2);
    expect(sms.sent).toHaveLength(0);
    expect((await requestsOf(v)).filter((r) => r.status === "sent")).toHaveLength(2);
  });
});

const ctx = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) }) as never;

describe("redirect link /r/[id]", () => {
  it("counts the first click and redirects to the review form", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    await send(DUE);
    const { id } = await one(v);

    const head = await clickHEAD(new Request(`${BASE}/r/${id}`, { method: "HEAD" }), ctx({ id }));
    expect(head.status).toBe(302);
    expect((await one(v)).clickedAt).toBeNull(); // HEAD probes are not clicks

    const res = await clickGET(new Request(`${BASE}/r/${id}`), ctx({ id }));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://g.page/r/acme/review");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const first = (await one(v)).clickedAt;
    expect(first).not.toBeNull();

    await recordClick(id, plus(DUE, 5 * DAY));
    expect((await one(v)).clickedAt).toEqual(first); // first click kept
  });

  it("returns 404 for unknown, malformed or never-sent IDs", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    const { id } = await one(v); // scheduled, not sent
    for (const bad of [id, "not-a-uuid", "00000000-0000-4000-8000-000000000000"]) {
      expect((await clickGET(new Request(`${BASE}/r/x`), ctx({ id: bad }))).status).toBe(404);
    }
    expect((await one(v)).clickedAt).toBeNull();
  });

  // FR-7, Flow 2: a send that timed out may still have reached the customer (outcome unknown, #43). Its link must
  // open the review form, not a 404, and the click is counted.
  it.each([
    ["sms", "a timeout", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
    ["email", "a lost connection", new TypeError("fetch failed")],
  ] as const)("keeps the %s link working after %s (outcome unknown)", async (ch, _label, error) => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer(ch === "sms" ? {} : { phone: null }));
    await scheduleReviewRequests({ now: VISIT });
    (ch === "sms" ? sms : email).failWith = error;
    expect(await send(DUE)).toMatchObject({ sent: 0, failed: 1 });
    const { id } = await one(v);
    expect(await one(v)).toMatchObject({ channel: ch, status: "failed", outcomeUnknown: true, sentAt: null });

    const head = await clickHEAD(new Request(`${BASE}/r/${id}`, { method: "HEAD" }), ctx({ id }));
    expect(head.status).toBe(302);
    expect((await one(v)).clickedAt).toBeNull();
    const res = await clickGET(new Request(`${BASE}/r/${id}`), ctx({ id }));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://g.page/r/acme/review");
    expect((await one(v)).clickedAt).not.toBeNull();
    // Still one message per job: the click sends nothing and the failed request gets no reminder.
    expect(await scheduleReminders({ now: plus(DUE, 4 * DAY) })).toEqual({ scheduled: 0 });
    expect(await requestsOf(v)).toHaveLength(1);
  });

  it("returns 404 for a send the provider refused (definitely not delivered)", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer({ phone: null }));
    await scheduleReviewRequests({ now: VISIT });
    email.fail = true;
    expect(await send(DUE)).toMatchObject({ sent: 0, failed: 1 });
    const { id } = await one(v);
    expect(await one(v)).toMatchObject({ status: "failed", outcomeUnknown: false });
    expect((await clickGET(new Request(`${BASE}/r/${id}`), ctx({ id }))).status).toBe(404);
    expect((await clickHEAD(new Request(`${BASE}/r/${id}`, { method: "HEAD" }), ctx({ id }))).status).toBe(404);
    expect((await one(v)).clickedAt).toBeNull();
  });
});

describe("unsubscribe page /u/[token]", () => {
  it("GET shows a confirmation form and changes nothing; a bad token is rejected", async () => {
    const res = await unsubGET(new Request(`${BASE}/u/abc`), ctx({ token: "abc" }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<form method="post">');
    expect((await unsubGET(new Request(`${BASE}/u/x`), ctx({ token: "<script>" }))).status).toBe(400);
    expect((await unsubPOST(new Request(`${BASE}/u/x`, { method: "POST" }), ctx({ token: "forged" }))).status).toBe(
      400,
    );
  });
});

describe("end to end", () => {
  it("runReviewRequestJobs schedules, reminds and sends; audit rows hold no contact data", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    const o = { config };
    await runReviewRequestJobs(providers(), { now: VISIT, ...o });
    const r1 = await runReviewRequestJobs(providers(), { now: DUE, ...o });
    expect(r1.sent).toMatchObject({ sent: 1 });
    const r2 = await runReviewRequestJobs(providers(), { now: plus(DUE, 3 * DAY), ...o });
    expect(r2.reminders).toEqual({ scheduled: 1 });
    expect(r2.sent).toMatchObject({ sent: 1 });
    expect(sms.sent).toHaveLength(2);

    const ids = (await requestsOf(v)).map((r) => r.id);
    const audit = await db.select().from(s.auditLog).where(inArray(s.auditLog.entityId, ids));
    expect(audit.map((a) => a.action).sort()).toEqual(["scheduled", "scheduled", "sent", "sent"]);
    const text = JSON.stringify(audit);
    expect(text).not.toContain(PHONE);
    expect(text).not.toContain("5550110");
    expect(text).not.toContain(EMAIL);
  });
});

// O-66-1: Twilio's status callback can arrive before deliver() records the message ID, and Twilio does not retry it.
// The fake below posts the receipt from inside send(), before it returns the SID, so the receipt always wins the race.
describe("receipts that arrive before the send records the message ID (O-66-1)", () => {
  let n = 0;
  class RacingSms extends FakeSms {
    constructor(
      private readonly status: "delivered" | "undelivered",
      readonly sid = `SM-race-${Date.now().toString(36)}-${++n}`,
    ) {
      super();
    }
    async send(from: string, to: string, body: string) {
      this.sent.push({ from, to, body });
      this.early = await handleReceipt("sms", this.sid, this.status, this.status === "delivered" ? null : 30003);
      return this.sid;
    }
    early = "";
  }
  const pending = (id: string) =>
    db.select().from(s.pendingReceipts).where(eq(s.pendingReceipts.providerMessageId, id));

  it("keeps an early 'delivered' receipt and records it once the send has the ID", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    const racing = new RacingSms("delivered");
    sms = racing;
    await send(DUE);
    expect(racing.early).toBe("pending"); // the request had no message ID yet
    const rr = await one(v);
    expect(rr).toMatchObject({ status: "sent", providerMessageId: racing.sid });
    const receipts = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.entityId, rr.id), eq(s.auditLog.action, "delivered")));
    expect(receipts).toHaveLength(1);
    expect(await pending(racing.sid)).toHaveLength(0);
    expect(await applyPendingReceipts("sms", racing.sid)).toBe(0); // nothing left to apply twice
  });

  it("keeps an early 'undelivered' receipt, then sends the request by email (FR-6)", async () => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    const racing = new RacingSms("undelivered");
    sms = racing;
    await send(DUE);
    expect(racing.early).toBe("pending");
    const rows = await db.select().from(s.reviewRequests).where(eq(s.reviewRequests.visitId, v));
    expect(rows.find((r) => r.channel === "sms")).toMatchObject({ status: "failed", sentAt: null });
    expect(rows.find((r) => r.channel === "email")).toMatchObject({ status: "scheduled", attempt: 1 });
    expect(await pending(racing.sid)).toHaveLength(0);
    await send(plus(DUE, 60_000));
    expect(email.sent.map((m) => m.to)).toEqual([EMAIL]); // one email, after the one text that failed
    expect(racing.sent).toHaveLength(1);
  });

  it("a receipt matching nothing stays pending for a day, then the purge job deletes it", async () => {
    const id = `SM-orphan-${Date.now().toString(36)}-${++n}`;
    expect(await handleReceipt("sms", id, "delivered", null)).toBe("pending");
    expect(await handleReceipt("sms", id, "delivered", null)).toBe("pending"); // a repeat adds no row
    expect(await pending(id)).toHaveLength(1);
    const [row] = await pending(id);
    await purgePendingReceipts(new Date(row.receivedAt.getTime() + PENDING_RECEIPT_MAX_AGE_MS - 1000));
    expect(await pending(id)).toHaveLength(1);
    await purgePendingReceipts(new Date(row.receivedAt.getTime() + PENDING_RECEIPT_MAX_AGE_MS + 1000));
    expect(await pending(id)).toHaveLength(0);
  });

  it("refuses empty and oversized IDs without storing anything", async () => {
    expect(await handleReceipt("email", "  ", "delivered", null)).toBe("unknown");
    expect(await handleReceipt("email", "x".repeat(201), "delivered", null)).toBe("unknown");
  });
});

// Audit O-46-1: the database write after a provider call (sent, failed, retry scheduled) can hit a blip. It must not
// abort the rest of the batch, must not leave a refused text recorded as sent (FR-6 email fallback), and a retried
// write must never be applied twice.
describe("a database error after the provider call (O-46-1)", () => {
  type Step = "ok" | "throw" | "commit-then-throw";
  const dbError = () => Object.assign(new Error("Connection terminated unexpectedly"), { name: "DatabaseError" });
  // Plays `plan` against db.transaction calls in order (index 0 is the first row's claim); later calls run normally.
  const failTransactions = (plan: Step[]) => {
    const real = db.transaction.bind(db);
    let n = 0;
    const spy = vi.spyOn(db, "transaction").mockImplementation((async (...args: Parameters<typeof real>) => {
      const step = plan[n++] ?? "ok";
      if (step === "throw") throw dbError();
      const r = await real(...args);
      if (step === "commit-then-throw") throw dbError(); // committed, but the reply was lost
      return r;
    }) as typeof db.transaction);
    onTestFinished(() => spy.mockRestore());
    return spy;
  };
  const actions = (locationId: string, action: string) =>
    db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.locationId, locationId), eq(s.auditLog.action, action)));
  const quietErrors = () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => spy.mockRestore());
    return spy;
  };

  it.each<[string, Step]>([
    ["fails once", "throw"],
    ["commits but loses the reply", "commit-then-throw"],
  ])("records a refused text once and falls back to email when the write %s", async (_label, step) => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    sms.fail = true;
    failTransactions(["ok", step]);
    expect(await send(DUE)).toMatchObject({ sent: 0, failed: 1 });
    const rows = await requestsOf(v);
    expect(rows.map((r) => [r.channel, r.status]).sort()).toEqual([
      ["email", "scheduled"],
      ["sms", "failed"],
    ]);
    expect(await actions(t.locationId, "failed")).toHaveLength(1);
    expect(
      await actions(t.locationId, "scheduled").then((r) => r.filter((x) => x.detail?.includes("fallback"))),
    ).toHaveLength(1);

    expect(await send(plus(DUE, 60_000))).toMatchObject({ sent: 1 });
    expect(email.sent).toHaveLength(1);
    expect(sms.sent).toEqual([]);
  });

  it.each<[string, Step]>([
    ["fails once", "throw"],
    ["commits but loses the reply", "commit-then-throw"],
  ])("records a sent text once with its message ID when the write %s", async (_label, step) => {
    const t = await makeTenant();
    const v = await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    failTransactions(["ok", step]);
    expect(await send(DUE)).toMatchObject({ sent: 1, failed: 0 });
    expect(await one(v)).toMatchObject({ status: "sent", providerMessageId: "SM1" });
    expect(await actions(t.locationId, "sent")).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
  });

  it("schedules an email retry once when the write commits but loses the reply", async () => {
    const t = await makeTenant({ smsNumber: null });
    const v = await t.visit(await t.customer({ phone: null }));
    await scheduleReviewRequests({ now: VISIT });
    email.failWith = Object.assign(new Error("resend 503"), { retryable: true });
    failTransactions(["ok", "commit-then-throw"]);
    expect(await send(DUE)).toMatchObject({ retrying: 1 });
    expect(await one(v)).toMatchObject({ status: "scheduled", sendAttempts: 1, sentAt: null });
    expect(await actions(t.locationId, "retry_scheduled")).toHaveLength(1);
  });

  it("keeps sending the rest of the batch when the write keeps failing, and never sends that row again", async () => {
    const a = await makeTenant();
    const vA = await a.visit(await a.customer());
    const smsA = sms;
    const b = await makeTenant({ smsNumber: "+12015550181" });
    const vB = await b.visit(await b.customer({ phone: "+12015550111", mail: "lee@example.test" }));
    sms = smsA; // one fake for both tenants, so a single run sends both
    await scheduleReviewRequests({ now: VISIT });
    sms.fail = true;
    const errors = quietErrors();
    // First row: its claim, then the failure write and both retries fail. Second row: runs normally.
    failTransactions(["ok", "throw", "throw", "throw"]);
    await expect(send(DUE)).resolves.toMatchObject({ sent: 0, failed: 1, errors: 1 });
    expect(errors.mock.calls.flat().join(" ")).toMatch(
      /send_due_requests_outcome: row failed id=\S+ error=DatabaseError/,
    );
    for (const x of [PHONE, EMAIL, "+12015550111", "lee@example.test"])
      expect(errors.mock.calls.flat().join(" ")).not.toContain(x);

    const [rowsA, rowsB] = await Promise.all([requestsOf(vA), requestsOf(vB)]);
    const stuck = [rowsA, rowsB].find((r) => r.length === 1)!;
    const handled = [rowsA, rowsB].find((r) => r.length === 2)!;
    expect(stuck).toBeDefined();
    expect(handled).toBeDefined();
    expect(stuck[0]).toMatchObject({ channel: "sms", status: "sent" }); // left claimed: no double send
    expect(handled.map((r) => [r.channel, r.status]).sort()).toEqual([
      ["email", "scheduled"],
      ["sms", "failed"],
    ]);

    sms.fail = false;
    await send(plus(DUE, 60_000));
    expect(sms.sent).toEqual([]); // the stuck row is never picked up again
    expect(email.sent).toHaveLength(1); // only the handled row's fallback
  });
});

describe("a database pool timeout (pool-leak follow-up, D-11)", () => {
  // The exact error pg-pool throws when no connection frees up within connectionTimeoutMillis.
  const poolTimeout = () => new Error("timeout exceeded when trying to connect");
  // Lets the first `ok` db.transaction calls run, then times every later one out (the pool is gone).
  const poolGoneAfter = (ok: number) => {
    const real = db.transaction.bind(db);
    let n = 0;
    const spy = vi.spyOn(db, "transaction").mockImplementation((async (...args: Parameters<typeof real>) => {
      if (n++ >= ok) throw poolTimeout();
      return real(...args);
    }) as typeof db.transaction);
    onTestFinished(() => spy.mockRestore());
    return spy;
  };
  const twoDue = async () => {
    const t = await makeTenant();
    const v1 = await t.visit(await t.customer());
    const v2 = await t.visit(await t.customer({ phone: "+12015550111", mail: "lee@example.test" }));
    await scheduleReviewRequests({ now: VISIT });
    return { t, v1, v2 };
  };

  it("fails the send run at the first row instead of trying every row", async () => {
    const { v1, v2 } = await twoDue();
    const spy = poolGoneAfter(0);
    await expect(send(DUE)).rejects.toThrow("timeout exceeded when trying to connect");
    expect(spy).toHaveBeenCalledTimes(1); // the second row is not tried
    expect(sms.sent).toEqual([]);
    spy.mockRestore();
    // Nothing was claimed, so the retried run sends both.
    expect(await send(DUE)).toMatchObject({ sent: 2 });
    expect((await one(v1)).status).toBe("sent");
    expect((await one(v2)).status).toBe("sent");
  });

  it("fails the run when the outcome write times out after a send, and never sends that row again", async () => {
    await twoDue();
    // First row: its claim commits and the text goes out, then the outcome write and both retries time out.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => errors.mockRestore());
    const spy = poolGoneAfter(1);
    await expect(send(DUE)).rejects.toThrow("timeout exceeded when trying to connect");
    expect(spy).toHaveBeenCalledTimes(4); // claim + 3 outcome tries; the second row is not claimed
    expect(sms.sent).toHaveLength(1);
    // The stuck row's ID still reaches the operator log, under its own tag, with no number or text.
    const logged = errors.mock.calls.flat().join(" ");
    expect(logged).toMatch(/send_due_requests_outcome: row failed id=\S+ error=pool_timeout/);
    for (const x of [PHONE, EMAIL, "+12015550111", "lee@example.test"]) expect(logged).not.toContain(x);
    spy.mockRestore();
    expect(await send(plus(DUE, 60_000))).toMatchObject({ sent: 1 }); // only the row never claimed
    expect(sms.sent).toHaveLength(2);
    expect(new Set(sms.sent.map((m) => m.to)).size).toBe(2); // no customer texted twice
  });

  it("fails scheduling at the first visit instead of trying every visit", async () => {
    const t = await makeTenant();
    await t.visit(await t.customer());
    await t.visit(await t.customer({ phone: "+12015550111", mail: "lee@example.test" }));
    const spy = poolGoneAfter(0);
    await expect(scheduleReviewRequests({ now: VISIT })).rejects.toThrow("timeout exceeded when trying to connect");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("still counts any other database error as one failed row and goes on", async () => {
    const { v1, v2 } = await twoDue();
    const real = db.transaction.bind(db);
    let n = 0;
    const spy = vi.spyOn(db, "transaction").mockImplementation((async (...args: Parameters<typeof real>) => {
      if (n++ === 0) throw Object.assign(new Error("Connection terminated unexpectedly"), { name: "DatabaseError" });
      return real(...args);
    }) as typeof db.transaction);
    onTestFinished(() => spy.mockRestore());
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => errors.mockRestore());
    expect(await send(DUE)).toMatchObject({ sent: 1, errors: 1 });
    const statuses = [(await one(v1)).status, (await one(v2)).status].sort();
    expect(statuses).toEqual(["scheduled", "sent"]);
  });
});

// Audit F-158-1: the claim read the business status without a lock, so a pause or offboarding (src/operator/status.ts,
// FOR UPDATE on the business) could commit, and the operator be told sends had stopped, while a claim that had read
// "live" was still open; that claim then committed and the text went out (FR-20 "stop all messages").
describe("a status change while a send is being claimed (FR-20, audit F-158-1)", () => {
  it("sends nothing while a status change holds the business, and nothing after it pauses", async () => {
    const pg = await import("pg");
    const t = await makeTenant();
    await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    const other = new pg.default.Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    onTestFinished(() => other.end());
    // The same lock and write changeBusinessStatus makes, not yet committed.
    await other.query("begin");
    await other.query("select id from businesses where id = $1 for update", [t.businessId]);
    await other.query("update businesses set status = 'paused' where id = $1", [t.businessId]);
    const during = await send(DUE);
    expect(during).toMatchObject({ sent: 0, waiting: 1 });
    await other.query("commit");
    expect(await send(DUE)).toMatchObject({ sent: 0, waiting: 1 });
    expect(sms.sent).toHaveLength(0);
    const [rr] = await db
      .select()
      .from(s.reviewRequests)
      .innerJoin(s.visits, eq(s.visits.id, s.reviewRequests.visitId))
      .where(eq(s.visits.locationId, t.locationId));
    expect(rr.review_requests.status).toBe("scheduled");
  });

  it("makes a pause wait for a claim that already read the business as live", async () => {
    const { changeBusinessStatus } = await import("../operator/status");
    const pg = await import("pg");
    const t = await makeTenant();
    await t.visit(await t.customer());
    await scheduleReviewRequests({ now: VISIT });
    const [loc] = await db.select().from(s.locations).where(eq(s.locations.id, t.locationId));
    // A second connection holds an uncommitted consent_evidence row with the claim's unique key, so the claim stops
    // after it has read the business and before it commits.
    const blocker = new pg.default.Client({ connectionString: process.env.DATABASE_URL });
    await blocker.connect();
    onTestFinished(() => blocker.end());
    await blocker.query("begin");
    await blocker.query(
      `insert into consent_evidence (business_id, location_id, business_name, normalized_phone, consent_method,
         consent_wording_version, consent_at, evidence_ref, source, first_text_at, last_text_at)
       values ($1, $2, 'x', $3, 'signed_estimate', 'v1', '2026-11-01T15:00:00Z', 'x', 'csv', now(), now())`,
      [t.businessId, loc.id, PHONE],
    );
    const sending = send(DUE);
    await new Promise((r) => setTimeout(r, 300)); // the claim is now waiting on the blocker
    let pauseDone = false;
    const pausing = changeBusinessStatus({ sessionId: "s" }, t.businessId, {
      from: "live",
      to: "paused",
      confirmed: false,
    }).then((r) => ((pauseDone = true), r));
    await new Promise((r) => setTimeout(r, 300));
    expect(pauseDone).toBe(false); // the pause waits for the open claim instead of reporting done ahead of it
    await blocker.query("rollback");
    await sending;
    expect(await pausing).toMatchObject({ ok: true });
  });
});
