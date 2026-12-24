// Operator switches a business to live, pauses or resumes it, or offboards it (SPEC Flow 1 step 5, FR-20). The rules
// are in src/operator/status.ts.
import { redirect } from "../../../../../ui/page";
import { getBusiness } from "../../../../../operator/businesses";
import {
  bizValues,
  businessPage,
  formFields,
  notFound,
  offboardedPage,
  requireOperator,
} from "../../../../../operator/http";
import { changeBusinessStatus } from "../../../../../operator/status";
import type { StatusErrors } from "../../../../../operator/statusSection";

const ERRORS: Record<"stale" | "not_allowed" | "needs_confirmation" | "needs_attestation", [StatusErrors, number]> = {
  stale: [{ form: "This business's status changed after the page loaded. Check it and try again." }, 409],
  not_allowed: [{ form: "That status change is not possible from here." }, 400],
  needs_confirmation: [{ confirm: "Tick the box to confirm before offboarding." }, 400],
  needs_attestation: [
    {
      form: "A location has a texting number, but this business has no consent attestation. Record the owner's signed attestation first, or remove the texting number to send by email only.",
    },
    400,
  ],
};

export async function POST(req: Request, ctx: RouteContext<"/operator/businesses/[id]/status">) {
  return requireOperator(req, async (session) => {
    const { id } = await ctx.params;
    const b = await getBusiness(id);
    if (!b) return notFound();
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const f = await formFields(req);
    const r = await changeBusinessStatus(session, id, {
      from: f.get("from"),
      to: f.get("to"),
      confirmed: f.get("confirm") === "yes",
    });
    if (r.ok) return redirect(`/operator/businesses/${id}?saved=${r.to}`);
    if (r.reason === "no_business") return notFound();
    // Show the business as it is now, so a stale page is replaced by the current status.
    const now = await getBusiness(id);
    if (!now) return notFound();
    // A double click: the first post already made this change, so show it as done (it was applied once).
    if (r.reason === "stale" && now.status === f.get("to"))
      return redirect(`/operator/businesses/${id}?saved=${now.status}`);
    if (now.status === "offboarded") return offboardedPage(now, bizValues(now));
    const [statusErrors, status] = ERRORS[r.reason];
    return businessPage(now, bizValues(now), { statusErrors, status });
  });
}
