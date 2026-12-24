// One business (SPEC FR-1): edit its details, its locations, and add locations (a self-serve sign-up has none).
import { redirect } from "../../../../ui/page";
import {
  getBusiness,
  OWNER_EMAIL_REF_NEEDED,
  OwnerEmailReferenceNeeded,
  parseBusinessInput,
  updateBusiness,
} from "../../../../operator/businesses";
import {
  bizValues,
  businessPage,
  formFields,
  notFound,
  offboardedPage,
  requireOperator,
} from "../../../../operator/http";
import { savedNotice } from "../../../../operator/fields";
import { repliesWaiting } from "../../../../operator/manualPosts";
import { customerDataSummary } from "../../../../operator/customerData";

export async function GET(req: Request, ctx: RouteContext<"/operator/businesses/[id]">) {
  return requireOperator(req, async () => {
    const { id } = await ctx.params;
    const b = await getBusiness(id);
    if (!b) return notFound();
    if (b.status === "offboarded") {
      const d = await customerDataSummary(id);
      if (d) Object.assign(b, { customerData: { customers: d.customers } });
    }
    return businessPage(b, bizValues(b), {
      notice: savedNotice(new URL(req.url).searchParams.get("saved")),
      repliesWaiting: await repliesWaiting(id),
    });
  });
}

export async function POST(req: Request, ctx: RouteContext<"/operator/businesses/[id]">) {
  return requireOperator(req, async (session) => {
    const { id } = await ctx.params;
    const b = await getBusiness(id);
    if (!b) return notFound();
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const f = await formFields(req);
    const input = parseBusinessInput(f);
    if (!input.ok) return businessPage(b, bizValues(null, f), { businessErrors: input.errors });
    try {
      if (!(await updateBusiness(session, id, input.value))) return notFound();
    } catch (err) {
      if (!(err instanceof OwnerEmailReferenceNeeded)) throw err;
      return businessPage(b, bizValues(null, f), {
        businessErrors: { ownerEmailAuthorizationRef: OWNER_EMAIL_REF_NEEDED },
      });
    }
    return redirect(`/operator/businesses/${id}?saved=business`);
  });
}
