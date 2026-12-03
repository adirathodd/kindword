// Sign-in link (SPEC FR-13). GET only shows a button, so email link scanners that fetch URLs cannot use up the
// single-use token; POST uses it, sets the 30-day session cookie and opens the inbox.
import { inboxBaseUrl, looksLikeSecret, redeemSignInToken } from "../../../../inbox/auth";
import { sessionCookie } from "../../../../inbox/http";
import { html, messagePage, redirect } from "../../../../ui/page";
import { sameOrigin } from "../../../../web/request";

const BACK: [string, string] = ["/account/sign-in", "Back to sign in"];
const invalid = () =>
  messagePage(
    400,
    "Link not valid",
    "This sign-in link has expired or was already used. Open the newest link we emailed you.",
    {
      links: [["/account/sign-in/link", "Get a new link"]],
      back: BACK,
    },
  );

export async function GET(_req: Request, ctx: RouteContext<"/inbox/sign-in/[token]">) {
  const { token } = await ctx.params;
  if (!looksLikeSecret(token)) return invalid();
  return html(
    200,
    "Sign in",
    `<p class="lede">Open your review reply inbox. You will stay signed in on this device for 30 days.</p><form method="post"><button type="submit" class="primary">Sign in</button></form>`,
    {},
    { back: BACK },
  );
}

export async function POST(req: Request, ctx: RouteContext<"/inbox/sign-in/[token]">) {
  const baseUrl = inboxBaseUrl();
  if (!sameOrigin(req, baseUrl))
    return messagePage(403, "Not allowed", "Please use the link from your email.", { back: BACK });
  const { token } = await ctx.params;
  const result = await redeemSignInToken(token);
  if (!result) return invalid();
  return redirect("/inbox", { "Set-Cookie": sessionCookie(result.secret, result.expiresAt, baseUrl) });
}
