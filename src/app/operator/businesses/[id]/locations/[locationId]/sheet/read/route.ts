// Operator reads a location's Google Sheet once, now, to see each row's result (SPEC FR-2a; the same pollSheet and
// row rules as the 15-minute sheet-intake job). The page shows row numbers and reasons only.
import { getBusiness } from "../../../../../../../../operator/businesses";
import { bizValues, notFound, offboardedPage, requireOperator } from "../../../../../../../../operator/http";
import { readSheetNow, sheetTarget, sheetValues } from "../../../../../../../../operator/sheetSource";
import {
  READ_ERRORS,
  sheetPage,
  sheetReadResultPage,
  sheetsErrorMessage,
} from "../../../../../../../../operator/sheetSourcePage";
import { serviceAccountEmail, sheetReaderFromEnv } from "../../../../../../../../operator/sheetReader";

type Ctx = RouteContext<"/operator/businesses/[id]/locations/[locationId]/sheet/read">;

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const { id, locationId } = await ctx.params;
    const b = await getBusiness(id);
    const before = b && (await sheetTarget(id, locationId));
    if (!b || !before) return notFound();
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const reader = sheetReaderFromEnv();
    const r = !before.source
      ? ({ ok: false, error: "no_source" } as const)
      : reader
        ? await readSheetNow(session, id, locationId, reader)
        : ({ ok: false, error: "sheets_error", code: "not_set_up" } as const);
    // Re-read for the page: the read may have moved last_read_at.
    const t = await sheetTarget(id, locationId);
    if (!t) return notFound();
    if (r.ok) return sheetReadResultPage(t, r.rows);
    if (r.error === "not_found") return notFound();
    if (r.error === "business_offboarded") {
      const now = await getBusiness(id);
      return now ? offboardedPage(now, bizValues(now)) : notFound();
    }
    const message =
      r.error === "sheets_error"
        ? sheetsErrorMessage(r.code)
        : r.error === "missing_columns"
          ? READ_ERRORS.missing_columns(r.columns)
          : r.error === "row_failed"
            ? READ_ERRORS.row_failed(r.row)
            : READ_ERRORS[r.error];
    const status = r.error === "row_failed" ? 500 : r.error === "sheets_error" ? 502 : 409;
    return sheetPage(t, b.attestations, {
      serviceAccount: serviceAccountEmail(),
      values: sheetValues(null, t.source),
      readError: message,
      status,
    });
  });
}
