// Waitlist retention (SPEC Security, Retention; D-8, decided 2026-11-29): a landing-page waitlist row is deleted 12
// months after the person's latest request (updated_at, which a repeat request moves forward), or sooner on request
// (src/operator/waitlistDeletion.ts).
// Idempotent: a rerun finds nothing left. Returns a count only; the rows hold names and emails.
import { lte } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { waitlistEntries } from "../db/schema";
import { customerRetentionCutoff } from "./customers";

export async function purgeExpiredWaitlist(opts: { now?: Date } = {}, db: Db = defaultDb) {
  const cutoff = customerRetentionCutoff(opts.now ?? new Date()); // the same 12 calendar months
  const gone = await db
    .delete(waitlistEntries)
    .where(lte(waitlistEntries.updatedAt, cutoff))
    .returning({ id: waitlistEntries.id });
  return { waitlist: gone.length };
}
