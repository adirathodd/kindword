// Operator pastes a Google review by hand for a location the poll does not read (SPEC FR-11 fallback; see
// src/operator/manualReviews.ts). A location of another business is not found.
import { redirect } from "../../../../../../../inbox/http";
import { formFields, notFound, requireOperator } from "../../../../../../../operator/http";
import { manualReviewTarget, parseManualReview, pasteReview } from "../../../../../../../operator/manualReviews";
import { manualReviewNotice, manualReviewPage } from "../../../../../../../operator/manualReviewsPage";

type Ctx = RouteContext<"/operator/businesses/[id]/locations/[locationId]/reviews">;

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const { id, locationId } = await ctx.params;
    const t = await manualReviewTarget(id, locationId);
    if (!t) return notFound();
    return manualReviewPage(t, { notice: manualReviewNotice(new URL(req.url).searchParams.get("saved")) });
  });
}

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const { id, locationId } = await ctx.params;
    const t = await manualReviewTarget(id, locationId);
    if (!t) return notFound();
    if (t.status === "offboarded" || t.polled) return manualReviewPage(t, { status: 409 });
    const f = await formFields(req);
    const values = {
      rating: f.get("rating"),
      reviewerName: f.get("reviewerName"),
      text: f.get("text"),
      postedOn: f.get("postedOn"),
    };
    const input = parseManualReview(f);
    if (!input.ok) return manualReviewPage(t, { values, errors: input.errors });
    const r = await pasteReview(session, id, locationId, input.value);
    if (r.ok)
      return redirect(
        `/operator/businesses/${id}/locations/${locationId}/reviews?saved=${t.status === "paused" ? "reviewPaused" : "review"}`,
      );
    if (r.reason === "not_found") return notFound();
    // Re-read: the business may have been offboarded or connected since the first check.
    const now = (await manualReviewTarget(id, locationId)) ?? t;
    if (r.reason === "duplicate") return manualReviewPage(now, { formError: "duplicate" });
    return manualReviewPage(now, { formError: r.reason, status: 409 });
  });
}
