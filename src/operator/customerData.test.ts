// Runs against the Postgres in DATABASE_URL. Fake data only: example.test emails, 555-01xx numbers.
import { and, eq, inArray, like, sql } from "drizzle-orm";
import Papa from "papaparse";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { customerDataSummary, deleteCustomerDataOnRequest } from "./customerData";
import { customerDataSection } from "./customerDataSection";
import { EXPORT_COLUMNS, exportCustomerData, listExports, parseDataRequest } from "./customerExport";

const RUN = crypto.randomUUID().slice(0, 8);
const REQUEST = { requestedOn: "2026-12-20", requestedBy: "Dana Owner" };
const SESSION = { sessionId: crypto.randomUUID() };
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (d: number) => new Date(Date.now() - d * DAY);
const businessIds: string[] = [];
let n = 0;

type Status = (typeof s.businessStatus.enumValues)[number];

async function business(status: Status, locationCount = 1) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: `Customer Data Test ${RUN}`, vertical: "hvac", status })
    .returning();
  businessIds.push(b.id);
  const locs = [];
  for (let i = 0; i < locationCount; i++) {
    const [l] = await db
      .insert(s.locations)
      .values({ businessId: b.id, name: `Loc ${i}`, timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
      .returning();
    locs.push(l.id);
  }
  const [att] = await db
    .insert(s.consentAttestations)
    .values({ businessId: b.id, signedAt: daysAgo(90), documentRef: "attest.pdf", listDescription: "estimates" })
    .returning();
  return { id: b.id, locs, attestationId: att.id };
}

// A customer with a phone and email, one visit and one sent request, plus the records that must outlive it.
async function customer(b: Awaited<ReturnType<typeof business>>, locationId = b.locs[0]) {
  const k = ++n;
  const phone = `+1201555${String(100 + (k % 100)).padStart(4, "0")}`;
  const email = `custdata-${RUN}-${k}@example.test`;
  const [c] = await db
    .insert(s.customers)
    .values({
      locationId,
      businessId: b.id,
      name: "Pat Example",
      phone,
      normalizedPhone: phone,
      email,
      normalizedEmail: email,
      consentMethod: "signed_estimate",
      consentWordingVersion: "v1",
      consentAt: daysAgo(60),
      consentEvidenceRef: "estimate.pdf",
      attestationId: b.attestationId,
    })
    .returning();
  const [v] = await db
    .insert(s.visits)
    .values({ customerId: c.id, locationId, visitAt: daysAgo(50), source: "csv", externalVisitId: `cd-${RUN}-${k}` })
    .returning();
  const [rr] = await db
    .insert(s.reviewRequests)
    .values({
      visitId: v.id,
      scheduledFor: daysAgo(50),
      channel: "sms",
      attempt: 1,
      status: "sent",
      providerMessageId: `SM-${RUN}-${k}`,
    })
    .returning();
  return { id: c.id, visitId: v.id, requestId: rr.id, phone, email, locationId };
}

const customersOf = (businessId: string) =>
  db.select({ id: s.customers.id }).from(s.customers).where(eq(s.customers.businessId, businessId));
const auditsFor = (ids: string[]) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(inArray(s.auditLog.entityId, ids), like(s.auditLog.actor, `operator_session:${SESSION.sessionId}`)));

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  await db.delete(s.suppressionList).where(like(s.suppressionList.source, `custdata-${RUN}`));
  await db.delete(s.consentEvidence).where(like(s.consentEvidence.evidenceRef, `custdata-${RUN}`));
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("deleteCustomerDataOnRequest (FR-20)", () => {
  it("deletes every customer of an offboarded business, in every location, with visits and requests", async () => {
    const b = await business("offboarded", 2);
    const a = await customer(b, b.locs[0]);
    const c = await customer(b, b.locs[1]);
    const r = await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST);
    expect(r).toEqual({ ok: true, deleted: 2 });
    expect(await customersOf(b.id)).toHaveLength(0);
    expect(
      await db
        .select()
        .from(s.visits)
        .where(inArray(s.visits.id, [a.visitId, c.visitId])),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(s.reviewRequests)
        .where(inArray(s.reviewRequests.id, [a.requestId, c.requestId])),
    ).toHaveLength(0);
    // The rest of the business waits for the offboarding purge.
    expect(await db.select().from(s.businesses).where(eq(s.businesses.id, b.id))).toHaveLength(1);
    expect(await db.select().from(s.locations).where(eq(s.locations.businessId, b.id))).toHaveLength(2);
  });

  it("keeps opt-outs, consent evidence, hosted opt-ins and the attestation", async () => {
    const b = await business("offboarded");
    const c = await customer(b);
    await db.insert(s.suppressionList).values([
      { locationId: c.locationId, channel: "sms", address: c.phone, source: `custdata-${RUN}` },
      { locationId: null, channel: "email", address: c.email, source: `custdata-${RUN}` },
    ]);
    await db.insert(s.consentEvidence).values({
      businessId: b.id,
      locationId: c.locationId,
      businessName: "Customer Data Test",
      normalizedPhone: c.phone,
      consentMethod: "signed_estimate",
      consentWordingVersion: "v1",
      consentAt: daysAgo(60),
      evidenceRef: `custdata-${RUN}`,
      source: "csv",
      firstTextAt: daysAgo(50),
      lastTextAt: daysAgo(50),
    });
    await db.insert(s.smsOptIns).values({
      locationId: c.locationId,
      businessId: b.id,
      normalizedPhone: c.phone,
      consentWordingVersion: "v1",
      consentAt: daysAgo(60),
    });
    expect(await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST)).toEqual({ ok: true, deleted: 1 });
    expect(await customersOf(b.id)).toHaveLength(0);
    expect(
      await db
        .select()
        .from(s.suppressionList)
        .where(like(s.suppressionList.source, `custdata-${RUN}`)),
    ).toHaveLength(2);
    expect(await db.select().from(s.consentEvidence).where(eq(s.consentEvidence.businessId, b.id))).toHaveLength(1);
    expect(await db.select().from(s.smsOptIns).where(eq(s.smsOptIns.businessId, b.id))).toHaveLength(1);
    expect(
      await db.select().from(s.consentAttestations).where(eq(s.consentAttestations.businessId, b.id)),
    ).toHaveLength(1);
  });

  it("writes IDs-only audit rows: one per customer and one for the business", async () => {
    const b = await business("offboarded");
    const c1 = await customer(b);
    const c2 = await customer(b);
    await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST);
    const rows = await auditsFor([c1.id, c2.id, b.id]);
    const perCustomer = rows.filter((x) => x.entity === "customer");
    expect(perCustomer).toHaveLength(2);
    for (const x of perCustomer) {
      expect(x.action).toBe("deleted");
      expect(x.locationId).toBe(b.locs[0]);
      expect(x.detail).toBe("reason=offboarding_request");
    }
    const summary = rows.filter((x) => x.entity === "business");
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ action: "customer_data_deleted", detail: "customers=2;requested=2026-12-20" });
    for (const x of rows) {
      expect(x.detail).not.toContain(c1.phone);
      expect(x.detail).not.toContain("example.test");
    }
  });

  it("works through several batches", async () => {
    const b = await business("offboarded", 2);
    for (let i = 0; i < 5; i++) await customer(b, b.locs[i % 2]);
    expect(await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST, { batch: 2 })).toEqual({
      ok: true,
      deleted: 5,
    });
    expect(await customersOf(b.id)).toHaveLength(0);
  });

  it("is idempotent: a second submit deletes nothing and writes no audit row", async () => {
    const b = await business("offboarded");
    const c = await customer(b);
    await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST);
    const before = await auditsFor([c.id, b.id]);
    expect(await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST)).toEqual({ ok: true, deleted: 0 });
    expect(await auditsFor([c.id, b.id])).toHaveLength(before.length);
  });

  it.each(["onboarding", "live", "paused"] as const)("refuses a %s business and deletes nothing", async (status) => {
    const b = await business(status);
    const c = await customer(b);
    expect(await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST)).toEqual({
      ok: false,
      reason: "not_offboarded",
    });
    expect(await customersOf(b.id)).toEqual([{ id: c.id }]);
    expect(await auditsFor([c.id, b.id])).toHaveLength(0);
  });

  it("stops at once if the business is switched back from offboarded mid-run, keeping the rest", async () => {
    const b = await business("offboarded");
    for (let i = 0; i < 3; i++) await customer(b);
    const r = await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST, {
      batch: 1,
      afterBatch: async () => {
        await db.update(s.businesses).set({ status: "live" }).where(eq(s.businesses.id, b.id));
      },
    });
    expect(r).toEqual({ ok: true, deleted: 1 });
    expect(await customersOf(b.id)).toHaveLength(2);
    const summary = (await auditsFor([b.id])).filter((x) => x.action === "customer_data_deleted");
    expect(summary.map((x) => x.detail)).toEqual(["customers=1;requested=2026-12-20"]);
  });

  it("stops when the purge deletes the business mid-run", async () => {
    const b = await business("offboarded");
    for (let i = 0; i < 2; i++) await customer(b);
    const r = await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST, {
      batch: 1,
      afterBatch: async () => {
        await db.delete(s.businesses).where(eq(s.businesses.id, b.id));
      },
    });
    expect(r).toEqual({ ok: true, deleted: 1 });
  });

  it("records the request once, with the first customers deleted, and removes it with the business", async () => {
    const b = await business("offboarded", 2);
    for (const loc of b.locs) for (let i = 0; i < 3; i++) await customer(b, loc);
    const records = async () => (await customerDataSummary(b.id))?.deletions;
    await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST, { batch: 2 });
    await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST); // nothing left: no second record
    expect(await records()).toEqual([{ ...REQUEST, recordedAt: expect.any(Date) }]);
    expect(JSON.stringify(await auditsFor([b.id]))).not.toContain(REQUEST.requestedBy);
    await db.delete(s.businesses).where(eq(s.businesses.id, b.id));
    expect(await db.select().from(s.customerDataDeletions).where(eq(s.customerDataDeletions.businessId, b.id))).toEqual(
      [],
    );
  });

  it("deletes nothing when the request cannot be recorded", async () => {
    const b = await business("offboarded");
    const c = await customer(b);
    await expect(deleteCustomerDataOnRequest(SESSION, b.id, { ...REQUEST, requestedBy: "" })).rejects.toThrow();
    expect(await customersOf(b.id)).toEqual([{ id: c.id }]);
    expect(await auditsFor([c.id, b.id])).toEqual([]);
  });

  it("answers no_business for an unknown or malformed ID", async () => {
    for (const id of [crypto.randomUUID(), "not-a-uuid"])
      expect(await deleteCustomerDataOnRequest(SESSION, id, REQUEST)).toEqual({
        ok: false,
        reason: "no_business",
      });
  });

  it("leaves other businesses' customers alone", async () => {
    const gone = await business("offboarded");
    const other = await business("offboarded");
    await customer(gone);
    const kept = await customer(other);
    await deleteCustomerDataOnRequest(SESSION, gone.id, REQUEST);
    expect(await customersOf(other.id)).toEqual([{ id: kept.id }]);
  });
});

describe("customerDataSummary", () => {
  it("counts the customers a business still holds", async () => {
    const b = await business("offboarded", 2);
    await customer(b, b.locs[0]);
    await customer(b, b.locs[1]);
    expect(await customerDataSummary(b.id)).toEqual({ status: "offboarded", customers: 2, exports: [], deletions: [] });
    expect(await customerDataSummary(crypto.randomUUID())).toBeNull();
    expect(await customerDataSummary("nope")).toBeNull();
  });
});

describe("customerDataSection", () => {
  it("offers deletion with a required confirmation while customers are stored", () => {
    const h = customerDataSection("b-1", { exports: [], deletions: [], customers: 3 });
    expect(h).toContain("3 customers are still stored");
    expect(h).toContain('action="/operator/businesses/b-1/customer-data"');
    expect(h).toMatch(/<input type="checkbox" name="confirm" value="yes" required/);
    expect(h).toContain("Delete customer data now");
    expect(h).not.toContain("aria-invalid");
    expect(customerDataSection("b-1", { exports: [], deletions: [], customers: 1 })).toContain(
      "1 customer is still stored",
    );
  });

  it("shows the error under the box", () => {
    const h = customerDataSection("b-1", {
      exports: [],
      deletions: [],
      customers: 1,
      deletion: { values: { requestedOn: "", requestedBy: "" }, errors: { confirm: "Tick the box." } },
    });
    expect(h).toContain('aria-invalid="true"');
    expect(h).toContain('aria-describedby="customer-data-hint customer-data-error"');
    expect(h).toContain('<p class="field-error" id="customer-data-error">Tick the box.</p>');
  });

  it("says nothing is stored, with no form, once deleted", () => {
    const h = customerDataSection("b-1", { exports: [], deletions: [], customers: 0 });
    expect(h).toContain("No customer records are stored for this business.");
    expect(h).not.toContain("<form");
  });

  it("escapes the business ID", () => {
    expect(customerDataSection('"><script>', { exports: [], deletions: [], customers: 2 })).not.toContain('"><script>');
  });
});

describe("parseDataRequest (FR-20)", () => {
  const NOW = new Date("2026-12-24T15:00:00Z");
  const parse = (v: Record<string, string>) =>
    parseDataRequest({ get: (k) => v[k] ?? "", all: () => [] }, "Tick the box.", NOW);
  const good = { confirm: "yes", requestedOn: "2026-12-24", requestedBy: "  Dana Owner " };

  it("takes a ticked box, a date and a name", () => {
    expect(parse(good)).toEqual({ ok: true, value: { requestedOn: "2026-12-24", requestedBy: "Dana Owner" } });
  });

  it("refuses a missing, impossible, very old or future date", () => {
    for (const requestedOn of ["", "2026-02-30", "24/12/2026", "1999-12-31", "2026-12-25"]) {
      const r = parse({ ...good, requestedOn });
      expect(r.ok ? {} : Object.keys(r.errors)).toEqual(["requestedOn"]);
    }
  });

  it("goes by the date in New York, not UTC", () => {
    const evening = new Date("2026-12-25T01:00:00Z"); // 8 p.m. on December 24 in New York
    const parseThen = (requestedOn: string) =>
      parseDataRequest({ get: (k) => ({ ...good, requestedOn })[k] ?? "", all: () => [] }, "Tick the box.", evening).ok;
    expect([parseThen("2026-12-24"), parseThen("2026-12-25")]).toEqual([true, false]);
  });

  it("refuses a missing, long or many-line name, and an unticked box", () => {
    for (const requestedBy of ["", "   ", "x".repeat(201), "a\nb"]) {
      const r = parse({ ...good, requestedBy });
      expect(r.ok ? {} : Object.keys(r.errors)).toEqual(["requestedBy"]);
    }
    const none = parse({});
    expect(none.ok ? [] : Object.keys(none.errors).sort()).toEqual(["confirm", "requestedBy", "requestedOn"]);
  });
});

describe("exportCustomerData (FR-20)", () => {
  const exported = async (id: string) => {
    const r = await exportCustomerData(SESSION, id, REQUEST);
    if (!r.ok) throw new Error(r.reason);
    return { ...r, rows: Papa.parse<Record<string, string>>(r.csv, { header: true }).data };
  };

  it("has every customer of every location with its visit, request, consent and opt-out, in local time", async () => {
    const b = await business("offboarded", 2);
    const a = await customer(b, b.locs[0]);
    await customer(b, b.locs[1]);
    const other = await customer(await business("offboarded"));
    const at = (iso: string) => new Date(iso);
    await db
      .update(s.customers)
      .set({ consentAt: at("2026-06-30T16:00:00Z") })
      .where(eq(s.customers.id, a.id));
    await db
      .update(s.visits)
      .set({ visitAt: at("2026-07-01T03:30:00Z") })
      .where(eq(s.visits.id, a.visitId));
    await db
      .update(s.reviewRequests)
      .set({ sentAt: at("2026-07-01T14:00:00Z"), clickedAt: at("2026-07-02T14:05:00Z") })
      .where(eq(s.reviewRequests.id, a.requestId));
    await db.insert(s.reviewRequests).values([
      // A reminder that went out, and an email that failed: only the first is a reminder the customer got.
      {
        visitId: a.visitId,
        scheduledFor: at("2026-07-04T14:00:00Z"),
        sentAt: at("2026-07-04T14:00:00Z"),
        channel: "sms",
        attempt: 2,
        status: "sent",
        providerMessageId: `SM-${RUN}-reminder`,
      },
      {
        visitId: a.visitId,
        scheduledFor: at("2026-07-01T13:00:00Z"),
        sentAt: at("2026-07-01T13:00:00Z"),
        channel: "email",
        attempt: 1,
        status: "failed",
      },
    ]);
    await db.insert(s.suppressionList).values([
      {
        locationId: a.locationId,
        channel: "sms",
        address: a.phone,
        source: `custdata-${RUN}`,
        createdAt: at("2026-07-05T14:00:00Z"),
      },
      { locationId: null, channel: "email", address: a.email, source: `custdata-${RUN}` }, // maybe another client's
    ]);

    const { rows, customers } = await exported(b.id);
    expect(customers).toBe(2);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.email === a.email)).toEqual({
      location: "Loc 0",
      name: "Pat Example",
      phone: a.phone,
      email: a.email,
      language: "",
      consent_method: "signed_estimate",
      consent_wording_version: "v1",
      consent_time: "2026-06-30 12:00",
      evidence_ref: "estimate.pdf",
      texts_opted_out: "2026-07-05 10:00",
      emails_opted_out: "",
      do_not_contact: "yes",
      visit_time: "2026-06-30 23:30",
      request_sent: "2026-07-01 10:00",
      reminder_sent: "2026-07-04 10:00",
      link_clicked: "2026-07-02 10:05",
      time_zone: "America/New_York",
    });
    expect(Object.keys(rows[0])).toEqual([...EXPORT_COLUMNS]);
    expect(rows.map((r) => r.email)).not.toContain(other.email);
  });

  it("marks a customer who opted out anywhere as do not contact, without saying where or when", async () => {
    const b = await business("offboarded", 2);
    const platformText = await customer(b);
    const platformEmail = await customer(b);
    const here = await customer(b);
    const clear = await customer(b);
    const source = `custdata-${RUN}`;
    await db.insert(s.suppressionList).values([
      { locationId: null, channel: "sms", address: platformText.phone, source },
      { locationId: null, channel: "email", address: platformEmail.email, source },
      { locationId: here.locationId, channel: "sms", address: here.phone, source },
      // Another location's opt-out alone says nothing about this one.
      { locationId: b.locs[1], channel: "sms", address: clear.phone, source },
    ]);
    const { rows } = await exported(b.id);
    const of = (c: { email: string }) => rows.find((r) => r.email === c.email)!;
    for (const c of [platformText, platformEmail])
      expect(of(c)).toMatchObject({ do_not_contact: "yes", texts_opted_out: "", emails_opted_out: "" });
    expect(of(here).do_not_contact).toBe("yes");
    expect(of(here).texts_opted_out).not.toBe("");
    expect(of(clear).do_not_contact).toBe("");
  });

  it("shows a send whose outcome is unknown as unknown, and a definite failure as not sent", async () => {
    const b = await business("offboarded");
    const at = new Date("2026-07-01T14:00:00Z");
    const base = { sentAt: null, providerMessageId: null };
    const cases: [Partial<typeof s.reviewRequests.$inferInsert>, string][] = [
      [{ ...base, status: "failed", outcomeUnknown: true }, "unknown"],
      [{ ...base, status: "scheduled", maybeSentAt: at }, "unknown"],
      [{ ...base, status: "skipped", skipReason: "opted_out", maybeSentAt: at }, "unknown"],
      [{ ...base, status: "sent", sentAt: at }, "unknown"], // claimed, but the outcome was never written
      [{ ...base, status: "failed" }, ""],
      [{ ...base, status: "scheduled" }, ""],
      [
        { ...base, status: "sent", sentAt: at, maybeSentAt: at, providerMessageId: `SM-${RUN}-retry` },
        "2026-07-01 10:00",
      ],
    ];
    for (const [set, expected] of cases) {
      const c = await customer(b);
      await db.update(s.reviewRequests).set(set).where(eq(s.reviewRequests.id, c.requestId));
      const row = (await exported(b.id)).rows.find((r) => r.email === c.email)!;
      expect(row, JSON.stringify(set)).toMatchObject({ request_sent: expected, reminder_sent: "" });
    }
    // Recorded as sent by its audit row alone (the provider gave no message ID).
    const c = await customer(b);
    await db
      .update(s.reviewRequests)
      .set({ sentAt: at, providerMessageId: null })
      .where(eq(s.reviewRequests.id, c.requestId));
    await db.insert(s.auditLog).values({
      locationId: c.locationId,
      entity: "review_request",
      entityId: c.requestId,
      action: "sent",
      actor: "test",
    });
    // An unknown reminder shows in its own column.
    await db.insert(s.reviewRequests).values({
      visitId: c.visitId,
      scheduledFor: at,
      channel: "sms",
      attempt: 2,
      status: "failed",
      outcomeUnknown: true,
    });
    const row = (await exported(b.id)).rows.find((r) => r.email === c.email)!;
    expect(row).toMatchObject({ request_sent: "2026-07-01 10:00", reminder_sent: "unknown" });
  });

  it("records when the business asked and who asked, once per copy, deleted with the business", async () => {
    const b = await business("offboarded");
    await customer(b);
    await exported(b.id);
    const [row, ...more] = await listExports(b.id);
    expect(more).toEqual([]);
    expect(row).toMatchObject(REQUEST);
    expect(row.exportedAt).toBeInstanceOf(Date);
    await deleteCustomerDataOnRequest(SESSION, b.id, REQUEST);
    expect(await listExports(b.id)).toHaveLength(1);
    await db.delete(s.businesses).where(eq(s.businesses.id, b.id));
    expect(await listExports(b.id)).toEqual([]);
  });

  it("gives no file while the table is not there yet, and the page still works", async () => {
    const b = await business("offboarded");
    await customer(b);
    class Undo extends Error {}
    await db
      .transaction(async (tx) => {
        await tx.execute(sql`alter table customer_data_exports rename to customer_data_exports_gone`);
        const inTx = tx as unknown as typeof db;
        expect(await exportCustomerData(SESSION, b.id, REQUEST, inTx)).toEqual({ ok: false, reason: "not_ready" });
        await tx
          .transaction(async (sp) => {
            expect(await listExports(b.id, sp as unknown as typeof db)).toEqual([]);
          })
          .catch((e) => {
            // The savepoint is aborted by the missing table; only the answer above matters.
            if (e instanceof Error && e.name === "AssertionError") throw e;
          });
        throw new Undo();
      })
      .catch((e) => {
        if (!(e instanceof Undo)) throw e;
      });
    expect(await auditsFor([b.id])).toEqual([]);
  });

  it("gives a row per visit, and one to a customer with no visit", async () => {
    const b = await business("offboarded");
    const a = await customer(b);
    const none = await customer(b);
    await db.delete(s.visits).where(eq(s.visits.id, none.visitId));
    await db.insert(s.visits).values({
      customerId: a.id,
      locationId: a.locationId,
      visitAt: daysAgo(10),
      source: "csv",
      externalVisitId: `cd-${RUN}-second`,
    });
    const { rows, customers } = await exported(b.id);
    expect(customers).toBe(2);
    expect(rows.filter((r) => r.email === a.email)).toHaveLength(2);
    expect(rows.filter((r) => r.email === none.email).map((r) => r.visit_time)).toEqual([""]);
  });

  it("makes cells that look like formulas harmless, and leaves phone numbers and accents alone", async () => {
    const b = await business("offboarded");
    const c = await customer(b);
    const names = [
      '=HYPERLINK("https://evil.example")',
      "+1+cmd|x",
      "-2+3",
      "@SUM(A1)",
      "  =1+1",
      'José, "Pepe"\nNuñez',
    ];
    for (const name of names) {
      await db.update(s.customers).set({ name }).where(eq(s.customers.id, c.id));
      const { rows } = await exported(b.id);
      expect(rows[0].name).toBe(name.startsWith("José") ? name : `'${name}`);
      expect(rows[0].phone).toBe(c.phone);
    }
  });

  it("audits counts only, and keeps the data", async () => {
    const b = await business("offboarded");
    await customer(b);
    await exported(b.id);
    const audits = await auditsFor([b.id]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "customer_data_exported",
      detail: "customers=1;rows=1;requested=2026-12-20",
    });
    expect(JSON.stringify(audits)).not.toContain("Dana");
    expect(await customersOf(b.id)).toHaveLength(1);
  });

  it("refuses other statuses, no customers, and an unknown business", async () => {
    const b = await business("offboarded");
    const run = (id: string) => exportCustomerData(SESSION, id, REQUEST);
    expect(await run(b.id)).toEqual({ ok: false, reason: "no_customers" });
    await customer(b);
    const live = await business("live");
    await customer(live);
    expect(await run(live.id)).toEqual({ ok: false, reason: "not_offboarded" });
    for (const id of [crypto.randomUUID(), "nope"]) expect(await run(id)).toEqual({ ok: false, reason: "no_business" });
    expect(await auditsFor([b.id, live.id])).toEqual([]);
    expect([...(await listExports(b.id)), ...(await listExports(live.id))]).toEqual([]);
  });
});
