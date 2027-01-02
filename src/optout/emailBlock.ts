// What a hard bounce or a spam complaint on a review email does (SPEC FR-8, decided 2027-01-02). A hard bounce stops
// later review emails to that address; a spam complaint is the customer's opt-out from email. Both apply only at the
// business that sent the email, and neither touches texts.
//
// Kept as ordinary suppression_list rows under their own sources (./deletionBlock.ts), one per location of the business
// and never platform-wide, so the check before each send honors them and a later import with the address is stored but
// not emailed. copyEmailBlocks gives them to a location added later. isOptedOut (src/requests/requests.ts) ignores them
// for a text. Errors and audit rows carry IDs and codes only.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { auditLog, businesses, customers, locations, reviewRequests, suppressionList, visits } from "../db/schema";
import {
  BOUNCED_SOURCE,
  COMPLAINED_SOURCE,
  EMAIL_ONLY_SOURCES,
  notAnOptOut,
  onlyDeletionMark,
  withDeletionMark,
} from "./deletionBlock";
import { anyOptedOut, lockOptOut, REPEAT, samePersonAddresses } from "./optout";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type EmailBlock = typeof BOUNCED_SOURCE | typeof COMPLAINED_SOURCE;

// Returns the locations where the row is new or took over one that was not an opt-out.
async function write(tx: Tx, locationIds: string[], address: string, source: EmailBlock) {
  const insert = tx
    .insert(suppressionList)
    .values(locationIds.map((locationId) => ({ locationId, channel: "email" as const, address, source })));
  const rows =
    source === BOUNCED_SOURCE
      ? // Whatever is there already blocks the address, and says more than a bounce does.
        await insert.onConflictDoNothing().returning({ locationId: suppressionList.locationId })
      : await insert
          .onConflictDoUpdate({
            target: [suppressionList.locationId, suppressionList.channel, suppressionList.address],
            set: {
              source: sql`case when ${onlyDeletionMark} then ${withDeletionMark(source)}::text else ${source}::text end`,
              createdAt: sql`now()`,
            },
            setWhere: notAnOptOut,
          })
          .returning({ locationId: suppressionList.locationId });
  return rows.map((r) => r.locationId);
}

// sentTo: the address the email went to, when the provider's event names it; otherwise the customer's email now. They
// differ after a correction (src/operator/customerCorrection.ts). Then a bounce is about the old address only, while a
// complaint is the customer's and also covers the new one. Safe to repeat.
export async function blockReviewEmail(tx: Tx, requestId: string, source: EmailBlock, sentTo: string | null) {
  const [r] = await tx
    .select({ locationId: customers.locationId, businessId: customers.businessId, customerId: customers.id })
    .from(reviewRequests)
    .innerJoin(visits, eq(visits.id, reviewRequests.visitId))
    .innerJoin(customers, eq(customers.id, visits.customerId))
    .where(eq(reviewRequests.id, requestId));
  if (!r) return;
  // Held so that a location being added now (src/operator/businesses.ts) is either seen here or sees these rows.
  await tx.select({ id: businesses.id }).from(businesses).where(eq(businesses.id, r.businessId)).for("key share");
  const locationIds = (
    await tx
      .select({ id: locations.id })
      .from(locations)
      .where(eq(locations.businessId, r.businessId))
      .orderBy(asc(locations.id))
  ).map((l) => l.id);
  const readCustomer = async () =>
    (
      await tx
        .select({ phone: customers.normalizedPhone, email: customers.normalizedEmail })
        .from(customers)
        .where(eq(customers.id, r.customerId))
    )[0];
  const address = sentTo ?? (await readCustomer())?.email;
  if (!address) return;
  // The lock an unsubscribe and a correction of this address take, so each sees what the other wrote.
  for (const id of locationIds) await lockOptOut(tx, id, "email", address);
  const written = await write(tx, locationIds, address, source);
  if (source === BOUNCED_SOURCE) return;

  // Read after the locks: a correction that was saving the customer's new email has committed.
  const c = await readCustomer();
  if (written.includes(r.locationId)) {
    // A complaint is an opt-out, so the opt-out figures count this person, once (countsAsPersonOptedOut).
    const others = await samePersonAddresses(tx, r.locationId, address, {
      phone: c?.phone ?? undefined,
      email: c?.email ?? undefined,
    });
    const repeat = others.length > 0 && (await anyOptedOut(tx, r.locationId, others));
    await tx.insert(auditLog).values({
      locationId: r.locationId,
      entity: "customer",
      entityId: r.customerId,
      action: "opted_out",
      actor: "provider:resend",
      detail: `channel=email;scope=business${repeat ? `;${REPEAT}` : ""}`,
    });
  }
  if (c?.email && c.email !== address) await write(tx, locationIds, c.email, source);
}

// Whether the customer's email has a spam complaint at the location, for a correction to carry to their new address.
export async function hasComplaint(tx: Tx, locationId: string, email: string) {
  const [hit] = await tx
    .select({ id: suppressionList.id })
    .from(suppressionList)
    .where(
      and(
        eq(suppressionList.locationId, locationId),
        eq(suppressionList.channel, "email"),
        eq(suppressionList.address, email),
        eq(suppressionList.source, COMPLAINED_SOURCE),
      ),
    );
  return !!hit;
}

// For an address the customer is given by a correction: their complaint goes with them.
export const carryComplaint = (tx: Tx, locationId: string, email: string) =>
  write(tx, [locationId], email, COMPLAINED_SOURCE);

// Gives a location just added to the business the blocks its other locations have. The caller holds the business row
// (for update).
export async function copyEmailBlocks(tx: Tx, businessId: string, locationId: string) {
  const rows = await tx
    .selectDistinctOn([suppressionList.address], {
      address: suppressionList.address,
      source: suppressionList.source,
      createdAt: suppressionList.createdAt,
    })
    .from(suppressionList)
    .innerJoin(locations, eq(locations.id, suppressionList.locationId))
    .where(
      and(
        eq(locations.businessId, businessId),
        eq(suppressionList.channel, "email"),
        inArray(suppressionList.source, EMAIL_ONLY_SOURCES),
      ),
    )
    .orderBy(asc(suppressionList.address), desc(eq(suppressionList.source, COMPLAINED_SOURCE)));
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(suppressionList)
      .values(rows.slice(i, i + 1000).map((r) => ({ ...r, locationId, channel: "email" as const })))
      .onConflictDoNothing();
}
