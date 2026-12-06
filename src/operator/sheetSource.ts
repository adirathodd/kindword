// Operator Google Sheet setup for one location (SPEC FR-2a, Flow 1 steps 2 and 4): which shared sheet the 15-minute
// sheet-intake job reads, and the consent attestation and wording version that apply to every row read from it (the
// sheet is not read until both are set; data model sheet_sources). The operator can also read the sheet once now to
// see each row's result, with row numbers and reasons only. The row rules are FR-2's (src/intake/pollSheet.ts).
// Audit rows carry IDs, changed field names and counts only: never the sheet ID, a cell value or contact data.
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, consentAttestations, locations, sheetSources } from "../db/schema";
import { GoogleSheetsError, SHEET_ID_RE } from "../intake/googleSheets";
import { pollSheet, type PollResult, type SheetReader } from "../intake/pollSheet";
import type { OperatorSession } from "./auth";
import type { Fields } from "./businesses";
import { countRows, type Attestation } from "./intake";

const MAX_WORDING = 100;
const MAX_SHEET_INPUT = 500;

const isUuid = (s: string) => z.uuid().safeParse(s).success;
const actor = (s: OperatorSession) => `operator_session:${s.sessionId}`;
const oneLine = (s: string) => !/[\r\n]/.test(s);

// The spreadsheet ID from what the operator pastes: the sheet's address as the browser shows it
// (https://docs.google.com/spreadsheets/d/{id}/edit...) or the bare ID. Anything else is null.
export function parseSheetId(raw: string): string | null {
  const s = raw.trim();
  if (SHEET_ID_RE.test(s)) return s;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "docs.google.com") return null;
  const m = /^\/spreadsheets\/(?:u\/\d+\/)?d\/([^/]+)(?:\/|$)/.exec(url.pathname);
  return m && SHEET_ID_RE.test(m[1]) ? m[1] : null;
}

// ---- reading what is set up -------------------------------------------------------------------------------------

export type SheetSourceView = {
  id: string;
  sheetId: string;
  attestationId: string | null; // null when its attestation was deleted (ON DELETE SET NULL): not read until reset
  consentWordingVersion: string | null;
  lastReadAt: Date | null;
};

export type SheetTarget = {
  businessId: string;
  businessName: string;
  status: string;
  location: { id: string; name: string; timezone: string };
  source: SheetSourceView | null;
};

// The location of this business and its sheet source, or null (a location of another business is not found).
export async function sheetTarget(
  businessId: string,
  locationId: string,
  db: Db = defaultDb,
): Promise<SheetTarget | null> {
  if (!isUuid(businessId) || !isUuid(locationId)) return null;
  const [row] = await db
    .select({
      businessId: businesses.id,
      businessName: businesses.name,
      status: businesses.status,
      locationId: locations.id,
      locationName: locations.name,
      timezone: locations.timezone,
    })
    .from(locations)
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)));
  if (!row) return null;
  const [src] = await db
    .select({
      id: sheetSources.id,
      sheetId: sheetSources.sheetId,
      attestationId: sheetSources.attestationId,
      consentWordingVersion: sheetSources.consentWordingVersion,
      lastReadAt: sheetSources.lastReadAt,
    })
    .from(sheetSources)
    .where(eq(sheetSources.locationId, locationId));
  return {
    businessId: row.businessId,
    businessName: row.businessName,
    status: row.status,
    location: { id: row.locationId, name: row.locationName, timezone: row.timezone },
    source: src ?? null,
  };
}

// ---- the setup form ---------------------------------------------------------------------------------------------

export type SheetValues = { sheet: string; attestationId: string; consentWordingVersion: string };
export type SheetErrors = Partial<Record<keyof SheetValues | "form", string>>;
export type SheetInput = { sheetId: string; attestationId: string; consentWordingVersion: string };

export const sheetValues = (f?: Fields | null, src?: SheetSourceView | null): SheetValues =>
  f
    ? {
        sheet: f.get("sheet").slice(0, MAX_SHEET_INPUT),
        attestationId: f.get("attestationId").slice(0, 100),
        consentWordingVersion: f.get("consentWordingVersion").slice(0, 500),
      }
    : {
        sheet: src?.sheetId ?? "",
        attestationId: src?.attestationId ?? "",
        consentWordingVersion: src?.consentWordingVersion ?? "",
      };

// attestations: the business's own; the chosen one must belong to it (FR-3).
export function parseSheetForm(
  f: Fields,
  attestations: Pick<Attestation, "id">[],
): { ok: true; value: SheetInput } | { ok: false; errors: SheetErrors } {
  const v = sheetValues(f);
  const errors: SheetErrors = {};
  const sheetId = parseSheetId(v.sheet);
  if (!sheetId)
    errors.sheet = "Paste the sheet's address from the browser (docs.google.com/spreadsheets/d/…) or its ID.";
  if (!attestations.some((a) => a.id === v.attestationId))
    errors.attestationId = "Choose the consent attestation that covers the customers in this sheet.";
  const wording = v.consentWordingVersion.trim();
  if (!wording || wording.length > MAX_WORDING || !oneLine(wording))
    errors.consentWordingVersion = `Enter the consent wording version: 1 to ${MAX_WORDING} characters on one line.`;
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { sheetId: sheetId!, attestationId: v.attestationId, consentWordingVersion: wording } };
}

export type SaveOutcome =
  | { ok: true; change: "created" | "updated" | "unchanged" }
  | { ok: false; reason: "not_found" | "offboarded" | "attestation_invalid" };

// Creates or updates the location's one sheet source. The business row is locked so an offboarding cannot commit in
// between, and the location row so two saves for the same location run one after the other. A save that changes
// nothing writes nothing. A new sheet starts with no progress marker; dedup stays by row ID in visits (FR-2a), so a
// row ID already imported from the old sheet is skipped in the new one too.
export async function saveSheetSource(
  session: OperatorSession,
  businessId: string,
  locationId: string,
  input: SheetInput,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<SaveOutcome> {
  if (!isUuid(businessId) || !isUuid(locationId)) return { ok: false, reason: "not_found" };
  if (!isUuid(input.attestationId)) return { ok: false, reason: "attestation_invalid" };
  const now = opts.now ?? new Date();
  return db.transaction(async (tx): Promise<SaveOutcome> => {
    const [biz] = await tx
      .select({ status: businesses.status })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("update");
    if (!biz) return { ok: false, reason: "not_found" };
    const [loc] = await tx
      .select({ id: locations.id })
      .from(locations)
      .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)))
      .for("update");
    if (!loc) return { ok: false, reason: "not_found" };
    if (biz.status === "offboarded") return { ok: false, reason: "offboarded" };
    // Checked inside the transaction, as importCsv does per row: the attestation must be this business's (FR-3).
    const [att] = await tx
      .select({ id: consentAttestations.id })
      .from(consentAttestations)
      .where(and(eq(consentAttestations.id, input.attestationId), eq(consentAttestations.businessId, businessId)));
    if (!att) return { ok: false, reason: "attestation_invalid" };

    const [existing] = await tx.select().from(sheetSources).where(eq(sheetSources.locationId, locationId));
    const audit = (entityId: string, action: string, fields: string[]) =>
      tx.insert(auditLog).values({
        locationId,
        entity: "sheet_source",
        entityId,
        action,
        actor: actor(session),
        detail: `attestation=${input.attestationId}${fields.length ? ` fields=${fields.join(",")}` : ""}`,
        at: now,
      });
    if (!existing) {
      const [row] = await tx
        .insert(sheetSources)
        .values({ locationId, ...input })
        .returning({ id: sheetSources.id });
      await audit(row.id, "created", []);
      return { ok: true, change: "created" };
    }
    const changed = [
      existing.sheetId !== input.sheetId && "sheet_id",
      existing.attestationId !== input.attestationId && "attestation_id",
      existing.consentWordingVersion !== input.consentWordingVersion && "consent_wording_version",
    ].filter((x): x is string => !!x);
    if (!changed.length) return { ok: true, change: "unchanged" };
    await tx
      .update(sheetSources)
      .set({
        ...input,
        ...(existing.sheetId !== input.sheetId ? { lastRowId: null, lastReadAt: null } : {}),
      })
      .where(eq(sheetSources.id, existing.id));
    await audit(existing.id, "updated", changed);
    return { ok: true, change: "updated" };
  });
}

// ---- read now ---------------------------------------------------------------------------------------------------

export type ReadOutcome =
  | PollResult
  | { ok: false; error: "not_found" | "no_source" }
  | { ok: false; error: "row_failed"; row: number | null }
  | { ok: false; error: "sheets_error"; code: string };

// Reads the location's sheet once, now, with the same rules and the same pollSheet as the 15-minute job. Running at
// the same time as the job is safe: rows are imported one at a time under the importer's per-location lock and a
// row ID already imported is skipped. One audit row with IDs and counts (sheet_read), or the row number a read
// stopped at (sheet_read_stopped). Google errors carry a short code only (GoogleSheetsError).
export async function readSheetNow(
  session: OperatorSession,
  businessId: string,
  locationId: string,
  reader: SheetReader,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<ReadOutcome> {
  const t = await sheetTarget(businessId, locationId, db);
  if (!t) return { ok: false, error: "not_found" };
  if (t.status === "offboarded") return { ok: false, error: "business_offboarded" };
  if (!t.source) return { ok: false, error: "no_source" };
  const source = t.source;
  const at = () => opts.now ?? new Date();
  let r: PollResult;
  try {
    r = await pollSheet(source.id, reader, db);
  } catch (e) {
    if (e instanceof GoogleSheetsError) return { ok: false, error: "sheets_error", code: e.code };
    // importRows' row errors carry only the row number and a Postgres code (no cell values).
    const m = /pollSheet: row (\d+) failed/.exec(e instanceof Error ? e.message : "");
    if (!m) throw e;
    const row = Number(m[1]);
    await db.insert(auditLog).values({
      locationId,
      entity: "sheet_source",
      entityId: source.id,
      action: "sheet_read_stopped",
      actor: actor(session),
      detail: `attestation=${source.attestationId} row=${row}`,
      at: at(),
    });
    return { ok: false, error: "row_failed", row };
  }
  if (r.ok) {
    const c = countRows(r.rows);
    await db.insert(auditLog).values({
      locationId,
      entity: "sheet_source",
      entityId: source.id,
      action: "sheet_read",
      actor: actor(session),
      detail: `attestation=${source.attestationId} inserted=${c.inserted} skipped=${c.skipped} rejected=${c.rejected}`,
      at: at(),
    });
  }
  return r;
}
