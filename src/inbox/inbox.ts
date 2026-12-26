// Owner approval inbox (SPEC FR-13, FR-14, Flow 3 steps 4-5; AI reply generation: flags). Every query is scoped to the
// session's location, which comes from the session and never from the request. Nothing here posts to Google: an
// approved draft waits for the poster (FR-15), and nothing is ever approved without an owner action.
// Audit rows carry IDs, edited yes/no and minutes to approve, never review or reply text.
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { accountBusinesses, auditLog, businesses, locations, ownerSessions, replyDrafts, reviews } from "../db/schema";
import { isMissingTable } from "../accounts/accounts";
import { MAX_REPLY_BYTES, REPLY_REFUSED } from "../google/businessProfile";
import type { OwnerSession } from "./auth";

const HOUR = 60 * 60 * 1000;
export const OVERDUE_MS = 48 * HOUR; // Flow 3 step 5
export const POSTED_WINDOW_MS = 30 * 24 * HOUR; // FR-13: replies posted in the last 30 days
export const MAX_REPLY_CHARS = 4000; // Google caps a reply at 4096 bytes; leave room for multi-byte text

// Drafts the owner has to act on. failed: an approved reply that could not be posted (D-21).
export const WAITING_FOR_OWNER = ["awaiting_owner", "held", "failed"] as const;
// A flagged draft needs the owner's confirmation, also when it comes back after a failed post.
export const needsCare = (d: { status: string; flags: string[] }) =>
  d.status === "held" || (d.status === "failed" && d.flags.length > 0);

// The model could not draft a reply (src/reviews/draft.ts, handToOwner): the box is empty and the owner writes it.
export const needsWriting = (d: { status: string; draftText: string }) => d.status === "held" && !d.draftText;

export type InboxItem = {
  draftId: string;
  status: "awaiting_owner" | "held" | "approved" | "posted" | "failed";
  // Why an approved reply came back (status failed, D-21): Google refused it, or we could not post it for 3 days.
  problem: "refused" | "not_posted" | null;
  rating: number;
  reviewerName: string | null;
  reviewText: string | null;
  reviewPostedAt: Date | null;
  flags: string[];
  draftText: string;
  finalText: string | null;
  createdAt: Date;
  approvedAt: Date | null;
  postedAt: Date | null;
  overdue: boolean;
};

export type Inbox = { pending: InboxItem[]; approved: InboxItem[]; posted: InboxItem[] };

// Which business and location the inbox is for, by the name the owner sees (FR-25): the login's nickname when the
// session is tied to a login (opened from /account, or an emailed link for the login's own business) and the owner
// set one, else the official business name (D-16). fromAccount: tied to a login (accountId), so the page offers the
// business switcher and Settings.
export type InboxContext = {
  label: string;
  locationName: string;
  fromAccount: boolean;
  accountId: string | null;
  businessId: string;
};

export async function inboxContext(session: OwnerSession, db: Db = defaultDb): Promise<InboxContext | null> {
  const q = (withNickname: boolean) => {
    const base = db
      .select({
        name: businesses.name,
        nickname: withNickname ? accountBusinesses.nickname : sql<string | null>`null`,
        locationName: locations.name,
        accountId: ownerSessions.accountId,
        businessId: businesses.id,
      })
      .from(ownerSessions)
      .innerJoin(locations, eq(locations.id, ownerSessions.locationId))
      .innerJoin(businesses, eq(businesses.id, locations.businessId));
    const joined = withNickname
      ? base.leftJoin(
          accountBusinesses,
          and(
            eq(accountBusinesses.accountId, ownerSessions.accountId),
            eq(accountBusinesses.businessId, businesses.id),
          ),
        )
      : base;
    return joined.where(and(eq(ownerSessions.id, session.sessionId), eq(ownerSessions.locationId, session.locationId)));
  };
  // Before migration 0021 creates account_businesses: the official name, as before FR-25.
  const [row] = await q(true).catch((e) => {
    if (isMissingTable(e)) return q(false);
    throw e;
  });
  if (!row) return null;
  return {
    label: row.nickname ?? row.name,
    locationName: row.locationName,
    fromAccount: !!row.accountId,
    accountId: row.accountId,
    businessId: row.businessId,
  };
}

// How many drafts wait for the owner at each location (awaiting approval, held or not posted), for the business switcher and the
// account page. Only counts; callers pass locations the owner's login is linked to.
export async function waitingCounts(locationIds: string[], db: Db = defaultDb): Promise<Map<string, number>> {
  if (!locationIds.length) return new Map();
  const rows = await db
    .select({ locationId: replyDrafts.locationId, n: sql<number>`count(*)::int` })
    .from(replyDrafts)
    .where(and(inArray(replyDrafts.locationId, locationIds), inArray(replyDrafts.status, WAITING_FOR_OWNER)))
    .groupBy(replyDrafts.locationId);
  return new Map(rows.map((r) => [r.locationId, r.n]));
}

export async function listInbox(session: OwnerSession, opts: { now?: Date } = {}, db: Db = defaultDb): Promise<Inbox> {
  const now = opts.now ?? new Date();
  const cols = {
    draftId: replyDrafts.id,
    status: replyDrafts.status,
    rating: reviews.rating,
    reviewerName: reviews.reviewerName,
    reviewText: reviews.text,
    reviewPostedAt: reviews.postedAt,
    flags: reviews.flags,
    draftText: replyDrafts.draftText,
    finalText: replyDrafts.finalText,
    createdAt: replyDrafts.createdAt,
    approvedAt: replyDrafts.approvedAt,
    postedAt: replyDrafts.postedAt,
    failure: sql<string | null>`case when ${replyDrafts.status} = 'failed' then (
      select ${auditLog.detail} from ${auditLog}
      where ${auditLog.entity} = 'reply_draft' and ${auditLog.entityId} = ${replyDrafts.id}
        and ${auditLog.action} in ('reply_post_failed', 'reply_post_blocked')
      order by ${auditLog.at} desc limit 1) end`,
  };
  const base = () =>
    db
      .select(cols)
      .from(replyDrafts)
      .innerJoin(reviews, and(eq(reviews.id, replyDrafts.reviewId), eq(reviews.locationId, replyDrafts.locationId)));
  const here = eq(replyDrafts.locationId, session.locationId);

  const [pending, approved, posted] = await Promise.all([
    base()
      .where(and(here, inArray(replyDrafts.status, WAITING_FOR_OWNER)))
      .orderBy(asc(replyDrafts.createdAt)),
    base()
      .where(and(here, eq(replyDrafts.status, "approved")))
      .orderBy(desc(replyDrafts.approvedAt)),
    base()
      .where(
        and(
          here,
          eq(replyDrafts.status, "posted"),
          gt(replyDrafts.postedAt, new Date(now.getTime() - POSTED_WINDOW_MS)),
        ),
      )
      .orderBy(desc(replyDrafts.postedAt)),
  ]);
  const item = ({ failure, ...r }: (typeof pending)[number]): InboxItem => ({
    ...r,
    problem:
      r.status !== "failed" ? null : REPLY_REFUSED.has(failure?.replace("code=", "") ?? "") ? "refused" : "not_posted",
    status: r.status as InboxItem["status"],
    overdue:
      (r.status === "awaiting_owner" || r.status === "held") && now.getTime() - r.createdAt.getTime() >= OVERDUE_MS,
  });
  return { pending: pending.map(item), approved: approved.map(item), posted: posted.map(item) };
}

// approve: one-tap approval, only for a draft without flags (awaiting_owner).
// approve_anyway: a held (flagged) draft, after the owner confirms they read it.
// edit: the text in the reply box is approved (held or not). Unchanged text on a held draft is not an edit, so it
// needs confirmed, like approve_anyway.
// reject: the draft is never posted.
// A failed draft (D-21) takes edit and reject: the reply box holds the text the owner approved, and approving it
// again, changed or not, sends it to the poster once more. A flagged one needs confirmed again when unchanged.
export type Decision =
  | { action: "approve" }
  | { action: "approve_anyway"; confirmed: boolean }
  | { action: "edit"; text: string; confirmed?: boolean }
  | { action: "reject" };

export type DecisionResult =
  | { ok: true; status: "approved" | "rejected"; edited: boolean }
  | { ok: false; reason: "not_found" | "not_allowed" | "needs_confirmation" | "empty_text" | "too_long" };

const ALLOWED_FROM = {
  approve: ["awaiting_owner"],
  approve_anyway: ["held"],
  edit: WAITING_FOR_OWNER,
  reject: WAITING_FOR_OWNER,
} as const;

export async function decide(
  session: OwnerSession,
  draftId: string,
  decision: Decision,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<DecisionResult> {
  const now = opts.now ?? new Date();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(draftId))
    return { ok: false, reason: "not_found" };
  if (decision.action === "approve_anyway" && !decision.confirmed) return { ok: false, reason: "needs_confirmation" };
  let text: string | undefined;
  if (decision.action === "edit") {
    text = decision.text.replace(/\r\n/g, "\n").trim();
    if (!text) return { ok: false, reason: "empty_text" };
    // Google takes at most 4,096 UTF-8 bytes (FR-15); accented or emoji text reaches that before 4,000 characters.
    if (text.length > MAX_REPLY_CHARS || Buffer.byteLength(text, "utf8") > MAX_REPLY_BYTES)
      return { ok: false, reason: "too_long" };
  }

  return db.transaction(async (tx) => {
    // Lock the draft so a double submit or a second tab sees the first decision.
    const [d] = await tx
      .select({
        status: replyDrafts.status,
        draftText: replyDrafts.draftText,
        finalText: replyDrafts.finalText,
        createdAt: replyDrafts.createdAt,
        flags: reviews.flags,
      })
      .from(replyDrafts)
      .innerJoin(reviews, eq(reviews.id, replyDrafts.reviewId))
      .where(and(eq(replyDrafts.id, draftId), eq(replyDrafts.locationId, session.locationId)))
      .for("update", { of: replyDrafts });
    if (!d) return { ok: false, reason: "not_found" } as const; // includes another location's draft
    if (!(ALLOWED_FROM[decision.action] as readonly string[]).includes(d.status))
      return { ok: false, reason: "not_allowed" } as const;

    // A held draft has no one-tap approve (SPEC, AI reply generation: "the owner must edit it or open it and confirm
    // 'Approve anyway'"). Saving the pre-filled reply unchanged is not an edit, so it needs the confirmation too.
    const again = d.status === "failed";
    const shown = again ? (d.finalText ?? d.draftText) : d.draftText; // what the reply box held
    const flagged = needsCare(d);
    const unchanged = text !== undefined && text === shown.replace(/\r\n/g, "\n").trim();
    if (decision.action === "edit" && flagged && unchanged && !decision.confirmed)
      return { ok: false, reason: "needs_confirmation" } as const;

    const approving = decision.action !== "reject";
    const finalText = approving ? (unchanged ? shown : (text ?? shown)) : null;
    // Approve anyway without text, on a draft the owner has to write: there is nothing to approve.
    if (approving && !finalText?.trim()) return { ok: false, reason: "empty_text" } as const;
    const edited = approving && finalText !== d.draftText;
    await tx
      .update(replyDrafts)
      .set(
        approving
          ? { status: "approved", finalText, approvedSessionId: session.sessionId, approvedAt: now }
          : { status: "rejected" },
      )
      .where(and(eq(replyDrafts.id, draftId), eq(replyDrafts.locationId, session.locationId)));

    const minutes = Math.max(0, Math.round((now.getTime() - d.createdAt.getTime()) / 60000));
    await tx.insert(auditLog).values({
      locationId: session.locationId,
      entity: "reply_draft",
      entityId: draftId,
      // approved_again: the monthly report counts each reply's first approval and the time it took.
      action: approving ? (again ? "approved_again" : "approved") : "rejected",
      actor: `owner_session:${session.sessionId}`,
      detail: approving
        ? `edited=${edited ? "yes" : "no"};minutes=${minutes};flagged=${flagged ? "yes" : "no"}`
        : `minutes=${minutes};flagged=${flagged ? "yes" : "no"}`,
    });
    return { ok: true, status: approving ? "approved" : "rejected", edited } as const;
  });
}
