// Operator sets the Twilio number one location texts from (SPEC FR-1, FR-6, FR-8; see src/operator/smsNumber.ts). A
// location of another business is not found; an offboarded business is read-only.
import { getBusiness } from "../../../../../../../operator/businesses";
import { bizValues, formFields, notFound, offboardedPage, requireOperator } from "../../../../../../../operator/http";
import { parseSmsNumber, saveSmsNumber, smsNumberTarget, twilioReady } from "../../../../../../../operator/smsNumber";
import { SMS_NUMBER_ERRORS, smsNumberNotice, smsNumberPage } from "../../../../../../../operator/smsNumberPage";
import { redirect } from "../../../../../../../ui/page";

type Ctx = RouteContext<"/operator/businesses/[id]/locations/[locationId]/sms-number">;

// The read-only page for a business that is, or just became, offboarded.
async function readOnly(id: string) {
  const b = await getBusiness(id);
  return b ? offboardedPage(b, bizValues(b)) : notFound();
}

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const { id, locationId } = await ctx.params;
    const t = await smsNumberTarget(id, locationId);
    if (!t) return notFound();
    if (t.status === "offboarded") return readOnly(id);
    return smsNumberPage(t, {
      twilioReady: twilioReady(),
      notice: smsNumberNotice(new URL(req.url).searchParams.get("saved")),
    });
  });
}

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const { id, locationId } = await ctx.params;
    const t = await smsNumberTarget(id, locationId);
    if (!t) return notFound();
    if (t.status === "offboarded") return readOnly(id);
    const f = await formFields(req);
    const value = f.get("smsNumber").slice(0, 100);
    const page = (error: string) => smsNumberPage(t, { twilioReady: twilioReady(), value, error });
    // A form without the field changes nothing; only an empty field clears the number.
    const parsed = f.all("smsNumber").length ? parseSmsNumber(f.get("smsNumber")) : undefined;
    if (parsed === undefined) return page(SMS_NUMBER_ERRORS.invalid);
    // Owner 2026-12-23: without Twilio, a saved number would leave requests waiting instead of going by email.
    if (parsed && !twilioReady()) return page(SMS_NUMBER_ERRORS.twilio_off);
    const r = await saveSmsNumber(session, id, locationId, parsed);
    if (r.ok) return redirect(`/operator/businesses/${id}/locations/${locationId}/sms-number?saved=${r.change}`);
    if (r.reason === "in_use") return page(SMS_NUMBER_ERRORS.in_use);
    if (r.reason === "needs_attestation") return page(SMS_NUMBER_ERRORS.needs_attestation);
    return r.reason === "offboarded" ? readOnly(id) : notFound();
  });
}
