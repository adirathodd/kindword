// The mark a customer's own deletion request leaves on the suppression list (SPEC FR-20, decided 2026-12-23: deleting
// one customer "records an opt-out for their phone and email at that business, so a later list neither adds them back
// nor contacts them"). Written by src/operator/customerDeletion.ts as an ordinary location-level opt-out, for every
// location of the business, so the check before each send (FR-8) already honors it. What the mark adds:
// - an import refuses a row with a marked phone or email anywhere in the business (src/intake/importCsv.ts), where
//   for an ordinary opt-out it stores the row and never messages it;
// - a row that is only a deletion mark is not a customer who opted out of messages, so the opt-out figures leave it
//   out (countsAsPersonOptedOut, ./optout.ts).
//
// suppression_list has one row per location, channel and address, so an address that also opted out carries both in
// `source`: "<opt-out source>,deletion_request". Either can come first; neither removes the other.
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { locations, suppressionList } from "../db/schema";

export const DELETION_SOURCE = "deletion_request";
const SUFFIX = `,${DELETION_SOURCE}`;
export const withDeletionMark = (source: string) => source + SUFFIX;

// The row is there because of a deletion request alone: no STOP, unsubscribe or provider opt-out.
export const onlyDeletionMark = eq(suppressionList.source, DELETION_SOURCE);

// The mark a correction (src/operator/customerCorrection.ts) leaves at the location on the address it replaced, so a
// later list with the old details neither messages it nor asks the person twice (FR-9). Not an opt-out either.
export const REPLACED_SOURCE = "address_replaced";
// A hard bounce, and a spam complaint, on a review email (./emailBlock.ts, FR-8): they stop emails only. A complaint is
// the customer's opt-out; a bounce is nobody's.
export const BOUNCED_SOURCE = "email_bounced";
export const COMPLAINED_SOURCE = "email_complained";
export const EMAIL_ONLY_SOURCES: string[] = [BOUNCED_SOURCE, COMPLAINED_SOURCE];
// Such an address that a correction has also replaced carries both, and like any replaced address stops texts too: a
// later list can pair it with a phone that is not on file (FR-9). Putting the address back takes the mark off again.
export const REPLACED_SUFFIX = `,${REPLACED_SOURCE}`;
const BOUNCED_REPLACED = BOUNCED_SOURCE + REPLACED_SUFFIX;
export const COMPLAINED_SOURCES: string[] = [COMPLAINED_SOURCE, COMPLAINED_SOURCE + REPLACED_SUFFIX];
// The row also says the address was replaced, here or with a bounce or complaint.
export const REPLACED_SOURCES: string[] = [REPLACED_SOURCE, BOUNCED_REPLACED, COMPLAINED_SOURCES[1]];
// Blocks nobody asked for. A deletion request turns one into a plain deletion block, and offboarding keeps no copy.
export const NOBODY_ASKED_SOURCES: string[] = [REPLACED_SOURCE, BOUNCED_SOURCE, BOUNCED_REPLACED];
// The row blocks messages, but nobody opted out: no STOP, unsubscribe, complaint, provider or operator opt-out.
export const notAnOptOut = or(onlyDeletionMark, inArray(suppressionList.source, NOBODY_ASKED_SOURCES))!;

const marked = or(onlyDeletionMark, sql`right(${suppressionList.source}, ${SUFFIX.length}) = ${SUFFIX}`);

// The addresses are already normalized (E.164, lower-case email).
export async function deletionRequested(
  businessId: string,
  contact: { phone?: string; email?: string },
  db: Pick<Db, "select">,
): Promise<boolean> {
  const addresses = [
    contact.phone && and(eq(suppressionList.channel, "sms"), eq(suppressionList.address, contact.phone)),
    contact.email && and(eq(suppressionList.channel, "email"), eq(suppressionList.address, contact.email)),
  ].filter((x) => !!x);
  if (!addresses.length) return false;
  const [hit] = await db
    .select({ id: suppressionList.id })
    .from(suppressionList)
    .innerJoin(locations, eq(locations.id, suppressionList.locationId))
    .where(and(eq(locations.businessId, businessId), or(...addresses), marked))
    .limit(1);
  return !!hit;
}
