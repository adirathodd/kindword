// The waitlist as the operator reads it (SPEC D-8). The notice emailed for each request leaves out personal details
// (src/waitlist/waitlist.ts), so this list is where the operator sees who joined. Read-only.
import { desc } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { waitlistEntries } from "../db/schema";
import type { WaitlistEntry } from "./waitlistDeletion";

export const WAITLIST_PAGE_SIZE = 50;

export type WaitlistView = { entries: WaitlistEntry[]; total: number; page: number; pages: number };

// Latest request first. page: from the URL, so anything that is not a page number shows the first page, and a number
// past the end shows the last one.
export async function listWaitlist(page: string | null, db: Db = defaultDb): Promise<WaitlistView> {
  const total = await db.$count(waitlistEntries);
  const pages = Math.max(1, Math.ceil(total / WAITLIST_PAGE_SIZE));
  const wanted = /^\d{1,6}$/.test(page ?? "") ? Math.max(1, Number(page)) : 1;
  const current = Math.min(wanted, pages);
  const entries = await db
    .select()
    .from(waitlistEntries)
    .orderBy(desc(waitlistEntries.updatedAt), desc(waitlistEntries.id))
    .limit(WAITLIST_PAGE_SIZE)
    .offset((current - 1) * WAITLIST_PAGE_SIZE);
  return { entries, total, page: current, pages };
}
