// The operator page for pasting a Google review by hand (SPEC FR-11 fallback; moves in ./manualReviews.ts). Same page
// rules as the rest of the operator area (src/operator/http.ts, docs/BRAND.md): no scripts, every value escaped,
// same-origin form posts only, errors under their field with aria-invalid and aria-describedby.
import { escapeHtml as e } from "../inbox/auth";
import { html } from "../inbox/http";
import type { ManualReviewErrors, ManualReviewTarget } from "./manualReviews";
import { MAX_REVIEWER_NAME, MAX_REVIEW_TEXT } from "./manualReviews";

export type ManualReviewValues = { rating: string; reviewerName: string; text: string; postedOn: string };
export const emptyManualReview: ManualReviewValues = { rating: "", reviewerName: "", text: "", postedOn: "" };

// The confirmation after a redirect; fixed messages only, never echoed input.
const SAVED: Record<string, string> = {
  review: "Review added. Its reply draft reaches the owner's inbox after the next drafting run, within 15 minutes.",
  reviewPaused:
    "Review added. This business is paused, so the review gets a reply draft only after the business is resumed.",
};
export const manualReviewNotice = (key: string | null) => (key && Object.hasOwn(SAVED, key) ? SAVED[key] : null);

export const FORM_ERRORS = {
  duplicate: "This review was already added for this location. Nothing changed.",
  polled: "This location is connected to Google, so its reviews are read automatically. Nothing was added.",
  offboarded: "This business is offboarded, so reviews can no longer be added.",
} as const;

const top = (t: ManualReviewTarget) =>
  `<div class="top"><a class="back" href="/operator/businesses/${e(t.businessId)}"><span aria-hidden="true">&larr; </span>Back to ${e(
    t.businessName,
  )}</a><form method="post" action="/operator/sign-out"><button type="submit">Sign out</button></form></div>`;

const describedBy = (id: string, hint: boolean, error?: string) => {
  const ids = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ");
  return `${ids ? ` aria-describedby="${ids}"` : ""}${error ? ' aria-invalid="true"' : ""}`;
};
const fieldError = (id: string, error?: string) =>
  error ? `<p class="field-error" id="${id}-error">${e(error)}</p>` : "";
const field = (id: string, label: string, control: string, hint: string | null, error?: string) =>
  `<div class="field"><label for="${id}">${e(label)}</label>${
    hint ? `<p class="hint" id="${id}-hint">${e(hint)}</p>` : ""
  }${control}${fieldError(id, error)}</div>`;

function reviewForm(t: ManualReviewTarget, v: ManualReviewValues, errors: ManualReviewErrors) {
  const ratingAttrs = errors.rating ? ' aria-invalid="true" aria-describedby="r-rating-error"' : "";
  const stars = [5, 4, 3, 2, 1]
    .map(
      (n) =>
        `<label class="check"><input type="radio" name="rating" value="${n}"${v.rating === String(n) ? " checked" : ""}${
          n === 5 ? " required" : ""
        }${ratingAttrs}> <span>${n === 1 ? "1 star" : `${n} stars`}</span></label>`,
    )
    .join("");
  return `<form method="post" action="/operator/businesses/${e(t.businessId)}/locations/${e(
    t.locationId,
  )}/reviews"><fieldset><legend>Star rating</legend>${stars}${fieldError("r-rating", errors.rating)}</fieldset>${field(
    "r-reviewerName",
    "Reviewer name",
    `<input type="text" id="r-reviewerName" name="reviewerName" value="${e(v.reviewerName)}" maxlength="${MAX_REVIEWER_NAME}" autocomplete="off"${describedBy(
      "r-reviewerName",
      true,
      errors.reviewerName,
    )}>`,
    "As Google shows it. Leave it empty if Google shows none.",
    errors.reviewerName,
  )}${field(
    "r-text",
    "Review text",
    `<textarea id="r-text" name="text" maxlength="${MAX_REVIEW_TEXT}"${describedBy("r-text", true, errors.text)}>${e(
      v.text,
    )}</textarea>`,
    "Copy it exactly. Leave it empty for a star rating with no text.",
    errors.text,
  )}${field(
    "r-postedOn",
    "Date of the review",
    `<input type="text" id="r-postedOn" name="postedOn" value="${e(v.postedOn)}" maxlength="10" inputmode="numeric" placeholder="YYYY-MM-DD" autocomplete="off"${describedBy(
      "r-postedOn",
      true,
      errors.postedOn,
    )}>`,
    "Optional. YYYY-MM-DD or M/D/YYYY. Leave it empty if Google shows only “2 weeks ago”.",
    errors.postedOn,
  )}<div class="field"><label class="check"><input type="checkbox" name="noReply" value="yes" required${describedBy(
    "r-noReply",
    false,
    errors.noReply,
  )}> <span>The business has not replied to this review on Google.</span></label>${fieldError(
    "r-noReply",
    errors.noReply,
  )}</div><button type="submit" class="primary">Add review</button></form>`;
}

export function manualReviewPage(
  t: ManualReviewTarget,
  opts: {
    values?: ManualReviewValues;
    errors?: ManualReviewErrors;
    formError?: keyof typeof FORM_ERRORS;
    notice?: string | null;
    status?: number;
  } = {},
) {
  const errors = opts.errors ?? {};
  const hasFieldErrors = Object.keys(errors).length > 0;
  const status = opts.status ?? (hasFieldErrors ? 400 : opts.formError ? 409 : 200);
  const meta = `<p class="meta">${e(t.businessName)} · ${e(t.locationName)}</p>`;
  const notice = opts.notice ? `<p class="notice" role="status">${e(opts.notice)}</p>` : "";
  const alert = (msg: string) => `<p class="form-error" role="alert">${e(msg)}</p>`;
  const title = "Add a review by hand";
  if (t.status === "offboarded")
    return html(status, title, `${meta}${notice}<p>${e(FORM_ERRORS.offboarded)}</p>`, {}, undefined, top(t));
  if (t.polled)
    return html(
      status,
      title,
      `${meta}${notice}${opts.formError ? alert(FORM_ERRORS.polled) : ""}<p>This location is connected to Google. Its new reviews are read automatically every 15 minutes, so there is nothing to add by hand.</p>`,
      {},
      undefined,
      top(t),
    );
  return html(
    status,
    title,
    `${meta}${notice}${hasFieldErrors ? alert("Fix the fields marked below.") : ""}${
      opts.formError ? alert(FORM_ERRORS[opts.formError]) : ""
    }<p>Use this while the location is not connected to Google. Copy one new review from the business's Google profile. It gets a reply draft for the owner to approve, just like a review read from Google, and a review of 2 stars or lower also gets the owner's immediate email.</p><p class="meta">Add only reviews the business has not replied to. The review and its draft are deleted 30 days after you add it.</p>${
      t.status === "paused"
        ? '<p class="meta">This business is paused: a review added now gets its reply draft only after the business is resumed. The owner&#39;s email for a review of 2 stars or lower still goes out.</p>'
        : ""
    }${
      t.googleLinked
        ? '<p class="meta">This location was connected to Google, but the connection is not working now. Once it is reconnected, Google&#39;s copy of a review added here is read again and gets a second draft: reject the duplicate in the inbox then.</p>'
        : ""
    }${reviewForm(t, opts.values ?? emptyManualReview, errors)}`,
    {},
    undefined,
    top(t),
  );
}
