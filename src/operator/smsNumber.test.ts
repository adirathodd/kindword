// The operator sets a location's texting number (SPEC FR-1, FR-6, FR-8). Runs against the Postgres in DATABASE_URL.
// Fake data only (555 numbers); the SMS provider is a fake, so nothing reaches Twilio.
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, type Db } from "../db/client";
import * as s from "../db/schema";
import { handleInboundSms } from "../optout/optout";
import { scheduleReviewRequests, sendDueRequests } from "../requests/requests";
import { createBusinessWithLocation, updateLocation } from "./businesses";
import { parseSmsNumber, saveSmsNumber, smsNumberTarget } from "./smsNumber";
import { changeBusinessStatus } from "./status";

const SESSION = { sessionId: "00000000-0000-4000-8000-000000000008" };
const NOW = new Date("2026-12-01T17:00:00Z"); // noon in New York
const N1 = "+12015550171";
const N2 = "+12015550172";
const N3 = "+12015550173";
const CUSTOMER = "+12015550174";
const OLD_CUSTOMER = "+12015550179";
const LOC = { name: "Paterson", reviewLink: "https://g.page/r/sms/review", timezone: "America/New_York" };
const businessIds: string[] = [];

async function create() {
  const r = await createBusinessWithLocation(
    SESSION,
    { name: "Number Test Plumbing", vertical: "plumbing", languages: ["en"], toneNotes: null, approvedFacts: null },
    LOC,
    { now: NOW },
  );
  businessIds.push(r.businessId);
  return r;
}
const save = (r: { businessId: string; locationId: string }, n: string | null) =>
  saveSmsNumber(SESSION, r.businessId, r.locationId, n, { now: NOW });
const stored = async (r: { businessId: string; locationId: string }) =>
  (await smsNumberTarget(r.businessId, r.locationId))!.location.smsNumber;
const updates = (locationId: string) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.locationId, locationId), eq(s.auditLog.action, "updated")));

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
});
afterAll(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
  await db.delete(s.suppressionList).where(inArray(s.suppressionList.address, [CUSTOMER, OLD_CUSTOMER]));
});

describe("parseSmsNumber", () => {
  it("stores a US number as E.164, reads empty as no number, and refuses anything else", () => {
    for (const raw of ["(201) 555-0171", "+1 201-555-0171", "1.201.555.0171", " 2015550171 "])
      expect(parseSmsNumber(raw)).toBe(N1);
    expect(parseSmsNumber("")).toBeNull();
    expect(parseSmsNumber("  ")).toBeNull();
    for (const raw of ["555-0171", "+44 20 7946 0958", "201-555-0171 ext 2", "MG0123456789", "12345", "+"])
      expect(parseSmsNumber(raw)).toBeUndefined();
  });
});

describe("saveSmsNumber", () => {
  it("sets, changes and clears the number, with an audit row that holds no number", async () => {
    const r = await create();
    expect(await stored(r)).toBeNull();
    expect(await save(r, N1)).toEqual({ ok: true, change: "set" });
    expect(await stored(r)).toBe(N1);
    expect(await save(r, N1)).toEqual({ ok: true, change: "unchanged" });
    expect(await updates(r.locationId)).toHaveLength(1);
    expect(await save(r, N2)).toEqual({ ok: true, change: "set" });
    expect(await save(r, null)).toEqual({ ok: true, change: "cleared" });
    expect(await stored(r)).toBeNull();
    const rows = await updates(r.locationId);
    expect(rows).toHaveLength(3);
    for (const a of rows)
      expect(a).toMatchObject({
        entity: "location",
        entityId: r.locationId,
        actor: `operator_session:${SESSION.sessionId}`,
        detail: "fields=smsNumber",
      });
  });

  it("refuses a number another location has, also when two saves race", async () => {
    const [a, b] = [await create(), await create()];
    await save(a, N1);
    expect(await save(b, N1)).toEqual({ ok: false, reason: "in_use" });
    expect(await stored(b)).toBeNull();
    expect(await updates(b.locationId)).toEqual([]);
    await save(a, null);
    const both = await Promise.all([save(a, N1), save(b, N1)]);
    expect(both.filter((x) => x.ok)).toHaveLength(1);
    expect(both.filter((x) => !x.ok)).toEqual([{ ok: false, reason: "in_use" }]);
    await save(a, null);
    await save(b, null);
  });

  it("does nothing for another business's location, a bad ID or an offboarded business", async () => {
    const [a, b] = [await create(), await create()];
    const no = { ok: false, reason: "not_found" };
    expect(await save({ businessId: a.businessId, locationId: b.locationId }, N1)).toEqual(no);
    expect(await save({ businessId: "x", locationId: b.locationId }, N1)).toEqual(no);
    expect(await smsNumberTarget(a.businessId, b.locationId)).toBeNull();
    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, b.businessId));
    expect(await save(b, N1)).toEqual({ ok: false, reason: "offboarded" });
    expect(await stored(b)).toBeNull();
  });

  it("gives a live business a number only once a consent attestation is recorded; clearing always works", async () => {
    const r = await create();
    const setStatus = (status: "live" | "paused") =>
      db.update(s.businesses).set({ status }).where(eq(s.businesses.id, r.businessId));
    await save(r, N1); // still in onboarding: going live is what checks it
    await setStatus("live");
    const refused = { ok: false, reason: "needs_attestation" };
    expect(await save(r, N2)).toEqual(refused);
    expect(await stored(r)).toBe(N1);
    expect(await updates(r.locationId)).toHaveLength(1);
    expect(await save(r, null)).toEqual({ ok: true, change: "cleared" });
    expect(await save(r, N2)).toEqual(refused);
    // Paused sends nothing, and resuming checks the attestation.
    await setStatus("paused");
    expect(await save(r, N2)).toEqual({ ok: true, change: "set" });
    await save(r, null);
    await setStatus("live");
    await db.insert(s.consentAttestations).values({
      businessId: r.businessId,
      signedAt: NOW,
      documentRef: "DOC-SMS-1",
      listDescription: "Signed estimates",
    });
    expect(await save(r, N2)).toEqual({ ok: true, change: "set" });
    await save(r, null);
  });

  it("cannot end up live with a number and no attestation when going live and saving a number race", async () => {
    for (let i = 0; i < 5; i++) {
      const r = await create();
      const [live, number] = await Promise.all([
        changeBusinessStatus(SESSION, r.businessId, { from: "onboarding", to: "live", confirmed: false }),
        save(r, N1),
      ]);
      // Whichever takes the business row first wins; the other is refused.
      expect([live.ok, number.ok].filter(Boolean)).toHaveLength(1);
      await save(r, null);
    }
  });

  it("saving the location's other fields keeps the number", async () => {
    const r = await create();
    await save(r, N1);
    expect(await updateLocation(SESSION, r.businessId, r.locationId, { ...LOC, name: "Paterson 2" })).toBe(true);
    expect(await stored(r)).toBe(N1);
    await save(r, null);
  });

  it("a database error is rethrown without the number", async () => {
    const r = await create();
    const pg = Object.assign(new Error("lost"), { code: "57P01" });
    const failing = {
      transaction: vi.fn().mockRejectedValue(new Error(`Failed query: params: ${N1}`, { cause: pg })),
    } as unknown as Db;
    const e = await saveSmsNumber(SESSION, r.businessId, r.locationId, N1, {}, failing).catch((x: unknown) => x);
    expect((e as Error).message).toBe("saving the texting number failed (57P01)");
    expect((e as Error).cause).toBeUndefined();
  });
});

// A customer with a consented phone and an email, one visit, and the request the scheduler makes for it.
async function addVisit(r: { businessId: string; locationId: string }, phone: string, email: string, id: string) {
  const [att] = await db
    .insert(s.consentAttestations)
    .values({ businessId: r.businessId, signedAt: NOW, documentRef: "ATT-N", listDescription: "Signed estimates." })
    .returning();
  const [c] = await db
    .insert(s.customers)
    .values({
      locationId: r.locationId,
      businessId: r.businessId,
      phone,
      normalizedPhone: phone,
      email,
      normalizedEmail: email,
      consentMethod: "signed_estimate",
      consentWordingVersion: "v1",
      consentAt: new Date("2026-11-01T15:00:00Z"),
      consentEvidenceRef: "estimate-0001.pdf",
      attestationId: att.id,
    })
    .returning();
  const [v] = await db
    .insert(s.visits)
    .values({ customerId: c.id, locationId: r.locationId, visitAt: NOW, source: "csv", externalVisitId: id })
    .returning();
  await scheduleReviewRequests({ now: NOW });
  return (await db.select().from(s.reviewRequests).where(eq(s.reviewRequests.visitId, v.id)))[0];
}

// A STOP from a customer to N3, through the real inbound handler with a fake provider.
async function stop(from: string) {
  const sentFrom: string[] = [];
  const out = await handleInboundSms(
    {
      parseInbound: async () => ({ from, to: N3, body: "stop", providerHandled: false }),
      send: async (n: string) => void sentFrom.push(n),
    } as unknown as Parameters<typeof handleInboundSms>[0],
    new Request("https://example.test/api/sms/inbound", { method: "POST" }),
  );
  return { out, sentFrom };
}

it("a request is set to go by text once the number is saved, and a STOP to it reaches the location", async () => {
  const r = await create();
  expect((await addVisit(r, "+12015550175", "before@number.example.test", "n-1")).channel).toBe("email");
  await save(r, N3);
  expect((await addVisit(r, CUSTOMER, "after@number.example.test", "n-2")).channel).toBe("sms");
  const { out, sentFrom } = await stop(CUSTOMER);
  expect(out).toEqual({ status: "opted_out", confirmation: "sent" });
  expect(sentFrom).toEqual([N3]);
  const rows = await db.select().from(s.suppressionList).where(eq(s.suppressionList.address, CUSTOMER));
  expect(rows.map((x) => x.locationId)).toContain(r.locationId);
  await save(r, null);
});

it("after the number is cleared, a queued text waits and is then skipped, never emailed; a STOP to the old number still stops every text", async () => {
  const r = await create();
  await save(r, N3);
  const visit = await addVisit(r, OLD_CUSTOMER, "queued@number.example.test", "n-3");
  expect(visit.channel).toBe("sms");
  await db.update(s.businesses).set({ status: "live" }).where(eq(s.businesses.id, r.businessId));
  await save(r, null);

  const calls: string[] = [];
  const providers = {
    sms: { send: async () => void calls.push("sms") },
    email: { send: async () => void calls.push("email") },
  } as unknown as Parameters<typeof sendDueRequests>[0];
  const config = { baseUrl: "https://example.test", postalAddress: "1 Test St" };
  const status = async () => (await db.select().from(s.reviewRequests).where(eq(s.reviewRequests.id, visit.id)))[0];
  const hours = (h: number) => new Date(NOW.getTime() + h * 3600 * 1000);
  await sendDueRequests(providers, { now: hours(24), config });
  expect((await status()).status).toBe("scheduled");
  await sendDueRequests(providers, { now: hours(73), config });
  expect(await status()).toMatchObject({ status: "skipped", skipReason: "stale" });
  expect(calls).toEqual([]);

  // No location has the number any more, so the opt-out is recorded platform-wide only.
  expect((await stop(OLD_CUSTOMER)).out.status).toBe("opted_out");
  const rows = await db.select().from(s.suppressionList).where(eq(s.suppressionList.address, OLD_CUSTOMER));
  expect(rows.map((x) => x.locationId)).toEqual([null]);
});
