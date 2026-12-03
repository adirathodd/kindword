// Operator pastes a Google review by hand for a location the poll does not read (SPEC FR-11 fallback; see
// src/operator/manualReviews.ts). A location of another business is not found.
import { redirect } from "../../../../../../../ui/page";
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

// The Postgres error code only (e.g. 22021), found on the error or its cause; never the message, which quotes values.
function pgCode(e: unknown) {
  for (let x: unknown = e, i = 0; x instanceof Error && i < 4; x = x.cause, i++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return "unknown";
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
    // A database error quotes the query's values (review text, reviewer name); rethrow one that does not, so the
    // runtime log never carries them (CLAUDE.md, audit F-159-1).
    const r = await pasteReview(session, id, locationId, input.value).catch((e: unknown) => {
      throw new Error(`manual review paste failed (${pgCode(e)})`);
    });
    if (r.ok)
      return redirect(
        `/operator/businesses/${id}/locations/${locationId}/reviews?saved=${r.paused ? "reviewPaused" : "review"}`,
      );
    if (r.reason === "not_found") return notFound();
    // Re-read: the business may have been offboarded or connected since the first check.
    const now = (await manualReviewTarget(id, locationId)) ?? t;
    if (r.reason === "duplicate") return manualReviewPage(now, { formError: "duplicate" });
    return manualReviewPage(now, { formError: r.reason, status: 409 });
  });
}
