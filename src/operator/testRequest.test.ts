// The operator's test request to the owner (SPEC Flow 1 step 4, FR-6, FR-8), against the Postgres in DATABASE_URL.
// Fake data and a fake email provider only; nothing is sent.
import { and, eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import type { EmailMessage } from "../email/provider";
import { optOutEmail } from "../optout/optout";
import { sendTestRequest, testRequestTarget } from "./testRequest";
import { testRequestSenderFromEnv } from "./testRequestSender";

const SESSION = { sessionId: randomUUID() };
const LINK = "https://g.page/r/test-request/review";
const config = { baseUrl: "https://app.example.test", postalAddress: "PO Box 1, Hoboken, NJ 07030" };

let mail: EmailMessage[] = [];
let failWith: unknown = null;
const sender = {
  config,
  email: {
    async send(m: EmailMessage) {
      mail.push(m);
      if (failWith) throw failWith;
      return "msg_1";
    },
  },
};

async function create(over: Partial<typeof s.businesses.$inferInsert> = {}) {
  const ownerEmail = `owner-${randomUUID()}@example.test`;
  const [b] = await db
    .insert(s.businesses)
    .values({ name: "Test Request Unit Plumbing", vertical: "plumbing", ownerEmail, ...over })
    .returning();
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Hoboken", timezone: "America/New_York", reviewLink: LINK })
    .returning();
  return { businessId: b.id, locationId: l.id, ownerEmail };
}
const send = (b: { businessId: string; locationId: string }, sendId = randomUUID() as string, language = "en") =>
  sendTestRequest(SESSION, b.businessId, b.locationId, { sendId, language }, sender);
const audits = (locationId: string) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.locationId, locationId), eq(s.auditLog.entity, "test_request")))
    .orderBy(s.auditLog.at);

beforeAll(async () => {
  process.env.UNSUBSCRIBE_SECRET ||= "test-only-secret-0123456789abcdefghij";
  await migrate(db, { migrationsFolder: "./drizzle" });
});
beforeEach(() => {
  mail = [];
  failWith = null;
});
afterAll(() => db.delete(s.businesses).where(like(s.businesses.name, "Test Request Unit%")));

describe("sendTestRequest", () => {
  it("sends the owner the real request email while the business is in onboarding, and stores no request", async () => {
    const b = await create();
    const sendId = randomUUID();
    expect(await send(b, sendId)).toEqual({ ok: true });
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({
      to: b.ownerEmail,
      fromName: "Test Request Unit Plumbing",
      subject: "[Test] Would you review Test Request Unit Plumbing on Google?",
      idempotencyKey: `test-request/${sendId}`,
    });
    expect(mail[0].text).toContain(`Leave a Google review: ${LINK}`);
    expect(mail[0].text).toContain(config.postalAddress);

    expect(await db.select().from(s.customers).where(eq(s.customers.locationId, b.locationId))).toHaveLength(0);
    expect(await db.select().from(s.visits).where(eq(s.visits.locationId, b.locationId))).toHaveLength(0);
    const rows = await audits(b.locationId);
    expect(rows.map((r) => [r.action, r.entityId, r.detail])).toEqual([
      ["requested", sendId, "channel=email;lang=en"],
      ["sent", sendId, "channel=email;lang=en"],
    ]);
    expect(JSON.stringify(rows)).not.toContain("@");
    expect((await testRequestTarget(b.businessId, b.locationId))?.lastSentAt).toBeInstanceOf(Date);
  });

  it("works for a live and a paused business, and in the business's other language", async () => {
    for (const status of ["live", "paused"] as const) {
      const b = await create({ status, languages: ["en", "es"] });
      expect(await send(b, undefined, "es")).toEqual({ ok: true });
    }
    expect(mail.map((m) => m.html.includes('lang="es"'))).toEqual([true, true]);
  });

  it("never sends one form twice, also when two submits race", async () => {
    const b = await create();
    const sendId = randomUUID();
    const rs = await Promise.all([send(b, sendId), send(b, sendId)]);
    expect(rs).toContainEqual({ ok: true });
    expect(rs).toContainEqual({ ok: false, error: "already_used" });
    expect(await send(b, sendId)).toEqual({ ok: false, error: "already_used" });
    expect(mail).toHaveLength(1);
    expect(await send(b)).toEqual({ ok: true }); // a new form is a new test
    expect(mail).toHaveLength(2);
  });

  it("refuses an offboarded business, a missing owner email, a disabled login and another business's location", async () => {
    expect(await send(await create({ status: "offboarded" }))).toEqual({ ok: false, error: "offboarded" });
    expect(await send(await create({ ownerEmail: null }))).toEqual({ ok: false, error: "no_owner_email" });

    const disabled = await create();
    await db.insert(s.ownerAccounts).values({
      businessId: disabled.businessId,
      name: "Test Owner",
      email: disabled.ownerEmail,
      normalizedEmail: disabled.ownerEmail,
      passwordHash: "x",
      termsVersion: "t",
      termsAcceptedAt: new Date(),
      disabledAt: new Date(),
    });
    expect(await send(disabled)).toEqual({ ok: false, error: "no_owner_email" });

    const [a, b] = [await create(), await create()];
    expect(await send({ businessId: a.businessId, locationId: b.locationId })).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await send({ businessId: "nope", locationId: a.locationId })).toEqual({ ok: false, error: "not_found" });
    expect(mail).toHaveLength(0);
  });

  it("waits for a self-serve owner to confirm their address, but not for one the operator typed", async () => {
    const b = await create();
    const [account] = await db
      .insert(s.ownerAccounts)
      .values({
        businessId: b.businessId,
        name: "Test Owner",
        email: b.ownerEmail,
        normalizedEmail: b.ownerEmail,
        passwordHash: "x",
        termsVersion: "t",
        termsAcceptedAt: new Date(),
      })
      .returning();
    const sendId = randomUUID();
    expect(await send(b, sendId)).toEqual({ ok: false, error: "unverified" });
    expect(mail).toHaveLength(0);
    expect(await audits(b.locationId)).toHaveLength(0); // the form is not used up

    // The operator replaces the address: it is no longer the one the unconfirmed login signed up with.
    const typed = `typed-${randomUUID()}@example.test`;
    await db.update(s.businesses).set({ ownerEmail: typed }).where(eq(s.businesses.id, b.businessId));
    expect(await send(b)).toEqual({ ok: true });

    await db.update(s.businesses).set({ ownerEmail: b.ownerEmail }).where(eq(s.businesses.id, b.businessId));
    await db.update(s.ownerAccounts).set({ emailVerifiedAt: new Date() }).where(eq(s.ownerAccounts.id, account.id));
    expect(await send(b, sendId)).toEqual({ ok: true });
    expect(mail.map((m) => m.to)).toEqual([typed, b.ownerEmail]);
  });

  it("refuses a missing send ID and a language the business does not use", async () => {
    const b = await create();
    expect(await send(b, "")).toEqual({ ok: false, error: "bad_form" });
    expect(await send(b, undefined, "es")).toEqual({ ok: false, error: "bad_form" });
    expect(mail).toHaveLength(0);
    expect(await audits(b.locationId)).toHaveLength(0);
  });

  it("carries a working unsubscribe link, and sends no further test once it is used (FR-8)", async () => {
    const b = await create();
    expect(await send(b)).toEqual({ ok: true });
    const token = /<https:\/\/app\.example\.test\/u\/([^>]+)>/.exec(mail[0].headers["List-Unsubscribe"])![1];
    expect(await optOutEmail(token)).toBe("opted_out");
    // Platform-wide only: the monthly report counts a location's rows as customers who opted out (FR-17).
    const rows = await db.select().from(s.suppressionList).where(eq(s.suppressionList.address, b.ownerEmail));
    expect(rows.map((r) => [r.channel, r.locationId])).toEqual([["email", null]]);
    expect(await send(b)).toEqual({ ok: false, error: "opted_out" });
    expect(mail).toHaveLength(1);
    await db.delete(s.suppressionList).where(eq(s.suppressionList.address, b.ownerEmail));
  });

  it("tells a refusal from an unknown outcome, and logs neither the address nor the provider's text", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const b = await create();
    failWith = Object.assign(new Error(`bad recipient ${b.ownerEmail}`), { refused: true });
    expect(await send(b)).toEqual({ ok: false, error: "not_sent" });
    failWith = new Error(`timeout ${b.ownerEmail}`);
    const sendId = randomUUID();
    expect(await send(b, sendId)).toEqual({ ok: false, error: "unknown" });
    failWith = null;
    expect(await send(b, sendId)).toEqual({ ok: false, error: "already_used" }); // it may have gone out
    const rows = await audits(b.locationId);
    expect(rows.filter((r) => r.action === "failed").map((r) => r.detail)).toEqual([
      "channel=email;lang=en;error=provider_rejected",
      "channel=email;lang=en;error=outcome_unknown",
    ]);
    expect(JSON.stringify(rows)).not.toContain("@");
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
    expect((await testRequestTarget(b.businessId, b.locationId))?.lastSentAt).toBeNull();
  });
});

describe("testRequestTarget", () => {
  it("falls back to English for a business with no language", async () => {
    const b = await create({ languages: [] });
    expect((await testRequestTarget(b.businessId, b.locationId))?.languages).toEqual(["en"]);
  });
});

describe("testRequestSenderFromEnv", () => {
  it("is null unless every email setting is there", () => {
    const env = {
      RESEND_API_KEY: "re_test",
      EMAIL_FROM_ADDRESS: "requests@mail.example.test",
      APP_BASE_URL: "https://app.example.test/",
      MAIL_POSTAL_ADDRESS: "PO Box 1",
      UNSUBSCRIBE_SECRET: "test-only-secret-0123456789abcdefghij",
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    expect(testRequestSenderFromEnv()?.config.baseUrl).toBe("https://app.example.test");
    for (const [k, v] of Object.entries(env)) {
      vi.stubEnv(k, "");
      expect(testRequestSenderFromEnv()).toBeNull();
      vi.stubEnv(k, v);
    }
    vi.unstubAllEnvs();
  });
});
