// Deleting a landing-page waitlist entry when the person asks (SPEC Security, Retention; D-8: "at once on request";
// the Kindword privacy page offers it). The operator finds the entry by email, sees it, and deletes it. Entries nobody
// asks about go 12 months after the latest request (src/retention/waitlist.ts).
//
// The audit row holds the entry's ID, never a name or email: that would keep what they asked us to delete.
import { and, eq, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, waitlistEntries } from "../db/schema";
import { normalizeEmail } from "../accounts/accounts";
import { isWaitlistEmail } from "../waitlist/waitlist";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";

export type WaitlistEntry = typeof waitlistEntries.$inferSelect;

// The email as the waitlist stores it, or null. The same check as the waitlist form, so every entry can be found.
export function parseWaitlistEmail(raw: string) {
  const email = normalizeEmail(raw);
  return isWaitlistEmail(email) ? email : null;
}

// Names the entry as the operator saw it: its ID and latest request. A repeat request moves the second part.
export const shownEntry = (e: Pick<WaitlistEntry, "id" | "updatedAt">) => `${e.id}/${e.updatedAt.getTime()}`;

// A database error quotes the query's values; rethrow one that does not, so no email reaches the runtime log.
const quiet = (what: string) => (e: unknown) => {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null; // drizzle wraps the pg error as the cause
  const code = err?.cause?.code ?? err?.code;
  throw new Error(`${what} failed (${typeof code === "string" ? code : "unknown"})`);
};

const findEntry = async (email: string, db: Pick<Db, "select">): Promise<WaitlistEntry | null> =>
  (await db.select().from(waitlistEntries).where(eq(waitlistEntries.normalizedEmail, email)))[0] ?? null;

export const findWaitlistEntry = (email: string, db: Db = defaultDb) =>
  findEntry(email, db).catch(quiet("finding a waitlist entry"));

// shown: shownEntry() of the entry the operator confirmed. "changed": the person has asked to join again since, so
// nothing is deleted until the operator has seen that. Idempotent: submitted again, it finds nothing and writes nothing.
export const deleteWaitlistEntry = (
  session: OperatorSession,
  email: string,
  shown: string,
  db: Db = defaultDb,
): Promise<"deleted" | "already_gone" | "changed"> => {
  const [id, at] = shown.split("/");
  const valid = UUID_RE.test(id) && /^\d{1,15}$/.test(at ?? "");
  return db
    .transaction(async (tx) => {
      const [gone] = valid
        ? await tx
            .delete(waitlistEntries)
            .where(
              and(
                eq(waitlistEntries.id, id),
                eq(waitlistEntries.normalizedEmail, email),
                sql`floor(extract(epoch from ${waitlistEntries.updatedAt}) * 1000) = ${at}::numeric`,
              ),
            )
            .returning({ id: waitlistEntries.id })
        : [];
      if (!gone) return (await findEntry(email, tx)) ? ("changed" as const) : ("already_gone" as const);
      await tx.insert(auditLog).values({
        entity: "waitlist_entry",
        entityId: gone.id,
        action: "deleted",
        actor: `operator_session:${session.sessionId}`,
        detail: "reason=request",
      });
      return "deleted" as const;
    })
    .catch(quiet("deleting a waitlist entry"));
};
