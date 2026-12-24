// The "Customer data" part of an offboarded business's read-only page (SPEC FR-20: export and deletion on
// request; ./customerExport.ts, ./customerData.ts). Same page rules as the rest of the operator area: no scripts, every
// value escaped, same-origin form posts only, the error under its field with aria-invalid and aria-describedby.
import { field, fieldError, input } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import type { DeletionRecord } from "./customerData";
import { REQUESTED_BY_MAX, type ExportRecord, type DataRequest, type DataRequestErrors } from "./customerExport";

type RequestForm = { values: DataRequest; errors: DataRequestErrors };
export type CustomerDataView = {
  customers: number;
  exports: ExportRecord[];
  deletions: DeletionRecord[];
  export?: RequestForm;
  deletion?: RequestForm;
};

export const CUSTOMER_DATA_ERRORS = {
  export_confirm: "Tick the box to confirm the business asked for a copy.",
  delete_confirm: "Tick the box to confirm the business asked for this.",
} as const;

const when = (d: Date) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" }).format(d);

const list = (title: string, rows: (DataRequest & { at: Date })[]) =>
  rows.length
    ? `<p>${title}:</p><ul>${rows
        .map((r) => `<li>${e(`${when(r.at)} Eastern, asked for on ${r.requestedOn} by ${r.requestedBy}`)}</li>`)
        .join("")}</ul>`
    : "";

export function customerDataSection(businessId: string, v: CustomerDataView) {
  const copies = list(
    "Copies downloaded",
    v.exports.map((x) => ({ ...x, at: x.exportedAt })),
  );
  const deletions = list(
    "Deletions",
    v.deletions.map((x) => ({ ...x, at: x.recordedAt })),
  );
  if (!v.customers)
    return `<h2 id="customer-data">Customer data</h2><p>No customer records are stored for this business. Opt-outs, opt-in page sign-ups, the owner's consent attestations and the proof of consent for numbers that were texted are kept until the business is deleted (all but the sign-ups for years after that).</p>${copies}${deletions}`;
  const stored = v.customers === 1 ? "1 customer is" : `${v.customers} customers are`;
  // One form: a ticked box (its error under it), then the button.
  const form = (o: { path: string; id: string; label: string; button: string; error?: string; fields?: string }) => {
    const ids = [`${o.id}-hint`, o.error && `${o.id}-error`].filter(Boolean).join(" ");
    return `<form method="post" action="/operator/businesses/${e(businessId)}/${o.path}">${o.fields ?? ""}<div class="field"><label class="check"><input type="checkbox" name="confirm" value="yes" required aria-describedby="${ids}"${
      o.error ? ' aria-invalid="true" autofocus' : ""
    }> <span>${e(o.label)}</span></label>${
      o.error ? `<p class="field-error" id="${o.id}-error">${e(o.error)}</p>` : ""
    }</div><button type="submit">${e(o.button)}</button></form>`;
  };
  const blank: RequestForm = { values: { requestedOn: "", requestedBy: "" }, errors: {} };
  const x = v.export ?? blank;
  const d = v.deletion ?? blank;
  const requestFields = (id: string, r: RequestForm) =>
    `${fieldError(`${id}-form-error`, r.errors.form)}${field(
      `${id}-on`,
      "Date the business asked",
      input(
        "requestedOn",
        "text",
        r.values.requestedOn,
        ' inputmode="numeric" maxlength="10" placeholder="YYYY-MM-DD" autocomplete="off" required',
      ),
      { error: r.errors.requestedOn },
    )}${field(
      `${id}-by`,
      "Who asked",
      input(
        "requestedBy",
        "text",
        r.values.requestedBy,
        ` maxlength="${REQUESTED_BY_MAX}" autocomplete="off" required`,
      ),
      {
        hint: "The person's name. It is kept with this business until the business is deleted.",
        error: r.errors.requestedBy,
      },
    )}`;
  return `<h2 id="customer-data">Customer data</h2><p>${e(
    stored,
  )} still stored for this business: names, phone numbers, emails, visits and the review requests sent to them. They are deleted with everything else within 30 days of offboarding.</p><p id="customer-export-hint">If the business asks for a copy, download it before you delete anything. The file has phone numbers and emails in it: share it from the Kindword Google Drive with the client's email on file only, then remove access and delete the file after 7 days.</p>${copies}${form(
    {
      path: "customer-data/export",
      id: "customer-export",
      label: "The business asked for a copy of its customer data.",
      button: "Download customer data",
      fields: requestFields("customer-export", x),
      error: x.errors.confirm,
    },
  )}<p id="customer-data-hint">If the business asks for its customer data to be deleted sooner, delete it now. Kept: opt-outs, opt-in page sign-ups, the owner's consent attestations, the proof of consent for numbers that were texted, and the audit log.</p>${deletions}${form(
    {
      path: "customer-data",
      id: "customer-data",
      label:
        "The business asked for its customer data to be deleted, and I want to delete it now. This cannot be undone.",
      button: "Delete customer data now",
      fields: requestFields("customer-data", d),
      error: d.errors.confirm,
    },
  )}`;
}
