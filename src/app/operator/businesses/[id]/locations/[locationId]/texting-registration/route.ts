// The operator reads what the 10DLC campaign needs from a location (SPEC FR-23, Flow 1 step 2; see
// src/operator/textingRegistrationPage.ts). A location of another business is not found; an offboarded business shows
// its read-only page, because its public pages are gone.
import { loadProgram } from "../../../../../../../compliance/compliance";
import { inboxBaseUrl } from "../../../../../../../inbox/auth";
import { getBusiness } from "../../../../../../../operator/businesses";
import { bizValues, notFound, offboardedPage, requireOperator } from "../../../../../../../operator/http";
import { smsNumberTarget } from "../../../../../../../operator/smsNumber";
import { textingRegistrationPage } from "../../../../../../../operator/textingRegistrationPage";

type Ctx = RouteContext<"/operator/businesses/[id]/locations/[locationId]/texting-registration">;

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const { id, locationId } = await ctx.params;
    const t = await smsNumberTarget(id, locationId);
    if (!t) return notFound();
    const program = await loadProgram(locationId); // null once the business is offboarded
    if (program) return textingRegistrationPage(t, program, inboxBaseUrl());
    const b = await getBusiness(id);
    return b ? offboardedPage(b, bizValues(b)) : notFound();
  });
}
