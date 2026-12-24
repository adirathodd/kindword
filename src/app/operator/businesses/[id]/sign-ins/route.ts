// Operator signs everyone out of a business's inboxes and owner logins (SPEC Security, owner sign-in links and
// sessions). The rules are in src/operator/ownerSignIns.ts.
import { redirect } from "../../../../../ui/page";
import { notFound, requireOperator } from "../../../../../operator/http";
import { endOwnerSignIns } from "../../../../../operator/ownerSignIns";

export async function POST(req: Request, ctx: RouteContext<"/operator/businesses/[id]/sign-ins">) {
  return requireOperator(req, async (session) => {
    const { id } = await ctx.params;
    // A second submit finds nothing open and lands on the same page.
    if (!(await endOwnerSignIns(session, id))) return notFound();
    return redirect(`/operator/businesses/${id}?saved=signed-out`);
  });
}
