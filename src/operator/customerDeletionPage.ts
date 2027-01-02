// The operator pages for one customer's deletion request (SPEC FR-20; the action is in ./customerDeletion.ts): a form
// to find the customer, then what is stored with a confirmation. Same page rules as the rest of the operator area
// (src/operator/http.ts, docs/BRAND.md): no scripts, every value escaped. The phone number and email travel only in
// form bodies, never in a URL.
import { backLink, check, field, fieldError, formError, input, notice, table, topLine } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import { html } from "../ui/page";
import {
  deletionValues,
  type CustomerMatch,
  type DeletionErrors,
  type DeletionInput,
  type DeletionValues,
  type RequestedBy,
} from "./customerDeletion";

export const customerCopyPath = (businessId: string) => `/operator/businesses/${businessId}/customer-copy`;
export const customerCorrectionPath = (businessId: string) => `/operator/businesses/${businessId}/customer-correction`;
const path = (businessId: string) => `/operator/businesses/${businessId}/customer-deletion`;

// The links on the business page, shown for an offboarded business too.
export const customerDeletionSection = (businessId: string) =>
  `<h2>One customer's request</h2><p>If a customer asks for a copy of their details, <a href="${e(
    customerCopyPath(businessId),
  )}">download a copy for that customer</a>. If something is wrong, <a href="${e(
    customerCorrectionPath(businessId),
  )}">correct that customer's details</a>. If they ask for their details to be deleted, <a href="${e(
    path(businessId),
  )}">delete that customer</a>; they are not added again from a later list. If they ask for both, download the copy first.</p>`;

const REQUESTED_BY_LABELS: Record<RequestedBy, string> = {
  customer: "The customer",
  business: "The business, for the customer",
};

export type Biz = { id: string; name: string };
export const page = (status: number, title: string, body: string, back: string) =>
  html(status, title, body, {}, { top: topLine(back, "/operator/sign-out") });
export const toBusiness = (b: Biz) => backLink(`/operator/businesses/${b.id}`, `Back to ${b.name}`);

const KEPT =
  "Kept: a record of the phone number and email so they are not contacted or added again, proof of consent for numbers that were texted, opt-in page sign-ups, and the audit log.";

// The form that finds the customer, shared with the copy and correction requests (./customerCopyPage.ts,
// ./customerCorrectionPage.ts).
export function findCustomerForm(action: string, v: DeletionValues, errors: DeletionErrors) {
  const options = (Object.entries(REQUESTED_BY_LABELS) as [RequestedBy, string][])
    .map(([id, label]) => `<option value="${id}"${id === v.requestedBy ? " selected" : ""}>${e(label)}</option>`)
    .join("");
  return `<form method="post" action="${e(action)}"><input type="hidden" name="step" value="find">${field(
    "cd-phone",
    "Customer's phone number",
    input("phone", "tel", v.phone, ' maxlength="40" autocomplete="off"'),
    { hint: "Enter the phone number, the email, or both.", error: errors.phone },
  )}${field("cd-email", "Customer's email", input("email", "email", v.email, ' maxlength="254" autocomplete="off"'), {
    error: errors.email,
  })}${field(
    "cd-receivedOn",
    "Date the request was received",
    input(
      "receivedOn",
      "text",
      v.receivedOn,
      ' inputmode="numeric" maxlength="10" placeholder="YYYY-MM-DD" autocomplete="off" required',
    ),
    { error: errors.receivedOn },
  )}${field(
    "cd-requestedBy",
    "Who sent the request",
    (a) => `<select name="requestedBy"${a} required><option value="">Choose…</option>${options}</select>`,
    { error: errors.requestedBy },
  )}<button type="submit" class="primary">Find customer</button></form>`;
}

export function findCustomerPage(
  b: Biz,
  o: { values?: DeletionValues; errors?: DeletionErrors; error?: string; status?: number; done?: boolean } = {},
) {
  const errors = o.errors ?? {};
  const invalid = Object.keys(errors).length > 0;
  return page(
    o.status ?? (invalid ? 400 : 200),
    "Delete one customer",
    `${o.done ? notice("Done. The customer's details are deleted, and this business can't contact them or add them again. Tell the customer it is done.") : ""}${formError(
      o.error ?? (invalid ? "Fix the fields marked below." : null),
    )}<p>For a customer who asked for their details to be deleted. Enter what they gave you; you see what is stored before anything is deleted. If their email or phone number was corrected here before, submit the old one too, or a later list can add it again.</p>${findCustomerForm(
      path(b.id),
      o.values ?? deletionValues(),
      errors,
    )}`,
    toBusiness(b),
  );
}

export const CONFIRM_ERRORS = {
  needs_confirmation: "Tick the box to confirm.",
  changed: "Nothing was deleted. The stored records changed since you looked, so check them again.",
} as const;

export function confirmDeletionPage(
  b: Biz,
  d: DeletionInput,
  matches: CustomerMatch[],
  error?: keyof typeof CONFIRM_ERRORS,
) {
  const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${e(value)}">`;
  const boxError = error === "needs_confirmation" ? CONFIRM_ERRORS.needs_confirmation : null;
  const stored = matches.length
    ? `<p>Check that this is the person who asked. Records that share a phone number or email are treated as one person.</p>${table(
        "Stored customer records",
        ["Name", "Phone", "Email", "Location", "Visits"],
        matches.map((m) => [
          e(m.name || "No name"),
          e(m.phone || "None"),
          e(m.email || "None"),
          e(m.location),
          String(m.visits),
        ]),
      )}`
    : `<p>Nothing is stored for ${e(
        [d.phone, d.email].filter(Boolean).join(" or "),
      )} at this business. You can still block them, so a later list does not add them.</p>`;
  return page(
    error === "changed" ? 409 : error ? 400 : 200,
    "Delete one customer",
    `${formError(error && CONFIRM_ERRORS[error])}${stored}<p>${KEPT}</p><form method="post" action="${e(
      path(b.id),
    )}">${hidden("step", "delete")}${hidden("phone", d.phone ?? "")}${hidden("email", d.email ?? "")}${hidden(
      "receivedOn",
      d.receivedOn,
    )}${hidden("requestedBy", d.requestedBy)}${matches.map((m) => hidden("shown", m.id)).join("")}<div class="field">${check(
      `<input type="checkbox" name="confirm" value="yes" required${
        boxError ? ' aria-invalid="true" aria-describedby="cd-confirm-error" autofocus' : ""
      }>`,
      matches.length
        ? "This is the person who asked. Delete their details and block them. This cannot be undone."
        : "Block this person at this business. This cannot be undone.",
    )}${fieldError("cd-confirm-error", boxError)}</div><button type="submit" class="primary">${
      matches.length ? "Delete and block" : "Block"
    }</button></form>`,
    backLink(path(b.id), "Back to the search"),
  );
}
