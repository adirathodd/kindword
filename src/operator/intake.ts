// Operator CSV intake (SPEC FR-2, FR-3, Flow 1 steps 2 and 4): record the owner's signed consent attestation for a
// business, then upload a CSV of finished visits for one of its locations. The row rules live in importCsv
// (src/intake/importCsv.ts); this module checks the form, runs it, and writes one audit row with IDs and counts only.
// Nothing here stores, logs or echoes a phone number, email address or customer name.
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, consentAttestations, locations } from "../db/schema";
import { importCsv, type ImportResult, type RowResult } from "../intake/importCsv";
import type { OperatorSession } from "./auth";
import type { Fields } from "./businesses";
import { operatorToday } from "./fields";

// About 2,500 rows. Each row is its own transaction, so this keeps one upload well inside the function time limit.
export const MAX_CSV_BYTES = 250_000;
const MAX_REF = 200;
const MAX_LIST = 1000;
const MAX_WORDING = 100;

const isUuid = (s: string) => z.uuid().safeParse(s).success;
const actor = (s: OperatorSession) => `operator_session:${s.sessionId}`;
const oneLine = (s: string) => !/[\r\n]/.test(s);

// ---- consent attestations ---------------------------------------------------------------------------------------

export type AttestationInput = { signedAt: Date; documentRef: string; listDescription: string };
export type AttestationValues = { signedAt: string; documentRef: string; listDescription: string };
export type AttestationErrors = Partial<Record<keyof AttestationInput, string>>;

export const attestationValues = (f?: Fields): AttestationValues => ({
  signedAt: f?.get("signedAt") ?? "",
  documentRef: f?.get("documentRef") ?? "",
  listDescription: f?.get("listDescription") ?? "",
});

// signedAt is the calendar date on the signed document (YYYY-MM-DD), stored as midnight UTC of that date.
export function parseAttestationInput(
  f: Fields,
  now = new Date(),
): { ok: true; value: AttestationInput } | { ok: false; errors: AttestationErrors } {
  const errors: AttestationErrors = {};
  const raw = f.get("signedAt").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  const signedAt = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (
    !signedAt ||
    signedAt.getUTCFullYear() !== +m![1] ||
    signedAt.getUTCMonth() !== +m![2] - 1 ||
    signedAt.getUTCDate() !== +m![3] ||
    signedAt.getUTCFullYear() < 2000
  )
    errors.signedAt = "Enter the date the owner signed, as YYYY-MM-DD.";
  else if (raw > operatorToday(now)) errors.signedAt = "The signing date can't be in the future.";
  const documentRef = f.get("documentRef").trim();
  if (!documentRef || documentRef.length > MAX_REF || !oneLine(documentRef))
    errors.documentRef = `Enter the signed document's reference: 1 to ${MAX_REF} characters on one line.`;
  const listDescription = f.get("listDescription").replace(/\r\n/g, "\n").trim();
  if (!listDescription || listDescription.length > MAX_LIST)
    errors.listDescription = `Describe the list and how it captured consent, in up to ${MAX_LIST} characters.`;
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { signedAt: signedAt!, documentRef, listDescription } };
}

export type Attestation = { id: string; signedAt: Date; documentRef: string; listDescription: string };

export async function listAttestations(businessId: string, db: Db = defaultDb): Promise<Attestation[]> {
  if (!isUuid(businessId)) return [];
  return db
    .select({
      id: consentAttestations.id,
      signedAt: consentAttestations.signedAt,
      documentRef: consentAttestations.documentRef,
      listDescription: consentAttestations.listDescription,
    })
    .from(consentAttestations)
    .where(eq(consentAttestations.businessId, businessId))
    .orderBy(desc(consentAttestations.signedAt), desc(consentAttestations.id));
}

// Texting needs at least one on file (owner 2026-12-23): checked when a business goes live and when a number is saved.
export const hasAttestation = async (businessId: string, db: Pick<Db, "$count">) =>
  (await db.$count(consentAttestations, eq(consentAttestations.businessId, businessId))) > 0;

// The new attestation's ID, or null when the business does not exist or is offboarded.
export async function addAttestation(
  session: OperatorSession,
  businessId: string,
  a: AttestationInput,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<string | null> {
  if (!isUuid(businessId)) return null;
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const [biz] = await tx
      .select({ status: businesses.status })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("update");
    if (!biz || biz.status === "offboarded") return null;
    const [row] = await tx
      .insert(consentAttestations)
      .values({ businessId, ...a })
      .returning({ id: consentAttestations.id });
    await tx.insert(auditLog).values({
      entity: "consent_attestation",
      entityId: row.id,
      action: "created",
      actor: actor(session),
      detail: `business=${businessId}`,
      at: now,
    });
    return row.id;
  });
}

// ---- CSV upload -------------------------------------------------------------------------------------------------

export type UploadValues = { attestationId: string; consentWordingVersion: string };
export type UploadErrors = Partial<Record<"attestationId" | "consentWordingVersion" | "file" | "form", string>>;
export type UploadInput = UploadValues & { csv: string };

export const uploadValues = (fd?: FormData | null): UploadValues => {
  const str = (k: string) => {
    const v = fd?.get(k);
    return typeof v === "string" ? v.slice(0, 500) : "";
  };
  return { attestationId: str("attestationId"), consentWordingVersion: str("consentWordingVersion") };
};

// Checks the upload form. attestations: the business's own (the attestation must belong to it, FR-3).
export async function parseUploadForm(
  fd: FormData | null,
  attestations: { id: string }[],
): Promise<{ ok: true; value: UploadInput } | { ok: false; errors: UploadErrors }> {
  if (!fd) return { ok: false, errors: { form: "The upload did not arrive. Choose the file and try again." } };
  const v = uploadValues(fd);
  const errors: UploadErrors = {};
  if (!attestations.some((a) => a.id === v.attestationId))
    errors.attestationId = "Choose the consent attestation that covers this list.";
  const wording = v.consentWordingVersion.trim();
  if (!wording || wording.length > MAX_WORDING || !oneLine(wording))
    errors.consentWordingVersion = `Enter the consent wording version: 1 to ${MAX_WORDING} characters on one line.`;
  const file = fd.get("file");
  let csv = "";
  if (!file || typeof file === "string" || file.size === 0) errors.file = "Choose a CSV file that has rows in it.";
  else if (file.size > MAX_CSV_BYTES)
    errors.file = "Keep the file under 250 KB (about 2,500 rows). Split a longer list into several files.";
  else {
    csv = (await file.text()).replace(/^﻿/, "");
    if (!csv.trim()) errors.file = "Choose a CSV file that has rows in it.";
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { attestationId: v.attestationId, consentWordingVersion: wording, csv } };
}

export type UploadOutcome =
  ImportResult | { ok: false; error: "no_location" } | { ok: false; error: "row_failed"; row: number | null };

export type ImportCounts = { inserted: number; skipped: number; rejected: number };
export const countRows = (rows: RowResult[]): ImportCounts => ({
  inserted: rows.filter((r) => r.status === "inserted").length,
  skipped: rows.filter((r) => r.status === "skipped").length,
  rejected: rows.filter((r) => r.status === "rejected").length,
});

// Runs FR-2's rules on the file for one location of this business. Rows before a failed row stay imported; uploading
// the same file again skips them as duplicate_visit, so a retry never adds a visit twice.
export async function uploadCsv(
  session: OperatorSession,
  businessId: string,
  locationId: string,
  input: UploadInput,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<UploadOutcome> {
  if (!isUuid(businessId) || !isUuid(locationId)) return { ok: false, error: "no_location" };
  const [loc] = await db
    .select({ id: locations.id })
    .from(locations)
    .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)));
  if (!loc) return { ok: false, error: "no_location" };
  let result: ImportResult;
  try {
    result = await importCsv(
      locationId,
      input.csv,
      { attestationId: input.attestationId, consentWordingVersion: input.consentWordingVersion },
      db,
    );
  } catch (e) {
    // importCsv's row errors carry only the row number and a Postgres code (no row values).
    const m = /row (\d+) failed/.exec(e instanceof Error ? e.message : "");
    if (!m) throw e;
    const row = Number(m[1]);
    // Rows before this one are stored, so the upload is audited even though it stopped.
    await db.insert(auditLog).values({
      locationId,
      entity: "location",
      entityId: locationId,
      action: "csv_import_stopped",
      actor: actor(session),
      detail: `attestation=${input.attestationId} row=${row}`,
      at: opts.now ?? new Date(),
    });
    return { ok: false, error: "row_failed", row };
  }
  if (result.ok) {
    const c = countRows(result.rows);
    await db.insert(auditLog).values({
      locationId,
      entity: "location",
      entityId: locationId,
      action: "csv_imported",
      actor: actor(session),
      detail: `attestation=${input.attestationId} inserted=${c.inserted} skipped=${c.skipped} rejected=${c.rejected}`,
      at: opts.now ?? new Date(),
    });
  }
  return result;
}
