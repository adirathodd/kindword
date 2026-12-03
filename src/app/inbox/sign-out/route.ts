// Ends the owner's session on this device.
import { inboxBaseUrl, signOut } from "../../../inbox/auth";
import { SESSION_COOKIE, clearSessionCookie, notAllowedPage } from "../../../inbox/http";
import { messagePage } from "../../../ui/page";
import { readCookie, sameOrigin } from "../../../web/request";

export async function POST(req: Request) {
  const baseUrl = inboxBaseUrl();
  if (!sameOrigin(req, baseUrl)) return notAllowedPage("Please use your inbox page.");
  const ended = await signOut(readCookie(req, SESSION_COOKIE));
  // An inbox opened from the owner's account (/account): end the account session on this device too, or the next
  // visit to /account would open the inbox again without a sign-in (D-2 takes a single-location owner straight there,
  // so they never see the account page's own Sign out; audit A-78-1). The account cookie is scoped to /account, so
  // this route never sees it: a 307 keeps the same-origin POST and the browser sends it on to /account/sign-out,
  // which ends that session and shows the sign-in screen.
  if (ended?.fromAccount)
    return new Response(null, {
      status: 307,
      headers: {
        "Cache-Control": "no-store",
        Location: "/account/sign-out",
        "Set-Cookie": clearSessionCookie(baseUrl),
      },
    });
  return messagePage(200, "Signed out", "You are signed out. Sign in again to see your review replies.", {
    action: ["/account/sign-in", "Sign in again"],
    links: [["/account/sign-in/link", "Email me a sign-in link"]],
    headers: { "Set-Cookie": clearSessionCookie(baseUrl) },
  });
}
