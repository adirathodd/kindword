// Runs against the Postgres in DATABASE_URL. Fake data only: example.test emails, 555-01xx numbers.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { COLUMNS, importCsv } from "../intake/importCsv";
import { deletionRequested } from "../optout/deletionBlock";
import { isSuppressed, optOut } from "../optout/optout";
import { deleteCustomerOnRequest, findCustomer, parseDeletionInput, type DeletionInput } from "./customerDeletion";

const RUN = crypto.randomUUID().slice(0, 8);
const SESSION = { sessionId: crypto.randomUUID() };
const DAY = 24 * 60 * 60 * 1000;
const day = (d: number) => new Date(Date.now() - d * DAY).toISOString().slice(0, 10);
const businessIds: string[] = [];
const phones: string[] = [];
const emails: string[] = [];
let n = 0;

type Status = (typeof s.businessStatus.enumValues)[number];
async function business(status: Status = "live", locationCount = 1) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: `Customer Deletion Test ${RUN}`, vertical: "hvac", status })
    .returning();
  businessIds.push(b.id);
  const locs: string[] = [];
  for (let i = 0; i < locationCount; i++) {
    const [l] = await db
      .insert(s.locations)
      .values({ businessId: b.id, name: `Loc ${i}`, timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
      .returning();
    locs.push(l.id);
  }
  const [att] = await db
    .insert(s.consentAttestations)
    .values({ businessId: b.id, signedAt: new Date("2026-01-01"), documentRef: "a.pdf", listDescription: "estimates" })
    .returning();
  return { id: b.id, locs, attestationId: att.id };
}
type Biz = Awaited<ReturnType<typeof business>>;

function person() {
  const k = ++n;
  const p = { phone: `+1609555${String(100 + k).padStart(4, "0")}`, email: `custdel-${RUN}-${k}@example.test` };
  phones.push(p.phone);
  emails.push(p.email);
  return p;
}
const upload = (b: Biz, p: { phone?: string; email?: string }, loc = b.locs[0], visit = day(2)) =>
  importCsv(
    loc,
    `${COLUMNS.join(",")}\nPat Example,${p.phone ?? ""},${p.email ?? ""},${visit},signed_estimate,${day(30)},est.pdf`,
    { attestationId: b.attestationId, consentWordingVersion: "v1" },
  );
const input = (p: { phone?: string; email?: string }): DeletionInput => ({
  ...p,
  receivedOn: "2026-12-20",
  requestedBy: "customer",
});
const customersOf = (b: Biz) => db.select().from(s.customers).where(eq(s.customers.businessId, b.id));
const suppressions = (b: Biz) =>
  db.select().from(s.suppressionList).where(inArray(s.suppressionList.locationId, b.locs));
const audits = () =>
  db
    .select()
    .from(s.auditLog)
    .where(eq(s.auditLog.actor, `operator_session:${SESSION.sessionId}`));
// Find, then delete what was found, as the page does.
async function remove(b: Biz, p: { phone?: string; email?: string }) {
  const shown = (await findCustomer(b.id, input(p))).map((m) => m.id);
  return deleteCustomerOnRequest(SESSION, b.id, input(p), shown);
}

// A database whose every query fails the way a real one does: an error that quotes the address.
const brokenDb = (email: string) => {
  const fail = () => {
    const pg = Object.assign(new Error(`params: ${email}`), { code: "22012" });
    throw new Error(`Failed query, params: ${email}`, { cause: pg });
  };
  return { select: fail, transaction: fail } as unknown as typeof db;
};

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  await db.delete(s.suppressionList).where(inArray(s.suppressionList.address, [...phones, ...emails]));
  await db.delete(s.consentEvidence).where(inArray(s.consentEvidence.normalizedPhone, phones));
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("deleteCustomerOnRequest (FR-20)", () => {
  it("deletes the customer with visits and requests, keeps consent evidence, and leaves other customers", async () => {
    const b = await business();
    const [p, other] = [person(), person()];
    await upload(b, p);
    await upload(b, other);
    const c = (await customersOf(b)).find((x) => x.normalizedPhone === p.phone)!;
    const [v] = await db.select().from(s.visits).where(eq(s.visits.customerId, c.id));
    const [rr] = await db
      .insert(s.reviewRequests)
      .values({ visitId: v.id, scheduledFor: new Date(), channel: "sms", attempt: 1 })
      .returning();
    await db.insert(s.consentEvidence).values({
      businessId: b.id,
      locationId: b.locs[0],
      businessName: "Test",
      normalizedPhone: p.phone,
      consentMethod: "signed_estimate",
      consentWordingVersion: "v1",
      consentAt: c.consentAt!,
      evidenceRef: "est.pdf",
      source: "csv",
      firstTextAt: new Date(),
      lastTextAt: new Date(),
    });

    expect(await remove(b, { phone: p.phone })).toEqual({ ok: true, deleted: 1 });

    expect((await customersOf(b)).map((x) => x.normalizedPhone)).toEqual([other.phone]);
    expect(await db.select().from(s.visits).where(eq(s.visits.id, v.id))).toHaveLength(0);
    expect(await db.select().from(s.reviewRequests).where(eq(s.reviewRequests.id, rr.id))).toHaveLength(0);
    expect(
      await db.select().from(s.consentEvidence).where(eq(s.consentEvidence.normalizedPhone, p.phone)),
    ).toHaveLength(1);
    // Both addresses are blocked although only the phone was given, and only at this business.
    expect(await isSuppressed(b.locs[0], "sms", p.phone)).toBe(true);
    expect(await isSuppressed(b.locs[0], "email", p.email)).toBe(true);
    expect(await isSuppressed((await business()).locs[0], "sms", p.phone)).toBe(false);
  });

  it("a later list or sheet can't add them back, at any location, by either address", async () => {
    const b = await business("live", 2);
    const p = person();
    const fresh = person();
    await upload(b, p);
    await remove(b, { email: p.email });
    const rejected = { ok: true, rows: [{ row: 2, status: "rejected", reason: "deletion_requested" }] };
    expect(await upload(b, p)).toEqual(rejected); // the same row again
    expect(await upload(b, p, b.locs[1], day(1))).toEqual(rejected);
    expect(await upload(b, { phone: p.phone, email: fresh.email })).toEqual(rejected);
    expect(await upload(b, { phone: fresh.phone, email: p.email.toUpperCase() })).toEqual(rejected);
    // A location added after the deletion has no opt-out row of its own; the block covers the whole business.
    const [late] = await db
      .insert(s.locations)
      .values({ businessId: b.id, name: "New", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
      .returning();
    expect(await upload(b, p, late.id)).toEqual(rejected);
    expect(await customersOf(b)).toHaveLength(0);
    // Everyone else, and other businesses, still import.
    expect(await upload(b, fresh)).toMatchObject({ rows: [{ status: "inserted" }] });
    expect(await upload(await business(), p)).toMatchObject({ rows: [{ status: "inserted" }] });
  });

  it("finds the person at every location through the addresses found", async () => {
    const b = await business("live", 2);
    const [p, second] = [person(), person()];
    await upload(b, p);
    await upload(b, { phone: p.phone, email: second.email }, b.locs[1]);
    const found = await findCustomer(b.id, input({ email: p.email }));
    expect(found).toMatchObject([
      { name: "Pat Example", email: p.email, location: "Loc 0", visits: 1 },
      { email: second.email, location: "Loc 1", visits: 1 },
    ]);
    expect(await remove(b, { email: p.email })).toEqual({ ok: true, deleted: 2 });
    for (const l of b.locs) expect(await isSuppressed(l, "email", second.email)).toBe(true);
  });

  it("refuses when a matching record was not shown, and changes nothing", async () => {
    const b = await business("live", 2);
    const p = person();
    await upload(b, p);
    const shown = (await findCustomer(b.id, input(p))).map((m) => m.id);
    await upload(b, p, b.locs[1]);
    expect(await deleteCustomerOnRequest(SESSION, b.id, input(p), shown)).toEqual({ ok: false, reason: "changed" });
    expect(await customersOf(b)).toHaveLength(2);
    expect(await suppressions(b)).toHaveLength(0);
  });

  it("works for any status, and blocks a person who is not on file", async () => {
    for (const status of ["onboarding", "paused", "offboarded"] as const) {
      const b = await business(status);
      const p = person();
      expect(await remove(b, p)).toEqual({ ok: true, deleted: 0 });
      expect(await suppressions(b)).toHaveLength(2);
    }
  });

  it("writes IDs, the date and who sent it to the audit log, once", async () => {
    const b = await business();
    const p = person();
    await upload(b, p);
    const [c] = await customersOf(b);
    await remove(b, p);
    await remove(b, p); // a repeat
    const rows = (await audits()).filter((a) => a.entityId === b.id || a.entityId === c.id);
    expect(rows.map((a) => [a.entity, a.action, a.detail]).sort()).toEqual([
      [
        "business",
        "customer_deletion_request",
        expect.stringMatching(/^received=2026-12-20;from=customer;ref=[0-9a-f-]{36};customers=1$/),
      ],
      ["customer", "deleted", "reason=customer_request"],
    ]);
    const all = JSON.stringify(await audits());
    for (const secret of [p.phone, p.email, "Pat Example"]) expect(all).not.toContain(secret);
  });

  it("a repeat submit writes nothing when only one of the customer's addresses was entered", async () => {
    const b = await business("live", 2);
    const p = person();
    await upload(b, p);
    // An earlier email opt-out whose ID sorts first: the repeat no longer finds this address through the customer.
    await db.insert(s.suppressionList).values({
      id: `00000000${crypto.randomUUID().slice(8)}`,
      locationId: b.locs[0],
      channel: "email",
      address: p.email,
      source: "customer_email",
    });
    const shown = (await findCustomer(b.id, input({ phone: p.phone }))).map((m) => m.id);
    const submit = () => deleteCustomerOnRequest(SESSION, b.id, input({ phone: p.phone }), shown);
    expect(await submit()).toEqual({ ok: true, deleted: 1 });
    expect(await submit()).toEqual({ ok: true, deleted: 0 });
    const requests = (await audits()).filter((a) => a.entityId === b.id && a.action === "customer_deletion_request");
    expect(requests.map((a) => a.detail)).toEqual([expect.stringMatching(/;customers=1$/)]);
  });

  it("records a later request for someone already blocked", async () => {
    const b = await business();
    const [p, q] = [person(), person()];
    await remove(b, p);
    const later = { ...input(p), receivedOn: "2026-12-22" };
    for (const i of [later, later, input(q)]) await deleteCustomerOnRequest(SESSION, b.id, i, []);
    const details = (await audits()).filter((a) => a.entityId === b.id).map((a) => a.detail!.slice(0, 19));
    expect(details.sort()).toEqual(["received=2026-12-20", "received=2026-12-20", "received=2026-12-22"]);
  });

  it("a database error never carries the phone number or email", async () => {
    const b = await business();
    const p = person();
    for (const run of [
      () => findCustomer(b.id, input(p), brokenDb(p.email)),
      () => deleteCustomerOnRequest(SESSION, b.id, input(p), [], brokenDb(p.email)),
    ]) {
      const err = await run().then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toMatch(/failed \(22012\)$/);
      expect(err?.cause).toBeUndefined();
      expect(String(err?.stack)).not.toContain(p.email);
    }
  });

  it("a STOP at the same time as the deletion: both hold", async () => {
    const b = await business();
    const p = person();
    await upload(b, p);
    await Promise.all([remove(b, p), db.transaction((tx) => optOut(tx, b.locs[0], "sms", p.phone, "customer_sms"))]);
    expect(await customersOf(b)).toHaveLength(0);
    const row = (await suppressions(b)).find((r) => r.address === p.phone)!;
    expect(row.source).toBe("customer_sms,deletion_request");
  });

  it("an import running at the same time never leaves the customer on file", async () => {
    const b = await business();
    const p = person();
    await Promise.all([remove(b, p), upload(b, p), upload(b, p, b.locs[0], day(3))]);
    // Either the import came second and was refused, or it came first and the operator is told to look again.
    if ((await customersOf(b)).length) await remove(b, p);
    expect(await customersOf(b)).toHaveLength(0);
    expect(await upload(b, p)).toMatchObject({ rows: [{ reason: "deletion_requested" }] });
  });

  it("unknown business and business with no location", async () => {
    expect(await deleteCustomerOnRequest(SESSION, "nope", input(person()), [])).toMatchObject({
      reason: "no_business",
    });
    expect(await deleteCustomerOnRequest(SESSION, crypto.randomUUID(), input(person()), [])).toMatchObject({
      reason: "no_business",
    });
    const b = await business("onboarding", 0);
    expect(await deleteCustomerOnRequest(SESSION, b.id, input(person()), [])).toMatchObject({ reason: "no_location" });
  });
});

describe("a deletion mark beside an ordinary opt-out (FR-8)", () => {
  const stop = (loc: string, phone: string) => db.transaction((tx) => optOut(tx, loc, "sms", phone, "customer_sms"));
  const rowFor = async (loc: string, address: string) =>
    (
      await db
        .select()
        .from(s.suppressionList)
        .where(and(eq(s.suppressionList.locationId, loc), eq(s.suppressionList.address, address)))
    )[0];

  it("keeps an earlier STOP and its date, and still blocks imports", async () => {
    const b = await business();
    const p = person();
    await stop(b.locs[0], p.phone);
    const before = await rowFor(b.locs[0], p.phone);
    // An ordinary opt-out alone does not stop an import, as before.
    expect(await deletionRequested(b.id, p, db)).toBe(false);
    await remove(b, p);
    expect(await rowFor(b.locs[0], p.phone)).toEqual({ ...before, source: "customer_sms,deletion_request" });
    expect(await deletionRequested(b.id, { phone: p.phone }, db)).toBe(true);
    await remove(b, p);
    expect((await rowFor(b.locs[0], p.phone)).source).toBe("customer_sms,deletion_request");
  });

  it("the first STOP after a deletion counts as new, goes platform-wide and keeps the block", async () => {
    const b = await business();
    const p = person();
    await remove(b, p);
    await db
      .update(s.suppressionList)
      .set({ createdAt: sql`now() - interval '10 days'` })
      .where(eq(s.suppressionList.address, p.phone));
    expect(await stop(b.locs[0], p.phone)).toBe(true);
    expect(await stop(b.locs[0], p.phone)).toBe(false);
    const row = await rowFor(b.locs[0], p.phone);
    expect(row.source).toBe("customer_sms,deletion_request");
    expect(Date.now() - row.createdAt.getTime()).toBeLessThan(DAY);
    expect(
      await db
        .select()
        .from(s.suppressionList)
        .where(and(isNull(s.suppressionList.locationId), eq(s.suppressionList.address, p.phone))),
    ).toHaveLength(1);
    expect(await deletionRequested(b.id, p, db)).toBe(true);
  });
});

describe("parseDeletionInput", () => {
  const NOW = new Date("2026-12-24T03:00:00Z"); // still the 23rd in New York
  const parse = (o: Record<string, string>) =>
    parseDeletionInput(
      { get: (k) => ({ receivedOn: "2026-12-23", requestedBy: "business", ...o })[k] ?? "", all: () => [] },
      NOW,
    );
  it("normalizes the addresses", () => {
    expect(parse({ phone: "(609) 555-0100", email: " Pat@Example.TEST " })).toEqual({
      ok: true,
      value: { phone: "+16095550100", email: "pat@example.test", receivedOn: "2026-12-23", requestedBy: "business" },
    });
  });
  it.each([
    [{}, "phone"],
    [{ phone: "123" }, "phone"],
    [{ email: "nope" }, "email"],
    [{ email: "a@example.test", receivedOn: "2026-02-30" }, "receivedOn"],
    [{ email: "a@example.test", receivedOn: "2026-12-24" }, "receivedOn"],
    [{ email: "a@example.test", requestedBy: "someone" }, "requestedBy"],
  ])("refuses %j", (o, key) => {
    const r = parse(o);
    expect(r.ok ? [] : Object.keys(r.errors)).toEqual([key]);
  });
});
