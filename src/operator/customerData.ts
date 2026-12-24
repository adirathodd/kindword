// Deleting an offboarded business's customer data on request, before the 30 days run out (SPEC FR-20 "delete ...
// customer data on request"; Security, Retention). The operator does this when the business asks; without a request
// the offboarding purge (src/retention/businesses.ts) deletes everything 29 days after offboarded_at, as before.
//
// Deleted now: every customer row of the business. The database cascades the delete to the customer's visits and
// review requests, so names, phone numbers, emails and consent fields go with them.
// Kept, the same as the 12-month customer purge (src/retention/customers.ts) keeps them:
// - suppression_list: an opt-out must keep blocking every future send (FR-8); deleting never lifts one.
// - consent_evidence: proof of consent for every number we texted, kept 4 years after the last text (D-13).
// - sms_opt_ins (opt-in page sign-ups) and consent_attestations: consent records, deleted with the business at day 29
//   (a copy of the attestations is kept 4 years, src/retention/businesses.ts).
// - customer_data_exports: when a copy was asked for and by whom; deleted with the business at day 29.
// - customer_data_deletions: when this deletion was asked for and by whom; deleted with the business at day 29.
// - audit_log: IDs and actions only (FR-19), with the date of the request but not the name.
// Everything else (reviews, drafts, locations, the business itself) still goes with the offboarding purge.
//
// Only for an offboarded business: sends have stopped and intake refuses it, so nothing adds a customer back. Each
// batch still re-checks the status under a share lock and takes the importer's per-location lock, like the purges.
// The request is recorded in the same transaction as the first customers deleted, so nothing is deleted without it.
// Idempotent: a second submit finds nothing left and writes nothing.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, customerDataDeletions, customers, locations } from "../db/schema";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import { listExports, type DataRequest, type ExportRecord } from "./customerExport";

const BATCH = 500;

// One batch's outcome: stopped (business gone or no longer offboarded), or how many were deleted.
type Batch = { stop: "no_business" | "not_offboarded" } | { deleted: number; full: boolean };

export type DeletionRecord = DataRequest & { recordedAt: Date };
export type CustomerDataSummary = {
  status: string;
  customers: number;
  exports: ExportRecord[];
  deletions: DeletionRecord[];
};

// How many customer rows a business still holds and the copies and deletions so far, or null for an unknown business.
export async function customerDataSummary(businessId: string, db: Db = defaultDb): Promise<CustomerDataSummary | null> {
  if (!UUID_RE.test(businessId)) return null;
  const [b] = await db.select({ status: businesses.status }).from(businesses).where(eq(businesses.id, businessId));
  if (!b) return null;
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(customers)
    .where(eq(customers.businessId, businessId));
  const deletions = await db
    .select({
      requestedOn: customerDataDeletions.requestedOn,
      requestedBy: customerDataDeletions.requestedBy,
      recordedAt: customerDataDeletions.recordedAt,
    })
    .from(customerDataDeletions)
    .where(eq(customerDataDeletions.businessId, businessId))
    .orderBy(desc(customerDataDeletions.recordedAt), desc(customerDataDeletions.id));
  return { status: b.status, customers: n, exports: await listExports(businessId, db), deletions };
}

export type DeleteCustomerDataResult =
  | { ok: true; deleted: number }
  // no_business: unknown ID (or deleted by the purge meanwhile). not_offboarded: the business is not offboarded.
  | { ok: false; reason: "no_business" | "not_offboarded" };

export async function deleteCustomerDataOnRequest(
  session: OperatorSession,
  businessId: string,
  request: DataRequest,
  opts: { now?: Date; batch?: number; afterBatch?: () => Promise<void> } = {}, // afterBatch: tests only
  db: Db = defaultDb,
): Promise<DeleteCustomerDataResult> {
  if (!UUID_RE.test(businessId)) return { ok: false, reason: "no_business" };
  const now = opts.now ?? new Date();
  const batch = opts.batch ?? BATCH;
  const actor = `operator_session:${session.sessionId}`;

  const [biz] = await db.select({ status: businesses.status }).from(businesses).where(eq(businesses.id, businessId));
  if (!biz) return { ok: false, reason: "no_business" };
  if (biz.status !== "offboarded") return { ok: false, reason: "not_offboarded" };

  const locs = await db
    .select({ id: locations.id })
    .from(locations)
    .where(eq(locations.businessId, businessId))
    .orderBy(asc(locations.id));

  // One summary row for the business, only when something was deleted, so a repeat submit leaves no trace. Also
  // written when a run stops early (the purge deleted the business meanwhile); audit_log has no foreign keys.
  const summarize = async (deleted: number) => {
    if (deleted)
      await db.insert(auditLog).values({
        entity: "business",
        entityId: businessId,
        action: "customer_data_deleted",
        actor,
        detail: `customers=${deleted};requested=${request.requestedOn}`,
        at: now,
      });
  };

  let total = 0;
  for (const { id: locationId } of locs) {
    for (;;) {
      const n = await db.transaction(async (tx): Promise<Batch> => {
        // The importer's lock first, then the business row, in the importer's order (src/intake/importCsv.ts).
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${locationId}))`);
        // Re-checked in every batch: the purge may have deleted the business meanwhile, and offboarded must still hold.
        const [b] = await tx
          .select({ status: businesses.status })
          .from(businesses)
          .where(eq(businesses.id, businessId))
          .for("share");
        if (!b) return { stop: "no_business" };
        if (b.status !== "offboarded") return { stop: "not_offboarded" };
        const rows = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(and(eq(customers.businessId, businessId), eq(customers.locationId, locationId)))
          .orderBy(asc(customers.id))
          .limit(batch)
          .for("update");
        if (!rows.length) return { deleted: 0, full: false };
        if (!total) await tx.insert(customerDataDeletions).values({ businessId, ...request, recordedAt: now });
        const deleted = await tx
          .delete(customers)
          .where(
            inArray(
              customers.id,
              rows.map((c) => c.id),
            ),
          )
          .returning({ id: customers.id });
        if (deleted.length)
          await tx.insert(auditLog).values(
            deleted.map((c) => ({
              locationId,
              entity: "customer",
              entityId: c.id,
              action: "deleted",
              actor,
              detail: "reason=offboarding_request",
              at: now,
            })),
          );
        return { deleted: deleted.length, full: rows.length === batch };
      });
      if ("stop" in n) {
        await summarize(total);
        return total ? { ok: true, deleted: total } : { ok: false, reason: n.stop };
      }
      total += n.deleted;
      await opts.afterBatch?.();
      if (!n.full) break;
    }
  }
  await summarize(total);
  return { ok: true, deleted: total };
}
