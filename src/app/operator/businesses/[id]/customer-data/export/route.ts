// Operator downloads an offboarded business's customer data as a CSV file, at the business's request (SPEC FR-20; see
// src/operator/customerExport.ts). A form post, not a link: it is same-origin only, confirmed and audited, and
// records when the business asked and who asked. A business
// that is not offboarded is refused (409).
import { PAGE_HEADERS, redirect } from "../../../../../../ui/page";
import { getBusiness } from "../../../../../../operator/businesses";
import { customerDataSummary } from "../../../../../../operator/customerData";
import { CUSTOMER_DATA_ERRORS } from "../../../../../../operator/customerDataSection";
import { exportCustomerData, parseDataRequest } from "../../../../../../operator/customerExport";
import { bizValues, businessPage, formFields, notFound, requireOperator } from "../../../../../../operator/http";

const withStatus = (res: Response, status: number) => new Response(res.body, { status, headers: res.headers });

export async function POST(req: Request, ctx: RouteContext<"/operator/businesses/[id]/customer-data/export">) {
  return requireOperator(req, async (session) => {
    const { id } = await ctx.params;
    const f = await formFields(req);
    const now = new Date();
    const input = parseDataRequest(f, CUSTOMER_DATA_ERRORS.export_confirm, now);
    const r = input.ok ? await exportCustomerData(session, id, input.value, undefined, now) : null;
    if (r?.ok)
      // The byte order mark makes Excel read accented names correctly. No business name in the file name.
      return new Response(`﻿${r.csv}`, {
        headers: {
          ...PAGE_HEADERS,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="customer-data-${now.toISOString().slice(0, 10)}.csv"`,
        },
      });
    const b = await getBusiness(id);
    const d = b && (await customerDataSummary(id));
    if (!b || !d) return notFound();
    // Nothing stored: the page says so.
    if (b.status === "offboarded" && !d.customers) return redirect(`/operator/businesses/${id}#customer-data`);
    if (b.status === "offboarded" && (!input.ok || r?.reason === "not_ready")) {
      const errors = input.ok
        ? { form: "The request can't be recorded yet, so no file was made. Try again in a few minutes." }
        : input.errors;
      const values = { requestedOn: f.get("requestedOn"), requestedBy: f.get("requestedBy") };
      return withStatus(
        businessPage({ ...b, customerData: { ...d, export: { values, errors } } }, bizValues(b)),
        input.ok ? 503 : 400,
      );
    }
    return withStatus(businessPage(b, bizValues(b)), 409);
  });
}
