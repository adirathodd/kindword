// Runs against the Postgres in DATABASE_URL. Fake data only: example.test emails, 555-01xx numbers.
import { and, eq, inArray, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import Papa from "papaparse";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { COPY_COLUMNS, copyCustomerOnRequest, findForCopy } from "./customerCopy";
import type { DeletionInput } from "./customerDeletion";

const RUN = crypto.randomUUID().slice(0, 8);
const SESSION = { sessionId: crypto.randomUUID() };
const CONSENT_AT = new Date("2026-06-01T14:00:00Z");
const businessIds: string[] = [];
const phones: string[] = [];
let n = 0;

const newPhone = () => {
  const p = `+1${212 + Math.floor(Math.random() * 700)}555${String(100 + (++n % 100)).padStart(4, "0")}`;
  phones.push(p);
  return p;
};
const newEmail = (tag = "c") => `${tag}-${RUN}-${++n}@example.test`;
const request = (contact: { phone?: string; email?: string }): DeletionInput => ({
  ...contact,
  receivedOn: "2026-12-20",
  requestedBy: "customer",
});

async function business(locationCount = 1, status: "live" | "offboarded" = "live") {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: `Customer Copy Test ${RUN}`, vertical: "hvac", status })
    .returning();
  businessIds.push(b.id);
  const locs = await db
    .insert(s.locations)
    .values(
      Array.from({ length: locationCount }, (_, i) => ({
        businessId: b.id,
        name: `Loc ${i}`,
        timezone: "America/New_York",
        reviewLink: "https://g.page/r/t",
      })),
    )
    .returning();
  const [att] = await db
    .insert(s.consentAttestations)
    .values({ businessId: b.id, signedAt: CONSENT_AT, documentRef: "attest.pdf", listDescription: "estimates" })
    .returning();
  return { id: b.id, locs: locs.map((l) => l.id), attestationId: att.id };
}

async function customer(
  b: Awaited<ReturnType<typeof business>>,
  o: { name: string; phone?: string; email?: string; location?: number; proof?: string },
) {
  const [c] = await db
    .insert(s.customers)
    .values({
      locationId: b.locs[o.location ?? 0],
      businessId: b.id,
      name: o.name,
      email: o.email,
      normalizedEmail: o.email?.toLowerCase(),
      ...(o.phone && {
        // As typed by the business: the lookups must not depend on it.
        phone: o.phone.replace(/^\+1(\d{3})(\d{3})/, "($1) $2-"),
        normalizedPhone: o.phone,
        consentMethod: "signed_estimate" as const,
        consentWordingVersion: "v1",
        consentAt: CONSENT_AT,
        consentEvidenceRef: o.proof ?? "estimate.pdf",
        attestationId: b.attestationId,
      }),
    })
    .returning();
  return c;
}

type Row = Record<(typeof COPY_COLUMNS)[number], string>;
const parse = (csv: string) => Papa.parse<Row>(csv, { header: true }).data;
const value = (rows: Row[], record: string, detail: string) =>
  rows.find((r) => r.record === record && r.detail === detail)?.value;

// Copies with everything found shown, and the given records ticked.
async function copy(businessId: string, input: DeletionInput, include: string[]) {
  const { matches } = await findForCopy(businessId, input);
  const r = await copyCustomerOnRequest(SESSION, businessId, input, { shown: matches.map((m) => m.id), include });
  if (!r.ok) throw new Error(r.reason);
  return { rows: parse(r.csv), csv: r.csv };
}
const audits = (entityIds: string[]) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(inArray(s.auditLog.entityId, entityIds), eq(s.auditLog.actor, `operator_session:${SESSION.sessionId}`)));

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  await db.delete(s.consentEvidence).where(inArray(s.consentEvidence.businessId, businessIds));
  await db.delete(s.suppressionList).where(like(s.suppressionList.address, `%${RUN}%`));
  await db.delete(s.suppressionList).where(inArray(s.suppressionList.address, phones));
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("a copy of one customer's data (FR-20)", () => {
  it("holds everything kept about the person at that business, in the location's time", async () => {
    const b = await business();
    const phone = newPhone();
    const email = newEmail("Pat");
    const c = await customer(b, { name: "Pat Example", phone, email });
    const [v1, v2, v3] = await db
      .insert(s.visits)
      .values(
        ["2026-06-02T15:00:00Z", "2026-10-02T15:00:00Z", "2026-12-02T15:00:00Z"].map((at, i) => ({
          customerId: c.id,
          locationId: b.locs[0],
          visitAt: new Date(at),
          source: "csv" as const,
          externalVisitId: `secret-row-${RUN}-${i}`,
        })),
      )
      .returning();
    const base = { channel: "sms" as const, scheduledFor: new Date("2026-06-02T17:00:00Z") };
    await db.insert(s.reviewRequests).values([
      {
        ...base,
        visitId: v1.id,
        attempt: 1,
        status: "sent",
        sentAt: new Date("2026-06-02T17:00:00Z"),
        providerMessageId: `SM-${RUN}`,
        clickedAt: new Date("2026-06-03T12:30:00Z"),
      },
      {
        ...base,
        visitId: v1.id,
        attempt: 2,
        status: "sent",
        sentAt: new Date("2026-06-05T17:00:00Z"),
        providerMessageId: `SM-${RUN}-2`,
      },
      { ...base, visitId: v2.id, attempt: 1, status: "failed", outcomeUnknown: true },
      { ...base, visitId: v3.id, attempt: 1, status: "scheduled" },
    ]);
    await db.insert(s.smsOptIns).values({
      locationId: b.locs[0],
      businessId: b.id,
      normalizedPhone: phone,
      consentWordingVersion: "2026-11-26-draft",
      consentAt: new Date("2026-05-01T16:00:00Z"),
    });
    await db.insert(s.consentEvidence).values({
      businessId: b.id,
      locationId: b.locs[0],
      businessName: "x",
      normalizedPhone: phone,
      consentMethod: "signed_estimate",
      consentWordingVersion: "v1",
      consentAt: CONSENT_AT,
      evidenceRef: "estimate.pdf",
      source: "csv",
      firstTextAt: new Date("2026-06-02T17:00:00Z"),
      lastTextAt: new Date("2026-06-05T17:00:00Z"),
    });
    await db.insert(s.suppressionList).values([
      {
        locationId: b.locs[0],
        channel: "email",
        address: email.toLowerCase(),
        source: "unsubscribe",
        createdAt: new Date("2026-06-06T16:00:00Z"),
      },
    ]);

    const { rows, csv } = await copy(b.id, request({ phone }), [c.id]);
    const tz = "(America/New_York)";
    const rec = "Customer record 1";
    expect(value(rows, rec, "Name")).toBe("Pat Example");
    expect(value(rows, rec, "Phone")).toBe(phone);
    expect(value(rows, rec, "Email")).toBe(email);
    expect(value(rows, rec, "Consent to texts: how it was given")).toBe("Signed estimate");
    expect(value(rows, rec, "Consent to texts: time")).toBe(`2026-06-01 10:00 ${tz}`);
    expect(value(rows, rec, "Consent to texts: proof")).toBe("estimate.pdf");
    expect(value(rows, `${rec}, visit 1`, "Visit time")).toBe(`2026-06-02 11:00 ${tz}`);
    expect(value(rows, `${rec}, visit 1`, "Review request sent")).toBe(`2026-06-02 13:00 ${tz}`);
    expect(value(rows, `${rec}, visit 1`, "Reminder sent")).toBe(`2026-06-05 13:00 ${tz}`);
    expect(value(rows, `${rec}, visit 1`, "Review link opened")).toBe(`2026-06-03 08:30 ${tz}`);
    expect(value(rows, `${rec}, visit 2`, "Review request sent")).toBe("unknown");
    expect(value(rows, `${rec}, visit 3`, "Visit time")).toBe(`2026-12-02 10:00 ${tz}`); // winter time
    expect(value(rows, `${rec}, visit 3`, "Review request sent")).toBeUndefined(); // not sent yet
    expect(value(rows, "Opt-in page sign-up 1", "Time")).toBe(`2026-05-01 12:00 ${tz}`);
    expect(value(rows, "Proof of consent for texts 1", "Last text")).toBe(`2026-06-05 13:00 ${tz}`);
    // Found by phone, yet the opt-out of the record's email is there too.
    expect(value(rows, "Opt-out 1", "Phone or email")).toBe(email.toLowerCase());
    expect(value(rows, "Opt-out 1", "Opted out")).toBe(`2026-06-06 12:00 ${tz}`);
    expect(value(rows, "Do not contact", "Yes")).toBe(email.toLowerCase());
    for (const internal of [c.id, b.id, b.locs[0], v1.id, `secret-row-${RUN}`, `SM-${RUN}`])
      expect(csv).not.toContain(internal);
  });

  it("gives one person nothing of another who shares their phone", async () => {
    const b = await business(2);
    const phone = newPhone();
    const [patEmail, samEmail] = [newEmail("pat"), newEmail("sam")];
    const pat = await customer(b, { name: "Pat", phone, email: patEmail, location: 0, proof: "pat.pdf" });
    const sam = await customer(b, { name: "Sam", phone, email: samEmail, location: 1, proof: "sam.pdf" });
    await db.insert(s.consentEvidence).values(
      [pat, sam].map((c) => ({
        businessId: b.id,
        locationId: c.locationId,
        businessName: "x",
        normalizedPhone: phone,
        consentMethod: "signed_estimate" as const,
        consentWordingVersion: "v1",
        consentAt: CONSENT_AT,
        evidenceRef: c.consentEvidenceRef!,
        source: "csv" as const,
        firstTextAt: CONSENT_AT,
        lastTextAt: CONSENT_AT,
      })),
    );
    await db.insert(s.suppressionList).values([
      { locationId: b.locs[1], channel: "email", address: samEmail, source: "unsubscribe" },
      { locationId: b.locs[1], channel: "sms", address: phone, source: "customer_sms" },
    ]);
    await db.insert(s.smsOptIns).values({
      locationId: b.locs[1],
      businessId: b.id,
      normalizedPhone: phone,
      consentWordingVersion: "v1",
      consentAt: CONSENT_AT,
    });

    const input = request({ email: patEmail });
    expect((await findForCopy(b.id, input)).matches.map((m) => m.id).sort()).toEqual([pat.id, sam.id].sort());
    const { csv } = await copy(b.id, input, [pat.id]);
    expect(csv).toContain("pat.pdf");
    for (const x of ["Sam", samEmail, "sam.pdf"]) expect(csv).not.toContain(x);
    // Both ticked: one person with two records.
    expect(csv).not.toContain("Loc 1"); // where Sam is a customer, signed up and sent a STOP
    expect(csv).toContain(`Do not contact,,Yes,${phone}`); // the shared phone is blocked for both
    const both = await copy(b.id, input, [pat.id, sam.id]);
    expect(value(both.rows, "Opt-in page sign-up 1", "Phone")).toBe(phone);
    expect(value(both.rows, "Opt-out 1", "Phone or email")).toBeTruthy();
    expect(value(both.rows, "Customer record 2", "Name")).toBe("Sam");
    expect(both.csv).toContain("sam.pdf");
    // Records gone, proof kept: a reference can name someone, so it is not given.
    await db.delete(s.customers).where(eq(s.customers.businessId, b.id));
    const later = await copy(b.id, request({ phone }), []);
    expect(value(later.rows, "Proof of consent for texts 2", "Proof")).toBe("on file");
    expect(later.csv).not.toContain(".pdf");
  });

  it("never reads another business, and says do not contact without where or when", async () => {
    const [mine, other] = [await business(), await business()];
    const email = newEmail();
    const c = await customer(mine, { name: "Pat", email });
    const theirs = await customer(other, { name: "Pat Elsewhere", email });
    await db.insert(s.suppressionList).values([
      { locationId: other.locs[0], channel: "email", address: email, source: `other-client-${RUN}` },
      { locationId: null, channel: "email", address: email, source: `platform-${RUN}` },
    ]);
    const { rows, csv } = await copy(mine.id, request({ email }), [c.id]);
    expect(csv).not.toContain("Elsewhere");
    expect(rows.filter((r) => r.record.startsWith("Opt-out"))).toEqual([]);
    expect(rows.filter((r) => r.record === "Do not contact")).toEqual([
      { record: "Do not contact", location: "", detail: "Yes", value: email },
    ]);
    // Another business's record can't be ticked in.
    const forged = { shown: [c.id, theirs.id], include: [theirs.id] };
    expect(await copyCustomerOnRequest(SESSION, mine.id, request({ email }), forged)).toEqual({
      ok: false,
      reason: "changed",
    });
  });

  it("an opt-out at another business alone is not something this business holds", async () => {
    const [mine, other] = [await business(), await business()];
    const email = newEmail();
    await db
      .insert(s.suppressionList)
      .values({ locationId: other.locs[0], channel: "email", address: email, source: "unsubscribe" });
    expect(await findForCopy(mine.id, request({ email }))).toEqual({ matches: [], other: false });
    expect(await copyCustomerOnRequest(SESSION, mine.id, request({ email }), { shown: [], include: [] })).toEqual({
      ok: false,
      reason: "empty",
    });
  });

  it("copies what is kept for a phone with no customer record, such as after a deletion", async () => {
    const b = await business(1, "offboarded");
    const phone = newPhone();
    await db
      .insert(s.suppressionList)
      .values({ locationId: b.locs[0], channel: "sms", address: phone, source: "deletion_request" });
    expect(await findForCopy(b.id, request({ phone }))).toEqual({ matches: [], other: true });
    const { rows } = await copy(b.id, request({ phone }), []);
    expect(value(rows, "Opt-out 1", "Blocked after a deletion request")).toBeTruthy();
    expect(value(rows, "Opt-out 1", "Opted out")).toBeUndefined();
  });

  it("refuses when a record was not shown, was deleted meanwhile, or none is ticked", async () => {
    const b = await business();
    const email = newEmail();
    const c = await customer(b, { name: "Pat", email });
    const input = request({ email });
    const run = (shown: string[], include: string[]) => copyCustomerOnRequest(SESSION, b.id, input, { shown, include });
    expect(await run([], [c.id])).toEqual({ ok: false, reason: "changed" });
    const none = (include: string[]) =>
      copyCustomerOnRequest(SESSION, b.id, input, { shown: [c.id], include, none: true });
    expect(await run([c.id], [])).toEqual({ ok: false, reason: "unticked" });
    expect(await none([c.id])).toEqual({ ok: false, reason: "unticked" });
    expect(await none([])).toEqual({ ok: false, reason: "empty" });
    // Still refused when something else is kept, which would otherwise give a file without their record.
    await db
      .insert(s.suppressionList)
      .values({ locationId: b.locs[0], channel: "email", address: email, source: "customer_sms,deletion_request" });
    expect(await run([c.id], [])).toEqual({ ok: false, reason: "unticked" });
    await db.delete(s.customers).where(eq(s.customers.id, c.id));
    expect(await run([c.id], [c.id])).toEqual({ ok: false, reason: "changed" });
    expect(await copyCustomerOnRequest(SESSION, crypto.randomUUID(), input, { shown: [], include: [] })).toEqual({
      ok: false,
      reason: "no_business",
    });
    expect(await audits([b.id, c.id])).toEqual([]);
  });

  it("records every copy with IDs, counts and the request, never a name or address", async () => {
    const b = await business();
    const email = newEmail();
    const c = await customer(b, { name: "=HYPERLINK(1)", email });
    const { csv } = await copy(b.id, request({ email }), [c.id]);
    expect(csv).toContain("'=HYPERLINK(1)"); // not run as a formula by a spreadsheet
    await copy(b.id, request({ email }), [c.id]);
    const rows = await audits([b.id, c.id]);
    expect(rows.map((r) => [r.entity, r.action, r.detail]).sort()).toEqual([
      ["business", "customer_copy_request", "received=2026-12-20;from=customer;customers=1;rows=2"],
      ["business", "customer_copy_request", "received=2026-12-20;from=customer;customers=1;rows=2"],
      ["customer", "exported", "reason=customer_request"],
      ["customer", "exported", "reason=customer_request"],
    ]);
  });

  it("a database error names no phone or email", async () => {
    const broken = {
      select: () => {
        throw new Error("select ... pat@example.test");
      },
    } as never;
    const e = await findForCopy(crypto.randomUUID(), request({ email: "pat@example.test" }), broken).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(String(e)).not.toContain("pat@example.test");
  });
});
