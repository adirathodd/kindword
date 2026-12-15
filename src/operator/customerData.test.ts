// Runs against the Postgres in DATABASE_URL. Fake data only: example.test emails, 555-01xx numbers.
import { and, eq, inArray, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { customerDataSummary, deleteCustomerDataOnRequest } from "./customerData";
import { customerDataSection } from "./customerDataSection";

const RUN = crypto.randomUUID().slice(0, 8);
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
    .values({ visitId: v.id, scheduledFor: daysAgo(50), channel: "sms", attempt: 1, status: "sent" })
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
    const r = await deleteCustomerDataOnRequest(SESSION, b.id, { confirmed: true });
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
    expect(await deleteCustomerDataOnRequest(SESSION, b.id, { confirmed: true })).toEqual({ ok: true, deleted: 1 });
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
    await deleteCustomerDataOnRequest(SESSION, b.id, { confirmed: true });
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
    expect(summary[0]).toMatchObject({ action: "customer_data_deleted", detail: "customers=2" });
    for (const x of rows) {
      expect(x.detail).not.toContain(c1.phone);
      expect(x.detail).not.toContain("example.test");
    }
  });

  it("works through several batches", async () => {
    const b = await business("offboarded", 2);
    for (let i = 0; i < 5; i++) await customer(b, b.locs[i % 2]);
    expect(await deleteCustomerDataOnRequest(SESSION, b.id, { confirmed: true, batch: 2 })).toEqual({
      ok: true,
      deleted: 5,
    });
    expect(await customersOf(b.id)).toHaveLength(0);
  });

  it("is idempotent: a second submit deletes nothing and writes no audit row", async () => {
    const b = await business("offboarded");
    const c = await customer(b);
    await deleteCustomerDataOnRequest(SESSION, b.id, { confirmed: true });
    const before = await auditsFor([c.id, b.id]);
    expect(await deleteCustomerDataOnRequest(SESSION, b.id, { confirmed: true })).toEqual({ ok: true, deleted: 0 });
    expect(await auditsFor([c.id, b.id])).toHaveLength(before.length);
  });

  it.each(["onboarding", "live", "paused"] as const)("refuses a %s business and deletes nothing", async (status) => {
    const b = await business(status);
    const c = await customer(b);
    expect(await deleteCustomerDataOnRequest(SESSION, b.id, { confirmed: true })).toEqual({
      ok: false,
      reason: "not_offboarded",
    });
    expect(await customersOf(b.id)).toEqual([{ id: c.id }]);
    expect(await auditsFor([c.id, b.id])).toHaveLength(0);
  });

  it("stops at once if the business is switched back from offboarded mid-run, keeping the rest", async () => {
    const b = await business("offboarded");
    for (let i = 0; i < 3; i++) await customer(b);
    const r = await deleteCustomerDataOnRequest(SESSION, b.id, {
      confirmed: true,
      batch: 1,
      afterBatch: async () => {
        await db.update(s.businesses).set({ status: "live" }).where(eq(s.businesses.id, b.id));
      },
    });
    expect(r).toEqual({ ok: true, deleted: 1 });
    expect(await customersOf(b.id)).toHaveLength(2);
    const summary = (await auditsFor([b.id])).filter((x) => x.action === "customer_data_deleted");
    expect(summary.map((x) => x.detail)).toEqual(["customers=1"]);
  });

  it("stops when the purge deletes the business mid-run", async () => {
    const b = await business("offboarded");
    for (let i = 0; i < 2; i++) await customer(b);
    const r = await deleteCustomerDataOnRequest(SESSION, b.id, {
      confirmed: true,
      batch: 1,
      afterBatch: async () => {
        await db.delete(s.businesses).where(eq(s.businesses.id, b.id));
      },
    });
    expect(r).toEqual({ ok: true, deleted: 1 });
  });

  it("needs the ticked confirmation", async () => {
    const b = await business("offboarded");
    await customer(b);
    expect(await deleteCustomerDataOnRequest(SESSION, b.id, { confirmed: false })).toEqual({
      ok: false,
      reason: "needs_confirmation",
    });
    expect(await customersOf(b.id)).toHaveLength(1);
  });

  it("answers no_business for an unknown or malformed ID", async () => {
    for (const id of [crypto.randomUUID(), "not-a-uuid"])
      expect(await deleteCustomerDataOnRequest(SESSION, id, { confirmed: true })).toEqual({
        ok: false,
        reason: "no_business",
      });
  });

  it("leaves other businesses' customers alone", async () => {
    const gone = await business("offboarded");
    const other = await business("offboarded");
    await customer(gone);
    const kept = await customer(other);
    await deleteCustomerDataOnRequest(SESSION, gone.id, { confirmed: true });
    expect(await customersOf(other.id)).toEqual([{ id: kept.id }]);
  });
});

describe("customerDataSummary", () => {
  it("counts the customers a business still holds", async () => {
    const b = await business("offboarded", 2);
    await customer(b, b.locs[0]);
    await customer(b, b.locs[1]);
    expect(await customerDataSummary(b.id)).toEqual({ status: "offboarded", customers: 2 });
    expect(await customerDataSummary(crypto.randomUUID())).toBeNull();
    expect(await customerDataSummary("nope")).toBeNull();
  });
});

describe("customerDataSection", () => {
  it("offers deletion with a required confirmation while customers are stored", () => {
    const h = customerDataSection("b-1", { customers: 3 });
    expect(h).toContain("3 customers are still stored");
    expect(h).toContain('action="/operator/businesses/b-1/customer-data"');
    expect(h).toMatch(/<input type="checkbox" name="confirm" value="yes" required/);
    expect(h).toContain("Delete customer data now");
    expect(h).not.toContain("aria-invalid");
    expect(customerDataSection("b-1", { customers: 1 })).toContain("1 customer is still stored");
  });

  it("shows the error under the box", () => {
    const h = customerDataSection("b-1", { customers: 1, error: "Tick the box." });
    expect(h).toContain('aria-invalid="true"');
    expect(h).toContain('aria-describedby="customer-data-hint customer-data-error"');
    expect(h).toContain('<p class="field-error" id="customer-data-error">Tick the box.</p>');
  });

  it("says nothing is stored, with no form, once deleted", () => {
    const h = customerDataSection("b-1", { customers: 0 });
    expect(h).toContain("No customer records are stored for this business.");
    expect(h).not.toContain("<form");
  });

  it("escapes the business ID", () => {
    expect(customerDataSection('"><script>', { customers: 2 })).not.toContain('"><script>');
  });
});
