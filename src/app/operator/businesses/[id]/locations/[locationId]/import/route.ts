// Operator uploads a CSV of finished visits for one location (SPEC FR-2, FR-3, Flow 1 step 4). The row rules are
// importCsv's; the page shows row numbers and reasons only, never a name, phone number or email from the file.
import { getBusiness } from "../../../../../../../operator/businesses";
import {
  bizValues,
  importPage,
  importResultPage,
  notFound,
  offboardedPage,
  requireOperator,
  type ImportPageData,
} from "../../../../../../../operator/http";
import { parseUploadForm, uploadCsv, uploadValues } from "../../../../../../../operator/intake";

type Ctx = RouteContext<"/operator/businesses/[id]/locations/[locationId]/import">;

async function load(ctx: Ctx) {
  const { id, locationId } = await ctx.params;
  const b = await getBusiness(id);
  const location = b?.locations.find((l) => l.id === locationId);
  if (!b || !location) return null;
  const data: ImportPageData = {
    businessId: b.id,
    businessName: b.name,
    location: { id: location.id, name: location.name },
    status: b.status,
    attestations: b.attestations,
  };
  return { b, data };
}

export async function GET(req: Request, ctx: Ctx) {
  return requireOperator(req, async () => {
    const found = await load(ctx);
    if (!found) return notFound();
    if (found.b.status === "offboarded") return offboardedPage(found.b, bizValues(found.b));
    return importPage(found.data);
  });
}

const FILE_ERRORS = {
  missing_columns: (cols: string[]) => `The file is missing these columns: ${cols.join(", ")}.`,
  malformed_csv: (row: number) =>
    `The file could not be read as a CSV (check row ${row}: quotes, commas and repeated column names). Nothing was imported.`,
  row_failed: (row: number | null) =>
    `The upload stopped at row ${row ?? "?"}. Rows before it were saved. Upload the same file again: rows already added are skipped.`,
};

export async function POST(req: Request, ctx: Ctx) {
  return requireOperator(req, async (session) => {
    const found = await load(ctx);
    if (!found) return notFound();
    const { b, data } = found;
    if (b.status === "offboarded") return offboardedPage(b, bizValues(b));
    const fd = await req.formData().catch(() => null);
    const values = uploadValues(fd);
    const parsed = await parseUploadForm(fd, b.attestations);
    if (!parsed.ok) return importPage(data, { values, errors: parsed.errors });
    const r = await uploadCsv(session, b.id, data.location.id, parsed.value);
    if (r.ok) return importResultPage(data, r.rows);
    switch (r.error) {
      case "no_location":
        return notFound();
      case "business_offboarded":
        return offboardedPage(b, bizValues(b));
      case "missing_columns":
        return importPage(data, { values, errors: { file: FILE_ERRORS.missing_columns(r.columns) } });
      case "malformed_csv":
        return importPage(data, { values, errors: { file: FILE_ERRORS.malformed_csv(r.row) } });
      case "row_failed":
        return importPage(data, { values, errors: { form: FILE_ERRORS.row_failed(r.row) }, status: 500 });
    }
  });
}
