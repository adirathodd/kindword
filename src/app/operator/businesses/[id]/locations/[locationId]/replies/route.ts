// Operator posts approved replies by hand for reviews nothing posts to automatically, and records each one (SPEC FR-15
// manual-posting fallback; see src/operator/manualPosts.ts). A location of another business is not found.
import { redirect } from "../../../../../../../ui/page";
import { formFields, notFound, requireOperator } from "../../../../../../../operator/http";
import { postingAuthorized, recordManualPost, repliesToPost } from "../../../../../../../operator/manualPosts";
import { manualPostNotice, manualPostsPage } from "../../../../../../../operator/manualPostsPage";
import { manualReviewTarget } from "../../../../../../../operator/manualReviews";

type Ctx = RouteContext<"/operator/businesses/[id]/locations/[locationId]/replies">;

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const { id, locationId } = await ctx.params;
    const t = await manualReviewTarget(id, locationId);
    if (!t) return notFound();
    return manualPostsPage(t, await repliesToPost(locationId), await postingAuthorized(id), {
      notice: manualPostNotice(new URL(req.url).searchParams.get("saved")),
    });
  });
}

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const { id, locationId } = await ctx.params;
    const f = await formFields(req);
    const draftId = f.get("draftId");
    const outcome = f.get("outcome");
    const chosen = outcome === "posted" || outcome === "answered";
    if (chosen) {
      const r = await recordManualPost(session, id, locationId, draftId, outcome);
      if (r.ok) return redirect(`/operator/businesses/${id}/locations/${locationId}/replies?saved=${outcome}`);
      if (r.reason === "not_found") return notFound();
      // Read after the refusal, so the page shows the business and the replies as they are now.
      const now = await manualReviewTarget(id, locationId);
      return now
        ? manualPostsPage(now, await repliesToPost(locationId), await postingAuthorized(id), { error: r.reason })
        : notFound();
    }
    const t = await manualReviewTarget(id, locationId);
    if (!t) return notFound();
    return manualPostsPage(t, await repliesToPost(locationId), await postingAuthorized(id), {
      error: "needs_outcome",
      errorDraftId: draftId,
    });
  });
}
