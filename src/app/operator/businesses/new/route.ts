// Operator creates a business and its first location (SPEC FR-1, Flow 1 step 1). It starts in onboarding.
import { redirect } from "../../../../ui/page";
import {
  createBusinessWithLocation,
  OWNER_EMAIL_REF_NEEDED,
  OwnerEmailReferenceNeeded,
  parseBusinessInput,
  parseLocationInput,
} from "../../../../operator/businesses";
import { bizValues, formFields, locValues, newBusinessPage, requireOperator } from "../../../../operator/http";
// Audit F-51-2: a time zone the database refuses is a field error, not a server error.
import { TIME_ZONE_ERROR, isRefusedTimeZone } from "../../../../operator/businesses";
import { prefixed } from "../../../../operator/fields";

export async function GET(req: Request) {
  return requireOperator(req, async () => newBusinessPage(bizValues(), locValues()));
}

export async function POST(req: Request) {
  return requireOperator(req, async (session) => {
    const f = await formFields(req);
    const lf = prefixed(f, "location.");
    const b = parseBusinessInput(f);
    const l = parseLocationInput(lf);
    if (!b.ok || !l.ok)
      return newBusinessPage(bizValues(null, f), locValues(null, lf), {
        business: b.ok ? undefined : b.errors,
        location: l.ok ? undefined : l.errors,
      });
    let r;
    try {
      r = await createBusinessWithLocation(session, b.value, l.value);
    } catch (e) {
      if (e instanceof OwnerEmailReferenceNeeded)
        return newBusinessPage(bizValues(null, f), locValues(null, lf), {
          business: { ownerEmailAuthorizationRef: OWNER_EMAIL_REF_NEEDED },
        });
      if (!isRefusedTimeZone(e)) throw e;
      return newBusinessPage(bizValues(null, f), locValues(null, lf), { location: { timezone: TIME_ZONE_ERROR } });
    }
    return redirect(`/operator/businesses/${r.businessId}?saved=created`);
  });
}
