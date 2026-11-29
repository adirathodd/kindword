// Runs against the Postgres in DATABASE_URL. Fake data only.
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { consentRetentionCutoff, purgeExpiredConsentEvidence } from "./consent";

const NOW = new Date("2031-06-01T12:00:00Z");
const OLD = new Date("2027-06-01T12:00:00Z"); // exactly 4 years: past the window
const RECENT = new Date("2029-01-01T12:00:00Z");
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
