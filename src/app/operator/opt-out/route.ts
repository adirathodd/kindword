// The operator records an opt-out a customer sent by email, by phone or through the business (SPEC FR-8; see
// src/operator/optOut.ts). ?business=<id> (from a business page) picks that business's location when it has only one.
import { formFields, requireOperator } from "../../../operator/http";
import { optOutLocations, optOutValues, parseOptOutInput, recordOptOut } from "../../../operator/optOut";
import { OPT_OUT_PATH, optOutPage } from "../../../operator/optOutPage";
import { redirect } from "../../../ui/page";

export async function GET(req: Request) {
  return requireOperator(req, async () => {
    const q = new URL(req.url).searchParams;
    const locations = await optOutLocations();
    const own = locations.filter((l) => l.businessId === q.get("business"));
    const done = q.get("done");
    return optOutPage(locations, {
      business: own[0],
      values: { ...optOutValues(), location: own.length === 1 && !done ? own[0].id : "" },
      done: done === "1" ? { phone: q.has("no-phone"), email: q.has("no-email") } : null,
    });
  });
}

export async function POST(req: Request) {
  return requireOperator(req, async (session) => {
    const f = await formFields(req);
    const parsed = parseOptOutInput(f);
    const again = async (errors: Parameters<typeof optOutPage>[1]) =>
      optOutPage(await optOutLocations(), { values: optOutValues(f), ...errors });
    if (!parsed.ok) return again({ errors: parsed.errors });
    const r = await recordOptOut(session, parsed.value);
    if (!r.ok)
      return again({ status: 409, errors: { location: "That business was deleted. Choose “They didn't say”." } });
    // Redirect after the write, so a reload repeats nothing. The address stays out of the URL.
    const { phone, email } = r.notOnFile;
    return redirect(`${OPT_OUT_PATH}?done=1${phone ? "&no-phone" : ""}${email ? "&no-email" : ""}`);
  });
}
