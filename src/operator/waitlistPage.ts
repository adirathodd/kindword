// The operator's waitlist page (SPEC D-8; the query is in ./waitlist.ts): everyone who asked to join, latest request
// first, each with a button to the deletion confirmation. Same page rules as the rest of the operator area
// (src/operator/http.ts, docs/BRAND.md): no scripts, every value escaped, and no email in a URL.
import { backLink, topLine } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import { html } from "../ui/page";
import { WAITLIST_PATH } from "../waitlist/waitlist";
import type { WaitlistView } from "./waitlist";
import type { WaitlistEntry } from "./waitlistDeletion";
import { WAITLIST_DELETION_PATH, waitlistEntryDetails } from "./waitlistDeletionPage";

// On the list of businesses.
export const waitlistSection = () =>
  `<h2>Waitlist</h2><p><a href="${WAITLIST_PATH}">See who is on the waitlist</a>. If someone on it asks for their details to be deleted, <a href="${WAITLIST_DELETION_PATH}">delete their waitlist entry</a>.</p>`;

// The button opens the confirmation page; nothing is deleted from here.
const entry = (w: WaitlistEntry) =>
  `<article>${waitlistEntryDetails(w)}<form method="post" action="${WAITLIST_DELETION_PATH}"><input type="hidden" name="step" value="find"><input type="hidden" name="email" value="${e(
    w.normalizedEmail,
  )}"><p><button type="submit" aria-label="${e(`Delete entry for ${w.name}`)}">Delete entry</button></p></form></article>`;

export function waitlistPage({ entries, total, page, pages }: WaitlistView) {
  const link = (n: number, label: string) => `<a href="${WAITLIST_PATH}?page=${n}">${label}</a>`;
  const nav = [page > 1 && link(page - 1, "Newer requests"), page < pages && link(page + 1, "Older requests")].filter(
    Boolean,
  );
  return html(
    200,
    "Waitlist",
    entries.length
      ? `<p class="meta">${total === 1 ? "1 entry" : `${total} entries`}, latest request first.${
          pages > 1 ? ` Page ${page} of ${pages}.` : ""
        } Entries are deleted 12 months after the latest request. You confirm before anything is deleted by hand.</p>${entries
          .map(entry)
          .join("")}${nav.length ? `<p>${nav.join(" · ")}</p>` : ""}`
      : '<p class="empty">Nobody is on the waitlist.</p>',
    {},
    { top: topLine(backLink("/operator", "Back to businesses"), "/operator/sign-out") },
  );
}
