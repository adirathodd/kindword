// Owner decision on one draft (SPEC FR-14): approve, approve anyway (flagged), edit and approve, or reject. The draft
// must belong to the session's location; the location never comes from the request.
import { getOwnerSession, inboxBaseUrl } from "../../../../inbox/auth";
import { decide, type Decision } from "../../../../inbox/inbox";
import { SESSION_COOKIE, notAllowedPage, signedOutPage } from "../../../../inbox/http";
import { UUID_RE, readCookie, sameOrigin } from "../../../../web/request";
import { messagePage, redirect } from "../../../../ui/page";

// The inbox sends the reply box with Approve: what is in it is approved (an edit when it changed, see decide).
function parse(form: FormData): Decision | null {
  const text = form.get("text");
  const confirmed = form.get("confirm") === "yes";
  switch (form.get("action")) {
    case "approve":
      return typeof text === "string" ? { action: "edit", text } : { action: "approve" };
    case "approve_anyway":
      return typeof text === "string" ? { action: "edit", text, confirmed } : { action: "approve_anyway", confirmed };
    case "edit": {
      const text = form.get("text");
      return typeof text === "string" ? { action: "edit", text } : null;
    }
    case "reject":
      return { action: "reject" };
    default:
      return null;
  }
}

export async function POST(req: Request, ctx: RouteContext<"/inbox/drafts/[id]">) {
  if (!sameOrigin(req, inboxBaseUrl())) return notAllowedPage("Please use your inbox page.");
  const session = await getOwnerSession(readCookie(req, SESSION_COOKIE));
  if (!session) return signedOutPage();
  const decision = parse(await req.formData().catch(() => new FormData()));
  if (!decision)
    return messagePage(
      400,
      "Something went wrong",
      "That action did not come through. Go back to your inbox and try again.",
      {
        action: ["/inbox", "Back to your inbox"],
      },
    );
  const { id } = await ctx.params;
  const result = await decide(session, id, decision);
  // Done: /inbox opens the next waiting draft. Not done: the same draft stays open.
  if (result.ok) return redirect(`/inbox?done=${result.status}`);
  return redirect(`/inbox?done=${result.reason}${UUID_RE.test(id) && result.reason !== "not_found" ? `&d=${id}` : ""}`);
}
