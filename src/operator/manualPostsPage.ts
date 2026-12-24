// The operator page for posting approved replies by hand, and its links from the other operator pages (SPEC FR-15
// manual-posting fallback; moves in ./manualPosts.ts). Same page rules as the rest of the operator area
// (src/operator/http.ts, docs/BRAND.md): no scripts, every value escaped, same-origin form posts only, errors under
// their field with aria-invalid and aria-describedby.
import { escapeHtml as e } from "../ui/escape";
import { backLink, check, fieldError, formError, notice as noticeLine, stars, topLine } from "../ui/components";
import { html } from "../ui/page";
import type { RepliesWaiting, ReplyToPost } from "./manualPosts";
import type { ManualReviewTarget } from "./manualReviews";

const TITLE = "Post replies by hand";

// The confirmation after a redirect; fixed messages only, never echoed input.
const SAVED: Record<string, string> = {
  posted: "Recorded as posted. The owner sees it as posted in their inbox.",
  answered: "Closed. The business's own reply on Google stands, and this one will not be posted.",
};
export const manualPostNotice = (key: string | null) => (key && Object.hasOwn(SAVED, key) ? SAVED[key] : null);

export const POST_ERRORS = {
  needs_outcome: "Choose what happened on Google.",
  not_waiting: "That reply is no longer waiting to be posted by hand. Nothing changed.",
  not_live: "This business is not live, so nothing was recorded.",
  not_authorized: "No written authorization is on record for this business, so nothing was recorded.",
  access_removed: "Google access for this location was removed, so nothing was recorded.",
} as const;

const day = (d: Date) => d.toISOString().slice(0, 10);
const plural = (n: number) => (n === 1 ? "1 approved reply" : `${n} approved replies`);
const pageUrl = (businessId: string, locationId: string) =>
  `/operator/businesses/${e(businessId)}/locations/${e(locationId)}/replies`;

// The line on the business page, one link per location with replies to post; empty when there are none. Replies with no
// written authorization, or whose Google access was removed (D-20), are named as such, so they do not wait unseen until they are deleted.
export const repliesWaitingLine = (waiting: RepliesWaiting[]) =>
  waiting
    .map(
      (w) =>
        `<p><a href="${pageUrl(w.businessId, w.locationId)}">${
          !w.authorized
            ? `${plural(w.replies)} cannot be posted without a written authorization`
            : w.accessRemoved
              ? `${plural(w.replies)} on hold until the owner reconnects Google`
              : `Post ${plural(w.replies)} by hand`
        }: ${e(w.locationName)}</a></p>`,
    )
    .join("");

function replyCard(t: ManualReviewTarget, r: ReplyToPost, error?: string) {
  const id = `p-${r.draftId}`;
  const aria = error ? ` aria-invalid="true" aria-describedby="${id}-error"` : "";
  const outcome = (value: string, label: string) =>
    check(`<input type="radio" name="outcome" value="${value}" required${aria}>`, label);
  return `<article id="${id}"><p>${stars(r.rating)} <strong>${e(r.reviewerName ?? "No name shown")}</strong></p><dl>${
    r.reviewPostedAt ? `<dt>Date of the review</dt><dd>${day(r.reviewPostedAt)}</dd>` : ""
  }<dt>Post by</dt><dd>${day(r.postBy)}</dd><dt>Review</dt><dd>${e(r.reviewText ?? "Star rating only, no text")}</dd></dl><form method="post" action="${pageUrl(
    t.businessId,
    t.locationId,
  )}"><input type="hidden" name="draftId" value="${e(r.draftId)}"><div class="field"><label for="${id}-reply">Approved reply</label><p class="hint" id="${id}-reply-hint">Copy it exactly. This is the text the owner approved.</p><textarea id="${id}-reply" readonly rows="6" aria-describedby="${id}-reply-hint">${e(
    r.reply,
  )}</textarea></div><fieldset><legend>What happened on Google?</legend>${outcome(
    "posted",
    "This reply is now on Google, exactly as written.",
  )}${outcome(
    "answered",
    "The business already has a different reply there, so I did not post this one.",
  )}${fieldError(`${id}-error`, error)}</fieldset><button type="submit">Record</button></form></article>`;
}

export function manualPostsPage(
  t: ManualReviewTarget,
  replies: ReplyToPost[],
  authorized: boolean, // the business's written authorization is on record (D-20)
  opts: { notice?: string | null; error?: keyof typeof POST_ERRORS; errorDraftId?: string; status?: number } = {},
) {
  const intro = `<p class="meta">${e(t.businessName)} · ${e(t.locationName)}</p>${opts.notice ? noticeLine(opts.notice) : ""}${formError(
    opts.error && POST_ERRORS[opts.error],
  )}`;
  const layout = {
    top: topLine(backLink(`/operator/businesses/${t.businessId}`, `Back to ${t.businessName}`), "/operator/sign-out"),
  };
  const page = (body: string) =>
    html(
      opts.status ?? (opts.error ? (opts.error === "needs_outcome" ? 400 : 409) : 200),
      TITLE,
      intro + body,
      {},
      layout,
    );
  if (t.status === "offboarded")
    return page("<p>This business is offboarded, so no more replies are posted for it.</p>");
  if (t.status !== "live")
    return page(
      `<p>Replies are posted only while the business is live.${
        replies.length ? ` ${plural(replies.length)} ${replies.length === 1 ? "waits" : "wait"} here until then.` : ""
      }</p>`,
    );
  if (!authorized)
    return page(
      `<p>No written authorization to reply on Google is on record for this business, so its replies cannot be posted.${
        replies.length ? ` ${plural(replies.length)} ${replies.length === 1 ? "waits" : "wait"} here.` : ""
      }</p><p class="meta">An authorization is on record when the owner signed up for this business and confirmed their email, or when a login was linked to it with an authorization reference during onboarding.</p>`,
    );
  if (t.accessRemoved)
    return page(
      `<p>Google access for this location was removed or stopped working, so its replies are on hold until the owner reconnects.${
        replies.length ? ` ${plural(replies.length)} ${replies.length === 1 ? "waits" : "wait"} here.` : ""
      }</p>${
        replies.length
          ? `<p class="meta">The first is deleted with its review after ${day(new Date(Math.min(...replies.map((r) => r.postBy.getTime()))))}. Do not post them by hand on Google.</p>`
          : ""
      }`,
    );
  const connected = t.polled
    ? '<p class="meta">This location is connected to Google. Only replies to reviews you added by hand are listed here.</p>'
    : "";
  if (!replies.length)
    return page(
      `<p class="empty">No approved replies are waiting to be posted by hand.</p>${connected}<p class="meta">A reply shows here once the owner approves it.</p>`,
    );
  return page(
    `<p>The owner approved ${replies.length === 1 ? "this reply" : "these replies"}. Find the review on the business's Google profile, paste the reply, then record it here.</p><p class="meta">If the review already has a reply on Google, do not replace it. After its "Post by" date a reply is deleted with its review, posted or not.</p>${connected}${replies
      .map((r) => replyCard(t, r, opts.errorDraftId === r.draftId && opts.error ? POST_ERRORS[opts.error] : undefined))
      .join("")}`,
  );
}
