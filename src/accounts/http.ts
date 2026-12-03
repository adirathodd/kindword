// HTTP pieces of owner accounts (SPEC FR-24): cookie, providers from env, and the server-rendered pages. Same page
// rules as the inbox (src/inbox/http.ts): no scripts, every value escaped, same-origin form posts only. Pages are
// built from the shared components (src/ui/components.ts).
import { after } from "next/server";
import { inboxBaseUrl } from "../inbox/auth";
import { escapeHtml as e } from "../ui/escape";
import {
  altLinks,
  appBar,
  check,
  chip,
  field as uiField,
  fieldError,
  formError,
  input,
  notice as noticeLine,
  sideNav,
  switcher,
  type FieldOpts,
} from "../ui/components";
import { html } from "../ui/page";
import { readCookie } from "../web/request";
import { ResendEmail, resendConfigFromEnv } from "../email/resend";
import { MIN_PASSWORD, PwnedPasswords } from "./password";
import { NICKNAME_MAX, type AccountBusiness, type Deps } from "./accounts";

export const ACCOUNT_COOKIE = "account_session";

// Real providers, built per request from env. Tests replace `make`.
export const routeDeps = {
  make(): Deps {
    return {
      email: new ResendEmail(resendConfigFromEnv()),
      breach: new PwnedPasswords(),
      baseUrl: inboxBaseUrl(),
      operatorEmail: process.env.OPERATOR_EMAIL?.trim() || undefined,
      later: (task) => after(task),
    };
  },
};

export const signupOpen = () => process.env.SIGNUP_OPEN === "true";

// Vercel sets x-real-ip / x-forwarded-for to the client address. Used only as a rate-limit key (hashed).
export const clientIp = (req: Request) =>
  req.headers.get("x-real-ip")?.trim() || req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";

export const accountSecret = (req: Request) => readCookie(req, ACCOUNT_COOKIE);

const secure = (baseUrl: string) => (baseUrl.startsWith("https://") ? "; Secure" : "");
export const accountCookie = (secret: string, expiresAt: Date, baseUrl: string) =>
  `${ACCOUNT_COOKIE}=${secret}; Path=/account; Expires=${expiresAt.toUTCString()}; HttpOnly; SameSite=Lax${secure(baseUrl)}`;
export const clearAccountCookie = (baseUrl: string) =>
  `${ACCOUNT_COOKIE}=; Path=/account; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secure(baseUrl)}`;

export async function formFields(req: Request) {
  const f = await req.formData().catch(() => null);
  const get = (k: string) => {
    const v = f?.get(k);
    return typeof v === "string" ? v : "";
  };
  return get;
}

// Auth pages (sign-up, sign-in, sign-in link, reset) share a narrow card layout. A field's error sits under it and is
// tied to it with aria-describedby; autofocus puts the cursor back in that field (plain HTML, no script).
const SIGN_IN: [string, string] = ["/account/sign-in", "Back to sign in"];
const page = (status: number, title: string, body: string, back = SIGN_IN) => html(status, title, body, {}, { back });

// A required text, email or password field on the auth card (the shared field(), with its id set to its name).
const field = (
  name: string,
  label: string,
  type: string,
  value: string | null,
  auto: string,
  o: FieldOpts & { extra?: string } = {},
) => uiField(name, label, input(name, type, value, ` autocomplete="${auto}" required${o.extra ?? ""}`), o);
const PW_HINT = `At least ${MIN_PASSWORD} characters. We turn down passwords found in known data breaches.`;
const newPw = (error: string | null) =>
  field("password", "Password", "password", null, "new-password", {
    error,
    hint: PW_HINT,
    extra: ` minlength="${MIN_PASSWORD}" maxlength="256"`,
  });
const alt = altLinks;

export const notAllowed = () => html(403, "Not allowed", "<p>Please use the form on our site.</p>");
export const tooMany = () =>
  html(429, "Too many attempts", "<p>Too many attempts. Wait 15 minutes and try again.</p>", { "Retry-After": "900" });

// Which sign-up field an error from signUp() belongs to; anything else shows above the form.
const signUpField = (msg: string) =>
  /password|characters/i.test(msg)
    ? "password"
    : /business name/i.test(msg)
      ? "businessName"
      : /your name/i.test(msg)
        ? "name"
        : /email/i.test(msg)
          ? "email"
          : /terms/i.test(msg)
            ? "terms"
            : "form";

export const signUpPage = (v: { name: string; businessName: string; email: string }, error: string | null = null) => {
  const on = error ? signUpField(error) : "";
  const errFor = (f: string) => (on === f ? error : null);
  const termsErr = errFor("terms");
  return page(
    error ? 400 : 200,
    "Create your Kindword account",
    `<p class="lede">Set up review requests and owner-approved replies for your business. After you sign up, we contact you to finish setup; nothing is sent to your customers until then.</p>${
      on === "form" ? formError(error) : ""
    }<form method="post">${field("name", "Your name", "text", v.name, "name", {
      error: errFor("name"),
      extra: ' maxlength="200"',
    })}${field("businessName", "Business name", "text", v.businessName, "organization", {
      error: errFor("businessName"),
      extra: ' maxlength="200"',
    })}${field("email", "Email", "email", v.email, "email", {
      error: errFor("email"),
      hint: "We send a link to this address to confirm it.",
      extra: ' maxlength="254"',
    })}${newPw(errFor("password"))}<div class="field">${check(
      `<input type="checkbox" name="terms" value="yes" required${
        termsErr ? ' aria-invalid="true" aria-describedby="terms-error" autofocus' : ""
      }>`,
      'I agree to the <a href="/terms">terms</a> and <a href="/privacy">privacy policy</a>.',
    )}${fieldError("terms-error", termsErr)}</div><button type="submit" class="primary">Create account</button></form>`,
  );
};

export const signUpClosed = () =>
  page(200, "Sign-up opens soon", "<p>We are not taking new sign-ups online yet. Email us and we will set you up.</p>");

export const checkEmailPage = (what: string) => page(200, "Check your email", `<p class="lede">${e(what)}</p>`);

// Sign-in errors are about the pair (or the account), not one field, so they show above the form and both fields
// point at them.
export const signInPage = (email = "", error: string | null = null, status = error ? 400 : 200) => {
  const desc = error ? ' aria-describedby="form-error"' : "";
  return page(
    status,
    "Sign in to Kindword",
    `${formError(error, "form-error")}<form method="post">${field("email", "Email", "email", email, "username", {
      extra: ` maxlength="254"${desc}`,
    })}${field("password", "Password", "password", null, "current-password", {
      extra: ` maxlength="256"${desc}`,
      labelRow: '<a href="/account/reset">Forgot your password?</a>',
    })}<button type="submit" class="primary">Sign in</button></form>${alt([
      ["/account/sign-in/link", "Email me a sign-in link instead"],
      ["/account/register", "Create an account"],
    ])}`,
    ["/", "Back to home"],
  );
};

// FR-13: the passwordless alternative to the password form.
export const signInLinkPage = (email = "", error: string | null = null) =>
  page(
    error ? 400 : 200,
    "Email me a sign-in link",
    `<p class="lede">Enter the email we have on file for your business. We send a link that opens your review reply inbox without a password.</p><form method="post">${field(
      "email",
      "Email",
      "email",
      email,
      "email",
      { error, hint: "Each link works once, for 15 minutes.", extra: ' maxlength="254"' },
    )}<button type="submit" class="primary">Send sign-in link</button></form>`,
  );

export const resetRequestPage = (error: string | null = null) =>
  page(
    error ? 400 : 200,
    "Reset your password",
    `<p class="lede">Enter your email and we will send a link to choose a new password.</p><form method="post">${field(
      "email",
      "Email",
      "email",
      "",
      "email",
      { error, extra: ' maxlength="254"' },
    )}<button type="submit" class="primary">Send reset link</button></form>${alt([
      ["/account/sign-in/link", "Email me a sign-in link instead"],
    ])}`,
  );

export const newPasswordPage = (error: string | null = null) =>
  page(
    error ? 400 : 200,
    "Choose a new password",
    `<form method="post">${newPw(error)}<button type="submit" class="primary">Save password</button><p class="note">Saving a new password signs you out everywhere else.</p></form>`,
  );

export const linkInvalid = (againHtml: string) =>
  // againHtml: constant markup from our own routes
  page(400, "Link not valid", `<p>This link has expired or was already used. ${againHtml}</p>`);

export const confirmPage = (title: string, text: string, button: string) =>
  html(
    200,
    title,
    `<p>${e(text)}</p><form method="post"><button type="submit" class="primary">${e(button)}</button></form>`,
  );

const STATUS: Record<string, string> = {
  onboarding:
    "We are setting up your account: your consent records, texting registration and Google connection. We will email you when review requests can start. Nothing is sent to your customers until then.",
  live: "Your account is live.",
  paused: "Your account is paused. No review requests are being sent.",
  offboarded: "This business is closed. Nothing is sent for it.",
};
const STATUS_CHIP: Record<string, string> = {
  onboarding: "Setting up",
  live: "Live",
  paused: "Paused",
  offboarded: "Closed",
};

// ---- account pages in the app layout ------------------------------------------------------------------------------
// The top bar on every signed-in account page: the business switcher (with more than one business), then Replies
// (the business page, which opens each location's inbox) and Settings for the business the owner is on.

type Section = "replies" | "settings";
const settingsHref = (businessId: string, section?: "login") =>
  `/account/settings?business=${businessId}${section ? `&section=${section}` : ""}`;

function accountBar(bs: AccountBusiness[], b?: AccountBusiness, section?: Section) {
  return appBar({
    home: "/account",
    where: b?.label,
    switcher:
      b && bs.length > 1
        ? switcher(
            b.label,
            [
              {
                label: "Your businesses",
                items: bs.map((x) => ({ label: x.label, href: `/account?business=${x.id}`, current: x.id === b.id })),
              },
            ],
            ["/account", "All your businesses"],
          )
        : undefined,
    nav: b
      ? [
          { href: `/account?business=${b.id}`, label: "Replies", current: section === "replies" },
          { href: settingsHref(b.id), label: "Settings", current: section === "settings" },
        ]
      : [],
    signOut: "/account/sign-out",
  });
}

// FR-25 picker, step 1: an account with more than one business chooses one (by nickname, else the official name).
// A plain GET form, so the choice works without scripts; the business page checks the business is on the account.
export const businessListPage = (bs: AccountBusiness[]) =>
  html(
    200,
    "Your businesses",
    `<div class="acct"><h1>Your businesses</h1><p class="lede">Choose a business to open its review reply inbox.</p>${bs
      .map(
        (b) =>
          `<article><h2>${e(b.label)}</h2>${b.nickname ? `<p class="meta">${e(b.name)}</p>` : ""}<p class="meta">${e(
            STATUS[b.status] ?? "",
          )}</p><form method="get" action="/account"><input type="hidden" name="business" value="${e(b.id)}"><button type="submit" class="primary">Choose ${e(b.label)}</button></form></article>`,
      )
      .join("")}</div>`,
    {},
    { header: accountBar(bs) },
  );

// FR-25 picker, step 2 (and the whole account page for a single business): the business's status and each location
// (branch) with its waiting count and a button to open its inbox. The official name is what customers and Google
// see; the nickname (Settings) only shows on the owner's own pages.
export const businessPage = (b: AccountBusiness, bs: AccountBusiness[], counts: Map<string, number> = new Map()) => {
  const one = b.locations.length === 1;
  return html(
    200,
    b.label,
    `<div class="acct"><h1>${e(b.label)}</h1>${b.nickname ? `<p class="meta">${e(b.name)}</p>` : ""}<p class="lede">${e(
      STATUS[b.status] ?? "",
    )}</p>${
      b.locations.length
        ? `<h2>Review reply inbox</h2><ul class="acct-locs">${b.locations
            .map((l) => {
              const n = counts.get(l.id) ?? 0;
              return `<li class="acct-loc"><h2>${e(l.name)}</h2><span class="meta">${
                n ? `${n} waiting for you` : "Nothing waiting"
              }</span><form method="post" action="/account/inbox/${e(l.id)}"><button type="submit"${
                one ? ' class="primary"' : ""
              }>Open inbox: ${e(l.name)}</button></form></li>`;
            })
            .join("")}</ul>`
        : ""
    }</div>`,
    {},
    { header: accountBar(bs, b, "replies") },
  );
};

const SETTINGS_NOTICES: Record<string, string> = {
  nickname: "Name saved.",
  nickname_cleared: "Name removed. Your pages show the official name.",
};

export type SettingsSection = "business" | "login";

// Settings (FR-24, FR-25) for one business on the account: a side menu, then the section. Business: the owner's
// own name for it, and what Kindword set up (read-only). Email and password: the login's email and a reset link.
export const settingsPage = (
  b: AccountBusiness,
  bs: AccountBusiness[],
  section: SettingsSection,
  o: { notice?: string | null; error?: string | null; nicknameValue?: string; email?: string | null } = {},
) => {
  const notice = o.notice && Object.hasOwn(SETTINGS_NOTICES, o.notice) ? SETTINGS_NOTICES[o.notice] : null;
  const menu = sideNav("Settings", [
    {
      label: "This business",
      items: [{ href: settingsHref(b.id), label: "Business", current: section === "business" }],
    },
    {
      label: "Your login",
      items: [{ href: settingsHref(b.id, "login"), label: "Email and password", current: section === "login" }],
    },
  ]);
  const value = o.nicknameValue ?? b.nickname ?? "";
  const body =
    section === "business"
      ? `<h1>Business</h1><p class="lede">How this business shows up for you in Kindword.</p>${notice ? noticeLine(notice) : ""}<section aria-labelledby="s-name"><h2 id="s-name">Your name for this business</h2><p class="hint">Only you see it. Customers and Google always see ${e(
          b.name,
        )}.</p><form method="post" action="/account/businesses/${e(b.id)}/nickname">${uiField(
          "nickname",
          "Nickname",
          input("nickname", "text", value, ` maxlength="${NICKNAME_MAX}" autocomplete="off"`),
          { hint: `Up to ${NICKNAME_MAX} characters. Leave it empty to use the official name.`, error: o.error },
        )}<button type="submit" class="primary">Save name</button></form></section><section aria-labelledby="s-setup"><h2 id="s-setup">Set up by Kindword</h2><p class="hint">We set these with you during setup.</p><dl><dt>Official name</dt><dd>${e(
          b.name,
        )}</dd><dt>Status</dt><dd>${chip(STATUS_CHIP[b.status] ?? b.status)}</dd><dt>Locations</dt><dd>${
          b.locations.length ? b.locations.map((l) => e(l.name)).join(", ") : "None yet"
        }</dd></dl></section>`
      : `<h1>Email and password</h1><p class="lede">Your login works for every business on your account.</p><section aria-labelledby="s-email"><h2 id="s-email">Email</h2><p>${e(
          o.email ?? "",
        )}</p></section><section aria-labelledby="s-pw"><h2 id="s-pw">Password</h2><p class="hint">We email you a link to choose a new password. It works for 15 minutes, and saving a new password signs you out everywhere else.</p><form method="post" action="/account/reset"><input type="hidden" name="email" value="${e(
          o.email ?? "",
        )}"><button type="submit">Email me a reset link</button></form></section>`;
  return html(
    o.error ? 400 : 200,
    section === "business" ? `Settings: ${b.label}` : "Settings: email and password",
    `<div class="settings">${menu}<div class="settings-main">${body}</div></div>`,
    {},
    { header: accountBar(bs, b, "settings") },
  );
};

export const businessNotFound = () => html(404, "Not found", "<p>That business is not on your account.</p>");
