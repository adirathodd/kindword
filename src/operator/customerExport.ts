// A copy of an offboarded business's customer data as a CSV file, for the operator to give to the business when it asks
// (SPEC FR-20 "delete or export customer data on request"). Run it before deleting (./customerData.ts): afterwards
// nothing is left to export.
//
// In the file: what the business gave us about its customers (name, phone, email, language, consent fields, visits) and
// what we did with it (request, reminder, link click, opt-outs at that location). One row per visit, so a customer with
// two visits has two rows. Times are the location's own, with its time zone beside them.
// Left out: reviews and reply drafts (Google content under the 30-day limit, not customer data from the business),
// and internal IDs.
// Decided by the owner on 2026-12-23:
// - do_not_contact is "yes" for a customer who opted out at that location or platform-wide. A platform-wide opt-out can
//   come from another client's customers, so the file never says where or when it was made.
// - A request or reminder that may or may not have gone out says "unknown", never a time and never an empty cell.
// - The date of the business's request and who made it are recorded (customer_data_exports), with every copy.
//
// The file holds phone numbers and emails, so it is only ever the response to the operator's own form post: never stored,
// emailed, cached or logged. The audit row carries counts and the request date only, never the name
// (FR-19). It and the record of the request commit before the file is returned.
import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, ne, not, or, sql, type SQL } from "drizzle-orm";
import Papa from "papaparse";
import { db as defaultDb, type Db } from "../db/client";
import { cleanAuthorizationRef as cleanLine, isMissingTable } from "../accounts/accounts";
import {
  auditLog,
  businesses,
  customerDataExports,
  customers,
  locations,
  reviewRequests,
  suppressionList,
  visits,
} from "../db/schema";
import { BOUNCED_SOURCE, NOBODY_ASKED_SOURCES } from "../optout/deletionBlock";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import type { Fields } from "./businesses";
import { operatorToday } from "./fields";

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
  "do_not_contact",
  "visit_time",
  "request_sent",
  "reminder_sent",
  "link_clicked",
  "time_zone",
] as const;

// The business's request for a copy or a deletion: the calendar date it asked (YYYY-MM-DD) and who asked.
export type DataRequest = { requestedOn: string; requestedBy: string };
export type DataRequestErrors = Partial<Record<keyof DataRequest | "confirm" | "form", string>>;
export const REQUESTED_BY_MAX = 200;

export function parseDataRequest(
  f: Fields,
  confirmError: string,
  now = new Date(),
): { ok: true; value: DataRequest } | { ok: false; errors: DataRequestErrors } {
  const errors: DataRequestErrors = {};
  const requestedOn = f.get("requestedOn").trim();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(requestedOn) ? new Date(`${requestedOn}T00:00:00Z`) : null;
  // An impossible date such as 2026-02-30 is invalid or rolls over to another day.
  if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== requestedOn || requestedOn < "2000")
    errors.requestedOn = "Enter the date the business asked, as YYYY-MM-DD.";
  else if (requestedOn > operatorToday(now)) errors.requestedOn = "The date can't be in the future.";
  const requestedBy = cleanLine(f.get("requestedBy")); // plain text, 1 to 200 characters on one line
  if (!requestedBy) errors.requestedBy = `Enter who asked: 1 to ${REQUESTED_BY_MAX} characters on one line.`;
  if (f.get("confirm") !== "yes") errors.confirm = confirmError;
  if (!requestedBy || Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { requestedOn, requestedBy } };
}

export type ExportRecord = DataRequest & { exportedAt: Date };

// The copies downloaded so far, newest first. None before migration 0026 has run.
export async function listExports(businessId: string, db: Db = defaultDb): Promise<ExportRecord[]> {
  if (!UUID_RE.test(businessId)) return [];
  try {
    return await db
      .select({
        requestedOn: customerDataExports.requestedOn,
        requestedBy: customerDataExports.requestedBy,
        exportedAt: customerDataExports.exportedAt,
      })
      .from(customerDataExports)
      .where(eq(customerDataExports.businessId, businessId))
      .orderBy(desc(customerDataExports.exportedAt), desc(customerDataExports.id));
  } catch (e) {
    if (isMissingTable(e)) return [];
    throw e;
  }
}

export type ExportCustomerDataResult =
  | { ok: true; csv: string; customers: number }
  // no_customers: none are stored (never imported, or already deleted).
  // not_ready: the request cannot be recorded because migration 0026 has not run yet, so no file is given.
  | { ok: false; reason: "no_business" | "not_offboarded" | "no_customers" | "not_ready" };

// "2026-12-15 14:05" on the location's clock: a form our own import reads back (src/intake/normalize.ts).
// One formatter per zone: making one is slow, and a large file has tens of thousands of times.
const formatters = new Map<string, Intl.DateTimeFormat>();
export function localTime(d: Date | null, timeZone: string) {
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
export const FORMULA = /^(?!\+\d+$)\s*[=+\-@\t\r]/;

export async function exportCustomerData(
  session: OperatorSession,
  businessId: string,
  request: DataRequest,
  db: Db = defaultDb,
  now = new Date(),
): Promise<ExportCustomerDataResult> {
  if (!UUID_RE.test(businessId)) return { ok: false, reason: "no_business" };
  try {
    return await exportInTx(session, businessId, request, db, now);
  } catch (e) {
    if (isMissingTable(e)) return { ok: false, reason: "not_ready" };
    throw e;
  }
}

// One row per visit of the matching customers (one without visits for a customer who has none), with what was sent for
// it. Also used for one customer's own copy (./customerCopy.ts).
export function customerRows(tx: Pick<Db, "select">, where: SQL | undefined) {
  // A row is marked sent before the provider is called. Only the provider's message ID or the "sent" audit row
  // shows the send was recorded as done; without either its outcome is unknown (as in operatorAlerts.ts).
  const recorded = or(
    isNotNull(reviewRequests.providerMessageId),
    exists(
      tx
        .select({ x: sql`1` })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entity, "review_request"),
            eq(auditLog.entityId, reviewRequests.id),
            eq(auditLog.action, "sent"),
          ),
        ),
    ),
  )!;
  const isSent = eq(reviewRequests.status, "sent");
  const firstSent = (attempt: number) =>
    sql<Date | null>`min(${reviewRequests.sentAt}) filter (where ${and(
      isSent,
      eq(reviewRequests.attempt, attempt),
      recorded,
    )})`.mapWith(reviewRequests.sentAt);
  // May have reached the customer: a timeout or lost connection, or an email that then waited for a retry.
  const maybeSent = (attempt: number) =>
    sql<boolean>`coalesce(bool_or(${and(
      eq(reviewRequests.attempt, attempt),
      or(
        eq(reviewRequests.outcomeUnknown, true),
        and(ne(reviewRequests.status, "sent"), isNotNull(reviewRequests.maybeSentAt)),
        and(isSent, not(recorded)),
      ),
    )}), false)`;
  const requests = tx
    .select({
      visitId: reviewRequests.visitId,
      requestSent: firstSent(1).as("request_sent"),
      reminderSent: firstSent(2).as("reminder_sent"),
      requestUnknown: maybeSent(1).as("request_unknown"),
      reminderUnknown: maybeSent(2).as("reminder_unknown"),
      clicked: sql<Date | null>`min(${reviewRequests.clickedAt})`.mapWith(reviewRequests.clickedAt).as("clicked"),
    })
    .from(reviewRequests)
    .groupBy(reviewRequests.visitId)
    .as("requests");
  return tx
    .select({
      customer: customers,
      location: locations.name,
      timeZone: locations.timezone,
      visitAt: visits.visitAt,
      requestSent: requests.requestSent,
      reminderSent: requests.reminderSent,
      requestUnknown: requests.requestUnknown,
      reminderUnknown: requests.reminderUnknown,
      clicked: requests.clicked,
    })
    .from(customers)
    .innerJoin(locations, eq(locations.id, customers.locationId))
    .leftJoin(visits, eq(visits.customerId, customers.id))
    .leftJoin(requests, eq(requests.visitId, visits.id))
    .where(where)
    .orderBy(asc(locations.name), asc(locations.id), asc(customers.name), asc(customers.id), asc(visits.visitAt));
}

function exportInTx(session: OperatorSession, businessId: string, request: DataRequest, db: Db, now: Date) {
  return db.transaction(async (tx): Promise<ExportCustomerDataResult> => {
    const [b] = await tx
      .select({ status: businesses.status })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("share");
    if (!b) return { ok: false, reason: "no_business" };
    if (b.status !== "offboarded") return { ok: false, reason: "not_offboarded" };

    const rows = await customerRows(tx, eq(customers.businessId, businessId));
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
            source: suppressionList.source,
          })
          .from(suppressionList)
          .innerJoin(locations, eq(locations.id, suppressionList.locationId))
          .where(and(eq(locations.businessId, businessId), isNotNull(suppressionList.locationId)))
      ).map((o) => [`${o.locationId}|${o.channel}|${o.address}`, o]),
    );

    // Platform-wide opt-outs of this business's own customers. Only the address is read, not when or from where.
    const ownAddresses = (address: typeof customers.normalizedPhone | typeof customers.normalizedEmail) =>
      tx
        .select({ address })
        .from(customers)
        .where(and(eq(customers.businessId, businessId), isNotNull(address)));
    const platformOptOuts = new Set(
      (
        await tx
          .select({ channel: suppressionList.channel, address: suppressionList.address })
          .from(suppressionList)
          .where(
            and(
              isNull(suppressionList.locationId),
              or(
                and(
                  eq(suppressionList.channel, "sms"),
                  inArray(suppressionList.address, ownAddresses(customers.normalizedPhone)),
                ),
                and(
                  eq(suppressionList.channel, "email"),
                  inArray(suppressionList.address, ownAddresses(customers.normalizedEmail)),
                ),
              ),
            ),
          )
      ).map((o) => `${o.channel}|${o.address}`),
    );

    const csv = Papa.unparse(
      {
        fields: [...EXPORT_COLUMNS],
        data: rows.map((r) => {
          const c = r.customer;
          const time = (d: Date | null) => localTime(d, r.timeZone);
          const textsBlock = optOuts.get(`${c.locationId}|sms|${c.normalizedPhone}`);
          const emailsBlock = optOuts.get(`${c.locationId}|email|${c.normalizedEmail}`);
          // An address a correction replaced is blocked, but nobody opted out (audit F-237-2): no time is shown. Nor for
          // one that bounced, which does not make its owner "do not contact" either: they can still be texted (FR-8).
          const optedOut = (o: typeof textsBlock) => time(o && !NOBODY_ASKED_SOURCES.includes(o.source) ? o.at : null);
          const doNotContact =
            textsBlock ||
            (emailsBlock && emailsBlock.source !== BOUNCED_SOURCE) ||
            platformOptOuts.has(`sms|${c.normalizedPhone}`) ||
            platformOptOuts.has(`email|${c.normalizedEmail}`);
          const sent = (at: Date | null, unknown: boolean | null) => time(at) || (unknown ? "unknown" : "");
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
            texts_opted_out: optedOut(textsBlock),
            emails_opted_out: optedOut(emailsBlock),
            do_not_contact: doNotContact ? "yes" : "",
            visit_time: time(r.visitAt),
            request_sent: sent(r.requestSent, r.requestUnknown),
            reminder_sent: sent(r.reminderSent, r.reminderUnknown),
            link_clicked: time(r.clicked),
            time_zone: r.timeZone,
          };
          return EXPORT_COLUMNS.map((k) => row[k]);
        }),
      },
      { escapeFormulae: FORMULA },
    );
    const n = new Set(rows.map((r) => r.customer.id)).size;
    await tx.insert(customerDataExports).values({ businessId, ...request, exportedAt: now });
    await tx.insert(auditLog).values({
      entity: "business",
      entityId: businessId,
      action: "customer_data_exported",
      actor: `operator_session:${session.sessionId}`,
      detail: `customers=${n};rows=${rows.length};requested=${request.requestedOn}`,
      at: now,
    });
    return { ok: true, csv, customers: n };
  });
}
