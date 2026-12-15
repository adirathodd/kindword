// The Google Sheets reader for the operator's "read now" (SPEC FR-2a), built from the same settings as the
// sheet-intake job (src/jobs/jobs.ts). null when they are missing or malformed; the setting names are not shown.
import { GoogleSheetsReader, googleSheetsConfigFromEnv } from "../intake/googleSheets";
import type { SheetReader } from "../intake/pollSheet";

const config = () => {
  try {
    return googleSheetsConfigFromEnv();
  } catch {
    return null;
  }
};

// Our service account's address, which the owner shares the sheet with as a viewer. Not a secret.
export const serviceAccountEmail = () => config()?.clientEmail ?? null;

export function sheetReaderFromEnv(): SheetReader | null {
  const c = config();
  return c ? new GoogleSheetsReader(c) : null;
}
