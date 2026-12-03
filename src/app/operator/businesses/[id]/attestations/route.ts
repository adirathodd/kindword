// Operator records the owner's signed consent attestation for a business (SPEC Flow 1 step 2, FR-3). A CSV upload
// names the attestation that covers its list.
import { addAttestation, attestationValues, parseAttestationInput } from "../../../../../operator/intake";
import { getBusiness } from "../../../../../operator/businesses";
import {
  bizValues,
  businessPage,
  formFields,
  notFound,
  offboardedPage,
  requireOperator,
  seeOther,
} from "../../../../../operator/http";

export async function POST(req: Request, ctx: RouteContext<"/operator/businesses/[id]/attestations">) {
  return requireOperator(req, async (session) => {
    const { id } = await ctx.params;
    const b = await getBusiness(id);
    if (!b) return notFound();
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const f = await formFields(req);
    const input = parseAttestationInput(f);
    if (!input.ok)
      return businessPage(b, bizValues(b), { attestation: { values: attestationValues(f), errors: input.errors } });
    if (!(await addAttestation(session, id, input.value))) {
      // Offboarded (or deleted) between the read above and the locked insert.
      const now = await getBusiness(id);
      return now ? offboardedPage(now, bizValues(now)) : notFound();
    }
    return seeOther(`/operator/businesses/${id}?saved=attestation`);
  });
}
