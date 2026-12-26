// HTTP pieces of the operator area (SPEC FR-1, Security): session cookie, form parsing, the guard every operator
// route uses, and the server-rendered pages. Same page rules as the inbox (src/inbox/http.ts): no scripts, every value
// escaped, same-origin form posts only. The cookie is SameSite=Strict and sent only to /operator. Pages are built from
// the shared components (src/ui/components.ts).
import { inboxBaseUrl } from "../inbox/auth";
import { escapeHtml as e } from "../ui/escape";
import { AUTHORIZATION_REF_MAX } from "../accounts/accounts";
import { notAllowed } from "../accounts/http";
import { cookieHeader, readCookie, sameOrigin } from "../web/request";
import {
  backLink,
  check,
  chip,
  field,
  fieldError,
  formError,
  input,
  notice,
  textArea,
  topLine,
} from "../ui/components";
import { html, redirect } from "../ui/page";
import { getOperatorSession, operatorConfigFromEnv, type OperatorSession } from "./auth";
import type { RepliesWaiting } from "./manualPosts";
import { repliesWaitingLine } from "./manualPostsPage";
import {
  LANGUAGES,
  MAX_BUSINESS_NAME,
  MAX_OWNER_EMAIL,
  MAX_OWNER_NAME,
  VERTICALS,
  type BusinessInput,
  type Fields,
  type LocationInput,
} from "./businesses";
import {
  MAX_CSV_BYTES,
  countRows,
  type Attestation,
  type AttestationErrors,
  type AttestationValues,
  type UploadErrors,
  type UploadValues,
} from "./intake";
import { COLUMNS, MAX_ROW_ID, type RowResult } from "../intake/importCsv";
import { statusSection, type StatusErrors } from "./statusSection";
import { ownerSignInsSection } from "./ownerSignInsSection";
import type { OwnerSignIns } from "./ownerSignIns";
import { customerDeletionSection } from "./customerDeletionPage";
import { optOutSection } from "./optOutPage";
import { customerDataSection, type CustomerDataView } from "./customerDataSection";
import { waitlistDeletionSection } from "./waitlistDeletionPage";

export const OPERATOR_COOKIE = "operator_session";
export const operatorCookie = (secret: string, expiresAt: Date, baseUrl: string) =>
  cookieHeader(OPERATOR_COOKIE, "/operator", "Strict", baseUrl, secret, expiresAt);
export const clearOperatorCookie = (baseUrl: string) => cookieHeader(OPERATOR_COOKIE, "/operator", "Strict", baseUrl);
export const operatorSecret = (req: Request) => readCookie(req, OPERATOR_COOKIE);

// The env-configured operator, or null (sign-in is off). The missing setting's name is never shown to visitors.
export const operatorConfig = () => {
  const r = operatorConfigFromEnv();
  return r.ok ? r.config : null;
};

export async function formFields(req: Request): Promise<Fields> {
  const f = await req.formData().catch(() => null);
  const str = (v: FormDataEntryValue) => (typeof v === "string" ? v.slice(0, 5000) : "");
  return {
    get: (k) => {
      const v = f?.get(k);
      return v == null ? "" : str(v);
    },
    all: (k) => (f?.getAll(k) ?? []).map(str),
  };
}

// Every operator page and form goes through this: a valid operator session, and for posts, a same-origin request.
export async function requireOperator(
  req: Request,
  run: (session: OperatorSession) => Promise<Response>,
): Promise<Response> {
  if (req.method !== "GET" && !sameOrigin(req, inboxBaseUrl())) return notAllowed();
  const session = await getOperatorSession(operatorSecret(req));
  if (!session) return redirect("/operator/sign-in");
  return run(session);
}

// ---- pages ----------------------------------------------------------------------------------------------------
// docs/BRAND.md: sign-in uses the narrow auth card; other pages are one column with a back link and Sign out on top,
// errors under their field (error colours, aria-invalid, aria-describedby) and status as a chip.

const textInput = (name: string, value: string, extra = "") => input(name, "text", value, extra);
const FIX = "Fix the fields marked below.";

const page = (status: number, title: string, body: string, back = true) =>
  html(
    status,
    title,
    body,
    {},
    { top: topLine(back ? backLink("/operator", "Back to businesses") : "", "/operator/sign-out") },
  );

export const notFound = () => page(404, "Not found", '<p class="empty">There is no such business or location.</p>');

const SIGN_IN_BACK: [string, string] = ["/", "Back to Kindword"];
const signInField = (name: string, label: string, type: string, value: string | null, extra: string, desc: boolean) =>
  field(name, label, input(name, type, value, `${extra} required${desc ? ' aria-describedby="form-error"' : ""}`));

export const signInPage = (
  opts: { error?: string | null; email?: string; status?: number; disabled?: boolean } = {},
) =>
  opts.disabled
    ? html(
        503,
        "Operator sign-in is not set up",
        '<p class="lede">Operator sign-in is off until it is set up.</p>',
        {},
        { back: SIGN_IN_BACK },
      )
    : html(
        opts.status ?? (opts.error ? 400 : 200),
        "Operator sign-in",
        `${formError(opts.error, "form-error")}<form method="post" action="/operator/sign-in">${signInField(
          "email",
          "Email",
          "email",
          opts.email ?? "",
          ' autocomplete="username" maxlength="254"',
          !!opts.error,
        )}${signInField(
          "password",
          "Password",
          "password",
          null,
          ' autocomplete="current-password" maxlength="1024"',
          !!opts.error,
        )}${signInField(
          "code",
          "Code from your authenticator app",
          "text",
          "",
          ' inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6"',
          !!opts.error,
        )}<button type="submit" class="primary">Sign in</button></form>`,
        {},
        { back: SIGN_IN_BACK },
      );

const STATUS: Record<string, string> = {
  onboarding: "Onboarding",
  live: "Live",
  paused: "Paused",
  offboarded: "Offboarded",
};
export const statusChip = (status: string) => chip(STATUS[status] ?? status);
const verticalLabel = (id: string) => VERTICALS.find((v) => v.id === id)?.label ?? id;
const languageLabels = (ids: string[]) => ids.map((id) => LANGUAGES.find((l) => l.id === id)?.label ?? id).join(", ");
const emails = (list: string[], empty: string) =>
  list.length ? `<ul>${list.map((m) => `<li>${e(m)}</li>`).join("")}</ul>` : `<p class="empty">${e(empty)}</p>`;

export const businessListPage = (
  rows: { id: string; name: string; vertical: string; status: string; locations: number }[],
  waiting: RepliesWaiting[] = [],
) =>
  page(
    200,
    "Businesses",
    `<p><a href="/operator/dashboard">Dashboard</a> · <a href="/operator/businesses/new">Add a business</a> · <a href="/operator/opt-out">Record an opt-out</a></p>${
      rows.length
        ? rows
            .map(
              (b) =>
                `<article><a class="name" href="/operator/businesses/${e(b.id)}">${e(b.name)}</a><p class="meta">${statusChip(b.status)} · ${e(verticalLabel(b.vertical))} · ${b.locations === 1 ? "1 location" : `${b.locations} locations`}${
                  b.locations === 0 ? " (add one to finish setup)" : ""
                }</p>${repliesWaitingLine(waiting.filter((w) => w.businessId === b.id))}</article>`,
            )
            .join("")
        : '<p class="empty">No businesses yet.</p>'
    }${waitlistDeletionSection()}`,
    false,
  );

type BizValues = {
  name: string;
  vertical: string;
  languages: string[];
  toneNotes: string;
  approvedFacts: string;
  ownerName: string;
  ownerEmail: string;
  ownerEmailAuthorizationRef: string; // what was typed; the stored one is shown in the hint, never prefilled
};
type LocValues = { name: string; reviewLink: string; timezone: string };
type Errors<T> = Partial<Record<keyof T, string>>;

export const bizValues = (b?: Partial<BusinessInput> | null, f?: Fields): BizValues =>
  f
    ? {
        name: f.get("name"),
        vertical: f.get("vertical"),
        languages: f.all("languages"),
        toneNotes: f.get("toneNotes"),
        approvedFacts: f.get("approvedFacts"),
        ownerName: f.get("ownerName"),
        ownerEmail: f.get("ownerEmail"),
        ownerEmailAuthorizationRef: f.get("ownerEmailAuthorizationRef"),
      }
    : {
        name: b?.name ?? "",
        vertical: b?.vertical ?? "",
        languages: b?.languages ?? ["en"],
        toneNotes: b?.toneNotes ?? "",
        approvedFacts: b?.approvedFacts ?? "",
        ownerName: b?.ownerName ?? "",
        ownerEmail: b?.ownerEmail ?? "",
        ownerEmailAuthorizationRef: "",
      };
export const locValues = (l?: Partial<LocationInput> | null, f?: Fields): LocValues =>
  f
    ? { name: f.get("name"), reviewLink: f.get("reviewLink"), timezone: f.get("timezone") }
    : { name: l?.name ?? "", reviewLink: l?.reviewLink ?? "", timezone: l?.timezone ?? "America/New_York" };

// US zones (NJ and NYC first); a zone already saved that is not listed stays selectable. The server accepts any IANA
// zone (parseLocationInput).
const TIME_ZONES: [string, string][] = [
  ["America/New_York", "Eastern (New York)"],
  ["America/Chicago", "Central (Chicago)"],
  ["America/Denver", "Mountain (Denver)"],
  ["America/Phoenix", "Mountain, no daylight saving (Phoenix)"],
  ["America/Los_Angeles", "Pacific (Los Angeles)"],
  ["America/Anchorage", "Alaska (Anchorage)"],
  ["Pacific/Honolulu", "Hawaii (Honolulu)"],
];
const timeZoneSelect = (name: string, value: string) => (attrs: string) => {
  const zones = value && !TIME_ZONES.some(([z]) => z === value) ? [[value, value], ...TIME_ZONES] : TIME_ZONES;
  return `<select name="${name}"${attrs} required>${zones
    .map(([z, label]) => `<option value="${e(z)}"${z === value ? " selected" : ""}>${e(label)}</option>`)
    .join("")}</select>`;
};

function businessFields(v: BizValues, errors: Errors<BusinessInput> = {}, refOnFile: string | null = null) {
  const options = VERTICALS.map(
    (x) => `<option value="${x.id}"${x.id === v.vertical ? " selected" : ""}>${e(x.label)}</option>`,
  ).join("");
  const langs = LANGUAGES.map((l) =>
    check(
      `<input type="checkbox" name="languages" value="${l.id}"${v.languages.includes(l.id) ? " checked" : ""}${
        errors.languages ? ' aria-invalid="true" aria-describedby="b-languages-error"' : ""
      }>`,
      e(l.label),
    ),
  ).join("");
  return `${field("b-name", "Business name", textInput("name", v.name, ` maxlength="${MAX_BUSINESS_NAME}" required`), {
    error: errors.name,
  })}${field(
    "b-vertical",
    "Type of home service",
    (a) => `<select name="vertical"${a} required><option value="">Choose…</option>${options}</select>`,
    { error: errors.vertical },
  )}<fieldset><legend>Languages for requests and replies</legend>${langs}${fieldError(
    "b-languages-error",
    errors.languages,
  )}</fieldset>${field("b-toneNotes", "Tone notes", textArea("toneNotes", v.toneNotes, 1000), {
    hint: "Formal or casual, words to avoid. The reply drafter follows these.",
    error: errors.toneNotes,
  })}${field("b-approvedFacts", "Approved facts", textArea("approvedFacts", v.approvedFacts, 2000), {
    hint: "The only business facts a reply may use, such as hours or the phone or email for taking a complaint offline.",
    error: errors.approvedFacts,
  })}${field(
    "b-ownerName",
    "Owner name (optional)",
    textInput("ownerName", v.ownerName, ` maxlength="${MAX_OWNER_NAME}" autocomplete="off"`),
    { error: errors.ownerName },
  )}${field(
    "b-ownerEmail",
    "Owner email (optional)",
    input("ownerEmail", "email", v.ownerEmail, ` maxlength="${MAX_OWNER_EMAIL}" autocomplete="off"`),
    {
      hint: "The daily digest, low-rating emails, monthly report and emailed sign-in links go here. Whoever reads this inbox can approve replies, so use a person the business has authorized. Left empty, none of these are sent. Changing it signs out anyone who signed in with a link sent to the old address; an owner login keeps its access.",
      error: errors.ownerEmail,
    },
  )}${field(
    "b-ownerEmailAuthorizationRef",
    "Authorization reference for the owner email",
    textInput(
      "ownerEmailAuthorizationRef",
      v.ownerEmailAuthorizationRef,
      ` maxlength="${AUTHORIZATION_REF_MAX}" autocomplete="off"`,
    ),
    {
      hint: `The ID of the signed document that names this address. Needed when you add or change the owner email.${
        refOnFile ? ` On file now: ${refOnFile}. Leave this empty to keep it.` : ""
      }`,
      error: errors.ownerEmailAuthorizationRef,
    },
  )}`;
}

// id: a prefix that keeps this form's field IDs unique on the page; prefix: the field-name prefix ("location." on the
// new-business form).
function locationFields(id: string, v: LocValues, errors: Errors<LocationInput> = {}, prefix = "") {
  return `${field(`${id}-name`, "Location name", textInput(`${prefix}name`, v.name, ' maxlength="120" required'), {
    error: errors.name,
  })}${field(
    `${id}-reviewLink`,
    "Google review link",
    textInput(
      `${prefix}reviewLink`,
      v.reviewLink,
      ' inputmode="url" maxlength="500" required placeholder="https://g.page/r/.../review"',
    ),
    { error: errors.reviewLink },
  )}${field(`${id}-timezone`, "Time zone", timeZoneSelect(`${prefix}timezone`, v.timezone), {
    hint: "Texts go out only between 9 a.m. and 8 p.m. in this time zone.",
    error: errors.timezone,
  })}`;
}

export const newBusinessPage = (
  biz: BizValues,
  loc: LocValues,
  errors: { business?: Errors<BusinessInput>; location?: Errors<LocationInput> } = {},
) =>
  page(
    errors.business || errors.location ? 400 : 200,
    "Add a business",
    `${errors.business || errors.location ? formError(FIX) : ""}<form method="post" action="/operator/businesses/new">${businessFields(
      biz,
      errors.business,
    )}<h2>First location</h2>${locationFields("l", loc, errors.location, "location.")}<button type="submit" class="primary">Add business</button></form>`,
  );

export type LinkValues = { email: string; authorizationRef: string };
export type LinkErrors = { email?: string; authorizationRef?: string; form?: string };

// Flow 1 step 1: link the business to an owner's existing login (D-14), with the authorization reference (D-18).
function loginsSection(
  b: { id: string; status: string; logins: string[] },
  link: { values: LinkValues; errors: LinkErrors } = { values: { email: "", authorizationRef: "" }, errors: {} },
) {
  const list = emails(b.logins, "No owner login reaches this business yet.");
  if (b.status !== "onboarding")
    return `<h2>Owner logins</h2>${list}<p class="meta">A login can be linked only while the business is in onboarding.</p>`;
  return `<h2>Owner logins</h2>${list}<h2>Link an existing login</h2>${formError(
    link.errors.form,
  )}<form method="post" action="/operator/businesses/${e(b.id)}/logins">${field(
    "link-email",
    "Login email",
    (a) =>
      `<input type="email" name="email" value="${e(link.values.email)}" maxlength="254" autocomplete="off" required${a}>`,
    { hint: "The email the owner signs in to Kindword with.", error: link.errors.email },
  )}${field(
    "link-authorizationRef",
    "Authorization reference",
    textInput("authorizationRef", link.values.authorizationRef, ' maxlength="200" required'),
    {
      hint: "The ID of the signed document that names this person as an approver for this business.",
      error: link.errors.authorizationRef,
    },
  )}<button type="submit">Link login</button></form>`;
}

export type BusinessView = {
  id: string;
  name: string;
  status: string;
  ownerEmailAuthorizationRef: string | null;
  logins: string[];
  signIns: OwnerSignIns;
  locations: { id: string; name: string; reviewLink: string; timezone: string }[];
  attestations: Attestation[];
  customerData?: CustomerDataView; // offboarded only: shown on the read-only page (FR-20 deletion on request)
};

// An offboarded business is read-only (owner 2026-12-01, D-22).
function readOnlyBusiness(b: BusinessView, biz: BizValues) {
  const row = (label: string, value: string) => `<dt>${e(label)}</dt><dd>${e(value || "None")}</dd>`;
  return `<p>${statusChip(b.status)}</p><p>This business is offboarded, so it is read-only. Its data is deleted within 30 days of offboarding.</p><article><dl>${row(
    "Type of home service",
    verticalLabel(biz.vertical),
  )}${row("Languages", languageLabels(biz.languages))}${row("Tone notes", biz.toneNotes)}${row(
    "Approved facts",
    biz.approvedFacts,
  )}${row("Owner name", biz.ownerName)}${row("Owner email", biz.ownerEmail)}${row(
    "Authorization reference for the owner email",
    b.ownerEmailAuthorizationRef ?? "",
  )}</dl></article><h2>Locations</h2>${
    b.locations
      .map(
        (l) =>
          `<article><dl>${row("Location name", l.name)}${row("Google review link", l.reviewLink)}${row(
            "Time zone",
            l.timezone,
          )}</dl></article>`,
      )
      .join("") || '<p class="empty">No locations.</p>'
  }<h2>Owner logins</h2>${emails(b.logins, "None.")}${ownerSignInsSection(b.id, b.signIns, true)}${optOutSection(b.id)}${customerDeletionSection(b.id)}${b.customerData ? customerDataSection(b.id, b.customerData) : ""}`;
}

// A form posted to an offboarded business: nothing changes, and the read-only page says why.
export const offboardedPage = (b: BusinessView, biz: BizValues) =>
  page(409, biz.name || "Business", readOnlyBusiness(b, biz));

export const businessPage = (
  b: BusinessView,
  biz: BizValues,
  opts: {
    notice?: string | null;
    businessErrors?: Errors<BusinessInput>;
    newLocation?: LocValues;
    newLocationErrors?: Errors<LocationInput>;
    editing?: { id: string; values: LocValues; errors: Errors<LocationInput> };
    link?: { values: LinkValues; errors: LinkErrors };
    statusErrors?: StatusErrors;
    status?: number;
    attestation?: { values: AttestationValues; errors: AttestationErrors };
    repliesWaiting?: RepliesWaiting[];
  } = {},
) => {
  const savedNotice = opts.notice ? notice(opts.notice) : "";
  if (b.status === "offboarded") return page(200, biz.name || "Business", savedNotice + readOnlyBusiness(b, biz));
  const fieldErrors = !!(opts.businessErrors || opts.newLocationErrors || opts.editing || opts.attestation);
  const locs = b.locations
    .map((l, i) => {
      const editing = opts.editing?.id === l.id ? opts.editing : null;
      return `<article><form method="post" action="/operator/businesses/${e(b.id)}/locations/${e(l.id)}">${locationFields(
        `loc${i}`,
        editing?.values ?? locValues(l),
        editing?.errors,
      )}<button type="submit">Save location</button></form><p><a href="/operator/businesses/${e(b.id)}/locations/${e(
        l.id,
      )}/test-request">Send a test request</a> · <a href="/operator/businesses/${e(b.id)}/locations/${e(
        l.id,
      )}/import">Upload customers from a CSV</a> · <a href="/operator/businesses/${e(b.id)}/locations/${e(
        l.id,
      )}/sheet">Read customers from a Google Sheet</a> · <a href="/operator/businesses/${e(b.id)}/locations/${e(
        l.id,
      )}/reviews">Add a review by hand</a> · <a href="/operator/businesses/${e(b.id)}/locations/${e(
        l.id,
      )}/sms-number">Set the texting number</a> · <a href="/operator/businesses/${e(b.id)}/locations/${e(
        l.id,
      )}/texting-registration">Texting registration and opt-in page</a></p></article>`;
    })
    .join("");
  return page(
    opts.status ?? (fieldErrors || opts.link || opts.statusErrors ? 400 : 200),
    biz.name || "Business",
    `${savedNotice}${fieldErrors ? formError(FIX) : ""}${
      // A refused status change is reported at the top, where the page opens; the field error sits by the box.
      opts.statusErrors ? formError(opts.statusErrors.form ?? opts.statusErrors.confirm) : ""
    }<p>${statusChip(b.status)}</p>${repliesWaitingLine(opts.repliesWaiting ?? [])}<form method="post" action="/operator/businesses/${e(b.id)}">${businessFields(
      biz,
      opts.businessErrors,
      b.ownerEmailAuthorizationRef,
    )}<button type="submit" class="primary">Save business</button></form><h2>Locations</h2>${
      locs || '<p class="empty">No locations yet. Add one to finish setup.</p>'
    }<h2>Add a location</h2><form method="post" action="/operator/businesses/${e(b.id)}/locations">${locationFields(
      "new",
      opts.newLocation ?? locValues(),
      opts.newLocationErrors,
    )}<button type="submit">Add location</button></form>${loginsSection(b, opts.link)}${ownerSignInsSection(b.id, b.signIns)}${attestationsSection(
      b,
      opts.attestation,
    )}${optOutSection(b.id)}${customerDeletionSection(b.id)}${statusSection(b, opts.statusErrors)}`,
  );
};

// ---- consent attestations and CSV upload (SPEC FR-2, FR-3, Flow 1 steps 2 and 4) --------------------------------

const ymd = (d: Date) => d.toISOString().slice(0, 10);
export const seeOther = (location: string) => redirect(location);

// Flow 1 step 2: the owner's signed attestation describing how a list captured consent. A CSV upload names one.
function attestationsSection(
  b: { id: string; attestations: Attestation[] },
  form: { values: AttestationValues; errors: AttestationErrors } = {
    values: { signedAt: "", documentRef: "", listDescription: "" },
    errors: {},
  },
) {
  const list = b.attestations.length
    ? b.attestations
        .map(
          (a) =>
            `<article><dl><dt>Signed</dt><dd>${e(ymd(a.signedAt))}</dd><dt>Document reference</dt><dd>${e(
              a.documentRef,
            )}</dd><dt>List and how it captured consent</dt><dd>${e(a.listDescription)}</dd></dl></article>`,
        )
        .join("")
    : '<p class="empty">None yet. Record one before uploading customers.</p>';
  return `<h2>Consent attestations</h2>${list}<h2>Record a consent attestation</h2><form method="post" action="/operator/businesses/${e(
    b.id,
  )}/attestations">${field(
    "att-signedAt",
    "Date signed",
    textInput(
      "signedAt",
      form.values.signedAt,
      ' inputmode="numeric" maxlength="10" placeholder="YYYY-MM-DD" required',
    ),
    { error: form.errors.signedAt },
  )}${field(
    "att-documentRef",
    "Document reference",
    textInput("documentRef", form.values.documentRef, ' maxlength="200" required'),
    { hint: "The ID of the signed attestation, so it can be found later.", error: form.errors.documentRef },
  )}${field(
    "att-listDescription",
    "List and how it captured consent",
    textArea("listDescription", form.values.listDescription, 1000),
    {
      hint: "Which customer list this covers, and whether consent came from a signed estimate, a booking form or a web form. An attestation alone is not a consent record: each phone number still needs its own.",
      error: form.errors.listDescription,
    },
  )}<button type="submit">Record attestation</button></form>`;
}

const ROW_LABELS: Record<RowResult["reason"], string> = {
  ok: "Added",
  existing_customer: "Added a visit for a customer already on file",
  phone_dropped_no_consent: "Added for email only: the phone number has no consent record, so it was not stored",
  duplicate_in_file: "Skipped: the same phone number or email is on an earlier row of this file",
  duplicate_visit: "Skipped: this visit is already on file",
  attestation_invalid: "Rejected: the consent attestation does not belong to this business",
  missing_row_id: "Rejected: no row ID",
  row_id_too_long: `Rejected: the row ID is longer than ${MAX_ROW_ID} characters`,
  invalid_phone: "Rejected: the phone number is not a valid US number",
  invalid_email: "Rejected: the email address is not valid",
  invalid_visit_time: "Rejected: the visit time is missing or not a date (use YYYY-MM-DD or M/D/YYYY)",
  visit_past_retention: "Rejected: the visit is more than 12 months old",
  no_contact: "Rejected: no phone number or email",
  no_consent_no_email: "Rejected: the phone number has no consent record and there is no email",
  deletion_requested: "Rejected: this customer asked for their data to be deleted, so they are not added again",
  contact_conflict: "Rejected: the phone number and email match a different customer already on file",
  business_offboarded: "Rejected: the business was offboarded during the upload",
};

export type ImportPageData = {
  businessId: string;
  businessName: string;
  location: { id: string; name: string };
  status: string;
  attestations: Attestation[];
};

const importTitle = (d: ImportPageData) => `Upload customers: ${d.location.name}`;
const backToBusiness = (d: ImportPageData) =>
  `<p><a class="back" href="/operator/businesses/${e(d.businessId)}"><span aria-hidden="true">&larr; </span>Back to ${e(
    d.businessName,
  )}</a></p>`;

// The upload form. The file is never echoed back; the other two fields are.
export const importPage = (
  d: ImportPageData,
  opts: { values?: UploadValues; errors?: UploadErrors; status?: number } = {},
) => {
  const errors = opts.errors ?? {};
  const values = opts.values ?? { attestationId: "", consentWordingVersion: "" };
  const hasErrors = Object.keys(errors).length > 0;
  const status = opts.status ?? (hasErrors ? 400 : 200);
  const intro = `${backToBusiness(d)}<p>Columns, in any order: ${COLUMNS.map((c) => `<code>${e(c)}</code>`).join(
    ", ",
  )}. Dates as YYYY-MM-DD or M/D/YYYY, in this location's time zone. A phone number is kept only with its own consent record (consent_method, consent_date and evidence_ref); otherwise the row is kept for email only, or rejected if it has no email. Uploading the same file again adds nothing twice.${
    d.status === "live"
      ? " This business is live: review requests for these visits go out on schedule."
      : " Nothing is sent until the business is live."
  }</p>`;
  if (!d.attestations.length)
    return page(
      status,
      importTitle(d),
      `${intro}<p class="empty">Record the owner's consent attestation on the business page first. Each upload names the attestation that covers its list.</p>`,
    );
  const options = `<option value="">Choose…</option>${d.attestations
    .map(
      (a) =>
        `<option value="${e(a.id)}"${a.id === values.attestationId ? " selected" : ""}>${e(
          `${ymd(a.signedAt)} · ${a.documentRef}`,
        )}</option>`,
    )
    .join("")}`;
  return page(
    status,
    importTitle(d),
    `${intro}${formError(errors.form ?? (hasErrors ? FIX : null))}<form method="post" enctype="multipart/form-data" action="/operator/businesses/${e(
      d.businessId,
    )}/locations/${e(d.location.id)}/import">${field(
      "up-attestationId",
      "Consent attestation",
      (a) => `<select name="attestationId"${a} required>${options}</select>`,
      { error: errors.attestationId },
    )}${field(
      "up-consentWordingVersion",
      "Consent wording version",
      textInput("consentWordingVersion", values.consentWordingVersion, ' maxlength="100" required'),
      {
        hint: "The version of the consent wording on the owner's estimate or form, stored with every phone number from this file.",
        error: errors.consentWordingVersion,
      },
    )}${field("up-file", "CSV file", (a) => `<input type="file" name="file" accept=".csv,text/csv"${a} required>`, {
      hint: `Up to ${MAX_CSV_BYTES / 1000} KB (about 2,500 rows).`,
      error: errors.file,
    })}<button type="submit" class="primary">Upload</button></form>`,
  );
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// One line per reason, rejected first, with the row numbers. Row numbers and reasons only: no name, phone number or
// email from the file or sheet is shown. source: the words for where the rows came from.
export const rowResultList = (rows: RowResult[], source: "file" | "sheet" = "file") => {
  const label = (reason: RowResult["reason"]) =>
    source === "file"
      ? ROW_LABELS[reason]
      : reason === "duplicate_in_file"
        ? "Skipped: the same row ID, phone number or email is on an earlier row of this sheet"
        : ROW_LABELS[reason].replace("during the upload", "during the read");
  const groups = new Map<RowResult["reason"], number[]>();
  for (const r of rows) groups.set(r.reason, [...(groups.get(r.reason) ?? []), r.row]);
  const order: RowResult["status"][] = ["rejected", "skipped", "inserted"];
  return order
    .flatMap((status) =>
      [...groups.entries()]
        .filter(([reason]) => rows.find((r) => r.reason === reason)!.status === status)
        .map(
          ([reason, nums]) =>
            `<article><p class="name">${e(label(reason))}</p><p class="meta">${e(
              plural(nums.length, "row", "rows"),
            )}: ${e(nums.join(", "))}</p></article>`,
        ),
    )
    .join("");
};

export const rowCountsLine = (rows: RowResult[], empty: string) => {
  const c = countRows(rows);
  return rows.length
    ? `${plural(rows.length, "row", "rows")} read: ${c.inserted} added, ${c.skipped} skipped, ${c.rejected} rejected.`
    : empty;
};

// Row numbers and reasons only: no name, phone number or email from the file is shown.
export const importResultPage = (d: ImportPageData, rows: RowResult[]) =>
  page(
    200,
    importTitle(d),
    `${backToBusiness(d)}${notice(rowCountsLine(rows, "The file has a header but no rows."))}${rowResultList(rows)}<p><a href="/operator/businesses/${e(d.businessId)}/locations/${e(
      d.location.id,
    )}/import">Upload another file</a></p>`,
  );
