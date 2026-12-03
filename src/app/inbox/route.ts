// Owner approval inbox page (SPEC FR-13): every draft awaiting approval for the session's location, approved replies
// waiting to post, and replies posted in the last 30 days. The location comes only from the session cookie;
// ?location= (from owner emails) only checks it, and a mismatch gets a page to open that location instead.
import { businessesForAccount } from "../../accounts/accounts";
import { getOwnerSession } from "../../inbox/auth";
import { inboxContext, listInbox, waitingCounts } from "../../inbox/inbox";
import { SESSION_COOKIE, inboxPage, otherLocationPage, signedOutPage, type InboxView } from "../../inbox/http";
import { UUID_RE, readCookie } from "../../web/request";

export async function GET(req: Request) {
  const session = await getOwnerSession(readCookie(req, SESSION_COOKIE));
  if (!session) return signedOutPage();
  const params = new URL(req.url).searchParams;
  const location = params.get("location");
  if (location && UUID_RE.test(location) && location.toLowerCase() !== session.locationId.toLowerCase())
    return otherLocationPage(location);
  const notice = params.get("done");
  // ?tab= picks the list and ?d= the open draft; both only choose among this session's own drafts.
  const tab = params.get("tab");
  const d = params.get("d");
  const view: InboxView = {
    tab: tab === "approved" || tab === "posted" ? tab : "waiting",
    draftId: d && UUID_RE.test(d) ? d.toLowerCase() : null,
  };
  const [inbox, ctx] = await Promise.all([listInbox(session), inboxContext(session)]);
  // An inbox tied to a login gets the business switcher: the login's businesses and locations with waiting counts.
  const businesses = ctx?.accountId ? await businessesForAccount(ctx.accountId) : [];
  const counts = await waitingCounts(businesses.flatMap((b) => b.locations.map((l) => l.id)));
  const sw = businesses.length ? { businesses, counts, locationId: session.locationId } : null;
  return inboxPage(inbox, notice, ctx, view, sw);
}
