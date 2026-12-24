// Runs against the Postgres in DATABASE_URL. Fake data only.
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { consentRetentionCutoff, purgeExpiredConsentEvidence } from "./consent";

// The purge is global: OLD stays before anything the other test files offboard, so their rows are never deleted.
const NOW = new Date("2030-06-01T12:00:00Z");
const OLD = new Date("2026-06-01T12:00:00Z"); // exactly 4 years: past the window
const RECENT = new Date("2028-01-01T12:00:00Z");
const businessIds: string[] = [];

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  await db.delete(s.consentEvidence).where(inArray(s.consentEvidence.businessId, businessIds));
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

it("uses 4 calendar years", () => {
  expect(consentRetentionCutoff(NOW)).toEqual(OLD);
});

it("deletes evidence 4 years after the last text, and opt-ins 4 years after the last text or the consent (D-13)", async () => {
  const [b] = await db.insert(s.businesses).values({ name: "Acme Plumbing", vertical: "plumbing" }).returning();
  businessIds.push(b.id);
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Main", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
    .returning();
  const phone = (n: number) => `+120155501${String(n).padStart(2, "0")}`;
  const evidence = (n: number, lastTextAt: Date) => ({
    businessId: b.id,
    locationId: l.id,
    businessName: "Acme Plumbing",
    normalizedPhone: phone(n),
    consentMethod: "web_form" as const,
    consentWordingVersion: "v1",
    consentAt: new Date("2026-01-01T00:00:00Z"),
    evidenceRef: "opt-in",
    source: "csv" as const,
    firstTextAt: lastTextAt,
    lastTextAt,
  });
  await db.insert(s.consentEvidence).values([evidence(1, OLD), evidence(2, RECENT)]);
  const optIn = (n: number, consentAt: Date) => ({
    locationId: l.id,
    businessId: b.id,
    normalizedPhone: phone(n),
    consentWordingVersion: "v1",
    consentAt,
  });
  // 2: old consent, texted recently (kept); 3: never texted, old (deleted); 4: never texted, recent (kept);
  // 1: old consent, last text also old (deleted).
  await db.insert(s.smsOptIns).values([optIn(1, OLD), optIn(2, OLD), optIn(3, OLD), optIn(4, RECENT)]);

  // Other test files' rows may be purged too (the purge is global), so only this location's rows are checked.
  await purgeExpiredConsentEvidence({ now: NOW });
  const ev = await db.select().from(s.consentEvidence).where(eq(s.consentEvidence.locationId, l.id));
  expect(ev.map((r) => r.normalizedPhone)).toEqual([phone(2)]);
  const ins = await db.select().from(s.smsOptIns).where(eq(s.smsOptIns.locationId, l.id));
  expect(ins.map((r) => r.normalizedPhone).sort()).toEqual([phone(2), phone(4)]);
  await purgeExpiredConsentEvidence({ now: NOW }); // idempotent: this location's kept rows stay
  expect(await db.select().from(s.consentEvidence).where(eq(s.consentEvidence.locationId, l.id))).toHaveLength(1);
  expect(await db.select().from(s.smsOptIns).where(eq(s.smsOptIns.locationId, l.id))).toHaveLength(2);
});

// F-133-1 (owner 2026-11-30): the opt-out confirmation text counts as a text, so an opt-in whose number was never sent
// a review request but did get the confirmation (ours or Twilio's, from the location's number, within
// CONFIRM_WINDOW_SECONDS of the opt-out) is kept 4 years after that confirmation.
it("keeps an opt-in 4 years after the opt-out confirmation sent to it (F-133-1)", async () => {
  const [b] = await db.insert(s.businesses).values({ name: "Acme Electric", vertical: "electrical" }).returning();
  businessIds.push(b.id);
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Main", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
    .returning();
  const phone = (n: number) => `+120155502${String(n).padStart(2, "0")}`;
  const optIn = (n: number) => ({
    locationId: l.id,
    businessId: b.id,
    normalizedPhone: phone(n),
    consentWordingVersion: "v1",
    consentAt: OLD,
  });
  // 1: opted out by text recently (confirmed: kept); 2: opted out by text more than 4 years and 5 minutes ago
  // (deleted); 3: opted out recently by email (no text: deleted); 4: no opt-out (deleted); 5: opted out by text
  // exactly 4 years ago, so its confirmation may have gone out up to 5 minutes later, inside the window (kept); 6: like
  // 1, then deleted on request (FR-20, kept); 7: deleted on request with no opt-out by text (deleted).
  await db.insert(s.smsOptIns).values([optIn(1), optIn(2), optIn(3), optIn(4), optIn(5), optIn(6), optIn(7)]);
  await db.insert(s.suppressionList).values([
    { locationId: l.id, channel: "sms", address: phone(1), source: "customer_sms", createdAt: RECENT },
    {
      locationId: l.id,
      channel: "sms",
      address: phone(2),
      source: "customer_sms",
      createdAt: new Date(OLD.getTime() - 10 * 60_000),
    },
    { locationId: l.id, channel: "sms", address: phone(5), source: "customer_sms", createdAt: OLD },
    { locationId: l.id, channel: "email", address: phone(3), source: "customer_email", createdAt: RECENT },
    {
      locationId: l.id,
      channel: "sms",
      address: phone(6),
      source: "customer_sms,deletion_request",
      createdAt: RECENT,
    },
    { locationId: l.id, channel: "sms", address: phone(7), source: "deletion_request", createdAt: RECENT },
  ]);
  await purgeExpiredConsentEvidence({ now: NOW });
  const ins = await db.select().from(s.smsOptIns).where(eq(s.smsOptIns.locationId, l.id));
  expect(ins.map((r) => r.normalizedPhone).sort()).toEqual([phone(1), phone(5), phone(6)]);
});

it("deletes an offboarded business's opt-outs 5 years and its attestations 4 years after offboarding (O-158-3)", async () => {
  const businessId = crypto.randomUUID();
  const base = { businessId, businessName: "Acme Roofing" };
  const just = (d: Date, ms: number) => new Date(d.getTime() + ms);
  const FIVE = new Date("2025-06-01T12:00:00Z");
  const optOut = (offboardedAt: Date) => ({
    ...base,
    id: crypto.randomUUID(),
    locationId: crypto.randomUUID(),
    channel: "email" as const,
    address: "pat@example.test",
    source: "customer_email",
    optedOutAt: FIVE,
    offboardedAt,
  });
  const attestation = (offboardedAt: Date) => ({
    ...base,
    id: crypto.randomUUID(),
    signedAt: FIVE,
    documentRef: "attest.pdf",
    listDescription: "estimates",
    offboardedAt,
  });
  const optOuts = [optOut(FIVE), optOut(just(FIVE, 1))];
  const attestations = [attestation(OLD), attestation(just(OLD, 1))];
  await db.insert(s.offboardedOptOuts).values(optOuts);
  await db.insert(s.offboardedAttestations).values(attestations);
  await purgeExpiredConsentEvidence({ now: NOW });
  const o = s.offboardedOptOuts;
  const a = s.offboardedAttestations;
  expect(await db.select({ id: o.id }).from(o).where(eq(o.businessId, businessId))).toEqual([{ id: optOuts[1].id }]);
  expect(await db.select({ id: a.id }).from(a).where(eq(a.businessId, businessId))).toEqual([
    { id: attestations[1].id },
  ]);
  await db.delete(o).where(eq(o.businessId, businessId));
  await db.delete(a).where(eq(a.businessId, businessId));
});
