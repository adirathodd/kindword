// Recording an opt-out that did not come through STOP or the unsubscribe link (SPEC FR-8): a customer who writes to the
// support address, answers a request email, or tells the business. Same effect as a STOP: the platform-wide opt-out,
// the location's own when the operator knows which one, and the customer there marked. Every send re-checks it.
//
// Not the same as a deletion request (./customerDeletion.ts): nothing is deleted, and it covers every business.
// No confirmation is sent: the one confirmation text answers a STOP text (Flow 2 step 4), so the consent evidence's
// last-text time (D-13) does not move either.
import { asc, eq } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { businesses, customers, locations } from "../db/schema";
import { OPERATOR_SOURCE, optOut } from "../optout/optout";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import type { Fields } from "./businesses";
import { parseContact, quiet } from "./fields";

export const UNKNOWN_LOCATION = "unknown";

export type OptOutValues = { phone: string; email: string; location: string };
export type OptOutErrors = Partial<Record<keyof OptOutValues, string>>;
// phone is E.164, email lower case; locationId null: the customer did not say which business.
export type OptOutInput = { phone?: string; email?: string; locationId: string | null };

export const optOutValues = (f?: Fields): OptOutValues => ({
  phone: f?.get("phone") ?? "",
  email: f?.get("email") ?? "",
  location: f?.get("location") ?? "",
});

export function parseOptOutInput(f: Fields): { ok: true; value: OptOutInput } | { ok: false; errors: OptOutErrors } {
  const errors: OptOutErrors = {};
  const contact = parseContact(f, errors);
  const location = f.get("location");
  if (location !== UNKNOWN_LOCATION && !UUID_RE.test(location)) errors.location = "Choose the business.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { ...contact, locationId: location === UNKNOWN_LOCATION ? null : location } };
}

export type OptOutLocation = { id: string; businessId: string; business: string; location: string };

// Offboarded businesses too: their customers are stored for up to 29 more days and can still ask.
export const optOutLocations = (db: Db = defaultDb): Promise<OptOutLocation[]> =>
  db
    .select({ id: locations.id, businessId: businesses.id, business: businesses.name, location: locations.name })
    .from(locations)
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .orderBy(asc(businesses.name), asc(locations.name), asc(locations.id));

// notOnFile: which of the addresses entered no customer at any business has, so a mistyped one can be told apart.
export type NotOnFile = { phone: boolean; email: boolean };
export type RecordOptOutResult = { ok: true; notOnFile: NotOnFile } | { ok: false; reason: "no_location" };

async function record(session: OperatorSession, input: OptOutInput, db: Db): Promise<RecordOptOutResult> {
  const addresses = [
    ["sms", input.phone],
    ["email", input.email],
  ] as const;
  for (const [channel, address] of addresses) {
    if (!address) continue;
    // One transaction per address, as a STOP or unsubscribe has: together, the second address would be taken after the
    // customer row, which can deadlock with an unsubscribe or a deletion that takes it first. Submitting again is safe.
    const recorded = await db.transaction(async (tx) => {
      if (input.locationId) {
        const [loc] = await tx
          .select({ id: locations.id })
          .from(locations)
          .where(eq(locations.id, input.locationId))
          .for("key share");
        if (!loc) return false;
      }
      await optOut(
        tx,
        input.locationId,
        channel,
        address,
        OPERATOR_SOURCE,
        `operator_session:${session.sessionId}`,
        input, // a phone and an email entered together are one person (FR-17)
      );
      return true;
    });
    if (!recorded) return { ok: false, reason: "no_location" };
  }
  const { phone, email } = input;
  return {
    ok: true,
    notOnFile: {
      phone: !!phone && !(await db.$count(customers, eq(customers.normalizedPhone, phone))),
      email: !!email && !(await db.$count(customers, eq(customers.normalizedEmail, email))),
    },
  };
}

// Idempotent: an address already opted out keeps its row and date, and no second audit row is written.
export const recordOptOut = (session: OperatorSession, input: OptOutInput, db: Db = defaultDb) =>
  record(session, input, db).catch(quiet("recording an opt-out"));
