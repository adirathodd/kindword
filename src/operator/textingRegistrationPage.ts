// What the operator copies from a location into its business's 10DLC campaign and gives the owner (SPEC FR-23, Flow 1 step 2, Provider
// notes: "Register the campaign description and sample messages exactly as sent, including the reminder"). Read-only:
// the addresses, the consent wording and the texts come from the code that serves and sends them, so they cannot drift.
// Same page rules as the rest of the operator area (./http.ts): no scripts, every value escaped.
import {
  OPT_IN_WORDING_VERSION,
  SMS_TERMS_VERSION,
  consentStatement,
  paths,
  type Program,
} from "../compliance/compliance";
import { smsBody, type Attempt, type Lang } from "../requests/messages";
import { backLink, topLine } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import { html } from "../ui/page";
import type { SmsNumberTarget } from "./smsNumber";

// Stands in for a request's own ID at the end of the review link; it matches no request.
const SAMPLE_REQUEST_ID = "00000000-0000-4000-8000-000000000000";

const isDraft = [OPT_IN_WORDING_VERSION, SMS_TERMS_VERSION].some((v) => v.endsWith("-draft"));

export function textingRegistrationPage(t: SmsNumberTarget, program: Program, baseUrl: string) {
  const u = paths(program.locationId);
  const address = (label: string, path: string) =>
    `<dt>${e(label)}</dt><dd><a href="${e(baseUrl + path)}">${e(baseUrl + path)}</a></dd>`;
  const value = (label: string, v: string) => `<dt>${e(label)}</dt><dd>${e(v)}</dd>`;
  const sample = (lang: Lang, attempt: Attempt) =>
    smsBody(lang, attempt, t.businessName, `${baseUrl}/r/${SAMPLE_REQUEST_ID}`);
  return html(
    200,
    `Texting registration: ${t.location.name}`,
    `<p>What the business's 10DLC campaign in Twilio asks for, taken from this location, and the sign-up page to give the owner. Copy each value exactly: carriers compare the campaign with the pages and the texts.</p>${
      isDraft
        ? "<p><strong>The wording of these pages is still a draft.</strong> Do not submit the campaign or give the owner the sign-up page until it is final.</p>"
        : ""
    }<h2>Page addresses</h2><article><dl>${address("Opt-in page", u.optIn)}${address("SMS terms", u.terms)}${address(
      "Privacy policy",
      u.privacy,
    )}</dl></article><p class="meta">The owner can link new customers to the opt-in page. A sign-up there does not add the customer: they still have to be on a list you load, with their own consent record. The pages are public now and close when the business is offboarded.</p><h2>How customers agree</h2><article><dl>${value(
      "Consent wording next to the box, which starts unchecked",
      consentStatement(program),
    )}${value("Wording version", OPT_IN_WORDING_VERSION)}</dl></article><p class="meta">On the page, links to the SMS terms and the privacy policy follow this wording.</p><h2>Sample texts</h2><article><dl>${value(
      "Review request",
      sample("en", 1),
    )}${value("Reminder", sample("en", 2))}${value("Review request in Spanish", sample("es", 1))}${value(
      "Reminder in Spanish",
      sample("es", 2),
    )}</dl></article><p class="meta">The end of the link is different in every text. Spanish goes only to a customer whose language is on file as Spanish; lists cannot set a language yet, so today every text is in English. Renaming the business changes the texts, and renaming the business or the location changes the consent wording, so update the campaign too.</p>`,
    {},
    {
      top: topLine(backLink(`/operator/businesses/${t.businessId}`, `Back to ${t.businessName}`), "/operator/sign-out"),
    },
  );
}
