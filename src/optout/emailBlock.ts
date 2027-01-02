// What a hard bounce or a spam complaint on a review email does (SPEC FR-8, decided 2027-01-02). A hard bounce stops
// later review emails to that address; a spam complaint is the customer's opt-out from email. Both apply only at the
// business that sent the email, and neither touches texts.
//
// Kept as ordinary suppression_list rows under their own sources (./deletionBlock.ts), one per location of the business
// and never platform-wide, so the check before each send honors them and a later import with the address is stored but
// not emailed. copyEmailBlocks gives them to a location added later. isOptedOut (src/requests/requests.ts) ignores them
// for a text. Errors and audit rows carry IDs and codes only.
import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { auditLog, businesses, customers, locations, reviewRequests, suppressionList, visits } from "../db/schema";
import {
  BOUNCED_SOURCE,
  COMPLAINED_SOURCE,
  COMPLAINED_SOURCES,
  EMAIL_ONLY_SOURCES,
  notAnOptOut,
  onlyDeletionMark,
  REPLACED_SOURCE,
  REPLACED_SOURCES,
  REPLACED_SUFFIX,
  withDeletionMark,
} from "./deletionBlock";
import { anyOptedOut, lockOptOut, REPEAT, samePersonAddresses } from "./optout";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type EmailBlock = typeof BOUNCED_SOURCE | typeof COMPLAINED_SOURCE;

// The business's locations, always in ID order, the order every writer of several rows takes them in.
const locationIdsOf = async (tx: Tx, businessId: string) =>
  (
    await tx
      .select({ id: locations.id })
      .from(locations)
      .where(eq(locations.businessId, businessId))
      .orderBy(asc(locations.id))
  ).map((l) => l.id);

// Returns the locations where the row is new or took over one that was not an opt-out.
async function write(tx: Tx, locationIds: string[], address: string, source: EmailBlock) {
  if (!locationIds.length) return []; // the business was purged meanwhile
  const replaced = inArray(suppressionList.source, REPLACED_SOURCES);
  const rows = await tx
    .insert(suppressionList)
    .values(locationIds.map((locationId) => ({ locationId, channel: "email" as const, address, source })))
    .onConflictDoUpdate({
      target: [suppressionList.locationId, suppressionList.channel, suppressionList.address],
      set: {
        source: sql`case when ${onlyDeletionMark} then ${withDeletionMark(source)}::text when ${replaced} then ${source + REPLACED_SUFFIX}::text else ${source}::text end`,
        createdAt: sql`now()`,
      },
      // Any other block says more than a bounce does. A complaint takes over whatever is not an opt-out.
      setWhere: source === BOUNCED_SOURCE ? eq(suppressionList.source, REPLACED_SOURCE) : notAnOptOut,
    })
    .returning({ locationId: suppressionList.locationId });
  return rows.map((r) => r.locationId);
}

const emailRow = (locationId: string, email: string) =>
  and(
    eq(suppressionList.locationId, locationId),
    eq(suppressionList.channel, "email"),
    eq(suppressionList.address, email),
  );
// The bounce or complaint itself, without the mark of a correction.
const baseSource = sql<string>`split_part(${suppressionList.source}, ',', 1)`;
const withReplacedMark = and(
  inArray(suppressionList.source, REPLACED_SOURCES),
  ne(suppressionList.source, REPLACED_SOURCE),
);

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
  const locationIds = await locationIdsOf(tx, r.businessId);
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

  // A correction holds the lock of the customer's current email until it commits (hasOptedOut). Waiting for it and
  // reading again, until the email is one we have the lock for, finds the address they end up with.
  let c = await readCustomer();
  for (let locked = address; c?.email && c.email !== locked; c = await readCustomer()) {
    locked = c.email;
    await lockOptOut(tx, r.locationId, "email", locked);
  }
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
    .where(and(emailRow(locationId, email), inArray(suppressionList.source, COMPLAINED_SOURCES)));
  return !!hit;
}

// For an address the customer is given by a correction: their complaint goes with them, at the whole business. The
// caller holds the business row.
export const carryComplaint = async (tx: Tx, businessId: string, email: string) =>
  write(tx, await locationIdsOf(tx, businessId), email, COMPLAINED_SOURCE);

// For an address a correction replaces that bounced or was complained about: it is blocked for texts there too.
export const markReplaced = (tx: Tx, locationId: string, email: string) =>
  tx
    .update(suppressionList)
    .set({ source: sql`${suppressionList.source} || ${REPLACED_SUFFIX}::text` })
    .where(and(emailRow(locationId, email), inArray(suppressionList.source, EMAIL_ONLY_SOURCES)));

// For an address a correction puts back: what remains is the bounce or complaint itself.
export const unmarkReplaced = (tx: Tx, locationId: string, email: string) =>
  tx
    .update(suppressionList)
    .set({ source: baseSource })
    .where(and(emailRow(locationId, email), withReplacedMark));

// Gives a location just added to the business the blocks its other locations have. The caller holds the business row
// (for update).
export async function copyEmailBlocks(tx: Tx, businessId: string, locationId: string) {
  const rows = await tx
    .selectDistinctOn([suppressionList.address], {
      address: suppressionList.address,
      source: baseSource, // a correction replaced the address at its own location only
      createdAt: suppressionList.createdAt,
    })
    .from(suppressionList)
    .innerJoin(locations, eq(locations.id, suppressionList.locationId))
    .where(
      and(
        eq(locations.businessId, businessId),
        eq(suppressionList.channel, "email"),
        or(inArray(suppressionList.source, EMAIL_ONLY_SOURCES), withReplacedMark),
      ),
    )
    .orderBy(asc(suppressionList.address), desc(inArray(suppressionList.source, COMPLAINED_SOURCES)));
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(suppressionList)
      .values(rows.slice(i, i + 1000).map((r) => ({ ...r, locationId, channel: "email" as const })))
      .onConflictDoNothing();
}
