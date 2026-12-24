// Operator consent attestations and CSV upload (SPEC FR-2, FR-3, Flow 1 steps 2 and 4). Runs against the Postgres in
// DATABASE_URL. Fake data only (555 numbers, example.test addresses).
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { createBusinessWithLocation, getBusiness } from "./businesses";
import {
  MAX_CSV_BYTES,
  addAttestation,
  countRows,
  listAttestations,
  parseAttestationInput,
  parseUploadForm,
  uploadCsv,
} from "./intake";

const SESSION = { sessionId: "00000000-0000-4000-8000-000000000002" };
const NOW = new Date("2026-11-26T15:00:00Z");
const businessIds: string[] = [];

const fields = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? "", all: (k: string) => [o[k] ?? ""] });
const attFields = (over: Record<string, string> = {}) =>
  fields({
    signedAt: "2026-11-20",
    documentRef: "ATT-0001",
    listDescription: "Service list from signed estimates, Jan to Nov 2026.",
    ...over,
  });

async function create(name = "Intake Test Plumbing") {
  const r = await createBusinessWithLocation(
    SESSION,
    { name, vertical: "plumbing", languages: ["en"], toneNotes: null, approvedFacts: null },
    { name: "Hoboken", reviewLink: "https://g.page/r/intake/review", timezone: "America/New_York" },
    { now: NOW },
  );
  businessIds.push(r.businessId);
  return r;
}
async function attested(businessId: string) {
  const p = parseAttestationInput(attFields(), NOW);
  if (!p.ok) throw new Error("bad fixture");
  return (await addAttestation(SESSION, businessId, p.value, { now: NOW }))!;
}

const recent = () => {
  const d = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
};
const HEADER = "name,phone,email,visit_time,consent_method,consent_date,evidence_ref";
const csvOf = (...rows: string[]) => [HEADER, ...rows].join("\n");

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
});
afterAll(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("parseAttestationInput", () => {
  it("goes by the date in New York, not UTC", () => {
    const evening = new Date("2026-12-25T01:00:00Z"); // 8 p.m. on December 24 in New York
    const ok = (signedAt: string) => parseAttestationInput(attFields({ signedAt }), evening).ok;
    expect([ok("2026-12-24"), ok("2026-12-25")]).toEqual([true, false]);
  });

  it("accepts a past date, a one-line reference and a description", () => {
    const r = parseAttestationInput(attFields(), NOW);
    expect(r.ok && r.value.signedAt.toISOString()).toBe("2026-11-20T00:00:00.000Z");
  });

  it("rejects a bad or future date, a multi-line or long reference, and an empty description", () => {
    for (const signedAt of ["", "11/20/2026", "2026-02-30", "2026-13-01", "2026-11-27", "1999-12-31"]) {
      const r = parseAttestationInput(attFields({ signedAt }), NOW);
      expect(r.ok, signedAt).toBe(false);
      expect(!r.ok && r.errors.signedAt).toBeTruthy();
    }
    for (const documentRef of ["", "  ", "a\nb", "x".repeat(201)]) {
      const r = parseAttestationInput(attFields({ documentRef }), NOW);
      expect(!r.ok && r.errors.documentRef).toBeTruthy();
    }
    for (const listDescription of ["", "x".repeat(1001)]) {
      const r = parseAttestationInput(attFields({ listDescription }), NOW);
      expect(!r.ok && r.errors.listDescription).toBeTruthy();
    }
  });
});

describe("parseUploadForm", () => {
  const ATT = { id: "00000000-0000-4000-8000-0000000000aa" };
  const form = (over: { attestationId?: string; wording?: string; file?: File | string | null } = {}) => {
    const fd = new FormData();
    fd.set("attestationId", over.attestationId ?? ATT.id);
    fd.set("consentWordingVersion", over.wording ?? "estimate-v2");
    const file = over.file === undefined ? new File([csvOf()], "list.csv", { type: "text/csv" }) : over.file;
    if (file !== null) fd.set("file", file);
    return fd;
  };

  it("returns the file text without a byte-order mark", async () => {
    const r = await parseUploadForm(form({ file: new File(["﻿" + HEADER], "a.csv") }), [ATT]);
    expect(r.ok && r.value.csv).toBe(HEADER);
    expect(r.ok && r.value.consentWordingVersion).toBe("estimate-v2");
  });

  it("refuses another business's attestation, a missing wording version, and a missing, empty or large file", async () => {
    expect(await parseUploadForm(form({ attestationId: "nope" }), [ATT])).toMatchObject({
      ok: false,
      errors: { attestationId: expect.any(String) },
    });
    expect(await parseUploadForm(form({ wording: "  " }), [ATT])).toMatchObject({
      errors: { consentWordingVersion: expect.any(String) },
    });
    expect(await parseUploadForm(form({ wording: "a\nb" }), [ATT])).toMatchObject({
      errors: { consentWordingVersion: expect.any(String) },
    });
    for (const file of [null, "text, not a file", new File([], "e.csv"), new File(["  \n "], "w.csv")])
      expect(await parseUploadForm(form({ file }), [ATT])).toMatchObject({ errors: { file: expect.any(String) } });
    const big = new File(["x".repeat(MAX_CSV_BYTES + 1)], "big.csv");
    expect(await parseUploadForm(form({ file: big }), [ATT])).toMatchObject({ errors: { file: expect.any(String) } });
    expect(await parseUploadForm(null, [ATT])).toMatchObject({ errors: { form: expect.any(String) } });
  });
});

describe("attestations", () => {
  it("records one with an IDs-only audit row and lists it on the business", async () => {
    const { businessId } = await create();
    const id = await attested(businessId);
    expect(await listAttestations(businessId)).toEqual([
      {
        id,
        signedAt: new Date("2026-11-20T00:00:00Z"),
        documentRef: "ATT-0001",
        listDescription: "Service list from signed estimates, Jan to Nov 2026.",
      },
    ]);
    expect((await getBusiness(businessId))!.attestations.map((a) => a.id)).toEqual([id]);
    const [audit] = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, id));
    expect(audit).toMatchObject({
      entity: "consent_attestation",
      action: "created",
      actor: `operator_session:${SESSION.sessionId}`,
      detail: `business=${businessId}`,
    });
  });

  it("is refused for an offboarded or unknown business", async () => {
    const { businessId } = await create();
    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, businessId));
    const p = parseAttestationInput(attFields(), NOW);
    if (!p.ok) throw new Error("bad fixture");
    expect(await addAttestation(SESSION, businessId, p.value)).toBeNull();
    expect(await addAttestation(SESSION, "00000000-0000-4000-8000-00000000dead", p.value)).toBeNull();
    expect(await addAttestation(SESSION, "not-a-uuid", p.value)).toBeNull();
    expect(await listAttestations(businessId)).toEqual([]);
  });
});

describe("uploadCsv", () => {
  it("applies FR-2's rules, stores consent only with a phone, and writes a counts-only audit row", async () => {
    const { businessId, locationId } = await create();
    const attestationId = await attested(businessId);
    const day = recent();
    const csv = csvOf(
      `Ana,(201) 555-0101,,${day},signed_estimate,2026-01-05,EST-1`, // ok, phone with consent
      `Ben,201-555-0102,ben@example.test,${day},,,`, // phone dropped, kept for email
      `Cal,201-555-0103,,${day},,,`, // no consent, no email
      `Dee,not a phone,,${day},,,`, // invalid phone
      `Ana again,2015550101,,${day},signed_estimate,2026-01-05,EST-1`, // duplicate in file
    );
    const r = await uploadCsv(SESSION, businessId, locationId, {
      attestationId,
      consentWordingVersion: "estimate-v2",
      csv,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rows.map((x) => [x.row, x.status, x.reason])).toEqual([
      [2, "inserted", "ok"],
      [3, "inserted", "phone_dropped_no_consent"],
      [4, "rejected", "no_consent_no_email"],
      [5, "rejected", "invalid_phone"],
      [6, "skipped", "duplicate_in_file"],
    ]);
    expect(countRows(r.rows)).toEqual({ inserted: 2, skipped: 1, rejected: 2 });

    const stored = await db.select().from(s.customers).where(eq(s.customers.locationId, locationId));
    expect(stored).toHaveLength(2);
    const ana = stored.find((c) => c.normalizedPhone === "+12015550101")!;
    expect(ana).toMatchObject({ attestationId, consentWordingVersion: "estimate-v2", consentEvidenceRef: "EST-1" });
    const ben = stored.find((c) => c.normalizedEmail === "ben@example.test")!;
    expect(ben.phone).toBeNull();
    expect(ben.attestationId).toBeNull();

    const audits = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.entityId, locationId), eq(s.auditLog.action, "csv_imported")));
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toBe(`attestation=${attestationId} inserted=2 skipped=1 rejected=2`);
    expect(audits[0].detail).not.toMatch(/555|example\.test|Ana/);

    // Uploading the same file again adds nothing (idempotent).
    const again = await uploadCsv(SESSION, businessId, locationId, {
      attestationId,
      consentWordingVersion: "estimate-v2",
      csv,
    });
    expect(again.ok && countRows(again.rows)).toEqual({ inserted: 0, skipped: 3, rejected: 2 });
    expect(await db.select().from(s.visits).where(eq(s.visits.locationId, locationId))).toHaveLength(2);
  });

  it("reports a row that fails in the database with its number, keeps earlier rows and audits the stop", async () => {
    const { businessId, locationId } = await create();
    const attestationId = await attested(businessId);
    const day = recent();
    let calls = 0;
    // The second row's transaction fails the way a constraint error would; everything else is the real database.
    const failing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction")
          return (fn: Parameters<typeof db.transaction>[0]) =>
            ++calls === 2
              ? Promise.reject(Object.assign(new Error("boom"), { code: "23514" }))
              : target.transaction(fn);
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const r = await uploadCsv(
      SESSION,
      businessId,
      locationId,
      {
        attestationId,
        consentWordingVersion: "v1",
        csv: csvOf(`A,,a@example.test,${day},,,`, `B,,b@example.test,${day},,,`, `C,,c@example.test,${day},,,`),
      },
      {},
      failing,
    );
    expect(r).toEqual({ ok: false, error: "row_failed", row: 3 });
    expect(await db.select().from(s.customers).where(eq(s.customers.locationId, locationId))).toHaveLength(1);
    const [audit] = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.entityId, locationId), eq(s.auditLog.action, "csv_import_stopped")));
    expect(audit.detail).toBe(`attestation=${attestationId} row=3`);
  });

  // Audit F-155-1: a NUL character in one cell (a damaged export) is a value Postgres text cannot hold. The row must be
  // handled like any other bad cell, not stop the upload at that row on every retry.
  it("does not stop the upload on a cell holding a NUL character", async () => {
    const { businessId, locationId } = await create();
    const attestationId = await attested(businessId);
    const day = recent();
    const input = {
      attestationId,
      consentWordingVersion: "v1",
      csv: csvOf(`A,,a@example.test,${day},,,`, `B\u0000,,b@example.test,${day},,,`, `C,,c@example.test,${day},,,`),
    };
    const r = await uploadCsv(SESSION, businessId, locationId, input);
    expect(r.ok).toBe(true);
    expect(r.ok && r.rows.map((x) => x.row)).toEqual([2, 3, 4]);
    expect(await db.select().from(s.customers).where(eq(s.customers.locationId, locationId))).toHaveLength(3);
  });

  it("refuses a location of another business, and reports file-level problems without importing", async () => {
    const a = await create("Intake Test A");
    const b = await create("Intake Test B");
    const attestationId = await attested(a.businessId);
    const input = { attestationId, consentWordingVersion: "v1", csv: csvOf() };
    expect(await uploadCsv(SESSION, a.businessId, b.locationId, input)).toEqual({ ok: false, error: "no_location" });
    expect(await uploadCsv(SESSION, "x", a.locationId, input)).toEqual({ ok: false, error: "no_location" });
    expect(await uploadCsv(SESSION, a.businessId, a.locationId, { ...input, csv: "name,phone\nA,1" })).toMatchObject({
      ok: false,
      error: "missing_columns",
    });
    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, a.businessId));
    expect(await uploadCsv(SESSION, a.businessId, a.locationId, input)).toEqual({
      ok: false,
      error: "business_offboarded",
    });
    const audits = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.entityId, a.locationId), eq(s.auditLog.action, "csv_imported")));
    expect(audits).toHaveLength(0);
  });
});
