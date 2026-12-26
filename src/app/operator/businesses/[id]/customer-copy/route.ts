// The operator downloads a copy of one customer's data for the customer who asked (SPEC FR-20, FR-23; see
// src/operator/customerCopy.ts): find, tick the records that are theirs, confirm. Offered for a business of any status,
// including an offboarded one, which is otherwise read-only (D-22).
import { getBusiness } from "../../../../../operator/businesses";
import { copyCustomerOnRequest, findForCopy } from "../../../../../operator/customerCopy";
import { copyPage, findForCopyPage } from "../../../../../operator/customerCopyPage";
import { deletionValues, parseDeletionInput } from "../../../../../operator/customerDeletion";
import { formFields, notFound, requireOperator } from "../../../../../operator/http";
import { PAGE_HEADERS } from "../../../../../ui/page";

type Ctx = RouteContext<"/operator/businesses/[id]/customer-copy">;

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const b = await getBusiness((await ctx.params).id);
    return b ? findForCopyPage(b) : notFound();
  });
}

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const b = await getBusiness((await ctx.params).id);
    if (!b) return notFound();
    const f = await formFields(req);
    const parsed = parseDeletionInput(f);
    if (!parsed.ok) return findForCopyPage(b, { values: deletionValues(f), errors: parsed.errors });
    const found = () => findForCopy(b.id, parsed.value);
    if (f.get("step") !== "download") return copyPage(b, parsed.value, await found());
    const include = f.all("include");
    if (f.get("confirm") !== "yes") return copyPage(b, parsed.value, await found(), "needs_confirmation", include);
    const r = await copyCustomerOnRequest(session, b.id, parsed.value, {
      shown: f.all("shown"),
      include,
      none: f.get("none") === "yes",
    });
    if (r.ok)
      // The byte order mark makes Excel read accented names correctly. No customer or business name in the file name.
      return new Response(`\uFEFF${r.csv}`, {
        headers: {
          ...PAGE_HEADERS,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="your-data-${new Date().toISOString().slice(0, 10)}.csv"`,
        },
      });
    if (r.reason === "no_business") return notFound();
    return copyPage(b, parsed.value, await found(), r.reason);
  });
}
