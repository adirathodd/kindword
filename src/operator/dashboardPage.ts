// The operator dashboard page (SPEC FR-18): problems first, then the scheduled jobs, then each business's queue,
// send counts and what the owner did with the reply drafts, then those decisions by prompt version. Bounces and spam
// complaints on review emails, all businesses together, come before the businesses. Same page rules as
// the rest of the operator area (src/operator/http.ts, docs/BRAND.md): no scripts, every value escaped, built from the shared components. Read-only: it has no forms except Sign out.
import { backLink, chip, table, topLine } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import { html } from "../ui/page";
import {
  PROBLEM_DAYS,
  type Dashboard,
  type DashboardJob,
  type DashboardLocation,
  type DraftDecisions,
  type EmailHealth,
  type PromptDecisions,
  type SendCounts,
} from "./dashboard";
import { statusChip } from "./http";

// The operator's own time (New Jersey), named on the page.
const when = (d: Date) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" }).format(d);

const JOB_LABEL: Record<string, string> = {
  "sheet-intake": "Read Google Sheets",
  "review-requests": "Send review requests",
  reviews: "Check Google reviews",
  "operator-alerts": "Operator alerts",
  "optout-confirmations": "Opt-out confirmations",
  "owner-digest": "Daily digest",
  "monthly-report": "Monthly report",
  purge: "Data deletion",
};

const jobState = (j: DashboardJob) =>
  [
    j.state === "never"
      ? chip("Never run", "care")
      : j.state === "late"
        ? chip("Late", "late")
        : j.lastResult === "failed"
          ? chip("Last run failed", "care")
          : chip("OK", "ok"),
    j.gaveUpAt ? `${chip("Gave up", "care")} ${e(`after every retry failed, ${when(j.gaveUpAt)}`)}` : "",
  ]
    .filter(Boolean)
    .join(" ");

const jobsTable = (jobs: DashboardJob[]) =>
  table(
    "Scheduled jobs",
    ["Job", "Last run", "State"],
    jobs.map((j) => [e(JOB_LABEL[j.name] ?? j.name), j.lastRunAt ? e(when(j.lastRunAt)) : "None", jobState(j)]),
  );

const COUNTS: [keyof SendCounts, string][] = [
  ["requests", "Requests sent"],
  ["reminders", "Reminders sent"],
  ["texts", "Sent by text"],
  ["emails", "Sent by email"],
  ["clicks", "Link clicks"],
  ["optOuts", "Opt-outs"],
  ["bounces", "Emails bounced"],
  ["complaints", "Marked as spam"],
];
const num = (n: number) => `<span class="num">${n}</span>`;

// The figures behind the chip are exact, so a share just under the limit never reads as 0.10%.
const complaintShare = (m: EmailHealth) => {
  if (!m.emails) return "No emails sent";
  const pct = (100 * m.complaints) / m.emails;
  return `<span class="num">${(m.complaintsHigh ? pct : Math.min(pct, 0.09)).toFixed(2)}%</span>`;
};
const emailTable = (m: EmailHealth) =>
  `<p class="meta">Review requests and reminders sent by email, all businesses together except offboarded ones. Keep the share marked as spam under 0.10%. Bounces and spam marks come from Resend, so they stay at 0 until its webhook sends them.</p>${table(
    "Review emails in the last 30 days, all businesses",
    ["Sent", "Bounced", "Marked as spam", "Share marked as spam"],
    [
      [
        num(m.emails),
        num(m.bounces),
        num(m.complaints),
        `${complaintShare(m)}${m.complaintsHigh ? ` ${chip("Too high", "care")}` : ""}`,
      ],
    ],
  )}`;

const DECISIONS: [keyof DraftDecisions, string][] = [
  ["asWritten", "Approved as written"],
  ["edited", "Edited, then approved"],
  ["rejected", "Rejected"],
];
// Of every draft the owner decided on, how many were approved with no change.
const SHARE = "Share approved as written";
const share = (d: DraftDecisions) => {
  const all = d.asWritten + d.edited + d.rejected;
  if (!all) return "None decided";
  const pct = Math.round((100 * d.asWritten) / all);
  return `<span class="num">${d.asWritten < all ? Math.min(pct, 99) : pct}%</span>`; // 100% only when it is all of them
};

const promptTable = (prompts: PromptDecisions[]) =>
  prompts.length
    ? `<p class="meta">Drafts owners decided on in the last 30 days, all businesses together except offboarded ones. The share counts rejected drafts too.</p>${table(
        "Decided in the last 30 days, all businesses",
        ["Prompt version", "Model", SHARE, ...DECISIONS.map(([, label]) => label)],
        prompts.map((p) => [e(p.promptVersion), e(p.model), share(p), ...DECISIONS.map(([k]) => num(p[k]))]),
      )}`
    : '<p class="empty">No reply drafts decided in the last 30 days.</p>';

function locationBlock(l: DashboardLocation) {
  const q = l.queue;
  const row = (label: string, value: string) => `<dt>${label}</dt><dd>${value}</dd>`;
  return `<h4>${e(l.name)}</h4><dl>${row(
    "Review requests waiting to send",
    `${num(q.scheduled)}${q.due ? e(` (${q.due} due now, the oldest since ${when(q.oldestDue!)})`) : ""}`,
  )}${row(
    "Reply drafts waiting for the owner",
    `${num(q.draftsWaiting)}${q.draftsOverdue ? ` ${chip(`${q.draftsOverdue} overdue`, "late")}` : ""}`,
  )}${row("Approved replies not yet on Google", num(q.repliesApproved))}${
    l.sheet
      ? row(
          "Google Sheet last read",
          `${l.sheet.lastReadAt ? e(when(l.sheet.lastReadAt)) : chip("Not read yet", "care")}${l.sheet.late ? ` ${chip("Late", "late")}` : ""}`,
        )
      : ""
  }</dl>${table(
    `Sent at ${l.name}`,
    ["", "Last 7 days", "Last 30 days"],
    COUNTS.map(([k, label]) => [e(label), num(l.sent.days7[k]), num(l.sent.days30[k])]),
  )}<p class="meta">Reply drafts the owner decided on</p>${table(
    `Reply drafts the owner decided on at ${l.name}`,
    ["", "Last 7 days", "Last 30 days"],
    [
      ...DECISIONS.map(([k, label]) => [e(label), num(l.decisions.days7[k]), num(l.decisions.days30[k])]),
      [SHARE, share(l.decisions.days7), share(l.decisions.days30)],
    ],
  )}`;
}

export function dashboardPage(d: Dashboard) {
  const problems = d.problems.length
    ? d.problems
        .map(
          (p) => `<article><h3>${e(p.title)}</h3><ul>${p.items.map((i) => `<li>${e(i)}</li>`).join("")}</ul></article>`,
        )
        .join("")
    : `<p class="empty">No problems in the last ${PROBLEM_DAYS} days.</p>`;
  const businesses = d.businesses.length
    ? d.businesses
        .map(
          (b) =>
            `<article><h3><a class="name" href="/operator/businesses/${e(b.id)}">${e(b.name)}</a> ${statusChip(b.status)}</h3>${
              b.locations.map(locationBlock).join("") || '<p class="empty">No location yet.</p>'
            }</article>`,
        )
        .join("")
    : '<p class="empty">No businesses yet.</p>';
  return html(
    200,
    "Dashboard",
    `<p class="meta">As of ${e(when(d.now))}. Times are Eastern. Problems cover the last ${PROBLEM_DAYS} days and anything still wrong now.</p><h2>Problems</h2>${problems}<h2>Scheduled jobs</h2>${jobsTable(d.jobs)}<h2>Review emails, last 30 days</h2>${emailTable(d.email)}<h2>Businesses</h2>${businesses}<h2>Reply drafts by prompt version</h2>${promptTable(d.prompts)}`,
    {},
    { top: topLine(backLink("/operator", "Back to businesses"), "/operator/sign-out") },
  );
}
