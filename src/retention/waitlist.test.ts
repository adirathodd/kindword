// Runs against the Postgres in DATABASE_URL. Fake data only.
import { inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { purgeExpiredWaitlist } from "./waitlist";

const NOW = new Date("2027-12-15T12:00:00Z");
const emails: string[] = [];
async function entry(tag: string, updatedAt: Date) {
  const email = `wl-${tag}-${Date.now()}@example.test`;
  emails.push(email);
  await db.insert(s.waitlistEntries).values({
    name: "Pat",
    businessName: "Acme Plumbing",
    email,
    normalizedEmail: email,
    mapsUrl: "https://maps.app.goo.gl/example",
    businessKind: "plumbing",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt,
  });
  return email;
}
const left = async () =>
  (await db.select().from(s.waitlistEntries).where(inArray(s.waitlistEntries.normalizedEmail, emails))).map(
    (r) => r.normalizedEmail,
  );

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  await db.delete(s.waitlistEntries).where(inArray(s.waitlistEntries.normalizedEmail, emails));
});

it("deletes waitlist rows 12 months after the latest request, and a rerun deletes nothing (D-8)", async () => {
  const old = await entry("old", new Date("2026-12-15T12:00:00Z")); // exactly 12 months: gone
  const renewed = await entry("renewed", new Date("2027-06-01T00:00:00Z")); // asked again since: kept
  const r = await purgeExpiredWaitlist({ now: NOW });
  expect(r.waitlist).toBeGreaterThanOrEqual(1);
  expect(await left()).toEqual([renewed]);
  expect(emails).toContain(old);
  expect((await purgeExpiredWaitlist({ now: NOW })).waitlist).toBe(0);
});
