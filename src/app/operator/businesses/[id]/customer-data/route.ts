// Operator deletes an offboarded business's customer data now, at the business's request (SPEC FR-20; see
// src/operator/customerData.ts). A business that is not offboarded is refused (409) and nothing is deleted.
import { redirect } from "../../../../../inbox/http";
import { getBusiness } from "../../../../../operator/businesses";
import { customerDataSummary, deleteCustomerDataOnRequest } from "../../../../../operator/customerData";
import { CUSTOMER_DATA_ERRORS } from "../../../../../operator/customerDataSection";
import { bizValues, businessPage, formFields, notFound, requireOperator } from "../../../../../operator/http";

const withStatus = (res: Response, status: number) => new Response(res.body, { status, headers: res.headers });

export async function POST(req: Request, ctx: RouteContext<"/operator/businesses/[id]/customer-data">) {
  return requireOperator(req, async (session) => {
    const { id } = await ctx.params;
    const f = await formFields(req);
    const r = await deleteCustomerDataOnRequest(session, id, { confirmed: f.get("confirm") === "yes" });
    // Back to the business page, which now says no customer data is stored. A second submit lands there too.
    if (r.ok) return redirect(`/operator/businesses/${id}#customer-data`);
    const b = await getBusiness(id);
    const d = b && (await customerDataSummary(id));
    if (!b || !d) return notFound();
    // Nothing left to delete (another tab already did it): the page says so; the missing box does not matter.
    if (b.status === "offboarded" && !d.customers) return redirect(`/operator/businesses/${id}#customer-data`);
    if (r.reason === "needs_confirmation" && b.status === "offboarded") {
      const error = CUSTOMER_DATA_ERRORS.needs_confirmation;
      return withStatus(businessPage({ ...b, customerData: { customers: d.customers, error } }, bizValues(b)), 400);
    }
    // Not offboarded: the business page as it is, and nothing deleted.
    return withStatus(businessPage(b, bizValues(b)), 409);
  });
}
