// The operator page for a location's Google Sheet (SPEC FR-2a; set up and read in ./sheetSource.ts). Same page rules
// as the rest of the operator area (src/operator/http.ts, docs/BRAND.md): no scripts, every value escaped, same-origin
// form posts only, errors under their field with aria-invalid and aria-describedby, one primary button.
import { escapeHtml as e } from "../ui/escape";
import { backLink, field, formError, input, notice, topLine } from "../ui/components";
import { html } from "../ui/page";
import { COLUMNS, type RowResult } from "../intake/importCsv";
import type { Attestation } from "./intake";
import { rowCountsLine, rowResultList } from "./http";
import type { SheetErrors, SheetTarget, SheetValues } from "./sheetSource";

export const SHEET_COLUMNS = [...COLUMNS, "row_id"];

// The confirmation after a redirect; fixed messages only, never echoed input.
const SAVED: Record<string, string> = {
  created: "Sheet saved. It is read every 15 minutes from now on.",
  createdNotSetUp: "Sheet saved. It is read once reading sheets is set up on this server.",
  updated: "Sheet saved. The next read uses these settings.",
  unchanged: "Nothing changed.",
};
export const sheetNotice = (key: string | null) => (key && Object.hasOwn(SAVED, key) ? SAVED[key] : null);

// What the operator sees for each failed read. Google errors carry a short code only (GoogleSheetsError).
const SHEETS_ERRORS: Record<string, string> = {
  no_access:
    "Google refused the read: the sheet is not shared with our service account as a viewer, or it was deleted. Nothing was imported.",
  invalid_sheet_id: "The saved sheet ID is not valid. Save the sheet's address again. Nothing was imported.",
  auth_failed:
    "Google refused our service account's key. The server's Google Sheets settings need fixing. Nothing was imported.",
  not_set_up: "Reading sheets is not set up on this server yet. Nothing was imported.",
};
export const sheetsErrorMessage = (code: string) =>
  SHEETS_ERRORS[code] ??
  "Google could not be reached or answered with an error. Nothing was imported. Try again in a few minutes.";

export const READ_ERRORS = {
  no_source: "Save the sheet first.",
  not_configured: "Choose the consent attestation and wording version, then save, before the sheet can be read.",
  duplicate_columns: "The sheet's header row repeats a column name. Nothing was imported.",
  malformed_csv: "The sheet could not be read. Nothing was imported.", // CSV only; pollSheet never returns it
  missing_columns: (cols: string[]) =>
    `The sheet's first tab is missing these columns: ${cols.join(", ")}. Nothing was imported.`,
  row_failed: (row: number | null) =>
    `The read stopped at row ${row ?? "?"}. Rows before it were saved. Read again: rows already added are skipped.`,
} as const;

const title = (t: SheetTarget) => `Google Sheet: ${t.location.name}`;
const shell = (status: number, t: SheetTarget, body: string) =>
  html(
    status,
    title(t),
    body,
    {},
    {
      top: topLine(backLink(`/operator/businesses/${t.businessId}`, `Back to ${t.businessName}`), "/operator/sign-out"),
    },
  );

const when = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone }).format(d);
const ymd = (d: Date) => d.toISOString().slice(0, 10);

function intro(t: SheetTarget, serviceAccount: string | null) {
  const share = serviceAccount
    ? `The owner shares the sheet with <code>${e(serviceAccount)}</code> as a viewer. Nothing else is needed from their Google account.`
    : "Reading sheets is not set up on this server yet, so a saved sheet is not read until it is.";
  return `<p>${share} Only the first tab is read, so the sheet should have that one tab. Its header row has these columns, in any order: ${SHEET_COLUMNS.map(
    (c) => `<code>${e(c)}</code>`,
  ).join(
    ", ",
  )}. Each <code>row_id</code> must be unique and never reused: a row whose ID was already read for this location is skipped, even from an earlier sheet. Dates as YYYY-MM-DD or M/D/YYYY, in this location's time zone. A phone number is kept only with its own consent record; otherwise the row is kept for email only, or rejected if it has no email.${
    t.status === "live"
      ? " This business is live: review requests for new rows go out on schedule."
      : " Nothing is sent until the business is live."
  }</p>`;
}

function state(t: SheetTarget) {
  const s = t.source;
  if (!s) return '<p class="empty">No sheet yet. Save one below.</p>';
  if (!s.attestationId || !s.consentWordingVersion)
    return '<p class="empty">This sheet is not read: choose its consent attestation and wording version, then save.</p>';
  return `<p class="meta">Read every 15 minutes. ${
    s.lastReadAt ? `Last read ${e(when(s.lastReadAt, t.location.timezone))}.` : "Not read yet."
  }</p>`;
}

function form(t: SheetTarget, attestations: Attestation[], v: SheetValues, errors: SheetErrors) {
  const options = `<option value="">Choose…</option>${attestations
    .map(
      (a) =>
        `<option value="${e(a.id)}"${a.id === v.attestationId ? " selected" : ""}>${e(
          `${ymd(a.signedAt)} · ${a.documentRef}`,
        )}</option>`,
    )
    .join("")}`;
  const base = `/operator/businesses/${e(t.businessId)}/locations/${e(t.location.id)}/sheet`;
  return `<form method="post" action="${base}">${field(
    "sh-sheet",
    "Sheet address or ID",
    input("sheet", "text", v.sheet, ' inputmode="url" maxlength="500" autocomplete="off" required'),
    {
      hint: "Copy it from the browser's address bar while the sheet is open: docs.google.com/spreadsheets/d/…",
      error: errors.sheet,
    },
  )}${field(
    "sh-attestationId",
    "Consent attestation",
    (a) => `<select name="attestationId"${a} required>${options}</select>`,
    {
      hint: "The owner's signed attestation that covers the customers in this sheet. It applies to every row read.",
      error: errors.attestationId,
    },
  )}${field(
    "sh-consentWordingVersion",
    "Consent wording version",
    input("consentWordingVersion", "text", v.consentWordingVersion, ' maxlength="100" required'),
    {
      hint: "The version of the consent wording on the owner's estimate or form, stored with every phone number read from this sheet.",
      error: errors.consentWordingVersion,
    },
  )}<button type="submit" class="primary">Save sheet</button></form>`;
}

function readNow(t: SheetTarget) {
  const s = t.source;
  if (!s || !s.attestationId || !s.consentWordingVersion) return "";
  return `<h2>One-off read</h2><p>Reads the sheet once, now, and lists each row's result. The 15-minute reads go on as before.</p><form method="post" action="/operator/businesses/${e(
    t.businessId,
  )}/locations/${e(t.location.id)}/sheet/read"><button type="submit">Read the sheet now</button></form>`;
}

export const sheetPage = (
  t: SheetTarget,
  attestations: Attestation[],
  opts: {
    serviceAccount: string | null;
    values: SheetValues;
    errors?: SheetErrors;
    notice?: string | null;
    readError?: string | null;
    status?: number;
  },
) => {
  const errors = opts.errors ?? {};
  const fieldErrors = Object.keys(errors).some((k) => k !== "form");
  const status = opts.status ?? (fieldErrors || errors.form || opts.readError ? 400 : 200);
  const top = `${opts.notice ? notice(opts.notice) : ""}${formError(
    opts.readError ?? errors.form ?? (fieldErrors ? "Fix the fields marked below." : null),
  )}`;
  if (!attestations.length)
    return shell(
      status,
      t,
      `${top}${intro(t, opts.serviceAccount)}${state(t)}<p class="empty">Record the owner's consent attestation on the business page first. The sheet names the attestation that covers its customers.</p>`,
    );
  return shell(
    status,
    t,
    `${top}${intro(t, opts.serviceAccount)}${state(t)}${form(t, attestations, opts.values, errors)}${readNow(t)}`,
  );
};

// Row numbers and reasons only: no name, phone number or email from the sheet is shown.
export const sheetReadResultPage = (t: SheetTarget, rows: RowResult[]) =>
  shell(
    200,
    t,
    `${notice(rowCountsLine(rows, "The sheet has a header but no rows."))}${rowResultList(rows, "sheet")}<p><a href="/operator/businesses/${e(
      t.businessId,
    )}/locations/${e(t.location.id)}/sheet">Back to the sheet settings</a></p>`,
  );
