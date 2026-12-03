// Owner entry URL (SPEC FR-13, D-2) and account home (FR-24, FR-25). A signed-in owner with one location in all goes
// straight to its inbox. Otherwise: with several businesses, a picker (by nickname, else official name); then, for the
// chosen business (?business=<id>, or the only one), its status and each location with its waiting count and a button
// to open its inbox. The nickname lives in Settings (/account/settings).
import { accountOverview, getAccountSession, openInbox } from "../../accounts/accounts";
import { accountSecret, businessListPage, businessNotFound, businessPage } from "../../accounts/http";
import { inboxBaseUrl } from "../../inbox/auth";
import { sessionCookie } from "../../inbox/http";
import { waitingCounts } from "../../inbox/inbox";
import { UUID_RE } from "../../web/request";
import { redirect } from "../../ui/page";

// This GET opens an inbox session, so only for a real navigation the owner made on our site or by typing/bookmarking
// the URL: never cross-site (CSRF), never a prefetch, and never a browser that sends no fetch metadata. Anything else
// gets the account page, whose button POSTs to /account/inbox/<id> as before.
function ownNavigation(req: Request) {
  const h = req.headers;
  const site = h.get("sec-fetch-site");
  if (site !== "same-origin" && site !== "none") return false;
  if (h.get("sec-fetch-mode") !== "navigate") return false;
  return !/prefetch|prerender/i.test(`${h.get("sec-purpose") ?? ""} ${h.get("purpose") ?? ""}`);
}

export async function GET(req: Request) {
  const session = await getAccountSession(accountSecret(req));
  if (!session) return redirect("/account/sign-in");
  const bs = await accountOverview(session);
  const params = new URL(req.url).searchParams;
  const chosen = params.get("business");
  if (chosen !== null) {
    // Only a business linked to this account (FR-25); any other ID, real or not, gets the same 404.
    const b = UUID_RE.test(chosen) ? bs.find((x) => x.id.toLowerCase() === chosen.toLowerCase()) : undefined;
    if (!b) return businessNotFound();
    return businessPage(b, bs, await waitingCounts(b.locations.map((l) => l.id)));
  }
  const locs = bs.flatMap((b) => b.locations);
  if (bs.length === 1 && locs.length === 1 && ownNavigation(req)) {
    const s = await openInbox(session, locs[0].id);
    if (s) return redirect("/inbox", { "Set-Cookie": sessionCookie(s.secret, s.expiresAt, inboxBaseUrl()) });
  }
  if (bs.length === 1) return businessPage(bs[0], bs, await waitingCounts(locs.map((l) => l.id)));
  return businessListPage(bs);
}
