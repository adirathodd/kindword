// Owner approval inbox page (SPEC FR-13): every draft awaiting approval for the session's location, approved replies
// waiting to post, and replies posted in the last 30 days. The location comes only from the session cookie;
// ?location= (from owner emails) only checks it, and a mismatch gets a page to open that location instead.
import { getOwnerSession } from "../../inbox/auth";
import { inboxContext, listInbox } from "../../inbox/inbox";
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
  return inboxPage(inbox, notice, ctx, view);
}
