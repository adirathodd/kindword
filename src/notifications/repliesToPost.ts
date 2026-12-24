// The operator's email about approved replies waiting to be posted by hand (SPEC FR-15 manual-posting fallback, owner
// 2026-12-23): at most one a day, and only when a reply is waiting. The replies are the ones the operator can post now
// (src/operator/manualPosts.ts): approved, nothing posts them automatically, the business is live and its written
// authorization is on record (D-20) and the location's Google access was not removed.
//
// A day is an Eastern calendar day, like the dashboard's times; the email goes out on the first run at or after
// SEND_HOUR that finds a reply waiting. It carries business and location names, counts, the earliest "Post by" date and
// links to the operator pages. Never review text, reviewer names or reply text, and nothing here logs.
//
// Idempotent (SPEC Reliability), like the owner's daily digest (./ownerEmails.ts): the run holds one advisory lock,
// checks the audit log for that day, sends with one provider idempotency key per day, and records the send in the same
// transaction. A failed send records nothing, so the next run tries again under the same key.
import { and, eq, isNull, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog } from "../db/schema";
import { sendOncePerPeriod, type EmailMessage, type EmailProvider } from "../email/provider";
import { repliesWaiting, type RepliesWaiting } from "../operator/manualPosts";
import { escapeHtml as e } from "../ui/escape";
import { localDayAndHour } from "./ownerEmails";

export const SEND_HOUR = 8;
const TIME_ZONE = "America/New_York";
const ACTION = "operator_replies_to_post_sent";
const ENTITY = "operator_email";

export type RepliesToPostDeps = { email: EmailProvider; operatorEmail: string; baseUrl: string; now?: Date };

const count = (n: number) => `${n} approved ${n === 1 ? "reply" : "replies"}`;
const total = (waiting: RepliesWaiting[]) => waiting.reduce((n, w) => n + w.replies, 0);

export function repliesToPostEmail(waiting: RepliesWaiting[], to: string, day: string, baseUrl: string): EmailMessage {
  const n = total(waiting);
  const head = `${count(n)} ${n === 1 ? "is" : "are"} waiting to be posted on Google by hand.`;
  const foot =
    "A reply that is not posted by its date is deleted with its review. You get this email at most once a day.";
  const lines = waiting.map((w) => ({
    text: `${w.businessName} (${w.locationName}): ${count(w.replies)}, post by ${w.postBy.toISOString().slice(0, 10)}`,
    url: `${baseUrl}/operator/businesses/${w.businessId}/locations/${w.locationId}/replies`,
  }));
  return {
    to,
    fromName: "Kindword",
    subject: `${count(n)} to post by hand`,
    text: [head, "", ...lines.map((l) => `- ${l.text}: ${l.url}`), "", foot].join("\n"),
    html: `<p>${e(head)}</p><ul>${lines
      .map((l) => `<li><a href="${e(l.url)}">${e(l.text)}</a></li>`)
      .join("")}</ul><p>${e(foot)}</p>`,
    headers: {},
    idempotencyKey: `operator-replies-to-post/${day}`,
  };
}

export async function sendRepliesToPostEmail(
  deps: RepliesToPostDeps,
  db: Db = defaultDb,
): Promise<{ sent: number; replies: number }> {
  const now = deps.now ?? new Date();
  const none = { sent: 0, replies: 0 };
  const { day, hour } = localDayAndHour(now, TIME_ZONE);
  if (hour < SEND_HOUR) return none;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('operator-replies-to-post'))`);
    const [already] = await tx
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entity, ENTITY),
          isNull(auditLog.entityId),
          eq(auditLog.action, ACTION),
          eq(auditLog.detail, `day=${day}`),
        ),
      )
      .limit(1);
    if (already) return none;
    const waiting = (await repliesWaiting(undefined, tx)).filter((w) => w.authorized && !w.accessRemoved);
    if (!waiting.length) return none;
    await sendOncePerPeriod(deps.email, repliesToPostEmail(waiting, deps.operatorEmail, day, deps.baseUrl)); // throws: retried
    await tx.insert(auditLog).values({
      locationId: null,
      entity: ENTITY,
      entityId: null,
      action: ACTION,
      actor: "system:operator_email",
      detail: `day=${day}`,
      at: now,
    });
    return { sent: 1, replies: total(waiting) };
  });
}
