// Deleting one customer who asks (SPEC FR-20, "Customer data deletion on request", decided 2026-12-23; both privacy
// pages offer it). The operator finds the customer by the phone and/or email they gave, sees what is stored, and
// deletes it. Works for a business of any status: the customer's right does not wait for an offboarding.
//
// Deleted: the customer's rows at every location of the business; the database cascades to their visits and review
// requests, so nothing scheduled goes out.
// Kept:
// - a location-level opt-out per phone and email at every location (src/optout/deletionBlock.ts), so a later list
//   neither adds them back nor contacts them. Opt-outs already there stay.
// - consent_evidence (numbers we texted, D-13) and sms_opt_ins (opt-in page sign-ups): consent records.
// - audit_log: IDs, the date the request was received and whether the customer or the business sent it. Never who by
//   name, a phone number or an email: that would keep the details they asked us to delete.
//
// One person can be on file with a different second address at another location, so matching follows the addresses
// found: a row sharing any of them is the same person, as intake treats it (importCsv.ts). The operator confirms the
// rows shown; if another turned up meanwhile nothing is deleted and the page shows them again.
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, customers, locations, suppressionList, visits } from "../db/schema";
import { normalizePhone } from "../intake/normalize";
import { DELETION_SOURCE, withDeletionMark } from "../optout/deletionBlock";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import type { Fields } from "./businesses";

export const REQUESTED_BY = ["customer", "business"] as const;
export type RequestedBy = (typeof REQUESTED_BY)[number];

export type DeletionValues = { phone: string; email: string; receivedOn: string; requestedBy: string };
export type DeletionErrors = Partial<Record<keyof DeletionValues, string>>;
// phone is E.164, email lower case, receivedOn YYYY-MM-DD.
export type DeletionInput = { phone?: string; email?: string; receivedOn: string; requestedBy: RequestedBy };

export const deletionValues = (f?: Fields): DeletionValues => ({
  phone: f?.get("phone") ?? "",
  email: f?.get("email") ?? "",
  receivedOn: f?.get("receivedOn") ?? "",
  requestedBy: f?.get("requestedBy") ?? "",
});

// The operator works in New York, so "today" is the date there.
const today = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);

export function parseDeletionInput(
  f: Fields,
  now = new Date(),
): { ok: true; value: DeletionInput } | { ok: false; errors: DeletionErrors } {
  const errors: DeletionErrors = {};
  const rawPhone = f.get("phone").trim();
  const phone = rawPhone ? normalizePhone(rawPhone) : null;
  if (rawPhone && !phone) errors.phone = "Enter a valid US phone number.";
  const email = f.get("email").trim().toLowerCase();
  if (email && !z.email().safeParse(email).success) errors.email = "Enter a valid email address.";
  if (!rawPhone && !email) errors.phone = "Enter the customer's phone number, email or both.";
  const receivedOn = f.get("receivedOn").trim();
  if (!z.iso.date().safeParse(receivedOn).success || receivedOn < "2000")
    errors.receivedOn = "Enter the date the request was received, as YYYY-MM-DD.";
  else if (receivedOn > today(now)) errors.receivedOn = "The date can't be in the future.";
  const requestedBy = REQUESTED_BY.find((r) => r === f.get("requestedBy"));
  if (!requestedBy) errors.requestedBy = "Choose who sent the request.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: { phone: phone ?? undefined, email: email || undefined, receivedOn, requestedBy: requestedBy! },
  };
}

export type CustomerMatch = {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  location: string;
  visits: number;
};

const contacts = (rows: { normalizedPhone: string | null; normalizedEmail: string | null }[], o: DeletionInput) => ({
  phones: [...new Set([o.phone, ...rows.map((r) => r.normalizedPhone)].filter((x) => x != null))].sort(),
  emails: [...new Set([o.email, ...rows.map((r) => r.normalizedEmail)].filter((x) => x != null))].sort(),
});

// Every customer row of the business reachable from the given addresses (see the top of this file). Each pass adds at
// least one row or stops, so it ends.
async function findRows(businessId: string, input: DeletionInput, db: Pick<Db, "select">) {
  let rows: { id: string; locationId: string; normalizedPhone: string | null; normalizedEmail: string | null }[] = [];
  for (;;) {
    const { phones, emails } = contacts(rows, input);
    const found = await db
      .select({
        id: customers.id,
        locationId: customers.locationId,
        normalizedPhone: customers.normalizedPhone,
        normalizedEmail: customers.normalizedEmail,
      })
      .from(customers)
      .where(
        and(
          eq(customers.businessId, businessId),
          or(
            phones.length ? inArray(customers.normalizedPhone, phones) : undefined,
            emails.length ? inArray(customers.normalizedEmail, emails) : undefined,
          ),
        ),
      )
      .orderBy(asc(customers.id));
    if (found.length <= rows.length) return found;
    rows = found;
  }
}

async function findMatches(businessId: string, input: DeletionInput, db: Db): Promise<CustomerMatch[]> {
  if (!UUID_RE.test(businessId)) return [];
  const rows = await findRows(businessId, input, db);
  if (!rows.length) return [];
  return db
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      email: customers.email,
      location: locations.name,
      visits: db.$count(visits, eq(visits.customerId, customers.id)),
    })
    .from(customers)
    .innerJoin(locations, eq(locations.id, customers.locationId))
    .where(
      inArray(
        customers.id,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(locations.name), asc(customers.id));
}

export type DeleteCustomerResult =
  | { ok: true; deleted: number }
  // no_business: unknown ID, or deleted by the purge meanwhile. no_location: nowhere to record the opt-out (and so no
  // customer either). changed: a matching row that the operator was not shown.
  | { ok: false; reason: "no_business" | "no_location" | "changed" };

// shown: the customer IDs the operator confirmed. Idempotent: the same request submitted again finds nothing left and writes nothing.
async function deleteMatches(
  session: OperatorSession,
  businessId: string,
  input: DeletionInput,
  shown: string[],
  db: Db,
): Promise<DeleteCustomerResult> {
  if (!UUID_RE.test(businessId)) return { ok: false, reason: "no_business" };
  const actor = `operator_session:${session.sessionId}`;
  const locs = await db
    .select({ id: locations.id })
    .from(locations)
    .where(eq(locations.businessId, businessId))
    .orderBy(asc(locations.id));

  return db.transaction(async (tx): Promise<DeleteCustomerResult> => {
    // The importer's lock for every location, always in ID order, then the business row, in the importer's order
    // (src/intake/importCsv.ts): an import that waits here sees the opt-outs below and refuses the customer.
    for (const l of locs) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${l.id}))`);
    const [b] = await tx
      .select({ id: businesses.id })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("share");
    if (!b) return { ok: false, reason: "no_business" };
    if (!locs.length) return { ok: false, reason: "no_location" };

    const rows = await findRows(businessId, input, tx);
    if (rows.some((r) => !shown.includes(r.id))) return { ok: false, reason: "changed" };

    // The opt-outs before the customer rows, the order a STOP takes them in (optOut), so the two cannot deadlock.
    const { phones, emails } = contacts(rows, input);
    const blocked = await tx
      .insert(suppressionList)
      .values(
        locs.flatMap((l) => [
          ...phones.map((address) => ({
            locationId: l.id,
            channel: "sms" as const,
            address,
            source: DELETION_SOURCE,
          })),
          ...emails.map((address) => ({
            locationId: l.id,
            channel: "email" as const,
            address,
            source: DELETION_SOURCE,
          })),
        ]),
      )
      .onConflictDoNothing()
      .returning({ id: suppressionList.id });
    const optOutsOf = (a: { phones: string[]; emails: string[] }) =>
      and(
        inArray(
          suppressionList.locationId,
          locs.map((l) => l.id),
        ),
        or(
          a.phones.length
            ? and(eq(suppressionList.channel, "sms"), inArray(suppressionList.address, a.phones))
            : undefined,
          a.emails.length
            ? and(eq(suppressionList.channel, "email"), inArray(suppressionList.address, a.emails))
            : undefined,
        ),
      );
    // An address that had already opted out keeps its row, its date and its source, and gets the mark added.
    const added = await tx
      .update(suppressionList)
      .set({ source: sql`${suppressionList.source} || ${withDeletionMark("")}` })
      .where(
        and(
          optOutsOf({ phones, emails }),
          sql`right(${suppressionList.source}, ${DELETION_SOURCE.length}) <> ${DELETION_SOURCE}`,
        ),
      )
      .returning({ id: suppressionList.id });

    const deleted = rows.length
      ? await tx
          .delete(customers)
          .where(
            inArray(
              customers.id,
              rows.map((r) => r.id),
            ),
          )
          .returning({ id: customers.id, locationId: customers.locationId })
      : [];
    // The request is recorded once per date and sender. ref is an opt-out row's ID: it tells two people's requests
    // apart without naming either. Someone already blocked who asks again gets a new row; a repeat submit does not.
    // It comes from the addresses entered, not the ones found: a repeat submit no longer finds the customer's others.
    const [{ ref }] = await tx
      .select({ ref: sql<string>`min(${suppressionList.id}::text)` })
      .from(suppressionList)
      .where(optOutsOf(contacts([], input)));
    const request = `received=${input.receivedOn};from=${input.requestedBy};ref=${ref}`;
    const recorded = await tx.$count(
      auditLog,
      and(
        eq(auditLog.entity, "business"),
        eq(auditLog.entityId, businessId),
        eq(auditLog.action, "customer_deletion_request"),
        sql`starts_with(${auditLog.detail}, ${`${request};`})`,
      ),
    );
    if (!deleted.length && !blocked.length && !added.length && recorded) return { ok: true, deleted: 0 };
    await tx.insert(auditLog).values([
      ...deleted.map((c) => ({
        locationId: c.locationId,
        entity: "customer",
        entityId: c.id,
        action: "deleted",
        actor,
        detail: "reason=customer_request",
      })),
      {
        entity: "business",
        entityId: businessId,
        action: "customer_deletion_request",
        actor,
        detail: `${request};customers=${deleted.length}`,
      },
    ]);
    return { ok: true, deleted: deleted.length };
  });
}

// A database error quotes the query's values; rethrow one that does not, so no phone number or email reaches the
// runtime log (CLAUDE.md, audit F-159-1).
const quiet = (what: string) => (e: unknown) => {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null; // drizzle wraps the pg error as the cause
  const code = err?.cause?.code ?? err?.code;
  throw new Error(`${what} failed (${typeof code === "string" ? code : "unknown"})`);
};

// What is stored for this person, for the operator to check before deleting. Writes nothing.
export const findCustomer = (businessId: string, input: DeletionInput, db: Db = defaultDb) =>
  findMatches(businessId, input, db).catch(quiet("finding a customer to delete"));

export const deleteCustomerOnRequest = (
  session: OperatorSession,
  businessId: string,
  input: DeletionInput,
  shown: string[],
  db: Db = defaultDb,
) => deleteMatches(session, businessId, input, shown, db).catch(quiet("deleting a customer"));
