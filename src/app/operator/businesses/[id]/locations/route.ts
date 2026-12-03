// Operator adds a location to a business (SPEC FR-1).
import { redirect } from "../../../../../inbox/http";
import { addLocation, getBusiness, parseLocationInput } from "../../../../../operator/businesses";
import {
  bizValues,
  businessPage,
  formFields,
  locValues,
  notFound,
  offboardedPage,
  requireOperator,
} from "../../../../../operator/http";
// Audit F-51-2: a time zone the database refuses is a field error, not a server error.
import { TIME_ZONE_ERROR, isRefusedTimeZone } from "../../../../../operator/businesses";

export async function POST(req: Request, ctx: RouteContext<"/operator/businesses/[id]/locations">) {
  return requireOperator(req, async (session) => {
    const { id } = await ctx.params;
    const b = await getBusiness(id);
    if (!b) return notFound();
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const f = await formFields(req);
    const input = parseLocationInput(f);
    if (!input.ok)
      return businessPage(b, bizValues(b), { newLocation: locValues(null, f), newLocationErrors: input.errors });
    let added;
    try {
      added = await addLocation(session, id, input.value);
    } catch (e) {
      if (!isRefusedTimeZone(e)) throw e;
      return businessPage(b, bizValues(b), {
        newLocation: locValues(null, f),
        newLocationErrors: { timezone: TIME_ZONE_ERROR },
      });
    }
    if (!added) return notFound();
    return redirect(`/operator/businesses/${id}?saved=location`);
  });
}
