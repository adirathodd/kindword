// Operator sets up the Google Sheet the sheet-intake job reads for one location (SPEC FR-2a; see
// src/operator/sheetSource.ts). A location of another business is not found; an offboarded business is read-only.
import { getBusiness } from "../../../../../../../operator/businesses";
import { bizValues, formFields, notFound, offboardedPage, requireOperator } from "../../../../../../../operator/http";
import { parseSheetForm, saveSheetSource, sheetTarget, sheetValues } from "../../../../../../../operator/sheetSource";
import { sheetNotice, sheetPage } from "../../../../../../../operator/sheetSourcePage";
import { serviceAccountEmail } from "../../../../../../../operator/sheetReader";
import { redirect } from "../../../../../../../ui/page";

type Ctx = RouteContext<"/operator/businesses/[id]/locations/[locationId]/sheet">;

async function load(ctx: Ctx) {
  const { id, locationId } = await ctx.params;
  const [b, t] = await Promise.all([getBusiness(id), sheetTarget(id, locationId)]);
  return b && t ? { b, t } : null;
}

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const found = await load(ctx);
    if (!found) return notFound();
    const { b, t } = found;
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const serviceAccount = serviceAccountEmail();
    const saved = new URL(req.url).searchParams.get("saved");
    return sheetPage(t, b.attestations, {
      serviceAccount,
      values: sheetValues(null, t.source),
      notice: sheetNotice(saved === "created" && !serviceAccount ? "createdNotSetUp" : saved),
    });
  });
}

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const found = await load(ctx);
    if (!found) return notFound();
    const { b, t } = found;
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const f = await formFields(req);
    const values = sheetValues(f);
    const page = (errors: Parameters<typeof sheetPage>[2]["errors"]) =>
      sheetPage(t, b.attestations, { serviceAccount: serviceAccountEmail(), values, errors });
    const input = parseSheetForm(f, b.attestations);
    if (!input.ok) return page(input.errors);
    const r = await saveSheetSource(session, b.id, t.location.id, input.value);
    if (r.ok) return redirect(`/operator/businesses/${b.id}/locations/${t.location.id}/sheet?saved=${r.change}`);
    if (r.reason === "attestation_invalid")
      return page({ attestationId: "Choose the consent attestation that covers the customers in this sheet." });
    // Offboarded (or deleted) between the read above and the locked save.
    const now = await getBusiness(b.id);
    return now ? offboardedPage(now, bizValues(now)) : notFound();
  });
}
