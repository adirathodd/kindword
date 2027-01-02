// Runs against the Postgres in DATABASE_URL. Fake data only: example.test emails, 555-01xx numbers.
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import Papa from "papaparse";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { COLUMNS, importCsv } from "../intake/importCsv";
import { countsAsPersonOptedOut, isSuppressed, optOut, optOutEmail, unsubscribeToken } from "../optout/optout";
import { lockLocation, scheduleReviewRequests, sendDueRequests } from "../requests/requests";
import { purgeOffboardedBusinesses } from "../retention/businesses";
import {
  correctCustomerOnRequest,
  findForCorrection,
  parseCorrection,
  type CorrectionValues,
} from "./customerCorrection";
import { deleteCustomerOnRequest, type DeletionInput } from "./customerDeletion";
import { exportCustomerData } from "./customerExport";

const RUN = crypto.randomUUID().slice(0, 8);
const SESSION = { sessionId: crypto.randomUUID() };
const DAY = 24 * 60 * 60 * 1000;
const day = (d: number) => new Date(Date.now() - d * DAY).toISOString().slice(0, 10);
const businessIds: string[] = [];
const phones: string[] = [];
const emails: string[] = [];
let n = 0;

async function business(status: "live" | "offboarded" = "live", locationCount = 1) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: `Customer Correction Test ${RUN}`, vertical: "hvac", status: "live" })
    .returning();
  businessIds.push(b.id);
  const locs: string[] = [];
  for (let i = 0; i < locationCount; i++) {
    const [l] = await db
      .insert(s.locations)
      .values({
        businessId: b.id,
        name: `Loc ${i}`,
        timezone: "America/New_York",
        reviewLink: "https://g.page/r/t",
        smsNumber: `+1551${String(Math.floor(Math.random() * 8e6) + 2e6)}`,
      })
      .returning();
    locs.push(l.id);
  }
  const [att] = await db
    .insert(s.consentAttestations)
    .values({ businessId: b.id, signedAt: new Date("2026-01-01"), documentRef: "a.pdf", listDescription: "estimates" })
    .returning();
  const offboard = () => db.update(s.businesses).set({ status }).where(eq(s.businesses.id, b.id));
  return { id: b.id, locs, attestationId: att.id, offboard };
}
type Biz = Awaited<ReturnType<typeof business>>;

const address = () => {
  const email = `custcor-${RUN}-${++n}@example.test`;
  emails.push(email);
  return email;
};
function person() {
  const p = { email: address(), phone: `+1610555${String(100 + n).padStart(4, "0")}` };
  phones.push(p.phone);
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
async function customer(b: Biz, p: { phone?: string; email?: string }, loc?: string) {
  expect((await upload(b, p, loc)).ok).toBe(true);
  return (await customersOf(b)).find(
    (c) => (p.email ? c.normalizedEmail === p.email : c.normalizedPhone === p.phone) && (!loc || c.locationId === loc),
  )!;
}
const reread = async (id: string) => (await db.select().from(s.customers).where(eq(s.customers.id, id)))[0];
const correct = (
  b: Biz,
  p: { phone?: string; email?: string },
  c: { id: string; name: string | null; email: string | null },
  v: Partial<CorrectionValues>,
) =>
  correctCustomerOnRequest(SESSION, b.id, input(p), c.id, {
    name: c.name ?? "",
    email: c.email ?? "",
    removePhone: false,
    ...v,
  });
const audits = (entityId: string) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.actor, `operator_session:${SESSION.sessionId}`), eq(s.auditLog.entityId, entityId)));
async function request(customerId: string, v: Partial<typeof s.reviewRequests.$inferInsert> = {}) {
  const [visit] = await db.select().from(s.visits).where(eq(s.visits.customerId, customerId));
  const [rr] = await db
    .insert(s.reviewRequests)
    .values({ visitId: visit.id, scheduledFor: new Date(), channel: "sms", attempt: 1, ...v })
    .returning();
  return rr;
}
const requestRow = async (id: string) =>
  (await db.select().from(s.reviewRequests).where(eq(s.reviewRequests.id, id)))[0];

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  await db.delete(s.suppressionList).where(inArray(s.suppressionList.address, [...phones, ...emails]));
  await db.delete(s.consentEvidence).where(inArray(s.consentEvidence.normalizedPhone, phones));
  await db.delete(s.offboardedOptOuts).where(inArray(s.offboardedOptOuts.businessId, businessIds));
  await db.delete(s.offboardedAttestations).where(inArray(s.offboardedAttestations.businessId, businessIds));
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("parseCorrection", () => {
  const v = (o: Partial<CorrectionValues>) => parseCorrection({ name: "Pat", email: "", removePhone: false, ...o });
  it("trims, drops NUL, and refuses a bad email or a long name", () => {
    expect(v({ name: " P\0at ", email: " A@example.test " })).toEqual({
      ok: true,
      value: { name: "Pat", email: "A@example.test", removePhone: false },
    });
    expect(v({ email: "nope" })).toMatchObject({ ok: false, errors: { email: expect.any(String) } });
    expect(v({ name: "x".repeat(201) })).toMatchObject({ ok: false, errors: { name: expect.any(String) } });
  });
});

describe("correctCustomerOnRequest (FR-20, FR-23)", () => {
  it.each(["live", "offboarded"] as const)(
    "corrects name and email of one record of a %s business, and keeps the phone's consent",
    async (status) => {
      const b = await business(status, 2);
      const p = person();
      const c = await customer(b, p);
      const elsewhere = await customer(b, p, b.locs[1]);
      await b.offboard();
      const to = address();
      expect(await correct(b, p, c, { name: "Pat Right", email: to.replace("custcor", "CustCor") })).toEqual({
        ok: true,
        changed: true,
      });
      expect(await reread(c.id)).toEqual({
        ...c,
        name: "Pat Right",
        email: to.replace("custcor", "CustCor"),
        normalizedEmail: to,
      });
      expect(await reread(elsewhere.id)).toEqual(elsewhere);
      expect(await db.$count(s.visits, eq(s.visits.customerId, c.id))).toBe(1);
    },
  );

  it("audits IDs and field names only, and the same form sent again writes nothing", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    const v = { name: "Pat Right", email: address(), removePhone: true };
    expect(await correct(b, p, c, v)).toEqual({ ok: true, changed: true });
    expect(await correct(b, { email: p.email }, c, v)).toEqual({ ok: true, changed: false });
    const rows = [...(await audits(c.id)), ...(await audits(b.id))];
    expect(rows.map((r) => [r.action, r.detail])).toEqual([
      ["corrected", "fields=name,email,phone_removed;reason=customer_request"],
      ["customer_correction_request", "received=2026-12-20;from=customer"],
    ]);
  });

  it("removes a wrong phone with its consent record, and needs an email to do it", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    expect(await correct(b, p, c, { removePhone: true })).toEqual({ ok: true, changed: true });
    expect(await reread(c.id)).toMatchObject({
      phone: null,
      normalizedPhone: null,
      consentMethod: null,
      consentWordingVersion: null,
      consentAt: null,
      consentEvidenceRef: null,
      attestationId: null,
      email: p.email,
      optedOutAt: null,
    });

    const only = { phone: person().phone };
    const d = await customer(b, only);
    expect(await correct(b, only, d, { removePhone: true })).toEqual({ ok: false, reason: "email_required" });
    expect(await reread(d.id)).toEqual(d);
    expect(await correct(b, only, d, { removePhone: true, email: address() })).toEqual({ ok: true, changed: true });
    // An email on file can't be cleared either.
    expect(await correct(b, p, await reread(c.id), { email: "" })).toEqual({ ok: false, reason: "email_required" });
  });

  it("a text not sent yet goes to the email instead; a sent one and its reminder are left alone", async () => {
    const b = await business();
    const [p, q] = [person(), person()];
    const [c, d] = [await customer(b, p), await customer(b, q)];
    const due = await request(c.id);
    const sent = await request(d.id, { status: "sent", sentAt: new Date() });
    const reminder = await request(d.id, { attempt: 2 });
    await correct(b, p, c, { removePhone: true });
    await correct(b, q, d, { removePhone: true });
    expect(await requestRow(due.id)).toEqual({ ...due, channel: "email" });
    expect(await requestRow(sent.id)).toEqual(sent);
    expect(await requestRow(reminder.id)).toEqual(reminder);
    expect((await audits(due.id)).map((r) => [r.action, r.detail])).toEqual([
      ["channel_changed", "attempt=1;channel=email;reason=phone_removed"],
    ]);
  });

  it("the next send uses the corrected email, never the old address", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    const to = address();
    // Noon in New York on the visit's next day: inside the window, not stale.
    const now = new Date(`${day(1)}T17:00:00Z`);
    const rr = await request(c.id, { scheduledFor: now });
    await correct(b, p, c, { email: to, removePhone: true });
    const mailed: string[] = [];
    const texted: string[] = [];
    await sendDueRequests(
      {
        sms: {
          send: async (_from: string, number: string) => void texted.push(number),
          parseInbound: async () => null,
        } as never,
        email: { send: async (m: { to: string }) => void mailed.push(m.to) } as never,
      },
      { now, config: { baseUrl: "https://reviews.example.test", postalAddress: "1 Test St" } },
    );
    expect((await requestRow(rr.id)).status).toBe("sent");
    expect(mailed).toContain(to);
    expect(mailed).not.toContain(p.email);
    expect(texted).not.toContain(p.phone);
  });

  it.each([
    ["email", "location"],
    ["phone", "location"],
    ["email", "platform"],
    ["phone", "platform"],
  ] as const)("someone who opted out by %s (%s) stays opted out under a new email", async (by, scope) => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    await db.transaction((tx) =>
      optOut(tx, scope === "location" ? b.locs[0] : null, by === "email" ? "email" : "sms", p[by], "customer_email"),
    );
    const to = address();
    expect(await correct(b, p, c, { email: to, removePhone: true })).toEqual({ ok: true, changed: true });
    expect((await reread(c.id)).optedOutAt).not.toBeNull();
    expect(await isSuppressed(b.locs[0], "email", to)).toBe(true);
    expect(await isSuppressed((await business()).locs[0], "email", to)).toBe(false);
    expect(await isSuppressed(b.locs[0], by === "email" ? "email" : "sms", p[by])).toBe(true); // the old one stays
  });

  it("does not opt out anyone who did not", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    const to = address();
    await correct(b, p, c, { email: to });
    expect((await reread(c.id)).optedOutAt).toBeNull();
    expect(await isSuppressed(b.locs[0], "email", to)).toBe(false);
  });

  it("a later list with the old details is not messaged, and is no opt-out unless they opted out", async () => {
    for (const out of [false, true]) {
      const b = await business();
      const p = person();
      const c = await customer(b, p);
      if (out) await db.transaction((tx) => optOut(tx, b.locs[0], "sms", p.phone, "customer_sms"));
      await correct(b, p, c, { email: address(), removePhone: true });
      for (const old of [{ email: p.email }, { phone: p.phone }]) {
        const again = await customer(b, old);
        expect(again.id).not.toBe(c.id);
        await scheduleReviewRequests({ now: new Date(`${day(1)}T17:00:00Z`) });
        const [visit] = await db.select().from(s.visits).where(eq(s.visits.customerId, again.id));
        const rows = await db.select().from(s.reviewRequests).where(eq(s.reviewRequests.visitId, visit.id));
        expect(rows).toMatchObject([{ status: "skipped", skipReason: "opted_out" }]);
      }
      const sources = await db
        .select({ source: s.suppressionList.source })
        .from(s.suppressionList)
        .where(and(eq(s.suppressionList.locationId, b.locs[0]), eq(s.suppressionList.address, p.email)));
      expect(sources).toEqual([{ source: out ? "correction" : "address_replaced" }]);
    }
  });

  // Audit F-237-1 (Retention): only opt-outs and deletion blocks outlive an offboarded business.
  it("a replaced address nobody opted out is deleted with the offboarded business; opt-outs and deletion blocks are kept", async () => {
    const b = await business("offboarded");
    const [p, out, gone] = [person(), person(), person()];
    const c = await customer(b, p);
    const o = await customer(b, out);
    const g = await customer(b, gone);
    await correct(b, p, c, { email: address(), removePhone: true });
    await db.transaction((tx) => optOut(tx, b.locs[0], "email", out.email, "customer_email"));
    const carried = address();
    await correct(b, out, o, { email: carried });
    // Asked for deletion after a correction: the old address is entered too, and its block becomes a deletion block.
    const corrected = address();
    await correct(b, gone, g, { email: corrected });
    await deleteCustomerOnRequest(SESSION, b.id, input({ email: gone.email }), []);
    await b.offboard();
    await db
      .update(s.businesses)
      .set({ offboardedAt: new Date(Date.now() - 29 * DAY) })
      .where(eq(s.businesses.id, b.id));
    await purgeOffboardedBusinesses();
    expect(await db.$count(s.businesses, eq(s.businesses.id, b.id))).toBe(0);
    const kept = await db
      .select({ address: s.offboardedOptOuts.address, source: s.offboardedOptOuts.source })
      .from(s.offboardedOptOuts)
      .where(eq(s.offboardedOptOuts.businessId, b.id));
    expect(new Map(kept.map((k) => [k.address, k.source]))).toEqual(
      new Map([
        [out.email, "customer_email"],
        [carried, "correction"],
        [gone.email, "deletion_request"],
      ]),
    );
  });

  // Audit F-237-2 (FR-20 export): the block left by a correction is not an opt-out.
  it("the business's export shows no opt-out time for a replaced address nobody opted out", async () => {
    const b = await business("offboarded");
    const [p, out] = [person(), person()];
    const c = await customer(b, p);
    await customer(b, out);
    await correct(b, p, c, { email: address(), removePhone: true });
    await db.transaction((tx) => optOut(tx, b.locs[0], "email", out.email, "customer_email"));
    await customer(b, { email: p.email }); // a later list with the old details
    await customer(b, { phone: p.phone });
    await b.offboard();
    const r = await exportCustomerData(SESSION, b.id, { requestedOn: "2026-12-20", requestedBy: "Dana Owner" });
    if (!r.ok) throw new Error(r.reason);
    const rows = Papa.parse<Record<string, string>>(r.csv, { header: true }).data;
    // Still "do not contact": this location has the address blocked.
    const blocked = { texts_opted_out: "", emails_opted_out: "", do_not_contact: "yes" };
    expect(rows.find((x) => x.email === p.email)).toMatchObject(blocked);
    expect(rows.find((x) => x.phone === p.phone)).toMatchObject(blocked);
    expect(rows.find((x) => x.email === out.email)).toMatchObject({
      emails_opted_out: expect.stringMatching(/^\d{4}-/),
      do_not_contact: "yes",
    });
  });

  // Audit F-237-3 (FR-6): the fallback email goes by the customer's details as they are when the text is refused.
  it.each([
    ["the email", false],
    ["the phone", true],
  ])("a text refused while %s is being corrected still goes by email", async (_what, removePhone) => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    const now = new Date(`${day(1)}T17:00:00Z`);
    const rr = await request(c.id, { scheduledFor: now });
    await sendDueRequests(
      {
        sms: {
          send: async (_from: string, to: string) => {
            if (to === p.phone) await correct(b, p, c, removePhone ? { removePhone } : { email: address() });
            throw Object.assign(new Error("refused"), { refused: true });
          },
          parseInbound: async () => null,
        } as never,
        email: { send: async () => undefined } as never,
      },
      { now, config: { baseUrl: "https://reviews.example.test", postalAddress: "1 Test St" } },
    );
    const rows = await db.select().from(s.reviewRequests).where(eq(s.reviewRequests.visitId, rr.visitId));
    expect(rows.map((r) => [r.channel, r.status]).sort()).toEqual([
      ["email", "scheduled"],
      ["sms", "failed"],
    ]);
  });

  it("an email corrected by mistake can be put back and is messaged again", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    const wrong = address();
    await correct(b, p, c, { email: wrong });
    expect(await isSuppressed(b.locs[0], "email", p.email)).toBe(true);
    expect(await correct(b, { email: wrong }, c, { email: p.email })).toEqual({ ok: true, changed: true });
    expect(await isSuppressed(b.locs[0], "email", p.email)).toBe(false);
    expect((await reread(c.id)).optedOutAt).toBeNull();
  });

  it("an unsubscribe link in an email sent before the correction opts out the new email too, counted once", async () => {
    const b = await business();
    const p = { email: address() };
    const c = await customer(b, p);
    const rr = await request(c.id, { channel: "email", status: "sent", sentAt: new Date() });
    const token = unsubscribeToken(b.locs[0], p.email, rr.id);
    const to = address();
    await correct(b, p, c, { email: to });
    for (let i = 0; i < 2; i++) expect(await optOutEmail(token)).toBe("opted_out");
    expect((await reread(c.id)).optedOutAt).not.toBeNull();
    expect(await isSuppressed(b.locs[0], "email", to)).toBe(true);
    expect(await isSuppressed((await business()).locs[0], "email", p.email)).toBe(true); // platform-wide, as before
    expect(await db.$count(s.auditLog, and(eq(s.auditLog.locationId, b.locs[0]), countsAsPersonOptedOut))).toBe(1);
    // A link from before request IDs were in it still works for its own address.
    const old = address();
    expect(await optOutEmail(unsubscribeToken(b.locs[0], old))).toBe("opted_out");
    expect(await isSuppressed(b.locs[0], "email", old)).toBe(true);
  });

  it("a STOP, then an unsubscribe from the old address, counts one person", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    const rr = await request(c.id, { channel: "email", status: "sent", sentAt: new Date() });
    await correct(b, p, c, { email: address() });
    await db.transaction((tx) => optOut(tx, b.locs[0], "sms", p.phone, "customer_sms"));
    await optOutEmail(unsubscribeToken(b.locs[0], p.email, rr.id));
    expect(await db.$count(s.auditLog, and(eq(s.auditLog.locationId, b.locs[0]), countsAsPersonOptedOut))).toBe(1);
  });

  it("a STOP from a number removed after an unsubscribe is new, so it is confirmed, and counts no second person", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    await db.transaction((tx) => optOut(tx, b.locs[0], "email", p.email, "customer_email"));
    await correct(b, p, c, { removePhone: true });
    expect(await db.transaction((tx) => optOut(tx, b.locs[0], "sms", p.phone, "customer_sms"))).toBe(true);
    expect(await db.transaction((tx) => optOut(tx, b.locs[0], "sms", p.phone, "customer_sms"))).toBe(false);
    expect(await db.$count(s.auditLog, and(eq(s.auditLog.locationId, b.locs[0]), countsAsPersonOptedOut))).toBe(1);
  });

  it("a text being scheduled at that moment is moved to email too", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    let run: ReturnType<typeof correct> | undefined;
    const rr = await db.transaction(async (tx) => {
      await lockLocation(tx, b.locs[0]);
      const [visit] = await tx.select().from(s.visits).where(eq(s.visits.customerId, c.id));
      run = correct(b, p, c, { removePhone: true });
      await new Promise((r) => setTimeout(r, 200));
      const [row] = await tx
        .insert(s.reviewRequests)
        .values({ visitId: visit.id, scheduledFor: new Date(), channel: "sms", attempt: 1 })
        .returning();
      return row;
    });
    expect(await run).toEqual({ ok: true, changed: true });
    expect((await requestRow(rr.id)).channel).toBe("email");
  });

  it("a STOP or a deletion request takes over the block on a replaced number", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    await correct(b, p, c, { email: address(), removePhone: true });
    expect(await db.transaction((tx) => optOut(tx, b.locs[0], "sms", p.phone, "customer_sms"))).toBe(true);
    await deleteCustomerOnRequest(SESSION, b.id, input({ email: p.email }), []);
    const rows = await db
      .select({ address: s.suppressionList.address, source: s.suppressionList.source })
      .from(s.suppressionList)
      .where(and(eq(s.suppressionList.locationId, b.locs[0]), inArray(s.suppressionList.address, [p.phone, p.email])));
    expect(rows.find((r) => r.address === p.phone)?.source).toBe("customer_sms");
    expect(rows.find((r) => r.address === p.email)?.source).toBe("deletion_request");
  });

  it("waits for a STOP being recorded at that moment, so it is not lost", async () => {
    const b = await business();
    const p = person();
    const c = await customer(b, p);
    let run: ReturnType<typeof correct> | undefined;
    await db.transaction(async (tx) => {
      await optOut(tx, b.locs[0], "sms", p.phone, "customer_sms");
      run = correct(b, p, c, { removePhone: true });
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(await run).toEqual({ ok: true, changed: true });
    expect((await reread(c.id)).optedOutAt).not.toBeNull();
  });

  it("refuses an email another record has, or whose holder asked for deletion", async () => {
    const b = await business("live", 2);
    const [p, q, gone] = [person(), person(), person()];
    const c = await customer(b, p);
    await customer(b, q);
    const g = await customer(b, gone, b.locs[1]);
    await deleteCustomerOnRequest(SESSION, b.id, input(gone), [g.id]);
    expect(await correct(b, p, c, { email: q.email.toUpperCase() })).toEqual({ ok: false, reason: "email_in_use" });
    expect(await correct(b, p, c, { email: gone.email })).toEqual({ ok: false, reason: "email_deleted" });
    expect(await reread(c.id)).toEqual(c);
    expect(await audits(c.id)).toEqual([]);
  });

  it("changes only a record found for the addresses entered, at this business", async () => {
    const [a, b] = [await business(), await business()];
    const [p, q] = [person(), person()];
    const c = await customer(a, p);
    const other = await customer(a, q);
    const no = { ok: false, reason: "changed" };
    expect(await correct(a, p, other, { name: "X" })).toEqual(no);
    expect(await correct(b, p, c, { name: "X" })).toEqual(no);
    expect(await correct(a, p, { ...c, id: "nope" }, { name: "X" })).toEqual(no);
    expect(await correct({ ...a, id: crypto.randomUUID() }, p, c, { name: "X" })).toEqual({
      ok: false,
      reason: "no_business",
    });
    expect(await reread(c.id)).toEqual(c);
    expect(await findForCorrection(b.id, input(p))).toEqual([]);
  });

  it("a database error never quotes the address", async () => {
    const p = person();
    const fail = () => {
      throw new Error(`Failed query, params: ${p.email}`, {
        cause: Object.assign(new Error(p.email), { code: "22012" }),
      });
    };
    const broken = { select: fail, transaction: fail } as unknown as typeof db;
    const id = crypto.randomUUID();
    const v = { name: "", email: p.email, removePhone: false };
    await expect(correctCustomerOnRequest(SESSION, id, input(p), id, v, broken)).rejects.toThrow(
      /^correcting a customer failed \(22012\)$/,
    );
  });
});
