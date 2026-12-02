// Operator links a business in onboarding to an owner's existing login (SPEC Flow 1 step 1, D-14), with the reference
// to the written authorization naming that person as an approver (D-18).
import { redirect } from "../../../../../inbox/http";
import { getBusiness, linkExistingLogin } from "../../../../../operator/businesses";
import {
  bizValues,
  businessPage,
  formFields,
  notFound,
  offboardedPage,
  requireOperator,
  type LinkErrors,
} from "../../../../../operator/http";

const ERRORS: Record<string, LinkErrors> = {
  no_account: { email: "No Kindword login uses this email." },
  bad_authorization_ref: {
    authorizationRef: "Enter the document's reference: 1 to 200 characters on one line.",
  },
  not_onboarding: { form: "A login can be linked only while the business is in onboarding." },
};

export async function POST(req: Request, ctx: RouteContext<"/operator/businesses/[id]/logins">) {
  return requireOperator(req, async (session) => {
    const { id } = await ctx.params;
    const b = await getBusiness(id);
    if (!b) return notFound();
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const f = await formFields(req);
    const values = { email: f.get("email"), authorizationRef: f.get("authorizationRef") };
    const r = await linkExistingLogin(session, id, values);
    if (r.ok) return redirect(`/operator/businesses/${id}?saved=${r.alreadyLinked ? "loginAlready" : "login"}`);
    if (r.reason === "no_business") return notFound();
    return businessPage(b, bizValues(b), { link: { values, errors: ERRORS[r.reason] } });
  });
}
