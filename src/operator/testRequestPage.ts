// The operator page that sends the owner a test review request (SPEC Flow 1 step 4; sent in ./testRequest.ts). Same
// page rules as the rest of the operator area (src/operator/http.ts, docs/BRAND.md).
import { randomUUID } from "node:crypto";
import { backLink, field, formError, notice, topLine } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import { html } from "../ui/page";
import type { Lang } from "../requests/messages";
import { LANGUAGES } from "./businesses";
import type { TestRequestError, TestRequestTarget } from "./testRequest";

type Shown = Exclude<TestRequestError, "not_found" | "offboarded"> | "not_set_up";

const NO_EMAIL =
  "There is no owner email to send to: none is on file for this business, or the owner's login is disabled.";
const UNVERIFIED =
  "The owner has not confirmed this address yet, so no test can go to it. They confirm it with the link in their sign-up email, or by signing in with an emailed link.";
const NOT_SET_UP = "Sending email is not set up on this server yet, so a test cannot be sent.";
const ERRORS: Record<Shown, { status: number; text: string }> = {
  bad_form: { status: 400, text: "Nothing was sent. Choose a language and send the test again." },
  no_owner_email: { status: 409, text: `Nothing was sent. ${NO_EMAIL}` },
  unverified: { status: 409, text: `Nothing was sent. ${UNVERIFIED}` },
  opted_out: {
    status: 409,
    text: "Nothing was sent. The owner's address has unsubscribed from review requests, so no test can go to it. Their other Kindword emails are not affected.",
  },
  already_used: {
    status: 409,
    text: "This test was already submitted, so it was not sent again. Check the owner's inbox before you send another.",
  },
  not_sent: { status: 502, text: "The email provider refused the test, so it was not sent." },
  unknown: {
    status: 502,
    text: "The email provider did not confirm the test, so it may or may not have gone out. Check the owner's inbox before you send another.",
  },
  not_set_up: { status: 503, text: `Nothing was sent. ${NOT_SET_UP}` },
};

const languageLabel = (id: Lang) => LANGUAGES.find((l) => l.id === id)?.label ?? id;
const when = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone }).format(d);

export function testRequestPage(
  t: TestRequestTarget,
  opts: { ready: boolean; sent?: boolean; error?: Shown; language?: string },
) {
  const error = opts.error ? ERRORS[opts.error] : null;
  const options = t.languages
    .map((l) => `<option value="${e(l)}"${l === opts.language ? " selected" : ""}>${e(languageLabel(l))}</option>`)
    .join("");
  // A new send ID on every page: submitting one form twice sends once.
  const form = `<form method="post" action="/operator/businesses/${e(t.businessId)}/locations/${e(
    t.location.id,
  )}/test-request"><input type="hidden" name="sendId" value="${randomUUID()}">${field(
    "tr-language",
    "Language",
    (a) => `<select name="language"${a} required>${options}</select>`,
    { hint: "Customers get the request in their own language when it is known, otherwise in English." },
  )}<button type="submit" class="primary">Send test email</button></form>`;
  // After a failed send the reason is already on top, so it is not repeated here.
  const blocked = !t.ownerEmail
    ? opts.error === "no_owner_email"
      ? ""
      : `<p class="empty">${NO_EMAIL}</p>`
    : t.unverified
      ? opts.error === "unverified"
        ? ""
        : `<p class="empty">${UNVERIFIED}</p>`
      : !opts.ready
        ? opts.error === "not_set_up"
          ? ""
          : `<p class="empty">${NOT_SET_UP}</p>`
        : null;
  return html(
    error?.status ?? 200,
    `Test request: ${t.location.name}`,
    `${opts.sent && !error ? notice("Test email sent. Ask the owner to check that it arrived and that the link opens their Google review page.") : ""}${formError(
      error?.text,
    )}<p>Sends the owner the review request email this location's customers get, marked as a test. It works before the business is live, goes only to the owner's email and does not count as a review request. The test text to the owner's phone is not available yet.</p><dl><dt>Goes to</dt><dd>${e(
      t.ownerEmail ?? "None",
    )}</dd><dt>Review link</dt><dd>${e(t.location.reviewLink)}</dd><dt>Last test sent</dt><dd>${e(
      t.lastSentAt ? when(t.lastSentAt, t.location.timezone) : "None yet",
    )}</dd></dl>${blocked ?? form}`,
    {},
    {
      top: topLine(backLink(`/operator/businesses/${t.businessId}`, `Back to ${t.businessName}`), "/operator/sign-out"),
    },
  );
}
