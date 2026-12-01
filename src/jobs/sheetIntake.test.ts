// The sheet-intake job's per-sheet catch (FR-2a, D-11): one sheet's failure skips only that sheet, but a database
// pool timeout fails the step so the queue retries the run instead of waiting 10 s per sheet. pollSheet is mocked;
// runs against the Postgres in DATABASE_URL for the sheet-source lookup. Fake data only.
import { inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";

const polls = vi.hoisted(() => ({ n: 0, error: null as Error | null }));
vi.mock("../intake/pollSheet", () => ({
  pollSheet: async () => {
    polls.n++;
    if (polls.error) throw polls.error;
    return { ok: true, rows: [] };
  },
}));

const { JOBS } = await import("./jobs");

const businessIds: string[] = [];
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  for (const sheetId of ["sheet-a", "sheet-b"]) {
    const [b] = await db.insert(s.businesses).values({ name: "Acme Plumbing", vertical: "plumbing" }).returning();
    businessIds.push(b.id);
    const [l] = await db
      .insert(s.locations)
      .values({ businessId: b.id, name: "Main", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
      .returning();
    const [a] = await db
      .insert(s.consentAttestations)
      .values({
        businessId: b.id,
        signedAt: new Date(),
        documentRef: "attest.pdf",
        listDescription: "signed estimates",
      })
      .returning();
    await db
      .insert(s.sheetSources)
      .values({ locationId: l.id, sheetId, attestationId: a.id, consentWordingVersion: "v1" });
  }
});
beforeEach(() => {
  vi.stubEnv("GOOGLE_SHEETS_CLIENT_EMAIL", "intake@kindword-test.iam.gserviceaccount.com");
  vi.stubEnv("GOOGLE_SHEETS_PRIVATE_KEY", "-----BEGIN PRIVATE KEY-----\\nAAAA\\n-----END PRIVATE KEY-----");
  polls.n = 0;
  polls.error = null;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
  await db.$client.end();
});

describe("sheet-intake job", () => {
  it("fails the step at the first sheet when the database pool times out, so the run is retried", async () => {
    polls.error = new Error("timeout exceeded when trying to connect");
    const r = await JOBS["sheet-intake"]();
    expect(r).toMatchObject({ ok: false, retryable: true, steps: { poll: { error: "Error" } } });
    expect(polls.n).toBe(1);
  });

  it("still skips only the failing sheet for any other error", async () => {
    polls.error = new Error("sheet not shared");
    const r = await JOBS["sheet-intake"]();
    expect(r.ok).toBe(true);
    expect(polls.n).toBeGreaterThanOrEqual(2);
    expect((r.steps.poll as { sheets: Record<string, number> }).sheets.error).toBe(polls.n);
  });
});
