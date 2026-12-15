// The "Customer data" part of an offboarded business's read-only page (SPEC FR-20: export and deletion on
// request; ./customerExport.ts, ./customerData.ts). Same page rules as the rest of the operator area: no scripts, every value escaped, same-origin
// form posts only, the error under its field with aria-invalid and aria-describedby.
import { escapeHtml as e } from "../ui/escape";

export type CustomerDataView = { customers: number; error?: string; exportError?: string };

export const CUSTOMER_DATA_ERRORS = {
  needs_confirmation: "Tick the box to confirm the business asked for this.",
  export_needs_confirmation: "Tick the box to confirm the business asked for a copy.",
} as const;

export function customerDataSection(businessId: string, v: CustomerDataView) {
  if (!v.customers)
    return `<h2 id="customer-data">Customer data</h2><p>No customer records are stored for this business. Opt-outs, opt-in page sign-ups, the owner's consent attestations and the proof of consent for numbers that were texted are kept until the business is deleted (opt-outs and that proof longer).</p>`;
  const stored = v.customers === 1 ? "1 customer is" : `${v.customers} customers are`;
  // One form: a ticked box (its error under it), then the button.
  const form = (o: { path: string; id: string; label: string; button: string; error?: string }) => {
    const ids = [`${o.id}-hint`, o.error && `${o.id}-error`].filter(Boolean).join(" ");
    return `<form method="post" action="/operator/businesses/${e(businessId)}/${o.path}"><div class="field"><label class="check"><input type="checkbox" name="confirm" value="yes" required aria-describedby="${ids}"${
      o.error ? ' aria-invalid="true" autofocus' : ""
    }> <span>${e(o.label)}</span></label>${
      o.error ? `<p class="field-error" id="${o.id}-error">${e(o.error)}</p>` : ""
    }</div><button type="submit">${e(o.button)}</button></form>`;
  };
  return `<h2 id="customer-data">Customer data</h2><p>${e(
    stored,
  )} still stored for this business: names, phone numbers, emails, visits and the review requests sent to them. They are deleted with everything else within 30 days of offboarding.</p><p id="customer-export-hint">If the business asks for a copy, download it before you delete anything. The file has phone numbers and emails in it: give it only to the business, then delete your own copy.</p>${form(
    {
      path: "customer-data/export",
      id: "customer-export",
      label: "The business asked for a copy of its customer data.",
      button: "Download customer data",
      error: v.exportError,
    },
  )}<p id="customer-data-hint">If the business asks for its customer data to be deleted sooner, delete it now. Kept: opt-outs, opt-in page sign-ups, the owner's consent attestations, the proof of consent for numbers that were texted, and the audit log.</p>${form(
    {
      path: "customer-data",
      id: "customer-data",
      label:
        "The business asked for its customer data to be deleted, and I want to delete it now. This cannot be undone.",
      button: "Delete customer data now",
      error: v.error,
    },
  )}`;
}
