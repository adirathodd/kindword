// Hard bounces and spam complaints on review emails (SPEC FR-8, decided 2027-01-02), from Resend's signed webhook to the
// next send, against the Postgres in DATABASE_URL. Fake data only: example.test emails, 555-01xx numbers, no live sends.
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import Papa from "papaparse";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as emailEvents } from "../app/api/email/events/route";
import { db } from "../db/client";
import * as s from "../db/schema";
import type { EmailMessage } from "../email/provider";
import { resendSignature } from "../email/resendWebhook";
import { importCsv } from "../intake/importCsv";
import { addLocation } from "../operator/businesses";
import { copyCustomerOnRequest, findForCopy } from "../operator/customerCopy";
import { correctCustomerOnRequest } from "../operator/customerCorrection";
import { deleteCustomerOnRequest } from "../operator/customerDeletion";
import { exportCustomerData } from "../operator/customerExport";
import { recordSmsFailure, runReviewRequestJobs, sendDueRequests } from "../requests/requests";
import { purgeOffboardedBusinesses } from "../retention/businesses";
import { countsAsPersonOptedOut, lockOptOut, optOutEmail, unsubscribeToken } from "./optout";

const RUN = crypto.randomUUID().slice(0, 8);
const SESSION = { sessionId: crypto.randomUUID() };
const KEY = Buffer.from("email-block-test-signing-key-0123456789");
const config = { baseUrl: "https://app.example.test", postalAddress: "PO Box 1, Hoboken, NJ 07030" };
const VISIT = new Date("2026-11-23T15:00:00Z"); // 10 a.m. in New York
const DUE = new Date("2026-11-23T17:00:00Z");
const DAY = 24 * 3600_000;
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);
const businessIds: string[] = [];
const phones: string[] = [];
let n = 0;
let mails: (EmailMessage & { id: string })[] = [];
let texts: string[] = [];

const providers = {
  email: {
    async send(m: EmailMessage) {
      const id = `em-${RUN}-${++n}`;
      mails.push({ ...m, id });
      return id;
    },
  },
  sms: {
    async parseInbound() {
      return null;
    },
    async send(_from: string, to: string) {
      texts.push(to);
      return `SM-${RUN}-${++n}`;
    },
  },
};
const run = (now: Date) => runReviewRequestJobs(providers, { now, config });
const mailed = (to: string) => mails.filter((m) => m.to === to).length;

const newEmail = () => `block-${RUN}-${++n}@example.test`;
const newPhone = () => {
  const p = `+1${212 + Math.floor(Math.random() * 700)}555${String(100 + (++n % 100)).padStart(4, "0")}`;
  phones.push(p);
  return p;
};

async function business(o: { locations?: number; smsNumber?: boolean } = {}) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: `Email Block Test ${RUN}`, vertical: "hvac", status: "live" })
    .returning();
  businessIds.push(b.id);
  const locs = await db
    .insert(s.locations)
    .values(
      Array.from({ length: o.locations ?? 1 }, (_, i) => ({
        businessId: b.id,
        name: `Loc ${i}`,
        timezone: "America/New_York",
        reviewLink: "https://g.page/r/t",
        smsNumber: o.smsNumber ? newPhone() : null,
      })),
    )
    .returning();
  const [att] = await db
    .insert(s.consentAttestations)
    .values({ businessId: b.id, signedAt: VISIT, documentRef: "attest.pdf", listDescription: "estimates" })
    .returning();
  return { id: b.id, locs: locs.map((l) => l.id), attestationId: att.id };
}
type Biz = Awaited<ReturnType<typeof business>>;

async function customer(b: Biz, o: { email?: string; phone?: string; location?: number }) {
  const [c] = await db
    .insert(s.customers)
    .values({
      locationId: b.locs[o.location ?? 0],
      businessId: b.id,
      email: o.email,
      normalizedEmail: o.email,
      ...(o.phone && {
        phone: o.phone,
        normalizedPhone: o.phone,
        consentMethod: "signed_estimate" as const,
        consentWordingVersion: "v1",
        consentAt: VISIT,
        consentEvidenceRef: "estimate.pdf",
        attestationId: b.attestationId,
      }),
    })
    .returning();
  return c;
}
async function visit(c: typeof s.customers.$inferSelect, visitAt = VISIT) {
  const [v] = await db
    .insert(s.visits)
    .values({ customerId: c.id, locationId: c.locationId, visitAt, source: "csv", externalVisitId: `b${++n}` })
    .returning();
  return v.id;
}
// A customer whose first review email has gone out.
async function emailed(b: Biz, o: { phone?: string; location?: number } = {}) {
  const email = newEmail();
  const c = await customer(b, { ...o, email });
  const visitId = await visit(c);
  await run(DUE);
  const sent = mails.find((m) => m.to === email)!;
  expect(sent).toBeDefined();
  return { c, email, visitId, emailId: sent.id };
}

const HARD = { type: "Permanent", subType: "General", message: "gone" };
async function resend(type: string, emailId: string, to: unknown, bounce?: unknown) {
  const raw = JSON.stringify({ type, data: { email_id: emailId, to, subject: "x", ...(bounce ? { bounce } : {}) } });
  const ts = String(Math.floor(Date.now() / 1000));
  const id = `msg_${RUN}${++n}`;
  return (
    await emailEvents(
      new Request("https://app.example.test/api/email/events", {
        method: "POST",
        headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${resendSignature(KEY, id, ts, raw)}` },
        body: raw,
      }),
    )
  ).status;
}
const bounced = (emailId: string, to: string, bounce: unknown = HARD) => resend("email.bounced", emailId, [to], bounce);
const complained = (emailId: string, to: string) => resend("email.complained", emailId, [to]);

const blocks = (address: string) =>
  db.select().from(s.suppressionList).where(eq(s.suppressionList.address, address)).orderBy(s.suppressionList.source);
const requests = (visitId: string) =>
  db
    .select()
    .from(s.reviewRequests)
    .where(eq(s.reviewRequests.visitId, visitId))
    .orderBy(s.reviewRequests.attempt, s.reviewRequests.channel);
const peopleOptedOut = (locationId: string) =>
  db.$count(s.auditLog, and(eq(s.auditLog.locationId, locationId), countsAsPersonOptedOut));
const byRequest = (email: string) => ({ email, receivedOn: "2026-12-20", requestedBy: "customer" as const });

beforeAll(async () => {
  vi.stubEnv("RESEND_WEBHOOK_SECRET", `whsec_${KEY.toString("base64")}`);
  if (!process.env.UNSUBSCRIBE_SECRET) vi.stubEnv("UNSUBSCRIBE_SECRET", "test-only-secret-0123456789abcdef0123");
  await migrate(db, { migrationsFolder: "./drizzle" });
});
beforeEach(() => {
  mails = [];
  texts = [];
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db.delete(s.consentEvidence).where(inArray(s.consentEvidence.businessId, businessIds));
  await db.delete(s.offboardedOptOuts).where(inArray(s.offboardedOptOuts.businessId, businessIds));
  await db.delete(s.offboardedAttestations).where(inArray(s.offboardedAttestations.businessId, businessIds));
  await db.delete(s.pendingReceipts).where(like(s.pendingReceipts.providerMessageId, `%${RUN}%`));
  await db.delete(s.suppressionList).where(like(s.suppressionList.address, `%${RUN}%`));
  await db.delete(s.suppressionList).where(inArray(s.suppressionList.address, phones));
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("a hard bounce or a spam complaint stops later review emails (FR-8)", () => {
  for (const [what, report] of [
    ["hard bounce", bounced],
    ["spam complaint", complained],
  ] as const) {
    it(`${what}: no reminder, no later request and no email to a later import, at that business only`, async () => {
      const b = await business({ locations: 2 });
      const other = await business();
      const { email, visitId, emailId, c } = await emailed(b);
      expect(await report(emailId, email)).toBe(204);

      await run(plus(DUE, 3 * DAY)); // the reminder
      expect((await requests(visitId)).map((r) => [r.attempt, r.status, r.skipReason])).toEqual([
        [1, "sent", null],
        [2, "skipped", "opted_out"],
      ]);
      const later = plus(VISIT, 120 * DAY);
      const again = await visit(c, later); // a new job, past the 90 days
      // The same address in a later list for the business's other location, and at another business.
      const csv = `name,phone,email,visit_time,consent_method,consent_date,evidence_ref\nPat,,${email},${new Date(Date.now() - DAY).toISOString()},,,`;
      const ctx = { consentWordingVersion: "v1" };
      for (const [x, loc] of [
        [b, b.locs[1]],
        [other, other.locs[0]],
      ] as const)
        expect(await importCsv(loc, csv, { ...ctx, attestationId: x.attestationId })).toMatchObject({
          rows: [{ status: "inserted", reason: "ok" }], // stored, as for any opt-out, but not messaged
        });
      const addressed = db
        .select({ id: s.customers.id })
        .from(s.customers)
        .where(eq(s.customers.normalizedEmail, email));
      await db
        .update(s.visits)
        .set({ visitAt: later })
        .where(and(inArray(s.visits.customerId, addressed), inArray(s.visits.locationId, [b.locs[1], other.locs[0]]))); // not stale at the run below
      mails = [];
      await run(plus(later, 2 * 3600_000));
      expect((await requests(again)).map((r) => [r.status, r.skipReason])).toEqual([["skipped", "opted_out"]]);
      expect(mailed(email)).toBe(1); // the other business only
      const imported = await db
        .select({ locationId: s.visits.locationId, status: s.reviewRequests.status, skip: s.reviewRequests.skipReason })
        .from(s.visits)
        .innerJoin(s.customers, eq(s.customers.id, s.visits.customerId))
        .innerJoin(s.reviewRequests, eq(s.reviewRequests.visitId, s.visits.id))
        .where(and(eq(s.customers.normalizedEmail, email), inArray(s.visits.locationId, [b.locs[1], other.locs[0]])));
      expect(imported.find((r) => r.locationId === b.locs[1])).toMatchObject({ status: "skipped", skip: "opted_out" });
      expect(imported.find((r) => r.locationId === other.locs[0])).toMatchObject({ status: "sent" });
      expect((await blocks(email)).map((r) => r.locationId).sort()).toEqual([...b.locs].sort()); // never platform-wide
    });

    it(`${what}: texts still go out, and a failed text does not fall back to the address`, async () => {
      const b = await business();
      const phone = newPhone();
      const { c, email, emailId } = await emailed(b, { phone }); // by email: the location has no texting number yet
      await report(emailId, email);
      const later = plus(VISIT, 120 * DAY);
      const v = await visit(c, later);
      await run(plus(later, 2 * 3600_000));
      expect(await requests(v)).toMatchObject([{ channel: "sms", status: "scheduled" }]); // waits for the number
      await db.update(s.locations).set({ smsNumber: newPhone() }).where(eq(s.locations.id, c.locationId));
      await sendDueRequests(providers, { now: plus(later, 3 * 3600_000), config });
      expect(texts).toEqual([phone]);
      const [text] = await requests(v);
      expect(await recordSmsFailure(text.providerMessageId!, 30003)).toBe("failed");
      expect(await requests(v)).toHaveLength(1);
    });

    it(`${what}: a repeated event changes nothing`, async () => {
      const b = await business();
      const { email, emailId } = await emailed(b);
      await report(emailId, email);
      const before = await blocks(email);
      const audits = () => db.$count(s.auditLog, eq(s.auditLog.locationId, b.locs[0]));
      const count = await audits();
      await Promise.all([report(emailId, email), report(emailId, email)]);
      expect(await blocks(email)).toEqual(before);
      expect(await audits()).toBe(count);
    });
  }

  it("a bounce that is not hard is counted and blocks nothing", async () => {
    const b = await business();
    const { c, email, visitId, emailId } = await emailed(b);
    for (const bounce of [
      undefined,
      { type: "Transient", subType: "MailboxFull" },
      { type: "Temporary" },
      { type: "Undetermined" },
      { type: 5 },
      { type: "Permanent", subType: "Suppressed" }, // Resend's own list, not the recipient's server
    ])
      expect(await resend("email.bounced", emailId, [email], bounce)).toBe(204);
    expect(await blocks(email)).toEqual([]);
    const count = (action: string) =>
      db.$count(s.auditLog, and(eq(s.auditLog.locationId, c.locationId), eq(s.auditLog.action, action)));
    expect(await count("email_bounced")).toBe(1);
    await run(plus(DUE, 3 * DAY));
    expect((await requests(visitId)).map((r) => r.status)).toEqual(["sent", "sent"]);
    // The hard bounce of the reminder after it still blocks.
    await bounced(mails.at(-1)!.id, email);
    expect(await blocks(email)).toMatchObject([{ source: "email_bounced" }]);
  });

  it("keeps an event that arrives before the send has recorded the email's ID, without the address", async () => {
    for (const [report, source] of [
      [bounced, "email_bounced"],
      [complained, "email_complained"],
    ] as const) {
      const b = await business();
      const email = newEmail();
      await visit(await customer(b, { email }));
      const emailId = `early-${RUN}-${++n}`;
      const kept = () => db.select().from(s.pendingReceipts).where(eq(s.pendingReceipts.providerMessageId, emailId));
      const racing = {
        async send() {
          expect(await report(emailId, email)).toBe(204);
          expect(JSON.stringify(await kept())).not.toContain(email);
          expect(await kept()).toHaveLength(1);
          return emailId;
        },
      };
      await runReviewRequestJobs({ ...providers, email: racing }, { now: DUE, config });
      expect(await blocks(email)).toMatchObject([{ locationId: b.locs[0], source }]);
      expect(await kept()).toEqual([]);
    }
  });

  it("a location added later gets the business's blocks", async () => {
    const b = await business({ locations: 2 });
    const [one, two] = [await emailed(b), await emailed(b)];
    await bounced(one.emailId, one.email);
    await complained(two.emailId, two.email);
    const id = await addLocation(SESSION, b.id, {
      name: "New",
      timezone: "America/New_York",
      reviewLink: "https://g.page/r/new",
    } as Parameters<typeof addLocation>[2]);
    for (const [x, source] of [
      [one, "email_bounced"],
      [two, "email_complained"],
    ] as const)
      expect((await blocks(x.email)).filter((r) => r.locationId === id)).toMatchObject([{ source }]);
  });
});

describe("who counts as opted out", () => {
  it("a complaint counts the person once, also after an unsubscribe, and a bounce counts nobody", async () => {
    const b = await business();
    const { email, emailId, c } = await emailed(b);
    await bounced(emailId, email);
    expect(await peopleOptedOut(b.locs[0])).toBe(0);
    await complained(emailId, email);
    expect(await blocks(email)).toMatchObject([{ source: "email_complained" }]); // takes over the bounce
    expect(await peopleOptedOut(b.locs[0])).toBe(1);
    const stored = async () => (await db.select().from(s.customers).where(eq(s.customers.id, c.id)))[0];
    expect((await stored()).optedOutAt).toBeNull(); // that would stop texts too

    // The unsubscribe link is the stronger opt-out: platform-wide, and it stops texts as before.
    await optOutEmail(unsubscribeToken(b.locs[0], email));
    expect(await peopleOptedOut(b.locs[0])).toBe(1);
    expect((await stored()).optedOutAt).not.toBeNull();
    expect((await blocks(email)).map((r) => [r.locationId === null, r.source]).sort()).toEqual([
      [false, "customer_email"],
      [true, "customer_email"],
    ]);
    await complained(emailId, email); // and a complaint never weakens it
    expect((await blocks(email)).every((r) => r.source === "customer_email")).toBe(true);
  });
});

describe("with the operator's data requests", () => {
  const correct = (b: Biz, c: { id: string }, from: string, to: string) =>
    correctCustomerOnRequest(SESSION, b.id, byRequest(from), c.id, { name: "", email: to, removePhone: false });

  it("a corrected email is emailed again after a bounce, and not after a complaint; texts go on", async () => {
    const b = await business();
    const one = await emailed(b);
    await bounced(one.emailId, one.email);
    const fixed = newEmail();
    expect(await correct(b, one.c, one.email, fixed)).toEqual({ ok: true, changed: true });
    expect(await blocks(fixed)).toEqual([]);

    const two = await emailed(b);
    await complained(two.emailId, two.email);
    const moved = newEmail();
    expect(await correct(b, two.c, two.email, moved)).toEqual({ ok: true, changed: true });
    expect(await blocks(moved)).toMatchObject([{ source: "email_complained" }]);
    const [c] = await db.select().from(s.customers).where(eq(s.customers.id, two.c.id));
    expect(c.optedOutAt).toBeNull();
  });

  it("an event about the address before a correction blocks the new one only for a complaint", async () => {
    const b = await business();
    const x = await emailed(b);
    const to = newEmail();
    await correct(b, x.c, x.email, to);
    await bounced(x.emailId, x.email);
    expect(await blocks(to)).toEqual([]);
    await complained(x.emailId, x.email);
    expect(await blocks(x.email)).toMatchObject([{ source: "email_complained,address_replaced" }]);
    expect(await blocks(to)).toMatchObject([{ source: "email_complained" }]);
    expect(await peopleOptedOut(b.locs[0])).toBe(1);
  });

  it("a complaint goes to the corrected email at every location of the business", async () => {
    const b = await business({ locations: 2 });
    const x = await emailed(b);
    await complained(x.emailId, x.email);
    const to = newEmail();
    await correct(b, x.c, x.email, to);
    const got = await blocks(to);
    expect(got.map((r) => r.locationId).sort()).toEqual([...b.locs].sort());
    expect(got.every((r) => r.source === "email_complained")).toBe(true);
  });

  // FR-9: without the block the old address, now with a phone, is a new customer and is asked again by text.
  for (const [name, steps] of [
    ["bounce, then correction", ["bounce", "correct"]],
    ["correction, then bounce", ["correct", "bounce"]],
    ["complaint, then correction", ["complain", "correct"]],
    ["correction, then complaint", ["correct", "complain"]],
  ] as const)
    it(`a later list with the replaced email and a new phone is not texted: ${name}`, async () => {
      const b = await business({ smsNumber: true });
      const x = await emailed(b);
      for (const step of steps)
        if (step === "correct") await correct(b, x.c, x.email, newEmail());
        else await (step === "bounce" ? bounced : complained)(x.emailId, x.email);
      const v = await visit(await customer(b, { email: x.email, phone: newPhone() }), plus(VISIT, DAY));
      await run(plus(DUE, DAY));
      expect(await requests(v)).toMatchObject([{ status: "skipped", skipReason: "opted_out" }]);
      expect(texts).toEqual([]);
    });

  it("an email put back after a mistaken correction keeps its bounce or complaint, for emails only", async () => {
    for (const [report, source] of [
      [bounced, "email_bounced"],
      [complained, "email_complained"],
    ] as const)
      for (const late of [false, true]) {
        const b = await business();
        const x = await emailed(b);
        const wrong = newEmail();
        if (!late) await report(x.emailId, x.email);
        await correct(b, x.c, x.email, wrong);
        if (late) await report(x.emailId, x.email);
        expect(await blocks(x.email)).toMatchObject([{ source: `${source},address_replaced` }]);
        await correct(b, x.c, wrong, x.email);
        expect(await blocks(x.email)).toMatchObject([{ source }]);
        mails = [];
        await run(plus(DUE, 3 * DAY));
        expect(mailed(x.email)).toBe(0);
      }
  });

  it("a complaint that arrives while a second correction is being saved reaches the newest email", async () => {
    const b = await business();
    const x = await emailed(b);
    const [second, third] = [newEmail(), newEmail()];
    await correct(b, x.c, x.email, second);
    let report!: Promise<number>;
    await db.transaction(async (tx) => {
      await lockOptOut(tx, b.locs[0], "email", second); // what the correction to `third` holds until it commits
      report = complained(x.emailId, x.email);
      await vi.waitFor(async () => {
        const { rows } = await db.execute(sql`select 1 from pg_locks where locktype = 'advisory' and not granted`);
        expect(rows.length).toBeGreaterThan(0);
      });
      await tx.update(s.customers).set({ email: third, normalizedEmail: third }).where(eq(s.customers.id, x.c.id));
    });
    expect(await report).toBe(204);
    expect(await blocks(third)).toMatchObject([{ source: "email_complained" }]);
  });

  it("the customer's copy and the business's export say which it was", async () => {
    const b = await business();
    const [one, two] = [await emailed(b), await emailed(b)];
    await bounced(one.emailId, one.email);
    await complained(two.emailId, two.email);
    const copy = async (email: string, id: string) => {
      const { matches } = await findForCopy(b.id, byRequest(email));
      const r = await copyCustomerOnRequest(SESSION, b.id, byRequest(email), {
        shown: matches.map((m) => m.id),
        include: [id],
      });
      if (!r.ok) throw new Error(r.reason);
      return r.csv;
    };
    const bounceCopy = await copy(one.email, one.c.id);
    expect(bounceCopy).toContain("the address does not accept mail");
    expect(bounceCopy).not.toContain("Do not contact");
    const complaintCopy = await copy(two.email, two.c.id);
    expect(complaintCopy).toContain("Opted out of emails by marking one as spam");
    expect(complaintCopy).toContain(`Do not contact,,Yes,${two.email}`);

    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, b.id));
    const r = await exportCustomerData(SESSION, b.id, { requestedOn: "2026-12-20", requestedBy: "Owner" });
    if (!r.ok) throw new Error(r.reason);
    const rows = Papa.parse<Record<string, string>>(r.csv, { header: true }).data;
    const of = (email: string) => rows.find((x) => x.email === email);
    expect(of(one.email)).toMatchObject({ emails_opted_out: "", do_not_contact: "" });
    expect(of(two.email)).toMatchObject({ emails_opted_out: expect.stringMatching(/^\d{4}-/), do_not_contact: "yes" });
  });

  it("a deletion request turns a bounce into a plain deletion block; offboarding keeps a complaint, not a bounce", async () => {
    const b = await business();
    const [one, two, three] = [await emailed(b), await emailed(b), await emailed(b)];
    await bounced(one.emailId, one.email);
    await bounced(two.emailId, two.email);
    await complained(three.emailId, three.email);
    expect(await deleteCustomerOnRequest(SESSION, b.id, byRequest(one.email), [one.c.id])).toMatchObject({ ok: true });
    expect(await blocks(one.email)).toMatchObject([{ source: "deletion_request" }]);

    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, b.id));
    await db
      .update(s.businesses)
      .set({ offboardedAt: new Date(Date.now() - 40 * DAY) })
      .where(eq(s.businesses.id, b.id));
    await purgeOffboardedBusinesses();
    const kept = await db.select().from(s.offboardedOptOuts).where(eq(s.offboardedOptOuts.businessId, b.id));
    expect(kept.map((k) => [k.address, k.source]).sort()).toEqual(
      [
        [one.email, "deletion_request"],
        [three.email, "email_complained"],
      ].sort(),
    );
  });
});
