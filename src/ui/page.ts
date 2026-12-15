// The page shell every server-rendered page uses (owner inbox, owner account, operator, legal and SMS pages): the
// security headers, the one stylesheet (src/ui/styles.ts), three layouts and the message page. Pages are plain HTML
// that works with no script (top-bar pages add public/owner/app.js), and every value is escaped.
import { altLinks } from "./components";
import { escapeHtml as e } from "./escape";
import { PAGE_CSS } from "./styles";

export const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
  // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on form posts, which the same-origin
  // check must refuse. Our URLs (including the sign-in token) still never leak to another site.
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  // Scripts only from our own origin (public/owner/app.js), never inline, so injected markup in untrusted review text
  // cannot run; fetches only back to us; forms only post back to us; never framed (approve buttons must not be
  // clickjacked).
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

// back: the auth card (sign-up, sign-in, sign-in link, reset) under the wordmark, with a back link (href, text).
// header: the app layout (reply inbox, Settings), an appBar() across the top; the body brings its own h1. These pages
// load public/owner/app.js, which swaps pages in place instead of reloading; without it they work the same.
// Otherwise the plain layout: one 44rem column, with top (a back link and Sign out, see topLine()) above the h1.
export type Layout = { back?: [string, string]; header?: string; top?: string };

export const html = (
  status: number,
  title: string,
  body: string,
  extra: Record<string, string> = {},
  layout: Layout = {},
) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(title)}</title><style>${PAGE_CSS}</style>${
      layout.header !== undefined ? '<script src="/owner/app.js" defer></script>' : ""
    }</head>${
      layout.back
        ? `<body class="auth"><main><a class="wordmark" href="/">Kindword</a><div class="panel"><a class="back" href="${e(layout.back[0])}"><span aria-hidden="true">&larr; </span>${e(layout.back[1])}</a><h1>${e(title)}</h1>${body}</div></main></body>`
        : layout.header !== undefined
          ? `<body class="app">${layout.header}<main>${body}</main></body>`
          : `<body><main>${layout.top ?? ""}<h1>${e(title)}</h1>${body}</main></body>`
    }</html>`,
    { status, headers: { ...PAGE_HEADERS, ...extra } },
  );

export const redirect = (location: string, extra: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { "Cache-Control": "no-store", Location: location, ...extra } });

// A short message on the branded sign-in card, for every "you can't be here" moment: signed out, not allowed, not
// found, too many tries, a used link. What happened in one sentence, then the way on: an optional primary action
// (a plain path) and other ways in.
export const messagePage = (
  status: number,
  title: string,
  text: string,
  o: {
    action?: [string, string];
    links?: [string, string][];
    back?: [string, string];
    headers?: Record<string, string>;
  } = {},
) =>
  html(
    status,
    title,
    `<p class="lede">${e(text)}</p>${
      o.action
        ? `<form method="get" action="${e(o.action[0])}"><button type="submit" class="primary">${e(o.action[1])}</button></form>`
        : ""
    }${o.links?.length ? altLinks(o.links) : ""}`,
    o.headers ?? {},
    { back: o.back ?? ["/", "Back to Kindword"] },
  );
