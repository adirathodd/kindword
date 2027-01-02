// Correcting what one business holds about one customer who asks (SPEC FR-20, FR-23; both privacy pages offer it). The
// operator finds the customer by the phone and/or email they gave, picks one record, and corrects it. Works for a
// business of any status, like a deletion or a copy (./customerDeletion.ts, ./customerCopy.ts).
//
// What can change: the name, the email, and a wrong phone number, which can only be removed. A new number is never
// entered here: a stored number needs a consent record that names it (FR-3), and the one on file names the old number.
// So the consent fields go with the number; proof for a number we already texted stays in consent_evidence (D-13).
//
// - Two records are never merged: an email another record at the location has is refused.
// - Someone who opted out stays opted out (FR-8). An opt-out is kept per address, so it is carried to the record and to
//   the new email. An unsubscribe link in an email already sent still reaches them (optOutEmail, src/optout/optout.ts).
//   A spam complaint stops emails only, so it goes to the new email and texts go on. A bounce stays with the old address.
// - The replaced email or number is blocked at that location, so a later list with the old details is not messaged.
// - A request not sent yet, due as a text to a removed number, goes by email instead (FR-6, FR-10). One already sent is
//   left alone, and its reminder is skipped: a reminder uses the request's channel (FR-5).
// - audit_log: IDs, field names, the date received and who sent the request, never a name or an address (FR-19).
import { and, eq, inArray, isNull, not, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, customers, reviewRequests, suppressionList, visits } from "../db/schema";
import { COMPLAINED_SOURCES, deletionRequested, notAnOptOut, REPLACED_SOURCE } from "../optout/deletionBlock";
import { carryComplaint, hasComplaint, markReplaced, unmarkReplaced } from "../optout/emailBlock";
import { CARRIED_SOURCE, lockOptOut } from "../optout/optout";
import { lockLocation } from "../requests/requests";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import type { Fields } from "./businesses";
import { findMatches, type CustomerMatch, type DeletionInput } from "./customerDeletion";
import { quiet } from "./fields";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const MAX_NAME = 200;

export type CorrectionValues = { name: string; email: string; removePhone: boolean };
export type CorrectionErrors = { name?: string; email?: string };

export const correctionValues = (f: Fields): CorrectionValues => ({
  name: f.get("newName"),
  email: f.get("newEmail"),
  removePhone: f.get("removePhone") === "yes",
});

export function parseCorrection(
  v: CorrectionValues,
): { ok: true; value: CorrectionValues } | { ok: false; errors: CorrectionErrors } {
  const errors: CorrectionErrors = {};
  const name = v.name.replace(/\0/g, "").trim(); // Postgres text cannot hold NUL
  if (name.length > MAX_NAME) errors.name = `Use at most ${MAX_NAME} characters.`;
  const email = v.email.trim();
  if (email && !z.email().safeParse(email).success) errors.email = "Enter a valid email address.";
  return Object.keys(errors).length
    ? { ok: false, errors }
    : { ok: true, value: { name, email, removePhone: v.removePhone } };
}

export type CorrectResult =
  | { ok: true; changed: boolean }
  // changed: the record is not (or no longer) one found for these addresses. email_required: the record would lose its
  // email, or its only contact. email_in_use: another record at the location has it. email_deleted: its holder asked
  // this business for deletion (FR-20).
  | { ok: false; reason: "no_business" | "changed" | "email_required" | "email_in_use" | "email_deleted" };

// Whether this customer opted out, by either address, here or platform-wide. Waits for a STOP or unsubscribe being
// recorded now, which finds the customer by the address about to change.
async function hasOptedOut(tx: Tx, c: typeof customers.$inferSelect) {
  const addresses = (
    [
      ["sms", c.normalizedPhone],
      ["email", c.normalizedEmail],
    ] as const
  ).flatMap(([channel, address]) => (address ? [{ channel, address }] : []));
  for (const a of addresses) await lockOptOut(tx, c.locationId, a.channel, a.address);
  const [hit] = await tx
    .select({ id: suppressionList.id })
    .from(suppressionList)
    .where(
      and(
        or(isNull(suppressionList.locationId), eq(suppressionList.locationId, c.locationId)),
        or(
          ...addresses.map((a) => and(eq(suppressionList.channel, a.channel), eq(suppressionList.address, a.address))),
        ),
        not(notAnOptOut),
        notInArray(suppressionList.source, COMPLAINED_SOURCES), // stops emails only; carried on its own below
      ),
    )
    .limit(1);
  return !!hit || c.optedOutAt !== null;
}

async function correct(
  session: OperatorSession,
  businessId: string,
  input: DeletionInput,
  customerId: string,
  v: CorrectionValues,
  db: Db,
): Promise<CorrectResult> {
  if (!UUID_RE.test(businessId)) return { ok: false, reason: "no_business" };
  if (!UUID_RE.test(customerId)) return { ok: false, reason: "changed" };
  const own = and(eq(customers.id, customerId), eq(customers.businessId, businessId));
  const actor = `operator_session:${session.sessionId}`;
  return db.transaction(async (tx): Promise<CorrectResult> => {
    // The importer's lock, then the business row, in the importer's order (src/intake/importCsv.ts): no import can add
    // the new email to another record meanwhile, and two corrections take turns.
    const [at] = await tx.select({ locationId: customers.locationId }).from(customers).where(own);
    if (at) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${at.locationId}))`);
    const [b] = await tx
      .select({ id: businesses.id })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("share");
    if (!b) return { ok: false, reason: "no_business" };
    const [c] = await tx.select().from(customers).where(own);
    if (!c) return { ok: false, reason: "changed" };

    const name = v.name || null;
    const email = v.email || null;
    const normalizedEmail = email?.toLowerCase() ?? null;
    const removePhone = v.removePhone && c.normalizedPhone !== null;
    const newEmail = normalizedEmail !== c.normalizedEmail;
    const fields = [name !== c.name && "name", email !== c.email && "email", removePhone && "phone_removed"].filter(
      (x) => !!x,
    );
    // Checked before the search below: the same form sent twice no longer finds the record by its old email.
    if (!fields.length) return { ok: true, changed: false };
    if (!(await findMatches(businessId, input, tx)).some((m) => m.id === c.id)) return { ok: false, reason: "changed" };
    if (!email && (c.email || removePhone)) return { ok: false, reason: "email_required" };
    if (newEmail && normalizedEmail) {
      const [taken] = await tx
        .select({ id: customers.id })
        .from(customers)
        .where(and(eq(customers.locationId, c.locationId), eq(customers.normalizedEmail, normalizedEmail)));
      if (taken) return { ok: false, reason: "email_in_use" };
      if (await deletionRequested(businessId, { email: normalizedEmail }, tx))
        return { ok: false, reason: "email_deleted" };
    }

    // The requests and opt-outs before the customer row, the order a send and a STOP take them in, so none deadlock.
    if (removePhone) {
      // Waits for a request being scheduled now as a text to this number, so it is moved too.
      await lockLocation(tx, c.locationId);
      const moved = await tx
        .update(reviewRequests)
        .set({ channel: "email" })
        .where(
          and(
            inArray(
              reviewRequests.visitId,
              tx.select({ id: visits.id }).from(visits).where(eq(visits.customerId, c.id)),
            ),
            eq(reviewRequests.channel, "sms"),
            eq(reviewRequests.status, "scheduled"),
            eq(reviewRequests.attempt, 1),
          ),
        )
        .returning({ id: reviewRequests.id });
      if (moved.length)
        await tx.insert(auditLog).values(
          moved.map((r) => ({
            locationId: c.locationId,
            entity: "review_request",
            entityId: r.id,
            action: "channel_changed",
            actor,
            detail: "attempt=1;channel=email;reason=phone_removed",
          })),
        );
    }
    const optedOut = (newEmail || removePhone) && (await hasOptedOut(tx, c));
    // The addresses this location must not message from now on: the replaced ones, so a later list with the old details
    // can't, and for someone who opted out the email the record keeps as well.
    const replaced = optedOut ? CARRIED_SOURCE : REPLACED_SOURCE;
    const blocks = [
      newEmail && c.normalizedEmail && { channel: "email" as const, address: c.normalizedEmail, source: replaced },
      removePhone && c.normalizedPhone && { channel: "sms" as const, address: c.normalizedPhone, source: replaced },
      optedOut && normalizedEmail && { channel: "email" as const, address: normalizedEmail, source: CARRIED_SOURCE },
    ].filter((x) => !!x);
    // An email replaced by mistake and now put back is the person's again.
    if (newEmail && normalizedEmail) {
      await unmarkReplaced(tx, c.locationId, normalizedEmail);
      await tx
        .delete(suppressionList)
        .where(
          and(
            eq(suppressionList.locationId, c.locationId),
            eq(suppressionList.channel, "email"),
            eq(suppressionList.address, normalizedEmail),
            eq(suppressionList.source, REPLACED_SOURCE),
          ),
        );
    }
    if (blocks.length)
      await tx
        .insert(suppressionList)
        .values(blocks.map((x) => ({ ...x, locationId: c.locationId })))
        .onConflictDoNothing();
    if (newEmail && c.normalizedEmail) await markReplaced(tx, c.locationId, c.normalizedEmail);
    // hasOptedOut has waited for a complaint being recorded now.
    if (newEmail && normalizedEmail && !optedOut && c.normalizedEmail)
      if (await hasComplaint(tx, c.locationId, c.normalizedEmail))
        await carryComplaint(tx, businessId, normalizedEmail);
    await tx
      .update(customers)
      .set({
        name,
        email,
        normalizedEmail,
        ...(removePhone && {
          phone: null,
          normalizedPhone: null,
          consentMethod: null,
          consentWordingVersion: null,
          consentAt: null,
          consentEvidenceRef: null,
          attestationId: null,
        }),
        ...(optedOut && { optedOutAt: sql`coalesce(${customers.optedOutAt}, now())` }),
      })
      .where(eq(customers.id, c.id));
    await tx.insert(auditLog).values([
      {
        locationId: c.locationId,
        entity: "customer",
        entityId: c.id,
        action: "corrected",
        actor,
        detail: `fields=${fields.join(",")};reason=customer_request`,
      },
      {
        entity: "business",
        entityId: businessId,
        action: "customer_correction_request",
        actor,
        detail: `received=${input.receivedOn};from=${input.requestedBy}`,
      },
    ]);
    return { ok: true, changed: true };
  });
}

// What is stored for this person, for the operator to pick the record to correct. Writes nothing.
export const findForCorrection = (
  businessId: string,
  input: DeletionInput,
  db: Db = defaultDb,
): Promise<CustomerMatch[]> => findMatches(businessId, input, db).catch(quiet("finding a customer to correct"));

export const correctCustomerOnRequest = (
  session: OperatorSession,
  businessId: string,
  input: DeletionInput,
  customerId: string,
  v: CorrectionValues,
  db: Db = defaultDb,
) => correct(session, businessId, input, customerId, v, db).catch(quiet("correcting a customer"));
