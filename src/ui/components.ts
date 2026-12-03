// The building blocks of every server-rendered page. Each returns an HTML string with every value escaped; its look
// lives in src/ui/styles.ts under the same name. Change a component here and every page that uses it changes.
// docs/BRAND.md has the rules (labels, chips, one primary button per screen).
import { escapeHtml as e } from "./escape";

// ---- forms --------------------------------------------------------------------------------------------------------

export type FieldOpts = { error?: string | null; hint?: string; labelRow?: string };

// The error under a control (or a group of check boxes), referenced by the control's aria-describedby.
export const fieldError = (id: string, msg: string | null | undefined) =>
  msg ? `<p class="field-error" id="${id}">${e(msg)}</p>` : "";

// One labelled control. id must be unique on the page; control(attrs) gets the id and the aria attributes. The hint
// sits under the label, the error under the control, both tied to it with aria-describedby; autofocus puts the
// cursor back in a field with an error (no script). labelRow: HTML shown beside the label, such as a link.
export const field = (id: string, label: string, control: (attrs: string) => string, o: FieldOpts = {}) => {
  const ids = [o.hint && `${id}-hint`, o.error && `${id}-error`].filter(Boolean).join(" ");
  const attrs = ` id="${id}"${ids ? ` aria-describedby="${ids}"` : ""}${o.error ? ' aria-invalid="true" autofocus' : ""}`;
  const lbl = `<label for="${id}">${e(label)}</label>`;
  return `<div class="field">${o.labelRow ? `<div class="label-row">${lbl}${o.labelRow}</div>` : lbl}${
    o.hint ? `<p class="hint" id="${id}-hint">${e(o.hint)}</p>` : ""
  }${control(attrs)}${fieldError(`${id}-error`, o.error)}</div>`;
};

// Controls for field(). value null leaves the value out (passwords). extra: more attributes, each with a leading space.
export const input =
  (name: string, type: string, value: string | null, extra = "") =>
  (attrs: string) =>
    `<input name="${name}" type="${type}"${value === null ? "" : ` value="${e(value)}"`}${extra}${attrs}>`;

export const textArea =
  (name: string, value: string, max: number, extra = "") =>
  (attrs: string) =>
    `<textarea name="${name}" maxlength="${max}"${extra}${attrs}>${e(value)}</textarea>`;

// A check box with its label to the right. labelHtml is trusted markup (escape any values in it).
export const check = (control: string, labelHtml: string) =>
  `<label class="check">${control} <span>${labelHtml}</span></label>`;

// An error about the whole form, above it.
export const formError = (msg: string | null | undefined, id?: string) =>
  msg ? `<p class="form-error"${id ? ` id="${id}"` : ""} role="alert">${e(msg)}</p>` : "";

// ---- status -------------------------------------------------------------------------------------------------------

// One line at the top of a page: something worked, or something to fix (announced at once).
export const notice = (msg: string, tone: "ok" | "error" = "ok") =>
  tone === "error"
    ? `<p class="notice error" role="alert">${e(msg)}</p>`
    : `<p class="notice" role="status">${e(msg)}</p>`;

// A short state label. care: needs extra care; late: overdue (the only use of the alert colour); ok: done.
export const chip = (label: string, tone?: "care" | "late" | "ok") =>
  `<span class="chip${tone ? ` chip-${tone}` : ""}">${e(label)}</span>`;

export const badge = (n: number) => `<span class="badge">${n}</span>`;

export const stars = (n: number) =>
  `<span class="stars" aria-label="${n} out of 5 stars">${"★".repeat(n)}${"☆".repeat(5 - n)}</span>`;

const CARE_ICON =
  '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3 2.5 16.5h15L10 3Z M10 8.5v3.5 M10 14.3v.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// The "needs extra care" note on a flagged draft. bodyHtml is trusted markup.
export const careNote = (bodyHtml: string) => `<div class="care" role="note">${CARE_ICON}<div>${bodyHtml}</div></div>`;

// ---- navigation ---------------------------------------------------------------------------------------------------

export const backLink = (href: string, text: string) =>
  `<a class="back" href="${e(href)}"><span aria-hidden="true">&larr; </span>${e(text)}</a>`;

export const signOutForm = (action: string) =>
  `<form method="post" action="${e(action)}"><button type="submit">Sign out</button></form>`;

// The plain layout's top line (see Layout.top in page.ts): left (a back link, or nothing) and Sign out on the right.
export const topLine = (left: string, signOutAction: string) =>
  `<div class="top">${left || "<span></span>"}${signOutForm(signOutAction)}</div>`;

export type NavItem = { href: string; label: string; count?: number; current?: boolean };

// The app layout's top bar (see Layout.header in page.ts): wordmark, where (business and location), main sections,
// then trailing HTML (such as a link back to the account) and Sign out.
export const appBar = (o: { home: string; where?: string; nav: NavItem[]; trailing?: string; signOut: string }) =>
  `<header class="appbar"><div class="appbar-in"><a class="appbar-word" href="${e(o.home)}">Kindword</a>${
    o.where ? `<span class="appbar-where">${e(o.where)}</span>` : ""
  }<nav class="appbar-nav" aria-label="Main">${o.nav
    .map(
      (n) =>
        `<a href="${e(n.href)}"${n.current ? ' aria-current="page"' : ""}>${e(n.label)}${n.count ? ` ${badge(n.count)}` : ""}</a>`,
    )
    .join("")}</nav><span class="appbar-grow"></span>${o.trailing ?? ""}${signOutForm(o.signOut)}</div></header>`;

// In-page tabs: a segmented row of links, each with a count.
export const tabs = (label: string, items: NavItem[]) =>
  `<nav class="tabs" aria-label="${e(label)}">${items
    .map(
      (t) =>
        `<a href="${e(t.href)}"${t.current ? ' aria-current="page"' : ""}>${e(t.label)}${
          t.count === undefined ? "" : ` <span class="num">${t.count}</span>`
        }</a>`,
    )
    .join("")}</nav>`;

// Other ways in, under the primary button on the auth card.
export const altLinks = (links: [string, string][]) =>
  `<ul class="alt">${links.map(([href, text]) => `<li><a href="${e(href)}">${e(text)}</a></li>`).join("")}</ul>`;
