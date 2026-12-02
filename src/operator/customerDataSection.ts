// The "Customer data" part of an offboarded business's read-only page (SPEC FR-20 deletion on request; moves in
// ./customerData.ts). Same page rules as the rest of the operator area: no scripts, every value escaped, same-origin
// form posts only, the error under its field with aria-invalid and aria-describedby.
import { escapeHtml as e } from "../inbox/auth";

export type CustomerDataView = { customers: number; error?: string };

export const CUSTOMER_DATA_ERRORS = {
  needs_confirmation: "Tick the box to confirm the business asked for this.",
} as const;

export function customerDataSection(businessId: string, v: CustomerDataView) {
  if (!v.customers)
    return `<h2 id="customer-data">Customer data</h2><p>No customer data is stored for this business. Opt-outs and the proof of consent for numbers that were texted are kept.</p>`;
  const stored = v.customers === 1 ? "1 customer is" : `${v.customers} customers are`;
  const ids = ["customer-data-hint", v.error && "customer-data-error"].filter(Boolean).join(" ");
  return `<h2 id="customer-data">Customer data</h2><p id="customer-data-hint">${e(
    stored,
  )} still stored for this business: names, phone numbers, emails, visits and the review requests sent to them. They are deleted with everything else within 30 days of offboarding. If the business asks for its customer data to be deleted sooner, delete it now. Opt-outs, the proof of consent for numbers that were texted, and the audit log are kept.</p><form method="post" action="/operator/businesses/${e(
    businessId,
  )}/customer-data"><div class="field"><label class="check"><input type="checkbox" name="confirm" value="yes" required aria-describedby="${ids}"${
    v.error ? ' aria-invalid="true" autofocus' : ""
  }> <span>The business asked for its customer data to be deleted, and I want to delete it now. This cannot be undone.</span></label>${
    v.error ? `<p class="field-error" id="customer-data-error">${e(v.error)}</p>` : ""
  }</div><button type="submit">Delete customer data now</button></form>`;
}
