// The operator dashboard's figures (SPEC FR-18). Runs against the Postgres in DATABASE_URL. Fake data only:
// example.test addresses, 555-01xx numbers, made-up IDs.
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { decide } from "../inbox/inbox";
import { recordJobGaveUp, recordJobRun } from "../jobs/status";
import { ALERT_ACTIONS } from "../notifications/operatorAlerts";
import { MAX_DRAFT_FAILURES, draftPendingReviews } from "../reviews/draft";
import { emailHealth, loadDashboard } from "./dashboard";
import { dashboardPage } from "./dashboardPage";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-12-15T15:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const businessIds: string[] = [];
let n = 0;
async function location(status: (typeof s.businessStatus.enumValues)[number] = "live", name?: string) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: name ?? `Dashboard Test ${++n}`, vertical: "plumbing", status })
    .returning();
  businessIds.push(b.id);
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Main St", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
    .returning();
  return { businessId: b.id, locationId: l.id, name: b.name };
}

type Req = Partial<typeof s.reviewRequests.$inferInsert>;
async function request(locationId: string, over: Req = {}) {
  const [{ businessId }] = await db
    .select({ businessId: s.locations.businessId })
    .from(s.locations)
    .where(eq(s.locations.id, locationId));
  const [c] = await db
    .insert(s.customers)
    .values({
      locationId,
      businessId,
      name: "Pat Secret",
      email: `pat${++n}@example.test`,
      normalizedEmail: `pat${n}@example.test`,
    })
    .returning();
  const [v] = await db
    .insert(s.visits)
    .values({ locationId, customerId: c.id, visitAt: ago(40 * DAY), source: "csv", externalVisitId: randomUUID() })
    .returning();
  const [r] = await db
    .insert(s.reviewRequests)
    .values({ visitId: v.id, scheduledFor: ago(HOUR), channel: "email", attempt: 1, ...over })
    .returning();
  return r.id;
}

async function draft(locationId: string, status: (typeof s.draftStatus.enumValues)[number], createdAt = ago(HOUR)) {
  const [r] = await db
    .insert(s.reviews)
    .values({
      locationId,
      googleReviewId: `dash-${randomUUID()}`,
      rating: 5,
      text: "Secret review text",
      reviewerName: "Sam Secret",
      fetchedAt: ago(HOUR),
    })
    .returning();
  await db.insert(s.replyDrafts).values({
    reviewId: r.id,
    locationId,
    draftText: "Secret reply text",
    status,
    model: "fake",
    promptVersion: 1,
    createdAt,
  });
  return r.id;
}

const audit = (locationId: string, entity: string, entityId: string, action: string, detail: string | null, at: Date) =>
  db.insert(s.auditLog).values({ locationId, entity, entityId, action, actor: "test", detail, at });

const NO_EMAIL_EVENTS = { bounces: 0, complaints: 0 };
const NO_SENT = { requests: 0, reminders: 0, texts: 0, emails: 0, clicks: 0, optOuts: 0, ...NO_EMAIL_EVENTS };
const NO_LOCATION = {
  id: "l",
  name: "L",
  queue: { scheduled: 0, due: 0, oldestDue: null, draftsWaiting: 0, draftsOverdue: 0, repliesApproved: 0 },
  decisions: {
    days7: { asWritten: 0, edited: 0, rejected: 0 },
    days30: { asWritten: 0, edited: 0, rejected: 0 },
  },
  sheet: null,
};

const load = () => loadDashboard(NOW);
const businessIn = (d: Awaited<ReturnType<typeof load>>, id: string) => d.businesses.find((b) => b.id === id);
const problemsFor = (d: Awaited<ReturnType<typeof load>>, locationId: string) =>
  d.problems.flatMap((p) => p.items.filter((i) => i.includes(locationId)).map((i) => `${p.title} | ${i}`));

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
  await db.delete(s.jobRuns).where(inArray(s.jobRuns.name, ["gave-up/reviews", "gave-up/purge"]));
});

describe("queue", () => {
  it("counts scheduled and due requests, drafts with the owner and approved replies, per location", async () => {
    const l = await location();
    await request(l.locationId, { scheduledFor: ago(3 * HOUR) });
    await request(l.locationId, { scheduledFor: ago(HOUR) });
    await request(l.locationId, { scheduledFor: new Date(NOW.getTime() + HOUR) });
    await request(l.locationId, { status: "skipped", skipReason: "stale" });
    await draft(l.locationId, "awaiting_owner");
    await draft(l.locationId, "held", ago(49 * HOUR)); // overdue after 48 hours
    await draft(l.locationId, "approved");
    await draft(l.locationId, "approved");
    await draft(l.locationId, "rejected");
    const other = await location();

    const d = await load();
    expect(businessIn(d, l.businessId)!.locations).toMatchObject([
      {
        id: l.locationId,
        queue: {
          scheduled: 3,
          due: 2,
          oldestDue: ago(3 * HOUR),
          draftsWaiting: 2,
          draftsOverdue: 1,
          repliesApproved: 2,
        },
      },
    ]);
    expect(businessIn(d, other.businessId)!.locations[0].queue).toEqual({
      scheduled: 0,
      due: 0,
      oldestDue: null,
      draftsWaiting: 0,
      draftsOverdue: 0,
      repliesApproved: 0,
    });
  });

  it("lists a business with no location, and leaves out offboarded ones", async () => {
    const [b] = await db.insert(s.businesses).values({ name: "Dashboard Empty", vertical: "hvac" }).returning();
    businessIds.push(b.id);
    const gone = await location("offboarded");
    const d = await load();
    expect(businessIn(d, b.id)).toMatchObject({ name: "Dashboard Empty", status: "onboarding", locations: [] });
    expect(businessIn(d, gone.businessId)).toBeUndefined();
  });

  it("flags a set-up sheet that has not been read for 3 hours, not one still being set up", async () => {
    const [stale, fresh, unfinished, unread] = [await location(), await location(), await location(), await location()];
    for (const [l, lastReadAt, ready] of [
      [stale, ago(4 * HOUR), true],
      [fresh, ago(2 * HOUR), true],
      [unfinished, null, false],
      [unread, null, true], // just saved: not late
    ] as const) {
      const [a] = await db
        .insert(s.consentAttestations)
        .values({
          businessId: l.businessId,
          signedAt: ago(DAY),
          documentRef: "doc-1",
          listDescription: "signed estimates",
        })
        .returning();
      await db.insert(s.sheetSources).values({
        locationId: l.locationId,
        sheetId: "sheet",
        lastReadAt,
        ...(ready ? { attestationId: a.id, consentWordingVersion: "v1" } : {}),
      });
    }
    const d = await load();
    const sheet = (l: { businessId: string }) => businessIn(d, l.businessId)!.locations[0].sheet;
    expect(sheet(stale)).toEqual({ lastReadAt: ago(4 * HOUR), late: true });
    expect(sheet(fresh)).toEqual({ lastReadAt: ago(2 * HOUR), late: false });
    expect(sheet(unfinished)).toBeNull();
    expect(sheet(unread)).toEqual({ lastReadAt: null, late: false });
  });
});

describe("send counts", () => {
  it("counts sends, clicks and opt-outs in the last 7 and 30 days", async () => {
    const l = await location();
    const sent = (sentAt: Date, over: Req = {}) => request(l.locationId, { status: "sent", sentAt, ...over });
    await sent(ago(DAY), { channel: "sms", clickedAt: ago(HOUR) });
    await sent(ago(2 * DAY));
    await sent(ago(3 * DAY), { attempt: 2 });
    await sent(ago(20 * DAY), { channel: "sms", clickedAt: ago(19 * DAY) });
    await sent(ago(31 * DAY));
    await request(l.locationId, { status: "failed" });
    for (const [at, repeat] of [
      [ago(DAY), false],
      [ago(DAY), true], // someone already counted at this location
      [ago(10 * DAY), false],
      [ago(40 * DAY), false],
    ] as const)
      await db.insert(s.auditLog).values({
        locationId: l.locationId,
        entity: "customer",
        action: "opted_out",
        actor: "customer_sms",
        detail: `channel=sms;scope=location,platform${repeat ? ";person=repeat" : ""}`,
        at,
      });
    // A deletion request (FR-20) is not an opt-out from messages, so it is not counted.
    await db.insert(s.suppressionList).values({
      locationId: l.locationId,
      channel: "email",
      address: `deleted-${l.locationId}@example.test`,
      source: "deletion_request",
      createdAt: ago(DAY),
    });
    const { sent: figures } = businessIn(await load(), l.businessId)!.locations[0];
    expect(figures.days7).toEqual({
      requests: 2,
      reminders: 1,
      texts: 1,
      emails: 2,
      clicks: 1,
      optOuts: 1,
      ...NO_EMAIL_EVENTS,
    });
    expect(figures.days30).toEqual({
      requests: 3,
      reminders: 1,
      texts: 2,
      emails: 2,
      clicks: 2,
      optOuts: 2,
      ...NO_EMAIL_EVENTS,
    });
  });

  it("counts bounces and spam complaints by when they were reported, per location", async () => {
    const l = await location();
    const other = await location();
    const id = await request(l.locationId, { status: "sent", sentAt: ago(9 * DAY) });
    const event = (action: string, at: Date, entity = "review_request") =>
      audit(l.locationId, entity, id, action, "attempt=1;channel=email", at);
    await event("email_bounced", ago(DAY));
    await event("email_bounced", ago(8 * DAY));
    await event("email_bounced", ago(31 * DAY));
    await event("email_complained", ago(8 * DAY));
    await event("email_complained", new Date(NOW.getTime() + HOUR)); // after the page's own time
    await event("delivered", ago(DAY));

    const d = await load();
    const { sent } = businessIn(d, l.businessId)!.locations[0];
    expect(sent.days7).toMatchObject({ emails: 0, bounces: 1, complaints: 0 });
    expect(sent.days30).toMatchObject({ emails: 1, bounces: 2, complaints: 1 });
    expect(businessIn(d, other.businessId)!.locations[0].sent.days30).toMatchObject(NO_EMAIL_EVENTS);
  });
});

describe("review emails, all businesses", () => {
  const add = async (l: { locationId: string }, action: string) =>
    audit(l.locationId, "review_request", randomUUID(), action, null, ago(DAY));

  it("adds up the businesses shown, offboarded ones left out", async () => {
    const before = (await load()).email;
    const [a, b, gone] = [await location(), await location("paused"), await location("offboarded")];
    for (const l of [a, b, gone]) {
      await request(l.locationId, { status: "sent", sentAt: ago(DAY) });
      await add(l, "email_bounced");
      await add(l, "email_complained");
    }
    await request(a.locationId, { status: "sent", sentAt: ago(DAY), channel: "sms" });
    const after = (await load()).email;
    expect(after).toEqual({
      emails: before.emails + 2,
      bounces: before.bounces + 2,
      complaints: before.complaints + 2,
      complaintsHigh: true, // 2 complaints on a handful of emails
    });
  });

  it.each([
    [0, 0, false, "No emails sent"],
    [0, 1, true, "No emails sent"], // the email went out before the 30 days
    [500, 0, false, "0.00%"],
    [1001, 1, false, "0.09%"], // just under the limit never reads as 0.10%
    [1000, 1, true, "0.10%"],
    [200, 1, true, "0.50%"],
  ])(
    "with %i emails and %i complaints, too high is %s and the share reads %s",
    async (emails, complaints, high, text) => {
      const d = await load();
      const l = { ...NO_LOCATION, sent: { days7: NO_SENT, days30: { ...NO_SENT, emails, complaints } } };
      const email = emailHealth([{ id: "b", name: "B", status: "live", locations: [l] }]);
      expect(email.complaintsHigh).toBe(high);
      const body = await dashboardPage({ ...d, businesses: [], email }).text();
      const section = body.slice(body.indexOf("Review emails, last 30 days"), body.indexOf("<h2>Businesses"));
      expect(section).toContain(text);
      expect(section.includes("Too high")).toBe(high);
    },
  );
});

describe("draft decisions", () => {
  type Decided = { at: Date; action?: string; edited?: "yes" | "no"; model: string; version?: number };
  async function decided(locationId: string, o: Decided) {
    const id = randomUUID();
    const drafted = `review=${randomUUID()};flagged=no;model=${o.model};prompt_version=${o.version ?? 1}`;
    await audit(locationId, "reply_draft", id, "drafted", drafted, new Date(o.at.getTime() - HOUR));
    const action = o.action ?? "approved";
    const detail = action === "approved" ? `edited=${o.edited ?? "no"};minutes=60;flagged=no` : "minutes=60;flagged=no";
    await audit(locationId, "reply_draft", id, action, detail, o.at);
    return id;
  }

  it("counts drafts approved as written, edited and rejected in the last 7 and 30 days, per location", async () => {
    const [l, other] = [await location(), await location()];
    const model = `m-${randomUUID()}`;
    await decided(l.locationId, { at: ago(DAY), model });
    await decided(l.locationId, { at: ago(2 * DAY), model });
    await decided(l.locationId, { at: ago(3 * DAY), model, edited: "yes" });
    await decided(l.locationId, { at: ago(20 * DAY), model, action: "rejected" });
    await decided(l.locationId, { at: ago(31 * DAY), model });
    await decided(l.locationId, { at: new Date(NOW.getTime() + HOUR), model });
    const d = await load();
    expect(businessIn(d, l.businessId)!.locations[0].decisions).toEqual({
      days7: { asWritten: 2, edited: 1, rejected: 0 },
      days30: { asWritten: 2, edited: 1, rejected: 1 },
    });
    const none = { asWritten: 0, edited: 0, rejected: 0 };
    expect(businessIn(d, other.businessId)!.locations[0].decisions).toEqual({ days7: none, days30: none });
  });

  it("counts a draft once, by the first decision, when it came back after Google refused it (D-21)", async () => {
    const l = await location();
    const model = `m-${randomUUID()}`;
    const again = await decided(l.locationId, { at: ago(3 * DAY), model });
    await audit(l.locationId, "reply_draft", again, "approved_again", "edited=yes;minutes=90;flagged=no", ago(DAY));
    // Approved before the 7 days began, rejected within them: not a new decision.
    const dropped = await decided(l.locationId, { at: ago(9 * DAY), model, edited: "yes" });
    await audit(l.locationId, "reply_draft", dropped, "rejected", "minutes=900;flagged=no", ago(DAY));
    expect(businessIn(await load(), l.businessId)!.locations[0].decisions).toEqual({
      days7: { asWritten: 1, edited: 0, rejected: 0 },
      days30: { asWritten: 1, edited: 1, rejected: 0 },
    });
  });

  it("adds up all businesses by prompt version and model, newest version first, offboarded ones left out", async () => {
    const [a, b, gone] = [await location(), await location(), await location("offboarded")];
    const model = `m-${randomUUID()}`;
    await decided(a.locationId, { at: ago(DAY), model, version: 9 });
    await decided(b.locationId, { at: ago(10 * DAY), model, version: 9, edited: "yes" });
    await decided(b.locationId, { at: ago(DAY), model, version: 10 });
    await decided(gone.locationId, { at: ago(DAY), model, version: 10 });
    const d = await load();
    expect(d.prompts.filter((p) => p.model === model)).toEqual([
      { promptVersion: "10", model, asWritten: 1, edited: 0, rejected: 0 },
      { promptVersion: "9", model, asWritten: 1, edited: 1, rejected: 0 },
    ]);
  });

  it("reads the rows the inbox writes, and keeps the count after the draft is purged", async () => {
    const l = await location();
    const [session] = await db
      .insert(s.ownerSessions)
      .values({
        locationId: l.locationId,
        ownerEmail: "owner@example.test",
        loginTokenHash: randomUUID(),
        tokenExpiresAt: new Date(NOW.getTime() + DAY),
      })
      .returning();
    const owner = { sessionId: session.id, locationId: l.locationId };
    const reviewIds = [];
    for (const decision of [
      { action: "approve" },
      { action: "edit", text: "My own words. Thank you." },
      { action: "edit", text: "Secret reply text" }, // saved with no change
      { action: "reject" },
      { action: "approve_anyway", confirmed: true }, // a flagged draft, sent as written
    ] as const) {
      const reviewId = await draft(l.locationId, decision.action === "approve_anyway" ? "held" : "awaiting_owner");
      reviewIds.push(reviewId);
      const [row] = await db.select().from(s.replyDrafts).where(eq(s.replyDrafts.reviewId, reviewId));
      expect(await decide(owner, row.id, decision, { now: NOW })).toMatchObject({ ok: true });
    }
    // The audit log is append-only and stamps its own time, so this one reads the dashboard as of now.
    const loadNow = () => loadDashboard(new Date(Date.now() + HOUR));
    const expected = { asWritten: 3, edited: 1, rejected: 1 };
    expect(businessIn(await loadNow(), l.businessId)!.locations[0].decisions.days7).toEqual(expected);
    await db.delete(s.reviews).where(inArray(s.reviews.id, reviewIds)); // cascades to the drafts
    expect(businessIn(await loadNow(), l.businessId)!.locations[0].decisions.days7).toEqual(expected);
  });

  // SPEC Decisions needed, "Owner approval rate without edits" (owner, 2026-12-26). Uses the real drafting job and inbox,
  // so a change to the audit rows either one writes is noticed here.
  it("leaves out replies the owner wrote, or chose not to write, because the AI could not draft one", async () => {
    const l = await location();
    const [session] = await db
      .insert(s.ownerSessions)
      .values({
        locationId: l.locationId,
        ownerEmail: "owner@example.test",
        loginTokenHash: randomUUID(),
        tokenExpiresAt: new Date(NOW.getTime() + DAY),
      })
      .returning();
    const owner = { sessionId: session.id, locationId: l.locationId };
    const review = async () => {
      const [r] = await db
        .insert(s.reviews)
        .values({ locationId: l.locationId, googleReviewId: `dash-${randomUUID()}`, rating: 5, fetchedAt: ago(HOUR) })
        .returning();
      return r.id;
    };
    const stuck = [await review(), await review()];
    for (const id of stuck)
      for (let i = 0; i < MAX_DRAFT_FAILURES; i++)
        await audit(l.locationId, "review", id, "draft_failed", "reason=refused;model=m", ago(HOUR));
    const drafted = await review();
    const model = `m-${randomUUID()}`;
    const ai = {
      model,
      writeReply: async () => "Thank you, Sam. We are glad to help.",
      classifyReview: async () => [],
    };
    const result = await draftPendingReviews(ai, { locationId: l.locationId });
    expect(result).toMatchObject({ drafted: 1, toOwner: 2 });

    const decideOn = async (reviewId: string, decision: Parameters<typeof decide>[2]) => {
      const [row] = await db.select().from(s.replyDrafts).where(eq(s.replyDrafts.reviewId, reviewId));
      expect(await decide(owner, row.id, decision)).toMatchObject({ ok: true });
    };
    const loadNow = () => loadDashboard(new Date(Date.now() + HOUR)); // the audit log stamps its own time
    const before = (await loadNow()).prompts.filter((p) => p.model === "unknown");
    await decideOn(stuck[0], { action: "edit", text: "My own words. Thank you." });
    await decideOn(stuck[1], { action: "reject" });
    await decideOn(drafted, { action: "approve" });

    const d = await loadNow();
    const one = { asWritten: 1, edited: 0, rejected: 0 };
    expect(businessIn(d, l.businessId)!.locations[0].decisions).toEqual({ days7: one, days30: one });
    expect(d.prompts.filter((p) => p.model === model)).toEqual([{ promptVersion: "1", model, ...one }]);
    expect(d.prompts.filter((p) => p.model === "unknown")).toEqual(before); // no row for a prompt that wrote nothing
  });

  it("shows the share approved as written, or that none was decided", async () => {
    const [l, none] = [await location(), await location()];
    const model = `m-${randomUUID()}`;
    await decided(l.locationId, { at: ago(DAY), model, version: 7 });
    await decided(l.locationId, { at: ago(DAY), model, version: 7 });
    await decided(l.locationId, { at: ago(DAY), model, version: 7, action: "rejected" });
    const d = await load();
    const only = (id: string) =>
      dashboardPage({
        ...d,
        businesses: d.businesses.filter((b) => b.id === id),
        prompts: d.prompts.filter((p) => p.model === model),
      }).text();
    const body = await only(l.businessId);
    expect(body).toContain("Reply drafts the owner decided on at Main St");
    expect(body.match(/67%/g)).toHaveLength(3); // 7 days, 30 days and the prompt version
    expect(body).toContain(model);
    expect(await only(none.businessId)).toContain("None decided");
    const nearly = [{ promptVersion: "7", model, asWritten: 199, edited: 1, rejected: 0 }];
    const rounded = await dashboardPage({ ...d, businesses: [], prompts: nearly }).text();
    expect(rounded).toContain(">99%<");
    expect(rounded).not.toContain(">100%<");
    expect(await dashboardPage({ ...d, prompts: [] }).text()).toContain("No reply drafts decided in the last 30 days.");
  });
});

describe("problems", () => {
  it("keeps showing a failed send after the operator was emailed about it, for 7 days", async () => {
    const l = await location();
    const [recent, old] = [randomUUID(), randomUUID()];
    const detail = "attempt=1;channel=sms;error=provider_rejected";
    await audit(l.locationId, "review_request", recent, "failed", detail, ago(DAY));
    await audit(l.locationId, "review_request", recent, ALERT_ACTIONS.send_failed, null, ago(DAY - HOUR));
    await audit(l.locationId, "review_request", old, "failed", detail, ago(8 * DAY));
    const found = problemsFor(await load(), l.locationId);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("1 send (text, refused by the provider)");
  });

  it("keeps showing Google access that stopped working until it is fixed", async () => {
    const l = await location();
    const [t] = await db
      .insert(s.oauthTokens)
      .values({ locationId: l.locationId, encryptedRefreshToken: "x", scopes: ["x"], status: "refresh_failed" })
      .returning();
    await audit(l.locationId, "location", l.locationId, "review_poll_failed", "code=token_revoked", ago(20 * DAY));
    await audit(l.locationId, "oauth_token", t.id, ALERT_ACTIONS.token_expired, null, ago(20 * DAY));
    expect(problemsFor(await load(), l.locationId)).toEqual([expect.stringContaining("Google access stopped working")]);
  });

  it("shows failed review checks by code and reviews the model could not draft for", async () => {
    const l = await location();
    for (const h of [1, 2, 3])
      await audit(l.locationId, "location", l.locationId, "review_poll_failed", "code=timeout", ago(h * HOUR));
    const review = randomUUID();
    for (const h of [1, 2])
      await audit(
        l.locationId,
        "review",
        review,
        "draft_failed",
        `reason=refused;model=m;prompt_version=${h}`, // one review, whatever the prompt version
        ago(h * HOUR),
      );
    // This one failed once, then got its draft on a later run.
    const drafted = await draft(l.locationId, "awaiting_owner");
    await audit(l.locationId, "review", drafted, "draft_failed", "reason=refused;model=m", ago(2 * HOUR));
    const found = problemsFor(await load(), l.locationId);
    expect(found).toEqual([
      expect.stringMatching(/^Review checks that failed \| .*: 3 failed checks \(timeout\)/),
      expect.stringMatching(/^Reply drafts that failed \| .*: 1 review \(refused\)/),
    ]);
  });

  it("keeps showing a review left to the owner to write until the owner acts on it", async () => {
    const l = await location();
    const review = await draft(l.locationId, "held");
    const mine = eq(s.replyDrafts.reviewId, review);
    await db.update(s.replyDrafts).set({ draftText: "" }).where(mine);
    await audit(l.locationId, "review", review, "draft_failed", "reason=refused;model=m", ago(10 * DAY)); // older than the 7 days
    // An earlier draft closed because the owner had replied on Google, before that reply was removed (D-6).
    await db.insert(s.replyDrafts).values({
      reviewId: review,
      locationId: l.locationId,
      draftText: "",
      status: "answered_on_google",
      model: "none",
      promptVersion: 1,
    });
    expect(problemsFor(await load(), l.locationId)).toEqual([
      expect.stringMatching(/^Reply drafts that failed \| .*: 1 review \(refused\)/),
    ]);
    await db.update(s.replyDrafts).set({ status: "rejected" }).where(mine);
    expect(problemsFor(await load(), l.locationId)).toEqual([]);
  });

  it("shows approved replies that are not on Google until they are posted or approved again (D-21)", async () => {
    const l = await location();
    const [session] = await db
      .insert(s.ownerSessions)
      .values({
        locationId: l.locationId,
        ownerEmail: "o@example.test",
        loginTokenHash: randomUUID(),
        tokenExpiresAt: NOW,
      })
      .returning();
    const ids: string[] = [];
    for (const status of ["failed", "approved"] as const) {
      const review = await draft(l.locationId, status, ago(5 * DAY));
      const [d] = await db
        .update(s.replyDrafts)
        .set({ approvedAt: ago(4 * DAY), approvedSessionId: session.id })
        .where(eq(s.replyDrafts.reviewId, review))
        .returning();
      ids.push(d.id);
      for (const h of [1, 2])
        await audit(l.locationId, "reply_draft", d.id, "reply_post_failed", "code=no_access", ago(h * HOUR));
    }
    const shown = await load();
    expect(problemsFor(shown, l.locationId)).toEqual([
      expect.stringMatching(/^Approved replies not posted to Google \| .*: 2 replies \(no_access\)/),
    ]);
    // The one that came back waits for the owner again, but is not overdue.
    expect(businessIn(shown, l.businessId)!.locations[0].queue).toMatchObject({
      draftsWaiting: 1,
      draftsOverdue: 0,
      repliesApproved: 1,
    });
    await db.update(s.replyDrafts).set({ approvedAt: NOW, status: "approved" }).where(eq(s.replyDrafts.id, ids[0]));
    await db.update(s.replyDrafts).set({ status: "posted", postedAt: NOW }).where(eq(s.replyDrafts.id, ids[1]));
    expect(problemsFor(await load(), l.locationId)).toEqual([]);
  });

  it("shows a review check that stopped, and a failed owner email, after the operator was emailed", async () => {
    const l = await location();
    await db
      .update(s.locations)
      .set({ googleLocationId: `dash-${l.locationId}`, googleConnectedAt: ago(5 * DAY) })
      .where(eq(s.locations.id, l.locationId));
    await db
      .insert(s.oauthTokens)
      .values({ locationId: l.locationId, encryptedRefreshToken: "x", scopes: ["x"], status: "active" });
    await audit(l.locationId, "location", l.locationId, ALERT_ACTIONS.review_check_stale, "hours=3", ago(4 * DAY));
    const email = "kind=digest;period=2026-12-14";
    await audit(l.locationId, "location", l.locationId, "owner_email_failed", `${email};error=timeout`, ago(DAY));
    await audit(l.locationId, "location", l.locationId, ALERT_ACTIONS.owner_email_failed, email, ago(DAY));
    const found = problemsFor(await load(), l.locationId);
    expect(found).toEqual([
      expect.stringContaining("never checked successfully"),
      expect.stringContaining("daily digest for 2026-12-14, 1 failed attempt (timeout). Retried on every run."),
    ]);
  });

  it("shows a send with no recorded outcome, not one that was recorded", async () => {
    const l = await location();
    const lost = await request(l.locationId, { status: "sent", sentAt: ago(DAY) });
    await audit(l.locationId, "review_request", lost, ALERT_ACTIONS.send_unrecorded, "channel=email", ago(DAY));
    const fine = await request(l.locationId, { status: "sent", sentAt: ago(DAY) });
    await audit(l.locationId, "review_request", fine, "sent", "attempt=1", ago(DAY));
    const found = problemsFor(await load(), l.locationId);
    expect(found).toEqual([expect.stringContaining(`(request ${lost})`)]);
  });

  it("does not repeat a refused Google token as failed review checks", async () => {
    const l = await location();
    await audit(l.locationId, "location", l.locationId, "review_poll_failed", "code=token_revoked", ago(HOUR));
    expect(problemsFor(await load(), l.locationId)).toEqual([]);
  });

  it("leaves offboarded businesses out", async () => {
    const l = await location("offboarded");
    await audit(l.locationId, "location", l.locationId, "review_poll_failed", "code=timeout", ago(HOUR));
    await audit(l.locationId, "review_request", randomUUID(), "failed", "channel=sms;error=x", ago(HOUR));
    expect(problemsFor(await load(), l.locationId)).toEqual([]);
  });
});

describe("jobs", () => {
  it("shows each job's last run, and a job that gave up for 7 days", async () => {
    await recordJobRun("reviews", false, db, ago(HOUR / 4));
    await recordJobGaveUp("reviews", db, ago(HOUR / 4));
    await recordJobGaveUp("purge", db, ago(8 * DAY));
    const d = await load();
    const job = (name: string) => d.jobs.find((j) => j.name === name)!;
    expect(d.jobs.map((j) => j.name)).not.toContain("gave-up/reviews");
    expect(job("reviews").gaveUpAt).toEqual(ago(HOUR / 4));
    expect(job("purge").gaveUpAt).toBeNull();
  });
});

describe("page", () => {
  it("escapes names and carries no customer, review or reply content", async () => {
    const l = await location("live", "Dashboard <b>Air</b>");
    await request(l.locationId, { scheduledFor: ago(HOUR) });
    await draft(l.locationId, "awaiting_owner");
    const body = await dashboardPage(await load()).text();
    expect(body).toContain("Dashboard &lt;b&gt;Air&lt;/b&gt;");
    expect(body).not.toContain("<b>Air</b>");
    expect(body).not.toMatch(/Secret|@example\.test/);
  });

  it("says so when there is nothing to show", async () => {
    const d = await load();
    const body = await dashboardPage({ ...d, businesses: [], problems: [] }).text();
    expect(body).toContain("No businesses yet.");
    expect(body).toContain("No problems in the last 7 days.");
  });
});
