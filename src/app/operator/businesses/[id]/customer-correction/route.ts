// The operator corrects one customer's details for the customer who asked (SPEC FR-20, FR-23; see
// src/operator/customerCorrection.ts): find, pick the record, correct, confirm. Offered for a business of any status,
// including an offboarded one, which is otherwise read-only (D-22).
import { getBusiness } from "../../../../../operator/businesses";
import {
  correctCustomerOnRequest,
  correctionValues,
  findForCorrection,
  parseCorrection,
  type CorrectionErrors,
} from "../../../../../operator/customerCorrection";
import { correctionPage, findForCorrectionPage, pickRecordPage } from "../../../../../operator/customerCorrectionPage";
import { deletionValues, parseDeletionInput } from "../../../../../operator/customerDeletion";
import { formFields, notFound, requireOperator } from "../../../../../operator/http";
import { redirect } from "../../../../../ui/page";

type Ctx = RouteContext<"/operator/businesses/[id]/customer-correction">;

const REFUSED = {
  email_required: {
    email: "Enter an email address. One on file can be corrected here but not removed, and a record needs a contact.",
  },
  email_in_use: { email: "Another customer record at this location has this email. Records can't be merged." },
  email_deleted: { email: "The person with this email asked this business to delete their details." },
} satisfies Record<string, CorrectionErrors>;

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const b = await getBusiness((await ctx.params).id);
    if (!b) return notFound();
    return findForCorrectionPage(b, { done: new URL(req.url).searchParams.get("done") === "1" });
  });
}

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const b = await getBusiness((await ctx.params).id);
    if (!b) return notFound();
    const f = await formFields(req);
    const parsed = parseDeletionInput(f);
    if (!parsed.ok) return findForCorrectionPage(b, { values: deletionValues(f), errors: parsed.errors });
    const step = f.get("step");
    const record = f.get("record");
    const values = correctionValues(f);
    const correction = parseCorrection(values);
    if (step === "save" && f.get("confirm") === "yes" && correction.ok) {
      const r = await correctCustomerOnRequest(session, b.id, parsed.value, record, correction.value);
      // Redirect after the change, so a reload repeats nothing. The address stays out of the URL.
      if (r.ok) return redirect(`/operator/businesses/${b.id}/customer-correction?done=1`);
      if (r.reason === "no_business") return notFound();
      const matches = await findForCorrection(b.id, parsed.value);
      const m = matches.find((x) => x.id === record);
      if (r.reason === "changed" || !m) return pickRecordPage(b, parsed.value, matches, "changed");
      return correctionPage(b, parsed.value, m, { values, errors: REFUSED[r.reason] });
    }
    const matches = await findForCorrection(b.id, parsed.value);
    if (step === "save" || step === "edit") {
      if (!record) return pickRecordPage(b, parsed.value, matches, "unpicked");
      const m = matches.find((x) => x.id === record);
      if (!m) return pickRecordPage(b, parsed.value, matches, "changed");
      if (step === "edit") return correctionPage(b, parsed.value, m);
      if (!correction.ok) return correctionPage(b, parsed.value, m, { values, errors: correction.errors });
      return correctionPage(b, parsed.value, m, { values, confirm: "Tick the box to confirm." });
    }
    // One record needs no choice.
    if (matches.length === 1) return correctionPage(b, parsed.value, matches[0]);
    return pickRecordPage(b, parsed.value, matches);
  });
}
