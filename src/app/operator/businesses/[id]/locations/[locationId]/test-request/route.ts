// Operator sends the owner a test review request by email (SPEC Flow 1 step 4; see src/operator/testRequest.ts). A
// location of another business is not found; an offboarded business is read-only.
import { getBusiness } from "../../../../../../../operator/businesses";
import { bizValues, formFields, notFound, offboardedPage, requireOperator } from "../../../../../../../operator/http";
import { sendTestRequest, testRequestTarget } from "../../../../../../../operator/testRequest";
import { testRequestPage } from "../../../../../../../operator/testRequestPage";
import { testRequestSenderFromEnv } from "../../../../../../../operator/testRequestSender";
import { redirect } from "../../../../../../../ui/page";

type Ctx = RouteContext<"/operator/businesses/[id]/locations/[locationId]/test-request">;

const offboarded = async (id: string) => {
  const b = await getBusiness(id);
  return b ? offboardedPage(b, bizValues(b)) : notFound();
};

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const { id, locationId } = await ctx.params;
    const t = await testRequestTarget(id, locationId);
    if (!t) return notFound();
    if (t.status === "offboarded") return offboarded(id);
    return testRequestPage(t, {
      ready: !!testRequestSenderFromEnv(),
      sent: new URL(req.url).searchParams.get("sent") === "1",
    });
  });
}

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const { id, locationId } = await ctx.params;
    const t = await testRequestTarget(id, locationId);
    if (!t) return notFound();
    if (t.status === "offboarded") return offboarded(id);
    const f = await formFields(req);
    const language = f.get("language");
    const sender = testRequestSenderFromEnv();
    if (!sender) return testRequestPage(t, { ready: false, error: "not_set_up" });
    const r = await sendTestRequest(session, id, locationId, { sendId: f.get("sendId"), language }, sender);
    // Redirect after a send, so reloading the page sends nothing.
    if (r.ok) return redirect(`/operator/businesses/${t.businessId}/locations/${t.location.id}/test-request?sent=1`);
    if (r.error === "not_found") return notFound();
    if (r.error === "offboarded") return offboarded(id);
    // Re-read: the owner email may have changed since the page was opened.
    return testRequestPage((await testRequestTarget(id, locationId)) ?? t, { ready: true, error: r.error, language });
  });
}
