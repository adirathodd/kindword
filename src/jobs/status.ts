// Outside check that the scheduled jobs run at all (SPEC Stack, Monitoring: "a daily check that jobs ran").
//
// Operator alerts (src/notifications/operatorAlerts.ts) run on Vercel Schedules too, so a full Schedules or Queues
// outage, or a consumer that never starts, would stop the alerts along with everything else. This module records
// the last finished run of each scheduled job in job_runs (one row per job, overwritten each run, so it never grows:
// audit O-62-1), and GET /api/status/jobs reports whether every job has run recently enough. An uptime monitor outside Vercel polls that route and alerts the operator when it answers 503.
//
// "Ran" means the job was delivered and finished a run, whatever its result: a job that runs but fails is already
// visible in the job logs and, for sends and Google access, in operator alerts. This check is about the scheduler.
//
// What is stored and shown: job names, the time of each run and "ok" or "failed". Never personal data, message
// text, review text, setting values or error messages.
import { and, eq, gt, inArray, isNull, lte, max, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, jobRuns } from "../db/schema";

const ENTITY = "job";
// Runs used to be one audit_log row each (#62). audit_log is append-only, so those rows cannot be deleted; they are no
// longer written, and are still read for LOOKBACK_MS after this change so the check does not report a job "never" run
// until it next runs (the daily purge, up to a day). The audit read can go in a later PR.
export const JOB_RUN_ACTIONS = { ok: "job_ran", failed: "job_ran_failed" } as const;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// How long each job may go without a run before the check reports it late. Each limit leaves room for a missed tick,
// Vercel's start delay of up to 15 minutes and the queue's retries, so one slow delivery does not page anyone.
// The schedules (vercel.json) stay under the Vercel Hobby limit of 5,000 runs a month for the whole team; past it,
// Vercel skips every run until the next billing period. A test checks the count and keeps this list in step.
// - every hour: late after 3 hours;
// - every 30 minutes, 9 a.m. to 7:30 p.m. Eastern (the texting window): late after 16 hours, to cover the night;
// - 8 to 11 a.m. Eastern (8 a.m. local in each mainland US time zone) and daily: late after 26 hours.
export const JOB_MAX_AGE_MS: Record<string, number> = {
  "sheet-intake": 3 * HOUR,
  "review-requests": 16 * HOUR,
  reviews: 3 * HOUR,
  "operator-alerts": 3 * HOUR,
  "optout-confirmations": 3 * HOUR,
  "owner-digest": 26 * HOUR,
  "monthly-report": 26 * HOUR,
  purge: 26 * HOUR,
};
// Old audit_log runs older than this are not read: every limit above is shorter, so they cannot change the answer.
const LOOKBACK_MS = 7 * 24 * HOUR;

// Records that a job finished a run. Called by the scheduled-job handler after every run, including retries. A run
// a little older than the stored one (an overlapping retry finishing late; retries span under 20 minutes) does not
// move the time back, but a stored time more than an hour ahead of a new run is a clock error and is replaced, so a
// bad clock can never hide a stopped job for long.
export async function recordJobRun(name: string, ok: boolean, db: Db = defaultDb, now: Date = new Date()) {
  const lastResult = ok ? "ok" : "failed";
  await db
    .insert(jobRuns)
    .values({ name, lastRunAt: now, lastResult })
    .onConflictDoUpdate({
      target: jobRuns.name,
      set: { lastRunAt: now, lastResult },
      setWhere: sql`${jobRuns.lastRunAt} <= ${now.toISOString()}::timestamptz
        or ${jobRuns.lastRunAt} > ${now.toISOString()}::timestamptz + interval '1 hour'`,
    });
}

// A job whose every delivery failed, so the queue dropped the message (FR-18, Reliability: "permanently failed jobs
// appear on the operator dashboard"). One more job_runs row per job, under its own name and overwritten each time;
// jobsStatus reads known job names only, so the outside check never sees it.
const GAVE_UP = "gave-up/";
export const recordJobGaveUp = (name: string, db: Db = defaultDb, now: Date = new Date()) =>
  recordJobRun(`${GAVE_UP}${name}`, false, db, now);

// When each job last gave up, from `since` on.
export async function jobsGaveUp(since: Date, db: Db = defaultDb): Promise<Map<string, Date>> {
  const rows = await db
    .select({ name: jobRuns.name, at: jobRuns.lastRunAt })
    .from(jobRuns)
    .where(
      and(
        inArray(
          jobRuns.name,
          Object.keys(JOB_MAX_AGE_MS).map((n) => GAVE_UP + n),
        ),
        gt(jobRuns.lastRunAt, since),
      ),
    );
  return new Map(rows.map((r) => [r.name.slice(GAVE_UP.length), r.at]));
}

export type JobState = "ok" | "late" | "never";
export type JobsStatus = {
  ok: boolean;
  checkedAt: string;
  jobs: Record<string, { state: JobState; lastRunAt: string | null; lastResult: "ok" | "failed" | null }>;
};

// Every job in JOB_MAX_AGE_MS with its state. ok is true only when every job has run within its limit; a job with no
// run on record (for example right after the first deploy, until the daily purge has run once) counts as not ok.
export async function jobsStatus(now: Date = new Date(), db: Db = defaultDb): Promise<JobsStatus> {
  const names = Object.keys(JOB_MAX_AGE_MS);
  const latest = new Map<string, { at: Date; result: "ok" | "failed" }>();
  const consider = (name: string, at: Date, result: "ok" | "failed") => {
    if (at > now) return; // a clock ahead of this one must not hide a stopped job
    const seen = latest.get(name);
    if (!seen || at > seen.at) latest.set(name, { at, result });
  };

  const runs = await db.select().from(jobRuns).where(inArray(jobRuns.name, names));
  for (const r of runs) consider(r.name, r.lastRunAt, r.lastResult === "ok" ? "ok" : "failed");

  // Runs recorded in audit_log before job_runs existed (see JOB_RUN_ACTIONS).
  const rows = await db
    .select({ detail: auditLog.detail, action: auditLog.action, at: max(auditLog.at) })
    .from(auditLog)
    .where(
      and(
        isNull(auditLog.locationId), // the (location_id, at) index
        gt(auditLog.at, new Date(now.getTime() - LOOKBACK_MS)),
        lte(auditLog.at, now),
        eq(auditLog.entity, ENTITY),
        inArray(auditLog.action, Object.values(JOB_RUN_ACTIONS)),
        inArray(
          auditLog.detail,
          names.map((n) => `job=${n}`),
        ),
      ),
    )
    .groupBy(auditLog.detail, auditLog.action);
  for (const r of rows) {
    if (!r.detail || !r.at) continue;
    consider(r.detail.slice("job=".length), r.at, r.action === JOB_RUN_ACTIONS.ok ? "ok" : "failed");
  }

  const jobs: JobsStatus["jobs"] = {};
  for (const name of names) {
    const last = latest.get(name);
    const state: JobState = !last ? "never" : now.getTime() - last.at.getTime() > JOB_MAX_AGE_MS[name] ? "late" : "ok";
    jobs[name] = { state, lastRunAt: last?.at.toISOString() ?? null, lastResult: last?.result ?? null };
  }
  return { ok: Object.values(jobs).every((j) => j.state === "ok"), checkedAt: now.toISOString(), jobs };
}
