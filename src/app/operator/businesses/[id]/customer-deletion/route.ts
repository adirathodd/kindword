// The operator deletes one customer who asked (SPEC FR-20; see src/operator/customerDeletion.ts): find, check, confirm.
// Offered for a business of any status, including an offboarded one, which is otherwise read-only (D-22).
import { getBusiness } from "../../../../../operator/businesses";
import {
  deleteCustomerOnRequest,
  deletionValues,
  findCustomer,
  parseDeletionInput,
} from "../../../../../operator/customerDeletion";
import { confirmDeletionPage, findCustomerPage } from "../../../../../operator/customerDeletionPage";
import { formFields, notFound, requireOperator } from "../../../../../operator/http";
import { redirect } from "../../../../../ui/page";

type Ctx = RouteContext<"/operator/businesses/[id]/customer-deletion">;

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const b = await getBusiness((await ctx.params).id);
    if (!b) return notFound();
    return findCustomerPage(b, { done: new URL(req.url).searchParams.get("done") === "1" });
  });
}

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const b = await getBusiness((await ctx.params).id);
    if (!b) return notFound();
    const f = await formFields(req);
    const parsed = parseDeletionInput(f);
    if (!parsed.ok) return findCustomerPage(b, { values: deletionValues(f), errors: parsed.errors });
    const found = () => findCustomer(b.id, parsed.value);
    if (f.get("step") !== "delete") return confirmDeletionPage(b, parsed.value, await found());
    if (f.get("confirm") !== "yes") return confirmDeletionPage(b, parsed.value, await found(), "needs_confirmation");
    const r = await deleteCustomerOnRequest(session, b.id, parsed.value, f.all("shown"));
    // Redirect after the delete, so a reload repeats nothing. The address stays out of the URL.
    if (r.ok) return redirect(`/operator/businesses/${b.id}/customer-deletion?done=1`);
    if (r.reason === "no_business") return notFound();
    if (r.reason === "changed") return confirmDeletionPage(b, parsed.value, await found(), "changed");
    return findCustomerPage(b, {
      values: deletionValues(f),
      status: 409,
      error: "This business has no location yet, so it has no customers to delete.",
    });
  });
}
