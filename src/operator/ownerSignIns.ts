// Operator ends owner sign-ins (SPEC Security: "the operator can revoke them"; Sign-out scope, A-78-1: other devices
// stay signed in "until a password reset or operator revoke"; Risks: sign-in link forwarded or leaked). For one
// business this ends, in one transaction:
//   - every inbox session and unused emailed sign-in link of its locations (revokeOwnerSessions), and
//   - every account session, and unused emailed confirm-your-email and password-reset link, of the logins that reach it
//     (either link signs its holder in). An inbox session alone is not enough: a device still signed in
//     at /account could open the inbox again.
// Inbox sessions of other businesses the same login covers stay open: this action is about one business. No password or
// link to the business changes, so the owner can sign in again at once; a known password needs a reset as well.
// Offboarding does this by itself (./status.ts, owner 2026-12-23). Allowed for an offboarded business too: its reviews stay readable in the inbox until the purge.
// Audit rows carry IDs only.
import { and, asc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import {
  accountBusinesses,
  accountSessions,
  accountTokens,
  auditLog,
  businesses,
  locations,
  ownerAccounts,
  ownerSessions,
} from "../db/schema";
import { revokeOwnerSessions } from "../inbox/auth";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";

// inboxes: signed-in inbox sessions. links: emailed links, not used and not expired, that sign their holder in (sign-in,
// confirm your email, password reset). accounts: signed-in account sessions of the logins that reach the business.
export type OwnerSignIns = { inboxes: number; links: number; accounts: number };

// The logins that reach the business: the one that signed up with it, and any linked to it (FR-25), disabled or not.
const loginsOf = (businessId: string, db: Pick<Db, "select">) =>
  or(
    eq(ownerAccounts.businessId, businessId),
    inArray(
      ownerAccounts.id,
      db
        .select({ id: accountBusinesses.accountId })
        .from(accountBusinesses)
        .where(eq(accountBusinesses.businessId, businessId)),
    ),
  );

// What is open now, as counts only.
export async function ownerSignIns(
  businessId: string,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<OwnerSignIns> {
  if (!UUID_RE.test(businessId)) return { inboxes: 0, links: 0, accounts: 0 };
  const now = opts.now ?? new Date();
  const rows = await db
    .select({ sessionExpiresAt: ownerSessions.sessionExpiresAt })
    .from(ownerSessions)
    .innerJoin(locations, eq(locations.id, ownerSessions.locationId))
    .where(
      and(
        eq(locations.businessId, businessId),
        isNull(ownerSessions.revokedAt),
        or(
          gt(ownerSessions.sessionExpiresAt, now),
          and(isNull(ownerSessions.sessionTokenHash), gt(ownerSessions.tokenExpiresAt, now)),
        ),
      ),
    );
  const inboxes = rows.filter((r) => r.sessionExpiresAt).length;
  const accounts = await db.$count(
    accountSessions,
    and(
      inArray(
        accountSessions.accountId,
        db.select({ id: ownerAccounts.id }).from(ownerAccounts).where(loginsOf(businessId, db)),
      ),
      gt(accountSessions.expiresAt, now),
      isNull(accountSessions.revokedAt),
    ),
  );
  const accountLinks = await db.$count(
    accountTokens,
    and(
      inArray(
        accountTokens.accountId,
        db.select({ id: ownerAccounts.id }).from(ownerAccounts).where(loginsOf(businessId, db)),
      ),
      gt(accountTokens.expiresAt, now),
      isNull(accountTokens.usedAt),
    ),
  );
  return { inboxes, links: rows.length - inboxes + accountLinks, accounts };
}

// Ends them all. null when there is no such business. Nothing open is not an error, so a repeated submit is safe.
export async function endOwnerSignIns(
  session: OperatorSession,
  businessId: string,
  opts: { now?: Date } = {},
  db: Pick<Db, "transaction"> = defaultDb,
): Promise<{ ended: number } | null> {
  if (!UUID_RE.test(businessId)) return null;
  const now = opts.now ?? new Date();
  const actor = `operator_session:${session.sessionId}`;
  return db.transaction(async (tx) => {
    const [biz] = await tx.select({ id: businesses.id }).from(businesses).where(eq(businesses.id, businessId));
    if (!biz) return null;
    // Links first, then account sessions, then inboxes. openInbox (src/accounts/accounts.ts) locks its account session:
    // either it finds it ended, or this waits for it and the new inbox is ended below.
    const links = await tx
      .update(accountTokens)
      .set({ usedAt: now })
      .where(
        and(
          inArray(
            accountTokens.accountId,
            tx.select({ id: ownerAccounts.id }).from(ownerAccounts).where(loginsOf(businessId, tx)),
          ),
          gt(accountTokens.expiresAt, now),
          isNull(accountTokens.usedAt),
        ),
      )
      .returning({ id: accountTokens.id, accountId: accountTokens.accountId });
    const accounts = await tx
      .update(accountSessions)
      .set({ revokedAt: now })
      .where(
        and(
          inArray(
            accountSessions.accountId,
            tx.select({ id: ownerAccounts.id }).from(ownerAccounts).where(loginsOf(businessId, tx)),
          ),
          gt(accountSessions.expiresAt, now),
          isNull(accountSessions.revokedAt),
        ),
      )
      .returning({ id: accountSessions.id, accountId: accountSessions.accountId });
    const rows = [
      ...links.map((l) => ({ ...l, entity: "account_token" })),
      ...accounts.map((a) => ({ ...a, entity: "account_session" })),
    ];
    if (rows.length)
      await tx.insert(auditLog).values(
        rows.map((a) => ({
          entity: a.entity,
          entityId: a.id,
          action: "revoked",
          actor,
          detail: `account=${a.accountId},business=${businessId}`,
          at: now,
        })),
      );
    let ended = rows.length;
    const locs = await tx
      .select({ id: locations.id })
      .from(locations)
      .where(eq(locations.businessId, businessId))
      .orderBy(asc(locations.id));
    for (const l of locs) ended += await revokeOwnerSessions(l.id, { now, actor }, tx);
    return { ended };
  });
}
