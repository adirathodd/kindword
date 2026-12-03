// Owner entry URL (SPEC FR-13, D-2) and account home (FR-24, FR-25): a signed-in owner goes straight to a reply inbox,
// the location with the most drafts waiting (?business=<id> keeps to one business, ?location=<id> names one). The top
// bar's business switcher does all switching from there. Only businesses linked to the account (FR-25).
import { accountOverview, getAccountSession, openInbox } from "../../accounts/accounts";
import { accountSecret, businessNotFound, noLocationsPage, openInboxPage } from "../../accounts/http";
import { inboxBaseUrl } from "../../inbox/auth";
import { sessionCookie } from "../../inbox/http";
import { waitingCounts } from "../../inbox/inbox";
import { UUID_RE } from "../../web/request";
import { redirect } from "../../ui/page";

// This GET opens an inbox session, so only for a real navigation the owner made on our site or by typing/bookmarking
// the URL: never cross-site (CSRF), never a prefetch, and never a browser that sends no fetch metadata. Anything else
// gets a page whose button POSTs to /account/inbox/<id> as before.
function ownNavigation(req: Request) {
  const h = req.headers;
  const site = h.get("sec-fetch-site");
  if (site !== "same-origin" && site !== "none") return false;
  if (h.get("sec-fetch-mode") !== "navigate") return false;
  return !/prefetch|prerender/i.test(`${h.get("sec-purpose") ?? ""} ${h.get("purpose") ?? ""}`);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export async function GET(req: Request) {
  const session = await getAccountSession(accountSecret(req));
  if (!session) return redirect("/account/sign-in");
  const bs = await accountOverview(session);
  if (!bs.length) return businessNotFound();
  const params = new URL(req.url).searchParams;
  const business = params.get("business");
  const location = params.get("location");

  // Any ID not on this account, real or not, gets the same 404.
  let scope = bs;
  if (business !== null) {
    const b = UUID_RE.test(business) ? bs.find((x) => same(x.id, business)) : undefined;
    if (!b) return businessNotFound();
    scope = [b];
  }
  const locs = scope.flatMap((b) => b.locations.map((l) => ({ ...l, business: b })));
  let target: (typeof locs)[number] | undefined;
  if (location !== null) {
    target = UUID_RE.test(location) ? locs.find((l) => same(l.id, location)) : undefined;
    if (!target) return businessNotFound();
  } else if (locs.length) {
    const counts = await waitingCounts(locs.map((l) => l.id));
    target = locs.reduce((best, l) => ((counts.get(l.id) ?? 0) > (counts.get(best.id) ?? 0) ? l : best));
  }
  if (!target) return noLocationsPage(scope[0], bs);

  if (ownNavigation(req)) {
    const s = await openInbox(session, target.id);
    if (s) return redirect("/inbox", { "Set-Cookie": sessionCookie(s.secret, s.expiresAt, inboxBaseUrl()) });
  }
  return openInboxPage(target.business, target, bs);
}
