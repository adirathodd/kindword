// The operator page for a location's texting number (SPEC FR-1, FR-6; saved in ./smsNumber.ts). Same page rules as the
// rest of the operator area (src/operator/http.ts, docs/BRAND.md): no scripts, every value escaped, same-origin form
// posts only, errors under their field, one primary button.
import { escapeHtml as e } from "../ui/escape";
import { backLink, field, formError, input, notice, topLine } from "../ui/components";
import { html } from "../ui/page";
import type { SmsNumberTarget } from "./smsNumber";

// The confirmation after a redirect; fixed messages only, never echoed input.
const SAVED: Record<string, string> = {
  set: "Texting number saved. New requests to customers with a consented phone number are set to go by text.",
  cleared: "Texting number removed. New requests go by email when the customer has one.",
  unchanged: "Nothing changed.",
};
export const smsNumberNotice = (key: string | null) => (key && Object.hasOwn(SAVED, key) ? SAVED[key] : null);

export const SMS_NUMBER_ERRORS = {
  invalid: "Enter a US phone number, such as (201) 555-0123, or leave it empty.",
  twilio_off: "Texting is not set up on this server yet, so a number cannot be saved. Leave it empty for now.",
  in_use:
    "Another location already uses this number. Each location needs its own. An offboarded business keeps its number until its data is deleted.",
  needs_attestation:
    "This business is live and has no consent attestation. Record the owner's signed attestation on the business page before adding a texting number.",
} as const;

export const smsNumberPage = (
  t: SmsNumberTarget,
  opts: { twilioReady: boolean; value?: string; error?: string | null; notice?: string | null },
) => {
  const base = `/operator/businesses/${t.businessId}`;
  const waiting = opts.twilioReady
    ? ""
    : `<p><strong>Texting is not set up on this server yet.</strong> A number cannot be saved until it is: requests to customers with a phone number would wait and be skipped 72 hours after they were due, instead of going by email.${
        t.location.smsNumber ? " Remove the number below so new requests go by email." : ""
      }</p>`;
  return html(
    opts.error ? 400 : 200,
    `Texting number: ${t.location.name}`,
    `${opts.notice ? notice(opts.notice) : ""}${formError(
      opts.error ? "Fix the field marked below." : null,
    )}<p>The Twilio number this location's review requests are texted from. In Twilio, its incoming-message webhook must point at this server's <code>/api/sms/inbound</code>, or STOP replies never arrive. A STOP reply opts the customer out of this location and of every Kindword text. Save it only once this business's 10DLC campaign is approved and the number is in that campaign; until then leave it empty, and requests go by email when the customer has one.${
      t.status !== "live"
        ? " Nothing is sent to customers until the business is live."
        : opts.twilioReady
          ? " This business is live: once a number is saved, texts go out inside texting hours."
          : ""
    }</p>${waiting}<form method="post" action="${e(`${base}/locations/${t.location.id}/sms-number`)}">${field(
      "sms-smsNumber",
      "Texting number",
      input("smsNumber", "tel", opts.value ?? t.location.smsNumber ?? "", ' maxlength="30" autocomplete="off"'),
      {
        hint: "Changing or removing it does not move requests already set to go by text: they use the new number, or wait and are skipped 72 hours after they were due if there is none. Keep the old number in Twilio so STOP replies to it still arrive (they stop every Kindword text, but are not recorded against this location), and never give it to another location.",
        error: opts.error,
      },
    )}<button type="submit" class="primary">Save texting number</button></form>`,
    {},
    { top: topLine(backLink(base, `Back to ${t.businessName}`), "/operator/sign-out") },
  );
};
