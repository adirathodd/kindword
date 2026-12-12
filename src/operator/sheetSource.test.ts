// Operator Google Sheet setup and "read now" (SPEC FR-2a, FR-3). Runs against the Postgres in DATABASE_URL. Fake data
// only (555 numbers, example.test addresses); the sheet is a fake SheetReader, so no call reaches Google.
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { GoogleSheetsError } from "../intake/googleSheets";
import type { SheetReader } from "../intake/pollSheet";
import { createBusinessWithLocation } from "./businesses";
import { addAttestation } from "./intake";
import { parseSheetForm, parseSheetId, readSheetNow, saveSheetSource, sheetTarget } from "./sheetSource";

const SESSION = { sessionId: "00000000-0000-4000-8000-000000000003" };
const NOW = new Date("2026-11-26T15:00:00Z");
const SHEET_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd";
const OTHER_SHEET = "1ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-zyxw";
const businessIds: string[] = [];

const fields = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? "", all: (k: string) => [o[k] ?? ""] });

async function create(name = "Sheet Setup Test Plumbing") {
  const r = await createBusinessWithLocation(
    SESSION,
    { name, vertical: "plumbing", languages: ["en"], toneNotes: null, approvedFacts: null },
    { name: "Newark", reviewLink: "https://g.page/r/sheet/review", timezone: "America/New_York" },
    { now: NOW },
  );
  businessIds.push(r.businessId);
  const attestationId = (await addAttestation(
    SESSION,
    r.businessId,
    { signedAt: new Date("2026-11-20T00:00:00Z"), documentRef: "ATT-SHEET", listDescription: "Signed estimates." },
    { now: NOW },
  ))!;
  return { ...r, attestationId };
}
const input = (attestationId: string, over: Partial<{ sheetId: string; consentWordingVersion: string }> = {}) => ({
  sheetId: SHEET_ID,
  attestationId,
  consentWordingVersion: "estimate-v2",
  ...over,
});
const audits = (locationId: string) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.locationId, locationId), eq(s.auditLog.entity, "sheet_source")));

const recent = () => new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString().slice(0, 10);
const HEADER = ["row_id", "name", "phone", "email", "visit_time", "consent_method", "consent_date", "evidence_ref"];
const row = (id: string, phone: string, email: string) => [
  id,
  "Pat Doe",
  phone,
  email,
  recent(),
  "signed estimate",
  "2026-11-01",
  "estimate-0001.pdf",
];
const fakeReader = (rows: string[][]): SheetReader => ({ readRows: async () => rows.map((r) => [...r]) });

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
});
afterAll(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("parseSheetId", () => {
  it("takes the ID from the sheet's address or a bare ID", () => {
    expect(parseSheetId(SHEET_ID)).toBe(SHEET_ID);
    expect(parseSheetId(`  ${SHEET_ID}  `)).toBe(SHEET_ID);
    expect(parseSheetId(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=0`)).toBe(SHEET_ID);
    expect(parseSheetId(`https://docs.google.com/spreadsheets/d/${SHEET_ID}`)).toBe(SHEET_ID);
    expect(parseSheetId(`https://docs.google.com/spreadsheets/u/1/d/${SHEET_ID}/edit?usp=sharing`)).toBe(SHEET_ID);
  });

  it("refuses anything else", () => {
    for (const raw of [
      "",
      "short",
      `http://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`, // not https
      `https://evil.example.test/spreadsheets/d/${SHEET_ID}/edit`,
      `https://docs.google.com.evil.example.test/spreadsheets/d/${SHEET_ID}`,
      `https://docs.google.com/document/d/${SHEET_ID}/edit`, // a Doc, not a Sheet
      `https://docs.google.com/spreadsheets/d/bad id/edit`,
      `${SHEET_ID}/edit`,
      "x".repeat(129),
    ])
      expect(parseSheetId(raw), raw).toBeNull();
  });
});

describe("parseSheetForm", () => {
  const atts = [{ id: "00000000-0000-4000-8000-0000000000aa" }];
  it("accepts a sheet, one of the business's attestations and a one-line wording version", () => {
    const r = parseSheetForm(
      fields({ sheet: SHEET_ID, attestationId: atts[0].id, consentWordingVersion: " estimate-v2 " }),
      atts,
    );
    expect(r).toEqual({
      ok: true,
      value: { sheetId: SHEET_ID, attestationId: atts[0].id, consentWordingVersion: "estimate-v2" },
    });
  });

  it("marks each bad field", () => {
    const r = parseSheetForm(
      fields({ sheet: "nope", attestationId: "00000000-0000-4000-8000-0000000000bb", consentWordingVersion: "a\nb" }),
      atts,
    );
    expect(r.ok).toBe(false);
    expect(!r.ok && Object.keys(r.errors).sort()).toEqual(["attestationId", "consentWordingVersion", "sheet"]);
    const long = parseSheetForm(
      fields({ sheet: SHEET_ID, attestationId: atts[0].id, consentWordingVersion: "x".repeat(101) }),
      atts,
    );
    expect(!long.ok && long.errors.consentWordingVersion).toBeTruthy();
  });
});

describe("saveSheetSource", () => {
  it("creates the location's sheet source with one IDs-only audit row", async () => {
    const b = await create();
    expect(await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId), { now: NOW })).toEqual({
      ok: true,
      change: "created",
    });
    const t = await sheetTarget(b.businessId, b.locationId);
    expect(t?.source).toMatchObject({
      sheetId: SHEET_ID,
      attestationId: b.attestationId,
      consentWordingVersion: "estimate-v2",
      lastReadAt: null,
    });
    const a = await audits(b.locationId);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({
      action: "created",
      entityId: t!.source!.id,
      actor: `operator_session:${SESSION.sessionId}`,
    });
    expect(a[0].detail).toBe(`attestation=${b.attestationId}`);
    expect(a[0].detail).not.toContain(SHEET_ID);
  });

  it("writes nothing when nothing changed, so a double submit is harmless", async () => {
    const b = await create();
    await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId), { now: NOW });
    expect(await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId), { now: NOW })).toEqual({
      ok: true,
      change: "unchanged",
    });
    expect(await audits(b.locationId)).toHaveLength(1);
    const n = await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, b.locationId));
    expect(n).toHaveLength(1);
  });

  it("updates in place, names the changed fields, and clears the progress marker only for a new sheet", async () => {
    const b = await create();
    await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId), { now: NOW });
    const read = new Date("2026-11-26T16:00:00Z");
    await db
      .update(s.sheetSources)
      .set({ lastRowId: "17", lastReadAt: read })
      .where(eq(s.sheetSources.locationId, b.locationId));

    const wording = await saveSheetSource(
      SESSION,
      b.businessId,
      b.locationId,
      input(b.attestationId, { consentWordingVersion: "estimate-v3" }),
      { now: NOW },
    );
    expect(wording).toEqual({ ok: true, change: "updated" });
    let [src] = await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, b.locationId));
    expect(src).toMatchObject({ consentWordingVersion: "estimate-v3", lastRowId: "17", lastReadAt: read });

    await saveSheetSource(
      SESSION,
      b.businessId,
      b.locationId,
      input(b.attestationId, { sheetId: OTHER_SHEET, consentWordingVersion: "estimate-v3" }),
      { now: NOW },
    );
    [src] = await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, b.locationId));
    expect(src).toMatchObject({ sheetId: OTHER_SHEET, lastRowId: null, lastReadAt: null });

    const a = (await audits(b.locationId)).filter((x) => x.action === "updated").map((x) => x.detail);
    expect(a.sort()).toEqual(
      [
        `attestation=${b.attestationId} fields=consent_wording_version`,
        `attestation=${b.attestationId} fields=sheet_id`,
      ].sort(),
    );
  });

  it("refuses another business's attestation, an unknown location and an offboarded business", async () => {
    const b = await create();
    const other = await create("Sheet Setup Test Other");
    expect(await saveSheetSource(SESSION, b.businessId, b.locationId, input(other.attestationId))).toEqual({
      ok: false,
      reason: "attestation_invalid",
    });
    expect(await saveSheetSource(SESSION, b.businessId, other.locationId, input(b.attestationId))).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await saveSheetSource(SESSION, "nope", b.locationId, input(b.attestationId))).toEqual({
      ok: false,
      reason: "not_found",
    });
    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, b.businessId));
    expect(await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId))).toEqual({
      ok: false,
      reason: "offboarded",
    });
    expect(await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, b.locationId))).toHaveLength(0);
    expect(await audits(b.locationId)).toHaveLength(0);
  });

  it("keeps one sheet source per location when two saves race", async () => {
    const b = await create();
    const rs = await Promise.all([
      saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId)),
      saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId)),
    ]);
    expect(rs.map((r) => r.ok && r.change).sort()).toEqual(["created", "unchanged"]);
    expect(await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, b.locationId))).toHaveLength(1);
  });
});

describe("readSheetNow", () => {
  // Audit F-169-1: a NUL in a row ID cell failed the visits insert (22021) and a row ID over the index's size limit
  // failed it too (54000), so every read, by the 15-minute job or read-now, stopped at that row and the rows after it
  // were never imported. Now the NUL is dropped (as in every other cell, F-155-1) and an over-long ID is rejected.
  it("never stops at a row ID with a NUL or one too long for the index; later rows are read", async () => {
    const b = await create();
    await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId));
    // Random letters do not compress, so the key really is this many bytes (a repeated letter would fit).
    const noise = (n: number, seed = 1) =>
      Array.from({ length: n }, () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return "abcdefghijklmnopqrstuvwxyz0123456789"[seed % 36];
      }).join("");
    const atLimit = Array.from({ length: 500 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7919) % 20000))).join("");
    const sheet = [
      HEADER,
      row("n\u00007", "", "nul@example.test"),
      row(noise(9000), "", "long@example.test"),
      row(noise(501), "", "just-over@example.test"),
      row(atLimit, "", "at-limit@example.test"),
      row("after", "", "after@example.test"),
    ];
    for (const pass of [1, 2]) {
      const r = await readSheetNow(SESSION, b.businessId, b.locationId, fakeReader(sheet), { now: NOW });
      expect(r.ok).toBe(true);
      expect(r.ok && r.rows.map((x) => [x.row, x.status, x.reason])).toEqual(
        pass === 1
          ? [
              [2, "inserted", "ok"],
              [3, "rejected", "invalid_row_id"],
              [4, "rejected", "invalid_row_id"],
              [5, "inserted", "ok"],
              [6, "inserted", "ok"],
            ]
          : [
              [2, "skipped", "duplicate_visit"],
              [3, "rejected", "invalid_row_id"],
              [4, "rejected", "invalid_row_id"],
              [5, "skipped", "duplicate_visit"],
              [6, "skipped", "duplicate_visit"],
            ],
      );
    }
    const visits = await db.select().from(s.visits).where(eq(s.visits.locationId, b.locationId));
    expect(visits.map((v) => v.externalVisitId).sort()).toEqual([atLimit, "after", "n7"].sort());
    const [src] = await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, b.locationId));
    expect(src.lastReadAt).not.toBeNull();
    expect(src.lastRowId).toBe("after");
  });

  it("reads once with FR-2's rules, shows row numbers and reasons, and audits counts only", async () => {
    const b = await create();
    await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId));
    const sheet = [
      HEADER,
      row("1", "201-555-0110", "pat1@example.test"),
      row("2", "not a phone", "pat2@example.test"),
      row("3", "", ""),
    ];
    const r = await readSheetNow(SESSION, b.businessId, b.locationId, fakeReader(sheet), { now: NOW });
    expect(r.ok).toBe(true);
    expect(r.ok && r.rows.map((x) => [x.row, x.status, x.reason])).toEqual([
      [2, "inserted", "ok"],
      [3, "rejected", "invalid_phone"],
      [4, "rejected", "no_contact"],
    ]);
    const [src] = await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, b.locationId));
    expect(src.lastReadAt).not.toBeNull();
    const [a] = (await audits(b.locationId)).filter((x) => x.action === "sheet_read");
    expect(a.detail).toBe(`attestation=${b.attestationId} inserted=1 skipped=0 rejected=2`);

    // A second read (or the 15-minute job at the same time) adds nothing twice.
    const again = await readSheetNow(SESSION, b.businessId, b.locationId, fakeReader(sheet), { now: NOW });
    expect(again.ok && again.rows[0]).toMatchObject({ status: "skipped", reason: "duplicate_visit" });
    const visits = await db.select().from(s.visits).where(eq(s.visits.locationId, b.locationId));
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({ source: "sheet", externalVisitId: "1" });
  });

  it("reports a Google error by its code, imports nothing and writes no audit row", async () => {
    const b = await create();
    await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId));
    const reader: SheetReader = {
      readRows: async () => {
        throw new GoogleSheetsError(403, "no_access", false);
      },
    };
    expect(await readSheetNow(SESSION, b.businessId, b.locationId, reader)).toEqual({
      ok: false,
      error: "sheets_error",
      code: "no_access",
    });
    expect((await audits(b.locationId)).filter((x) => x.action.startsWith("sheet_read"))).toHaveLength(0);
  });

  it("reports missing columns, a missing sheet source, an unknown location and an offboarded business", async () => {
    const b = await create();
    const readRows = vi.fn(async () => [["name", "phone"]]);
    expect(await readSheetNow(SESSION, b.businessId, b.locationId, { readRows })).toEqual({
      ok: false,
      error: "no_source",
    });
    expect(readRows).not.toHaveBeenCalled();
    await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId));
    const r = await readSheetNow(SESSION, b.businessId, b.locationId, { readRows });
    expect(r).toMatchObject({ ok: false, error: "missing_columns" });
    expect(!r.ok && "columns" in r && r.columns).toContain("row_id");

    const other = await create("Sheet Setup Test Elsewhere");
    expect(await readSheetNow(SESSION, b.businessId, other.locationId, { readRows })).toEqual({
      ok: false,
      error: "not_found",
    });

    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, b.businessId));
    readRows.mockClear();
    expect(await readSheetNow(SESSION, b.businessId, b.locationId, { readRows })).toEqual({
      ok: false,
      error: "business_offboarded",
    });
    expect(readRows).not.toHaveBeenCalled();
  });

  it("leaves a new sheet's cleared marker alone when the operator switches sheets during a read", async () => {
    const b = await create();
    await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId));
    const reader: SheetReader = {
      readRows: async () => {
        // The operator saves another sheet while the old one is being read.
        await saveSheetSource(SESSION, b.businessId, b.locationId, input(b.attestationId, { sheetId: OTHER_SHEET }));
        return [HEADER, row("1", "201-555-0130", "pat30@example.test")];
      },
    };
    const r = await readSheetNow(SESSION, b.businessId, b.locationId, reader);
    expect(r.ok).toBe(true);
    const [src] = await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, b.locationId));
    expect(src).toMatchObject({ sheetId: OTHER_SHEET, lastRowId: null, lastReadAt: null });
  });
});
