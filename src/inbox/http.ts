// HTTP pieces of the owner inbox (SPEC FR-13, FR-14): the session cookie and the inbox pages. The page shell, the
// stylesheet and the components are shared (src/ui); request helpers live in src/web/request.ts. Review text is
// untrusted and always escaped.
import {
  altLinks,
  appBar,
  careNote,
  chip,
  notice as noticeLine,
  stars,
  switcher,
  tabs,
  type NavItem,
} from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import { html, messagePage } from "../ui/page";
import { cookieHeader } from "../web/request";
import { MAX_REPLY_CHARS, needsCare, needsWriting, type Inbox, type InboxContext, type InboxItem } from "./inbox";

export const SESSION_COOKIE = "owner_session";

export const sessionCookie = (secret: string, expiresAt: Date, baseUrl: string) =>
  cookieHeader(SESSION_COOKIE, "/inbox", "Lax", baseUrl, secret, expiresAt);

export const clearSessionCookie = (baseUrl: string) => cookieHeader(SESSION_COOKIE, "/inbox", "Lax", baseUrl);

const FLAG_LABELS: Record<string, string> = {
  low_rating: "Rating of 2 stars or lower",
  personal_details: "Names, phone numbers or other personal details",
  injury: "Mentions an injury",
  property_damage: "Mentions property damage",
  safety: "Mentions a safety problem",
  insurance: "Mentions an insurance claim",
  legal: "Mentions legal action",
  discrimination: "Mentions discrimination",
  health: "Mentions health",
  threat: "Threatens to post elsewhere",
  profanity: "Profanity",
  spam: "Looks fake or spam",
  post_check_failed: "Draft failed the automatic check (length, link or contact details)",
  risk_check_failed: "The automatic risk check could not run; read the review carefully",
};
const flagLabel = (f: string) => FLAG_LABELS[f] ?? f.replace(/_/g, " ");

const date = (d: Date | null) =>
  d ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "";
const who = (i: InboxItem) => e(i.reviewerName ?? "A customer");

// ---- the reply inbox ----------------------------------------------------------------------------------------------
// docs/BRAND.md, Layout: the review list beside the open draft on a wide screen; on a phone the open draft first and
// the list under it. Its CSS is the INBOX block of src/ui/styles.ts.

// Two tabs: Waiting (drafts for the owner) and Done (approved, waiting to post, and posted in the last 30 days).
export type InboxTab = "waiting" | "done";
export type InboxView = { tab: InboxTab; draftId: string | null };

const TABS: [InboxTab, string, string][] = [
  ["waiting", "Waiting", "/inbox"],
  ["done", "Done", "/inbox?tab=done"],
];

// Done, newest first: approved replies by approval time, posted ones by posting time.
const doneAt = (i: InboxItem) => (i.status === "posted" ? i.postedAt : i.approvedAt)?.getTime() ?? 0;
const doneOrder = (inbox: Inbox) => [...inbox.approved, ...inbox.posted].sort((a, b) => doneAt(b) - doneAt(a));
const doneChip = (i: InboxItem) => (i.status === "posted" ? chip("Posted", "ok") : chip("Posting soon"));

// Flagged, overdue and not-posted drafts first, then oldest first (listInbox already returns oldest first).
const urgent = (i: InboxItem) => i.status === "held" || i.status === "failed" || i.overdue;
export const waitingOrder = (items: InboxItem[]) => [...items.filter(urgent), ...items.filter((i) => !urgent(i))];

function row(i: InboxItem, tab: InboxTab, open: boolean) {
  const href = `/inbox?${tab === "waiting" ? "" : `tab=${tab}&amp;`}d=${i.draftId}`;
  const when =
    tab === "waiting" ? (i.reviewPostedAt ?? i.createdAt) : i.status === "posted" ? i.postedAt : i.approvedAt;
  const chips =
    tab === "done"
      ? doneChip(i)
      : (i.problem ? chip("Not posted", "late") : "") +
        (needsWriting(i) ? chip("Write a reply", "care") : needsCare(i) ? chip("Needs extra care", "care") : "") +
        (i.overdue ? chip("Overdue", "late") : "");
  return `<li><a class="ib-row" href="${href}"${open ? ' aria-current="true"' : ""}><span class="ib-row-top">${stars(i.rating)}<span class="ib-who">${who(i)}</span><span class="ib-date">${date(when)}</span></span><span class="ib-snip">${
    i.reviewText ? e(i.reviewText) : "Rating only, no text"
  }</span>${chips ? `<span class="ib-chips">${chips}</span>` : ""}</a></li>`;
}

function reviewHead(i: InboxItem, position: string) {
  return `<div class="ib-review"><div class="ib-review-top">${stars(i.rating)}<strong>${who(i)}</strong><span class="meta">${
    i.reviewPostedAt ? `Google · ${date(i.reviewPostedAt)}` : "Google"
  }</span>${position ? `<span class="num ib-pos">${position}</span>` : ""}</div>${
    i.reviewText ? `<p class="ib-text">${e(i.reviewText)}</p>` : `<p class="ib-text empty">Rating only, no text</p>`
  }</div>`;
}

// Why an approved reply is back (D-21).
const PROBLEMS: Record<NonNullable<InboxItem["problem"]>, string> = {
  refused:
    "<strong>Google didn't accept this reply.</strong> It was not posted. Change the wording and approve it again.",
  not_posted:
    "<strong>This reply was not posted.</strong> We tried for 3 days and could not post it to Google. Approve it again and we will keep trying for another 3 days.",
};

// One form per draft: the reply is always editable, Approve posts what is in the box (an edit when it changed) and
// Reject skips the required fields. A held draft needs the confirmation box (FR-16; Flow 3), except one the owner writes
// from scratch: there is no suggested text to confirm.
function openDraft(i: InboxItem, position: string, next: InboxItem | undefined) {
  const write = needsWriting(i);
  const held = needsCare(i) && !write;
  const problem = i.problem ? careNote(`<p>${PROBLEMS[i.problem]}</p>`) : "";
  const care = needsCare(i)
    ? careNote(
        `<p>${
          write
            ? "<strong>Please write this reply yourself.</strong> We could not suggest one for this review."
            : "<strong>Needs extra care.</strong> Read the review and the reply before you approve."
        }</p>${i.flags.length ? `<ul>${i.flags.map((f) => `<li>${e(flagLabel(f))}</li>`).join("")}</ul>` : ""}`,
      )
    : "";
  // On a phone the buttons are pinned to the bottom of the screen, except under a note: the note pushes the reply down
  // and the pinned bar would cover it, so there the owner scrolls past the reply to reach the buttons.
  return `<article class="ib-open" id="d-${i.draftId}">${reviewHead(i, position)}<div class="ib-body">${problem}${care}<form class="ib-form" method="post" action="/inbox/drafts/${i.draftId}"><div><div class="label-row"><label for="t-${i.draftId}">${i.problem || write ? "Your reply" : "Suggested reply"}</label><span class="hint">${write ? "Write it here, then approve it" : "You can edit it before approving"}</span></div><textarea id="t-${i.draftId}" name="text" required maxlength="${MAX_REPLY_CHARS}" rows="4">${e(i.problem ? (i.finalText ?? i.draftText) : i.draftText)}</textarea></div><div class="ib-actions${problem || care ? " unpinned" : ""}">${
    held
      ? `<label class="ib-confirm"><input type="checkbox" name="confirm" value="yes" required> I have read this reply and want it posted as written.</label>`
      : ""
  }<button type="submit" class="primary" name="action" value="${held ? "approve_anyway" : "approve"}">${
    held ? "Approve anyway and post to Google" : "Approve and post to Google"
  }</button><button type="submit" name="action" value="reject" formnovalidate>${write ? "Don't reply" : "Reject, never post"}</button></div></form><p class="hint">Nothing posts until you approve. ${
    write ? "If you choose not to reply, this review leaves your inbox." : "A rejected reply never posts."
  }${next ? ` Next: ${who(next)}, ${next.rating} ${next.rating === 1 ? "star" : "stars"}.` : ""}</p></div></article>`;
}

const doneDraft = (i: InboxItem) =>
  `<article class="ib-open" id="d-${i.draftId}">${reviewHead(i, "")}<div class="ib-body"><p class="hint">${
    i.status === "posted"
      ? `Posted to Google ${date(i.postedAt)}`
      : `Approved ${date(i.approvedAt)}. Posting to Google soon.`
  }</p><p class="ib-reply">${e(i.finalText ?? i.draftText)}</p></div></article>`;

const EMPTY: Record<InboxTab, [string, string]> = {
  waiting: ["No replies waiting for you.", "We will email you when a new one is ready."],
  done: ["Nothing approved in the last 30 days.", "Replies you approve show here until 30 days after they post."],
};

const LIST_NAMES: Record<InboxTab, string> = {
  waiting: "Waiting for you",
  done: "Done in the last 30 days",
};

const NOTICES: Record<string, [string, boolean]> = {
  approved: ["Reply approved. It will be posted to Google.", false],
  rejected: ["Done. No reply will be posted for this review.", false],
  not_allowed: ["That draft was already handled.", true],
  not_found: ["That draft is no longer in your inbox.", true],
  needs_confirmation: ["Tick the box to confirm before approving a flagged reply.", true],
  empty_text: ["The reply cannot be empty.", true],
  too_long: ["The reply is too long for Google. Shorten it, especially if it has accents or emoji.", true],
};

// The login's businesses and locations, for the business switcher (an inbox opened from the account).
export type InboxSwitch = {
  businesses: { id: string; label: string; locations: { id: string; name: string }[] }[];
  counts: Map<string, number>;
  locationId: string;
};

// Each other location opens through POST /account/inbox/<id>, which checks it is on the login's account.
const switchGroups = (sw: InboxSwitch) =>
  sw.businesses.map((b) => ({
    label: b.label,
    items: b.locations.map((l) => ({
      label: l.name,
      action: `/account/inbox/${l.id}`,
      count: sw.counts.get(l.id),
      current: l.id === sw.locationId,
    })),
  }));

export function inboxPage(
  inbox: Inbox,
  notice: string | null,
  ctx: InboxContext | null = null,
  view: InboxView = { tab: "waiting", draftId: null },
  sw: InboxSwitch | null = null,
) {
  const n = notice && Object.hasOwn(NOTICES, notice) ? NOTICES[notice] : undefined; // not inherited keys (?done=constructor)
  const waiting = waitingOrder(inbox.pending);
  const lists: Record<InboxTab, InboxItem[]> = { waiting, done: doneOrder(inbox) };
  const items = lists[view.tab];
  const index = Math.max(
    0,
    items.findIndex((i) => i.draftId === view.draftId),
  );
  const open = items[index];
  const notes = n
    ? noticeLine(
        `${n[0]}${!n[1] && view.tab === "waiting" && open ? " The next one is open." : ""}`,
        n[1] ? "error" : "ok",
      )
    : "";

  const main = !open
    ? `<section class="ib-open ib-none" aria-label="Open draft"><p><strong>${EMPTY[view.tab][0]}</strong></p><p class="hint">${EMPTY[view.tab][1]}</p></section>`
    : view.tab === "waiting"
      ? openDraft(open, `${index + 1} of ${items.length}`, items[index + 1] ?? (index > 0 ? items[0] : undefined))
      : doneDraft(open);
  const rows = items.length
    ? `<ul>${items.map((i) => row(i, view.tab, i === open)).join("")}</ul>`
    : `<p class="ib-empty-rows">${EMPTY[view.tab][0]}</p>`;
  const sections: NavItem[] = TABS.map(([t, label, href]) => ({
    href,
    label,
    count: lists[t].length,
    current: t === view.tab,
  }));

  // FR-25: which business and location this is, by the owner's own name for it (the nickname, else the official
  // name). Settings and the switcher need the login, so an inbox opened from an emailed link without one shows neither.
  const where = ctx ? `${ctx.label} · ${ctx.locationName}` : undefined;
  const header = appBar({
    home: "/inbox",
    where,
    switcher: ctx?.fromAccount && where ? switcher(where, sw ? switchGroups(sw) : []) : undefined,
    nav: [
      { href: "/inbox", label: "Replies", count: waiting.length, current: true },
      ...(ctx?.fromAccount ? [{ href: `/account/settings?business=${ctx.businessId}`, label: "Settings" }] : []),
    ],
    signOut: "/inbox/sign-out",
  });

  return html(
    200,
    "Review replies",
    `${notes}<div class="ib-grid"><div class="ib-head"><h1>Review replies</h1>${tabs("Inbox sections", sections)}${
      view.tab === "waiting" ? "<p>Not posted, flagged and overdue first, then oldest.</p>" : ""
    }</div>${main}<section class="ib-rows" aria-labelledby="ib-rows-h"><h2 id="ib-rows-h">${LIST_NAMES[view.tab]} (${items.length})</h2>${rows}</section></div>`,
    {},
    { header },
  );
}

// ---- other inbox pages --------------------------------------------------------------------------------------------

// An owner email named a location the session does not cover (audit F-40-1). Shows nothing about either location:
// the account route checks the location belongs to the signed-in business before opening its inbox.
export const otherLocationPage = (locationId: string) =>
  html(
    200,
    "This email is for another location",
    `<p class="lede">You are signed in to the reply inbox of a different location. Opening this one needs you to be signed in to your account.</p><form method="post" action="/account/inbox/${e(locationId)}"><button type="submit" class="primary">Open this location's inbox</button></form>${altLinks(
      [
        ["/account/sign-in", "Sign in to your account"],
        ["/inbox", "Go back to the inbox you are signed in to"],
      ],
    )}`,
    {},
    { back: ["/inbox", "Back to your inbox"] },
  );

// Every inbox request without a valid session: the inbox page, a draft decision (also from the page-swap script).
export const signedOutPage = () =>
  messagePage(401, "Sign in to see your replies", "Your sign-in has ended. Sign in again to see your review replies.", {
    action: ["/account/sign-in", "Sign in"],
    links: [["/account/sign-in/link", "Email me a sign-in link"]],
  });

export const notAllowedPage = (text: string) =>
  messagePage(403, "Not allowed", text, { back: ["/inbox", "Back to your inbox"] });
