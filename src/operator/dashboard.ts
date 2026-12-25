// The operator dashboard's figures (SPEC FR-18: "per-business queue, send counts, failures"; Reliability:
// "permanently failed jobs appear on the operator dashboard"). Read-only. Counts, times, codes, and business and
// location names only: never a customer, an address, message text, review text or a reviewer name, and no rating
// figures (SPEC hard constraints). Offboarded businesses are left out, except for an overdue deletion.
//
// Problems are the ones the operator is emailed about (src/notifications/operatorAlerts.ts), shown whether or not the
// email went out, plus three with their own counts here: failed review checks, reviews the model could not draft for,
// and approved replies that are not on Google (D-21).
import {
  and,
  asc,
  count,
  countDistinct,
  eq,
  exists,
  gte,
  inArray,
  lte,
  ne,
  not,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import {
  auditLog,
  businesses,
  locations,
  replyDrafts,
  reviewRequests,
  sheetSources,
  suppressionList,
  visits,
} from "../db/schema";
import { OVERDUE_MS, WAITING_FOR_OWNER } from "../inbox/inbox";
import { onlyDeletionMark } from "../optout/deletionBlock";
import { POST_FAILURE_ACTIONS } from "../reviews/post";
import { JOB_MAX_AGE_MS, jobsGaveUp, jobsStatus, type JobState } from "../jobs/status";
import {
  alertLines,
  findProblems,
  placeLabel,
  plural,
  type Place,
  type ProblemSection,
} from "../notifications/operatorAlerts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const PROBLEM_DAYS = 7;
// Sheets are read every hour; late after the same time as the job that reads them.
const SHEET_LATE_MS = JOB_MAX_AGE_MS["sheet-intake"];

export type Queue = {
  scheduled: number; // review requests and reminders waiting to go out
  due: number; // of those, the ones whose time has come
  oldestDue: Date | null;
  draftsWaiting: number; // reply drafts waiting for the owner
  draftsOverdue: number; // of those, the ones older than 48 hours
  repliesApproved: number; // approved, not yet on Google
};
export type SendCounts = {
  requests: number;
  reminders: number;
  texts: number;
  emails: number;
  clicks: number;
  optOuts: number;
};
export type DashboardLocation = {
  id: string;
  name: string;
  queue: Queue;
  sent: { days7: SendCounts; days30: SendCounts };
  sheet: { lastReadAt: Date | null; late: boolean } | null; // lastReadAt null: not read yet; null: no sheet, or not fully set up
};
export type DashboardBusiness = { id: string; name: string; status: string; locations: DashboardLocation[] };
export type DashboardJob = {
  name: string;
  state: JobState;
  lastRunAt: Date | null;
  lastResult: "ok" | "failed" | null;
  gaveUpAt: Date | null; // the last time every retry failed, within PROBLEM_DAYS
};
export type Dashboard = {
  now: Date;
  jobs: DashboardJob[];
  problems: ProblemSection[];
  businesses: DashboardBusiness[];
};

const NO_QUEUE: Queue = {
  scheduled: 0,
  due: 0,
  oldestDue: null,
  draftsWaiting: 0,
  draftsOverdue: 0,
  repliesApproved: 0,
};
const NO_SENDS: SendCounts = { requests: 0, reminders: 0, texts: 0, emails: 0, clicks: 0, optOuts: 0 };

// Rows keyed by location, without the key in the value.
const byLocation = <T extends { locationId: string | null }>(rows: T[]) =>
  new Map(rows.map(({ locationId, ...rest }) => [locationId, rest]));

async function requestQueue(db: Db, now: Date) {
  const due = lte(reviewRequests.scheduledFor, now);
  return byLocation(
    await db
      .select({
        locationId: visits.locationId,
        scheduled: count(),
        due: sql`count(*) filter (where ${due})`.mapWith(Number),
        oldestDue: sql<Date | null>`min(${reviewRequests.scheduledFor}) filter (where ${due})`.mapWith(
          reviewRequests.scheduledFor,
        ),
      })
      .from(reviewRequests)
      .innerJoin(visits, eq(visits.id, reviewRequests.visitId))
      .where(eq(reviewRequests.status, "scheduled"))
      .groupBy(visits.locationId),
  );
}

async function draftQueue(db: Db, now: Date) {
  const waiting = inArray(replyDrafts.status, WAITING_FOR_OWNER);
  const unanswered = inArray(replyDrafts.status, ["awaiting_owner", "held"]); // one that came back is not overdue
  const old = lte(replyDrafts.createdAt, new Date(now.getTime() - OVERDUE_MS));
  return byLocation(
    await db
      .select({
        locationId: replyDrafts.locationId,
        draftsWaiting: sql`count(*) filter (where ${waiting})`.mapWith(Number),
        draftsOverdue: sql`count(*) filter (where ${unanswered} and ${old})`.mapWith(Number),
        repliesApproved: sql`count(*) filter (where ${eq(replyDrafts.status, "approved")})`.mapWith(Number),
      })
      .from(replyDrafts)
      .where(inArray(replyDrafts.status, [...WAITING_FOR_OWNER, "approved"]))
      .groupBy(replyDrafts.locationId),
  );
}

// Sends and clicks by when they happened, so a click counts in its own window, whenever its request went out.
async function sendCounts(db: Db, now: Date, days: number) {
  const since = new Date(now.getTime() - days * DAY_MS);
  const sent = and(
    eq(reviewRequests.status, "sent"),
    gte(reviewRequests.sentAt, since),
    lte(reviewRequests.sentAt, now),
  );
  const sentWhere = (x: ReturnType<typeof eq>) => sql`count(*) filter (where ${and(sent, x)})`.mapWith(Number);
  const clicked = and(gte(reviewRequests.clickedAt, since), lte(reviewRequests.clickedAt, now));
  const sends = byLocation(
    await db
      .select({
        locationId: visits.locationId,
        requests: sentWhere(eq(reviewRequests.attempt, 1)),
        reminders: sentWhere(eq(reviewRequests.attempt, 2)),
        texts: sentWhere(eq(reviewRequests.channel, "sms")),
        emails: sentWhere(eq(reviewRequests.channel, "email")),
        clicks: sql`count(*) filter (where ${clicked})`.mapWith(Number),
      })
      .from(reviewRequests)
      .innerJoin(visits, eq(visits.id, reviewRequests.visitId))
      .where(sql`(${sent}) or (${clicked})`)
      .groupBy(visits.locationId),
  );
  const optOuts = byLocation(
    await db
      .select({ locationId: suppressionList.locationId, optOuts: count() })
      .from(suppressionList)
      .where(and(gte(suppressionList.createdAt, since), lte(suppressionList.createdAt, now), not(onlyDeletionMark)))
      .groupBy(suppressionList.locationId),
  );
  return (locationId: string): SendCounts => ({ ...NO_SENDS, ...sends.get(locationId), ...optOuts.get(locationId) });
}

// Audit rows of these actions since `since`, counted per location and per code or reason (not per whole detail, which can
// also name the model and prompt version).
async function auditFailures(db: Db, actions: string[], key: "code" | "reason", since: Date, extra?: SQL) {
  const code = sql<string>`coalesce(substring(${auditLog.detail} from ${sql.raw(`'${key}=([^;]*)'`)}), 'unknown')`;
  return db
    .select({
      locationId: auditLog.locationId,
      locationName: locations.name,
      businessName: businesses.name,
      code,
      rows: count(),
      entities: countDistinct(auditLog.entityId),
    })
    .from(auditLog)
    .innerJoin(locations, eq(locations.id, auditLog.locationId))
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(and(inArray(auditLog.action, actions), gte(auditLog.at, since), ne(businesses.status, "offboarded"), extra))
    .groupBy(auditLog.locationId, locations.name, businesses.name, code)
    .orderBy(asc(businesses.name), asc(locations.name), asc(auditLog.locationId), asc(code));
}

function failureSection(title: string, rows: (Place & { label: string })[]): ProblemSection[] {
  const items = new Map<string, string[]>();
  for (const r of rows) items.set(placeLabel(r), [...(items.get(placeLabel(r)) ?? []), r.label]);
  return items.size ? [{ title, items: [...items].map(([place, labels]) => `${place}: ${labels.join("; ")}`) }] : [];
}

async function loadProblems(db: Db, now: Date): Promise<ProblemSection[]> {
  const since = new Date(now.getTime() - PROBLEM_DAYS * DAY_MS);
  // token_revoked is left out: the Google access section shows it for as long as it is not fixed.
  const polls = (await auditFailures(db, ["review_poll_failed"], "code", since)).filter(
    (r) => r.code !== "token_revoked",
  );
  // A review whose later try worked (it has a draft) is not a problem any more. One left to the owner to write
  // (src/reviews/draft.ts, handToOwner) still is until the owner acts on it, however old the failures are.
  const draftOfReview = (x?: SQL) =>
    db
      .select({ x: sql`1` })
      .from(replyDrafts)
      .where(and(eq(replyDrafts.reviewId, auditLog.entityId), x));
  const drafts = await auditFailures(
    db,
    ["draft_failed"],
    "reason",
    new Date(0),
    or(
      and(gte(auditLog.at, since), notExists(draftOfReview())),
      exists(draftOfReview(and(eq(replyDrafts.status, "held"), eq(replyDrafts.draftText, "")))),
    ),
  );
  // Approved replies still failing, or back with the owner. One that was posted, rejected or approved again is not.
  const unposted = db
    .select({ x: sql`1` })
    .from(replyDrafts)
    .where(
      and(
        eq(replyDrafts.id, auditLog.entityId),
        inArray(replyDrafts.status, ["approved", "failed"]),
        gte(auditLog.at, replyDrafts.approvedAt),
      ),
    );
  const posts = await auditFailures(db, POST_FAILURE_ACTIONS, "code", since, exists(unposted));
  return [
    ...alertLines(await findProblems(now, since, db), now, false),
    ...failureSection(
      "Review checks that failed",
      polls.map((r) => ({ ...r, label: `${plural(r.rows, "failed check")} (${r.code})` })),
    ),
    // A review is tried several times, so reviews are counted, not tries.
    ...failureSection(
      "Reply drafts that failed",
      drafts.map((r) => ({ ...r, label: `${plural(r.entities, "review")} (${r.code})` })),
    ),
    ...failureSection(
      "Approved replies not posted to Google",
      posts.map((r) => ({ ...r, label: `${plural(r.entities, "reply", "replies")} (${r.code})` })),
    ),
  ];
}

async function loadJobs(db: Db, now: Date): Promise<DashboardJob[]> {
  const gaveUp = await jobsGaveUp(new Date(now.getTime() - PROBLEM_DAYS * DAY_MS), db);
  return Object.entries((await jobsStatus(now, db)).jobs).map(([name, j]) => ({
    name,
    state: j.state,
    lastRunAt: j.lastRunAt ? new Date(j.lastRunAt) : null,
    lastResult: j.lastResult,
    gaveUpAt: gaveUp.get(name) ?? null,
  }));
}

async function loadBusinesses(db: Db, now: Date): Promise<DashboardBusiness[]> {
  const rows = await db
    .select({
      id: businesses.id,
      name: businesses.name,
      status: businesses.status,
      locationId: locations.id,
      locationName: locations.name,
      sheetId: sheetSources.id,
      attestationId: sheetSources.attestationId,
      wording: sheetSources.consentWordingVersion,
      lastReadAt: sheetSources.lastReadAt,
    })
    .from(businesses)
    .leftJoin(locations, eq(locations.businessId, businesses.id))
    .leftJoin(sheetSources, eq(sheetSources.locationId, locations.id))
    .where(ne(businesses.status, "offboarded"))
    .orderBy(asc(businesses.name), asc(businesses.id), asc(locations.name), asc(locations.id));
  const requests = await requestQueue(db, now);
  const drafts = await draftQueue(db, now);
  const days7 = await sendCounts(db, now, 7);
  const days30 = await sendCounts(db, now, 30);

  const out = new Map<string, DashboardBusiness>();
  for (const r of rows) {
    const b = out.get(r.id) ?? { id: r.id, name: r.name, status: r.status, locations: [] };
    out.set(r.id, b);
    if (!r.locationId) continue;
    b.locations.push({
      id: r.locationId,
      name: r.locationName!,
      queue: { ...NO_QUEUE, ...requests.get(r.locationId), ...drafts.get(r.locationId) },
      sent: { days7: days7(r.locationId), days30: days30(r.locationId) },
      // The same test the intake job uses to pick the sheets it reads (src/jobs/jobs.ts).
      sheet:
        r.sheetId && r.attestationId && r.wording !== null
          ? { lastReadAt: r.lastReadAt, late: !!r.lastReadAt && now.getTime() - r.lastReadAt.getTime() > SHEET_LATE_MS }
          : null,
    });
  }
  return [...out.values()];
}

export async function loadDashboard(now: Date = new Date(), db: Db = defaultDb): Promise<Dashboard> {
  return {
    now,
    jobs: await loadJobs(db, now),
    problems: await loadProblems(db, now),
    businesses: await loadBusinesses(db, now),
  };
}
