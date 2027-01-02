// Offboarded-business retention (SPEC Security and privacy, "Retention: ... everything for a business within 30 days
// of offboarding"). Deletes every business that has been offboarded for 29 days or more: one day before the limit, so
// a daily run that comes a day late still deletes in time (same margin as the review purge, src/reviews/purge.ts).
//
// Deleting the business row deletes everything under it by cascade: locations, customers, visits, review requests,
// reviews, reply drafts, owner sessions, Google tokens, sheet sources, consent attestations, hosted opt-in records,
// location-level opt-outs and every account_businesses link to it.
//
// A login (owner_accounts) that signed up with the business is first moved to another business it is linked to, so
// it keeps access to that business (FR-25, owner decision 2026-11-30): see moveLogins. A login with no other business
// it can move to is deleted with the business, with its tokens and sessions, as before.
//
// What is kept, on purpose:
// - Platform-wide opt-outs (suppression_list rows with no location): an opt-out must keep blocking that phone or email
//   for every other business (FR-8).
// - Copies of its location-level opt-outs (5 years) and consent attestations (4 years), both counted from offboarding
//   (O-158-3, decided 2026-12-23): see keepRecords. src/retention/consent.ts deletes them.
// - audit_log: IDs and actions only (FR-19), with no foreign key, so it survives. One row per deleted business.
//
// offboarded_at is set by a database trigger when status becomes offboarded and cleared if it changes back
// (migration 0016), so a business switched back to live before the deadline is never deleted.
//
// A business whose delete fails (for example a lock timeout or a database error) is rolled back, logged by ID and
// skipped; the others are still deleted, then RetentionPurgeIncompleteError is thrown so the job reports the failure
// and is retried (audit O-59-1).
//
// Not done here: revoking Google access. SPEC says tokens are revoked on offboarding (FR-20), which happens at
// offboarding time, not 30 days later. Deleting the business deletes our encrypted copy of the token.
import { and, asc, eq, gt, inArray, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import {
  accountBusinesses,
  auditLog,
  businesses,
  consentAttestations,
  locations,
  offboardedAttestations,
  offboardedOptOuts,
  ownerAccounts,
  suppressionList,
} from "../db/schema";
import { NOBODY_ASKED_SOURCES } from "../optout/deletionBlock";
import {
  countsTowardStop,
  logPurgeFailure,
  MAX_CONSECUTIVE_FAILURES,
  RetentionPurgeIncompleteError,
} from "./incomplete";

export const OFFBOARDED_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTOR = "system:retention";

export type BusinessPurgeResult = { businesses: number; cutoff: Date };

export async function purgeOffboardedBusinesses(
  opts: { now?: Date; marginMs?: number } = {},
  db: Db = defaultDb,
): Promise<BusinessPurgeResult> {
  const now = opts.now ?? new Date();
  const marginMs = opts.marginMs ?? DAY_MS;
  if (!Number.isFinite(marginMs) || marginMs < 0 || marginMs >= OFFBOARDED_RETENTION_DAYS * DAY_MS)
    throw new Error("purgeOffboardedBusinesses: marginMs must be between 0 and 30 days");
  const cutoff = new Date(now.getTime() - OFFBOARDED_RETENTION_DAYS * DAY_MS + marginMs);

  // Oldest first, so the business closest to (or past) its deadline goes first.
  const due = await db
    .select({ id: businesses.id })
    .from(businesses)
    .where(and(eq(businesses.status, "offboarded"), lte(businesses.offboardedAt, cutoff)))
    .orderBy(asc(businesses.offboardedAt), asc(businesses.id));

  let deleted = 0;
  let failed = 0;
  // One business per transaction: a large business never holds locks on the others, and a failure rolls back and
  // skips only that business (audit O-59-1). The rest are still deleted in this run; the job then reports the
  // failure and is retried (RetentionPurgeIncompleteError).
  let inARow = 0;
  for (const [i, { id }] of due.entries()) {
    if (inARow >= MAX_CONSECUTIVE_FAILURES) {
      failed += due.length - i; // not tried; the retry or the next run picks them up
      break;
    }
    try {
      if (await purgeOne(db, id, cutoff)) deleted++;
      inARow = 0;
    } catch (e) {
      failed++;
      inARow = countsTowardStop(e) ? inARow + 1 : 0;
      logPurgeFailure("business", id, e);
    }
  }
  if (failed) throw new RetentionPurgeIncompleteError("businesses", deleted, failed);
  return { businesses: deleted, cutoff };
}

// Deletes one business if it is still offboarded past the cutoff. Returns false when it no longer is.
async function purgeOne(db: Db, id: string, cutoff: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Re-checked under the row lock: a business switched back from offboarded since the query is kept.
    const [b] = await tx
      .select({ id: businesses.id })
      .from(businesses)
      .where(and(eq(businesses.id, id), eq(businesses.status, "offboarded"), lte(businesses.offboardedAt, cutoff)))
      .for("update");
    if (!b) return false;
    await moveLogins(tx, b.id, cutoff);
    await keepRecords(tx, b.id);
    await tx.delete(businesses).where(inArray(businesses.id, [b.id]));
    await tx.insert(auditLog).values({
      entity: "business",
      entityId: b.id,
      action: "purged",
      actor: ACTOR,
      detail: `reason=offboarded_${OFFBOARDED_RETENTION_DAYS}d`,
    });
    return true;
  });
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// Copies what outlives the business, in the purge's transaction: a failure rolls the copy back with the delete, and a
// business is never deleted without it. offboarded_at is set for every business the purge picks.
async function keepRecords(tx: Tx, businessId: string) {
  const offboardedAt = sql<Date>`${businesses.offboardedAt}`.as("offboarded_at");
  await tx.insert(offboardedOptOuts).select(
    tx
      .select({
        id: suppressionList.id,
        businessId: sql<string>`${businesses.id}`.as("business_id"),
        businessName: sql<string>`${businesses.name}`.as("business_name"),
        locationId: sql<string>`${locations.id}`.as("location_id"),
        channel: suppressionList.channel,
        address: suppressionList.address,
        source: suppressionList.source,
        optedOutAt: suppressionList.createdAt,
        offboardedAt,
      })
      .from(suppressionList)
      .innerJoin(locations, eq(locations.id, suppressionList.locationId))
      .innerJoin(businesses, eq(businesses.id, locations.businessId))
      // Not an address a correction replaced or that bounced: nobody opted out there, so it goes with the business (audit F-237-1).
      .where(and(eq(businesses.id, businessId), notInArray(suppressionList.source, NOBODY_ASKED_SOURCES))),
  );
  await tx.insert(offboardedAttestations).select(
    tx
      .select({
        id: consentAttestations.id,
        businessId: consentAttestations.businessId,
        businessName: sql<string>`${businesses.name}`.as("business_name"),
        signedAt: consentAttestations.signedAt,
        documentRef: consentAttestations.documentRef,
        listDescription: consentAttestations.listDescription,
        offboardedAt,
      })
      .from(consentAttestations)
      .innerJoin(businesses, eq(businesses.id, consentAttestations.businessId))
      .where(eq(businesses.id, businessId)),
  );
}

// FR-25 (owner decision 2026-11-30): before a business is deleted, each login that signed up with it
// (owner_accounts.business_id) is moved to another business it is linked to, so it keeps access to that business,
// its account sessions and its links. Runs in the purge's per-business transaction, so a failure rolls the move back
// with the delete, and a retry simply does it again (a moved login no longer points at this business).
//
// The business it moves to is one of its account_businesses links, which therefore already has a row, and must:
// - not be this business, or another business this purge is due to delete (offboarded on or before the cutoff);
// - not already be another login's sign-up business: owner_accounts.business_id is unique (migration 0008), and
//   dropping that is a schema change for the owner to decide. Such a login is deleted with the business, as before.
// Among those, a business that is not offboarded comes first, then the oldest link, then the lowest business ID.
//
// Audit rows carry IDs only.
async function moveLogins(tx: Tx, businessId: string, cutoff: Date) {
  const logins = await tx
    .select({ id: ownerAccounts.id })
    .from(ownerAccounts)
    .where(eq(ownerAccounts.businessId, businessId))
    .for("update");
  for (const { id: accountId } of logins) {
    const [to] = await tx
      .select({ businessId: accountBusinesses.businessId })
      .from(accountBusinesses)
      .innerJoin(businesses, eq(businesses.id, accountBusinesses.businessId))
      .where(
        and(
          eq(accountBusinesses.accountId, accountId),
          ne(accountBusinesses.businessId, businessId),
          or(ne(businesses.status, "offboarded"), isNull(businesses.offboardedAt), gt(businesses.offboardedAt, cutoff)),
          sql`not exists (select 1 from ${ownerAccounts} o where o.business_id = ${accountBusinesses.businessId})`,
        ),
      )
      .orderBy(
        sql`${businesses.status} = 'offboarded'`,
        asc(accountBusinesses.createdAt),
        asc(accountBusinesses.businessId),
      )
      .limit(1);
    if (to) {
      await tx.update(ownerAccounts).set({ businessId: to.businessId }).where(eq(ownerAccounts.id, accountId));
      await tx.insert(auditLog).values({
        entity: "owner_account",
        entityId: accountId,
        action: "sign_up_business_moved",
        actor: ACTOR,
        detail: `from=${businessId} to=${to.businessId}`,
      });
    } else {
      await tx.insert(auditLog).values({
        entity: "owner_account",
        entityId: accountId,
        action: "purged",
        actor: ACTOR,
        detail: `reason=sign_up_business_purged business=${businessId}`,
      });
    }
  }
}
