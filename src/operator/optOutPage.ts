// The operator's form for an opt-out received outside STOP and the unsubscribe link (SPEC FR-8; the action is in
// ./optOut.ts). Same page rules as the rest of the operator area (src/operator/http.ts, docs/BRAND.md): no scripts,
// every value escaped. The phone number and email travel only in form bodies, never in a URL.
import { backLink, field, formError, input, notice, topLine } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import { html } from "../ui/page";
import {
  UNKNOWN_LOCATION,
  optOutValues,
  type NotOnFile,
  type OptOutErrors,
  type OptOutLocation,
  type OptOutValues,
} from "./optOut";

export const OPT_OUT_PATH = "/operator/opt-out";

// The section on the business page, shown for an offboarded business too.
export const optOutSection = (businessId: string) =>
  `<h2>Opt-out by email or phone</h2><p>If a customer asks to stop by email, by phone or through the business, <a href="${OPT_OUT_PATH}?business=${e(
    businessId,
  )}">record the opt-out</a>. A STOP text or the unsubscribe link does this by itself.</p>`;

const DONE =
  "Opt-out recorded. No business can send a review request to the details you entered. If the customer also has another phone number or email, record that too.";
const notOnFileNote = ({ phone, email }: NotOnFile) =>
  phone || email
    ? ` No customer on file has this ${[phone && "phone number", email && "email"].filter(Boolean).join(" or ")}. If it was mistyped, record the right one too.`
    : "";

export function optOutPage(
  locations: OptOutLocation[],
  o: {
    values?: OptOutValues;
    errors?: OptOutErrors;
    done?: NotOnFile | null;
    status?: number;
    business?: OptOutLocation;
  } = {},
) {
  const v = o.values ?? optOutValues();
  const errors = o.errors ?? {};
  const invalid = Object.keys(errors).length > 0;
  const option = (id: string, label: string) =>
    `<option value="${e(id)}"${id === v.location ? " selected" : ""}>${e(label)}</option>`;
  const options = [
    option(UNKNOWN_LOCATION, "They didn't say"),
    ...locations.map((l) => option(l.id, l.location === l.business ? l.business : `${l.business}: ${l.location}`)),
  ].join("");
  return html(
    o.status ?? (invalid ? 400 : 200),
    "Record an opt-out",
    `${o.done ? notice(DONE + notOnFileNote(o.done)) : ""}${formError(
      invalid ? "Fix the fields marked below." : null,
    )}<p>For a customer who asks to stop by email, by phone or through the business. It works like a STOP text: no business that uses Kindword can contact that phone number or email again, and requests already scheduled don't go out.</p><p>Nothing is sent to the customer, so answer them yourself. It can't be undone here. If they want their details deleted, use the deletion request on the business page as well.</p><form method="post" action="${OPT_OUT_PATH}">${field(
      "oo-phone",
      "Customer's phone number",
      input("phone", "tel", v.phone, ' maxlength="40" autocomplete="off"'),
      { hint: "Enter the phone number, the email, or both if you have them.", error: errors.phone },
    )}${field("oo-email", "Customer's email", input("email", "email", v.email, ' maxlength="254" autocomplete="off"'), {
      error: errors.email,
    })}${field(
      "oo-location",
      "Business they were a customer of",
      (a) => `<select name="location"${a} required><option value="">Choose…</option>${options}</select>`,
      { hint: "The opt-out counts in this business's report.", error: errors.location },
    )}<button type="submit" class="primary">Record opt-out</button></form>`,
    {},
    {
      top: topLine(
        o.business
          ? backLink(`/operator/businesses/${o.business.businessId}`, `Back to ${o.business.business}`)
          : backLink("/operator", "Back to businesses"),
        "/operator/sign-out",
      ),
    },
  );
}
