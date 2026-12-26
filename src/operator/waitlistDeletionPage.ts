// The operator pages for deleting a waitlist entry on request (SPEC Retention, D-8; the action is in
// ./waitlistDeletion.ts): a form to find the entry, then the entry with a confirmation. Same page rules as the rest of
// the operator area (src/operator/http.ts, docs/BRAND.md): no scripts, every value escaped. The email travels only in
// form bodies, never in a URL.
import { backLink, check, field, fieldError, formError, input, notice, topLine } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import { html } from "../ui/page";
import { shownEntry, type WaitlistEntry } from "./waitlistDeletion";

export const WAITLIST_DELETION_PATH = "/operator/waitlist-deletion";

// On the list of businesses.
export const waitlistDeletionSection = () =>
  `<h2>Waitlist</h2><p>If someone on the waitlist asks for their details to be deleted, <a href="${WAITLIST_DELETION_PATH}">delete their waitlist entry</a>.</p>`;

const page = (status: number, body: string, back: string) =>
  html(status, "Delete a waitlist entry", body, {}, { top: topLine(back, "/operator/sign-out") });

export const findWaitlistEntryPage = (o: { email?: string; error?: string; status?: number; done?: boolean } = {}) =>
  // novalidate, as on the landing page: the server decides what a valid address is, the same way for both forms.
  page(
    o.status ?? (o.error ? 400 : 200),
    `${
      o.done
        ? notice(
            "Done. The waitlist entry is deleted. Also delete the “Waitlist” emails you got about them (one each time they asked to join), then tell them it is done.",
          )
        : ""
    }<p>For someone who asked for their waitlist details to be deleted. You see the entry before anything is deleted.</p><form method="post" action="${WAITLIST_DELETION_PATH}" novalidate><input type="hidden" name="step" value="find">${field(
      "wd-email",
      "Email they joined with",
      input("email", "email", o.email ?? "", ' maxlength="254" autocomplete="off" required'),
      { error: o.error },
    )}<button type="submit" class="primary">Find entry</button></form>`,
    backLink("/operator", "Back to businesses"),
  );

export const CONFIRM_ERRORS = {
  needs_confirmation: "Tick the box to confirm.",
  changed: "Nothing was deleted. They asked to join again since you looked, so check the entry again.",
} as const;

// The operator's own time (New Jersey), as on the dashboard.
const day = (d: Date) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "America/New_York" }).format(d);

export function confirmWaitlistDeletionPage(w: WaitlistEntry, error?: keyof typeof CONFIRM_ERRORS) {
  const row = (label: string, value: string) => `<dt>${label}</dt><dd>${e(value)}</dd>`;
  const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${e(value)}">`;
  const boxError = error === "needs_confirmation" ? CONFIRM_ERRORS.needs_confirmation : null;
  return page(
    error === "changed" ? 409 : error ? 400 : 200,
    `${formError(error && CONFIRM_ERRORS[error])}<article><dl>${row("Name", w.name)}${row("Business", w.businessName)}${row(
      "Email",
      w.email,
    )}${row("What it does", w.businessKind)}${row("Google Maps link", w.mapsUrl)}${row(
      "Latest request to join",
      day(w.updatedAt),
    )}</dl></article><p>Only this entry is deleted. An owner account with the same email stays, and they can join the waitlist again.</p><form method="post" action="${WAITLIST_DELETION_PATH}">${hidden(
      "step",
      "delete",
    )}${hidden("email", w.normalizedEmail)}${hidden("shown", shownEntry(w))}<div class="field">${check(
      `<input type="checkbox" name="confirm" value="yes" required${
        boxError ? ' aria-invalid="true" aria-describedby="wd-confirm-error" autofocus' : ""
      }>`,
      "This is the person who asked. Delete their entry. This cannot be undone.",
    )}${fieldError("wd-confirm-error", boxError)}</div><button type="submit" class="primary">Delete entry</button></form>`,
    backLink(WAITLIST_DELETION_PATH, "Back to the search"),
  );
}
