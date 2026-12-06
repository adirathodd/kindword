// "Read now" stopping at a row that fails in the database (SPEC FR-2a; like csv_import_stopped for CSV uploads).
// pollSheet is replaced so the failure is certain; its message matches importRows' row error
// (src/intake/importCsv.ts: "pollSheet: row N failed (code constraint)"). Runs against DATABASE_URL; fake data only.
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { createBusinessWithLocation } from "./businesses";
import { addAttestation } from "./intake";
import { readSheetNow, saveSheetSource } from "./sheetSource";

vi.mock("../intake/pollSheet", () => ({
  pollSheet: async () => {
    throw new Error("pollSheet: row 7 failed (23505 visits_location_id_source_external_visit_id_unique)");
  },
}));

const SESSION = { sessionId: "00000000-0000-4000-8000-000000000004" };
const businessIds: string[] = [];

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
});
afterAll(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

it("returns the row number and writes one sheet_read_stopped audit row with IDs only", async () => {
  const r = await createBusinessWithLocation(
    SESSION,
    { name: "Sheet Stop Test Plumbing", vertical: "plumbing", languages: ["en"], toneNotes: null, approvedFacts: null },
    { name: "Edison", reviewLink: "https://g.page/r/stop/review", timezone: "America/New_York" },
  );
  businessIds.push(r.businessId);
  const attestationId = (await addAttestation(SESSION, r.businessId, {
    signedAt: new Date("2026-11-20T00:00:00Z"),
    documentRef: "ATT-STOP",
    listDescription: "Signed estimates.",
  }))!;
  await saveSheetSource(SESSION, r.businessId, r.locationId, {
    sheetId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd",
    attestationId,
    consentWordingVersion: "v1",
  });
  const out = await readSheetNow(SESSION, r.businessId, r.locationId, { readRows: async () => [] });
  expect(out).toEqual({ ok: false, error: "row_failed", row: 7 });
  const audit = await db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.locationId, r.locationId), eq(s.auditLog.action, "sheet_read_stopped")));
  expect(audit).toHaveLength(1);
  expect(audit[0].detail).toBe(`attestation=${attestationId} row=7`);
});
