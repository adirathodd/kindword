// A copy of an offboarded business's customer data as a CSV file, for the operator to give to the business when it asks
// (SPEC FR-20 "delete or export customer data on request"). Run it before deleting (./customerData.ts): afterwards
// nothing is left to export.
//
// In the file: what the business gave us about its customers (name, phone, email, language, consent fields, visits) and
// what we did with it (request, reminder, link click, opt-outs at that location). One row per visit, so a customer with
// two visits has two rows. Times are the location's own, with its time zone beside them.
// Left out: reviews and reply drafts (Google content under the 30-day limit, not customer data from the business),
// internal IDs, and platform-wide opt-outs, which can come from another client's customers.
//
// The file holds phone numbers and emails, so it is only ever the response to the operator's own form post: never stored,
// emailed, cached or logged. The audit row carries counts only (FR-19) and is written before the file is returned.
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import Papa from "papaparse";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, customers, locations, reviewRequests, suppressionList, visits } from "../db/schema";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";

export const EXPORT_COLUMNS = [
  "location",
  "name",
  "phone",
  "email",
  "language",
  "consent_method",
  "consent_wording_version",
  "consent_time",
  "evidence_ref",
  "texts_opted_out",
  "emails_opted_out",
  "visit_time",
  "request_sent",
  "reminder_sent",
  "link_clicked",
  "time_zone",
] as const;

export type ExportCustomerDataResult =
  | { ok: true; csv: string; customers: number }
  // no_customers: none are stored (never imported, or already deleted).
  | { ok: false; reason: "no_business" | "not_offboarded" | "needs_confirmation" | "no_customers" };

// "2026-12-15 14:05" on the location's clock: a form our own import reads back (src/intake/normalize.ts).
// One formatter per zone: making one is slow, and a large file has tens of thousands of times.
const formatters = new Map<string, Intl.DateTimeFormat>();
function localTime(d: Date | null, timeZone: string) {
  if (!d) return "";
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short" });
    formatters.set(timeZone, f);
  }
  return f.format(d);
}

// A spreadsheet runs a cell that starts like a formula, and names come from outside, so such cells get a leading
// apostrophe. Phone numbers ("+1…", digits only) are safe and stay as they are.
const FORMULA = /^(?!\+\d+$)\s*[=+\-@\t\r]/;

export async function exportCustomerData(
  session: OperatorSession,
  businessId: string,
  opts: { confirmed: boolean; now?: Date },
  db: Db = defaultDb,
): Promise<ExportCustomerDataResult> {
  if (!UUID_RE.test(businessId)) return { ok: false, reason: "no_business" };
  if (!opts.confirmed) return { ok: false, reason: "needs_confirmation" };
  return db.transaction(async (tx): Promise<ExportCustomerDataResult> => {
    const [b] = await tx
      .select({ status: businesses.status })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("share");
    if (!b) return { ok: false, reason: "no_business" };
    if (b.status !== "offboarded") return { ok: false, reason: "not_offboarded" };

    const firstSent = (attempt: number) =>
      sql<Date | null>`min(${reviewRequests.sentAt}) filter (where ${and(
        eq(reviewRequests.status, "sent"),
        eq(reviewRequests.attempt, attempt),
      )})`.mapWith(reviewRequests.sentAt);
    const requests = tx
      .select({
        visitId: reviewRequests.visitId,
        requestSent: firstSent(1).as("request_sent"),
        reminderSent: firstSent(2).as("reminder_sent"),
        clicked: sql<Date | null>`min(${reviewRequests.clickedAt})`.mapWith(reviewRequests.clickedAt).as("clicked"),
      })
      .from(reviewRequests)
      .groupBy(reviewRequests.visitId)
      .as("requests");
    const rows = await tx
      .select({
        customer: customers,
        location: locations.name,
        timeZone: locations.timezone,
        visitAt: visits.visitAt,
        requestSent: requests.requestSent,
        reminderSent: requests.reminderSent,
        clicked: requests.clicked,
      })
      .from(customers)
      .innerJoin(locations, eq(locations.id, customers.locationId))
      .leftJoin(visits, eq(visits.customerId, customers.id))
      .leftJoin(requests, eq(requests.visitId, visits.id))
      .where(eq(customers.businessId, businessId))
      .orderBy(asc(locations.name), asc(locations.id), asc(customers.name), asc(customers.id), asc(visits.visitAt));
    if (!rows.length) return { ok: false, reason: "no_customers" };

    // Read from the suppression list, not customers.opted_out_at, which does not say which channel was opted out.
    const optOuts = new Map(
      (
        await tx
          .select({
            locationId: suppressionList.locationId,
            channel: suppressionList.channel,
            address: suppressionList.address,
            at: suppressionList.createdAt,
          })
          .from(suppressionList)
          .innerJoin(locations, eq(locations.id, suppressionList.locationId))
          .where(and(eq(locations.businessId, businessId), isNotNull(suppressionList.locationId)))
      ).map((o) => [`${o.locationId}|${o.channel}|${o.address}`, o.at]),
    );

    const csv = Papa.unparse(
      {
        fields: [...EXPORT_COLUMNS],
        data: rows.map((r) => {
          const c = r.customer;
          const time = (d: Date | null) => localTime(d, r.timeZone);
          const optedOut = (channel: "sms" | "email", address: string | null) =>
            time((address && optOuts.get(`${c.locationId}|${channel}|${address}`)) || null);
          const row: Record<(typeof EXPORT_COLUMNS)[number], string> = {
            location: r.location,
            name: c.name ?? "",
            phone: c.normalizedPhone ?? "",
            email: c.email ?? "",
            language: c.language ?? "",
            consent_method: c.consentMethod ?? "",
            consent_wording_version: c.consentWordingVersion ?? "",
            consent_time: time(c.consentAt),
            evidence_ref: c.consentEvidenceRef ?? "",
            texts_opted_out: optedOut("sms", c.normalizedPhone),
            emails_opted_out: optedOut("email", c.normalizedEmail),
            visit_time: time(r.visitAt),
            request_sent: time(r.requestSent),
            reminder_sent: time(r.reminderSent),
            link_clicked: time(r.clicked),
            time_zone: r.timeZone,
          };
          return EXPORT_COLUMNS.map((k) => row[k]);
        }),
      },
      { escapeFormulae: FORMULA },
    );
    const n = new Set(rows.map((r) => r.customer.id)).size;
    await tx.insert(auditLog).values({
      entity: "business",
      entityId: businessId,
      action: "customer_data_exported",
      actor: `operator_session:${session.sessionId}`,
      detail: `customers=${n};rows=${rows.length}`,
      at: opts.now ?? new Date(),
    });
    return { ok: true, csv, customers: n };
  });
}
