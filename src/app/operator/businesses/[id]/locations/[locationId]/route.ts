// Operator edits one location of a business (SPEC FR-1). A location of another business is not found.
import { redirect } from "../../../../../../inbox/http";
import { getBusiness, parseLocationInput, updateLocation } from "../../../../../../operator/businesses";
import {
  bizValues,
  businessPage,
  formFields,
  locValues,
  notFound,
  offboardedPage,
  requireOperator,
} from "../../../../../../operator/http";
// Audit F-51-2: a time zone the database refuses is a field error, not a server error.
import { TIME_ZONE_ERROR, isRefusedTimeZone } from "../../../../../../operator/businesses";

export async function POST(req: Request, ctx: RouteContext<"/operator/businesses/[id]/locations/[locationId]">) {
  return requireOperator(req, async (session) => {
    const { id, locationId } = await ctx.params;
    const b = await getBusiness(id);
    if (!b || !b.locations.some((l) => l.id === locationId)) return notFound();
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const f = await formFields(req);
    const input = parseLocationInput(f);
    if (!input.ok)
      return businessPage(b, bizValues(b), {
        editing: { id: locationId, values: locValues(null, f), errors: input.errors },
      });
    let saved;
    try {
      saved = await updateLocation(session, id, locationId, input.value);
    } catch (e) {
      if (!isRefusedTimeZone(e)) throw e;
      return businessPage(b, bizValues(b), {
        editing: { id: locationId, values: locValues(null, f), errors: { timezone: TIME_ZONE_ERROR } },
      });
    }
    if (!saved) return notFound();
    return redirect(`/operator/businesses/${id}?saved=location`);
  });
}
