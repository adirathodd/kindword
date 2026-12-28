// Runs against the Postgres in DATABASE_URL. Fake data only: example.test emails, made-up reviews.
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import type { EmailMessage, EmailProvider } from "../email/provider";
import {
  LINK_TTL_MS,
  NoOwnerEmailError,
  SESSION_TTL_MS,
  createSignInLink,
  getOwnerSession,
  redeemSignInToken,
  revokeOwnerSessions,
  sendSignInLink,
  signOut,
  type OwnerSession,
} from "./auth";
import { inboxPage } from "./http";
import { decide, listInbox, OVERDUE_MS, waitingCounts } from "./inbox";

const BASE = "https://reviews.example.test";
const NOW = new Date("2026-11-23T15:00:00Z");
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

class FakeEmail implements EmailProvider {
  sent: EmailMessage[] = [];
  async send(m: EmailMessage) {
    this.sent.push(m);
  }
}

const businessIds: string[] = [];
async function makeTenant(name: string, ownerEmail: string | null = "Owner@Example.test") {
  const [b] = await db.insert(s.businesses).values({ name, vertical: "plumbing", ownerEmail }).returning();
  businessIds.push(b.id);
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Main", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
    .returning();
  return l.id;
}

let n = 0;
async function draft(
  locationId: string,
  opts: {
    status?: (typeof s.draftStatus.enumValues)[number];
    createdAt?: Date;
    rating?: number;
    flags?: string[];
    draftText?: string;
  } = {},
) {
  const [r] = await db
    .insert(s.reviews)
    .values({
      locationId,
      googleReviewId: `g-${locationId}-${n++}`,
      rating: opts.rating ?? 5,
      text: "Fixed our <b>leak</b> fast & clean",
      reviewerName: "Sam",
      flags: opts.flags ?? [],
    })
    .returning();
  const [d] = await db
    .insert(s.replyDrafts)
    .values({
      reviewId: r.id,
      locationId,
      draftText: opts.draftText ?? "Thanks, Sam! We're glad the repair went well.",
      status: opts.status ?? "awaiting_owner",
      model: "test-model",
      promptVersion: 1,
      createdAt: opts.createdAt ?? new Date(NOW.getTime() - HOUR),
    })
    .returning();
  return d.id;
}

const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);
async function signIn(locationId: string, now = NOW): Promise<OwnerSession & { secret: string }> {
  const { url } = await createSignInLink(locationId, { baseUrl: BASE, now });
  const r = await redeemSignInToken(tokenOf(url), { now });
  if (!r) throw new Error("sign-in failed");
  return { ...r.session, secret: r.secret };
}
const draftRow = async (id: string) => (await db.select().from(s.replyDrafts).where(eq(s.replyDrafts.id, id)))[0];
const audit = (entityId: string) => db.select().from(s.auditLog).where(eq(s.auditLog.entityId, entityId));

let A: string;
let B: string;
beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
beforeEach(async () => {
  A = await makeTenant("Alpha Plumbing");
  B = await makeTenant("Beta HVAC");
});
afterEach(async () => {
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds.splice(0)));
});
afterAll(() => db.$client.end());

describe("sign-in link and email verification (A-6)", () => {
  async function account(locationId: string, email: string) {
    const [l] = await db.select().from(s.locations).where(eq(s.locations.id, locationId));
    const [a] = await db
      .insert(s.ownerAccounts)
      .values({
        businessId: l.businessId,
        name: "Owner",
        email,
        normalizedEmail: email,
        passwordHash: "not-a-real-hash",
        termsVersion: "v1",
        termsAcceptedAt: NOW,
      })
      .returning();
    return a.id;
  }
  const verifiedAt = async (id: string) =>
    (await db.select().from(s.ownerAccounts).where(eq(s.ownerAccounts.id, id)))[0].emailVerifiedAt;

  it("marks an unverified account verified when its link is used, once", async () => {
    const email = `a6-${Date.now()}@example.test`;
    const loc = await makeTenant("Gamma Electric", email);
    const id = await account(loc, email);
    const { url } = await createSignInLink(loc, { baseUrl: BASE, now: NOW, accountId: id });
    expect(await redeemSignInToken(tokenOf(url), { now: NOW })).not.toBeNull();
    expect(await verifiedAt(id)).toEqual(NOW);
    const later = new Date(NOW.getTime() + MIN);
    const again = await createSignInLink(loc, { baseUrl: BASE, now: later, accountId: id });
    await redeemSignInToken(tokenOf(again.url), { now: later });
    expect(await verifiedAt(id)).toEqual(NOW); // the first verification time is kept
    const rows = (await audit(id)).filter((r) => r.action === "email_verified");
    expect(rows).toHaveLength(1);
    expect(rows[0].detail).toBe("via=sign_in_link");
  });

  it("does not verify an account whose email is not the address the link went to", async () => {
    const loc = await makeTenant("Delta Roofing", `owner-${Date.now()}@example.test`);
    const id = await account(loc, `other-${Date.now()}@example.test`);
    const { url } = await createSignInLink(loc, { baseUrl: BASE, now: NOW, accountId: id });
    expect(await redeemSignInToken(tokenOf(url), { now: NOW })).not.toBeNull();
    expect(await verifiedAt(id)).toBeNull();
  });
});

describe("sign-in links", () => {
  it("emails the owner a link and stores only the token's hash", async () => {
    const email = new FakeEmail();
    const { expiresAt } = await sendSignInLink(A, email, { baseUrl: BASE, now: NOW });
    expect(expiresAt).toEqual(new Date(NOW.getTime() + LINK_TTL_MS));
    expect(email.sent).toHaveLength(1);
    const m = email.sent[0];
    expect(m.to).toBe("owner@example.test");
    expect(m.subject).toContain("Alpha Plumbing");
    const url = m.text.match(/https:\/\/\S+/)![0];
    expect(url).toMatch(/^https:\/\/reviews\.example\.test\/inbox\/sign-in\/[A-Za-z0-9_-]{43}$/);
    expect(m.html).toContain(url);

    const [row] = await db.select().from(s.ownerSessions).where(eq(s.ownerSessions.locationId, A));
    expect(row.loginTokenHash).not.toContain(tokenOf(url));
    expect(row.loginTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.sessionExpiresAt).toBeNull();
    const [log] = await audit(row.id);
    expect(log.action).toBe("sign_in_link_created");
    expect(JSON.stringify(log)).not.toContain("example.test");
  });

  it("refuses a business with no owner email", async () => {
    const C = await makeTenant("Gamma Electric", null);
    await expect(createSignInLink(C, { baseUrl: BASE })).rejects.toBeInstanceOf(NoOwnerEmailError);
  });

  it("works once, starting a 30-day session for that location", async () => {
    const { url } = await createSignInLink(A, { baseUrl: BASE, now: NOW });
    const r = await redeemSignInToken(tokenOf(url), { now: new Date(NOW.getTime() + 14 * MIN) });
    expect(r?.session.locationId).toBe(A);
    expect(r?.expiresAt).toEqual(new Date(NOW.getTime() + 14 * MIN + SESSION_TTL_MS));
    expect(r?.secret).not.toBe(tokenOf(url)); // the emailed token is not the session credential
    expect(await redeemSignInToken(tokenOf(url), { now: NOW })).toBeNull();
    expect(await getOwnerSession(tokenOf(url), { now: NOW })).toBeNull();
  });

  it("expires after 15 minutes", async () => {
    const { url } = await createSignInLink(A, { baseUrl: BASE, now: NOW });
    expect(await redeemSignInToken(tokenOf(url), { now: new Date(NOW.getTime() + LINK_TTL_MS) })).toBeNull();
  });

  it("lets only one of two concurrent uses through", async () => {
    const { url } = await createSignInLink(A, { baseUrl: BASE, now: NOW });
    const results = await Promise.all([1, 2, 3].map(() => redeemSignInToken(tokenOf(url), { now: NOW })));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("rejects malformed and unknown tokens", async () => {
    for (const t of ["", "short", "x".repeat(43), "../../etc/passwd", "a".repeat(44)])
      expect(await redeemSignInToken(t, { now: NOW })).toBeNull();
  });
});

describe("sessions", () => {
  it("last 30 days", async () => {
    const sess = await signIn(A);
    expect(await getOwnerSession(sess.secret, { now: new Date(NOW.getTime() + SESSION_TTL_MS - 1) })).toEqual({
      sessionId: sess.sessionId,
      locationId: A,
    });
    expect(await getOwnerSession(sess.secret, { now: new Date(NOW.getTime() + SESSION_TTL_MS) })).toBeNull();
  });

  it("end on sign-out", async () => {
    const sess = await signIn(A);
    await signOut(sess.secret);
    expect(await getOwnerSession(sess.secret, { now: NOW })).toBeNull();
    expect((await audit(sess.sessionId)).map((r) => r.action)).toContain("signed_out");
  });

  it("can be revoked by the operator, with unused links, for one location only", async () => {
    const a = await signIn(A);
    const { url: unused } = await createSignInLink(A, { baseUrl: BASE, now: NOW });
    const b = await signIn(B);
    expect(await revokeOwnerSessions(A, { now: NOW })).toBe(2);
    expect(await getOwnerSession(a.secret, { now: NOW })).toBeNull();
    expect(await redeemSignInToken(tokenOf(unused), { now: NOW })).toBeNull();
    expect(await getOwnerSession(b.secret, { now: NOW })).not.toBeNull();
  });
});

describe("listInbox", () => {
  it("lists pending drafts oldest first, approved ones, and replies posted in the last 30 days, for its location only", async () => {
    const sess = await signIn(A);
    const old = await draft(A, { createdAt: new Date(NOW.getTime() - OVERDUE_MS - MIN) });
    const held = await draft(A, { status: "held", rating: 1, flags: ["low_rating"] });
    await draft(A, { status: "rejected" });
    await draft(A, { status: "draft" }); // not ready for the owner yet
    await draft(B); // another business

    const approved = await draft(A);
    await decide(sess, approved, { action: "approve" }, { now: NOW });
    const recent = await draft(A);
    const stale = await draft(A);
    await decide(sess, recent, { action: "approve" }, { now: NOW });
    await decide(sess, stale, { action: "approve" }, { now: NOW });
    await db
      .update(s.replyDrafts)
      .set({ status: "posted", postedAt: new Date(NOW.getTime() - 29 * DAY) })
      .where(eq(s.replyDrafts.id, recent));
    await db
      .update(s.replyDrafts)
      .set({ status: "posted", postedAt: new Date(NOW.getTime() - 31 * DAY) })
      .where(eq(s.replyDrafts.id, stale));

    const inbox = await listInbox(sess, { now: NOW });
    expect(inbox.pending.map((i) => [i.draftId, i.overdue])).toEqual([
      [old, true],
      [held, false],
    ]);
    expect(inbox.pending[1]).toMatchObject({ status: "held", rating: 1, flags: ["low_rating"] });
    expect(inbox.approved.map((i) => i.draftId)).toEqual([approved]);
    expect(inbox.posted.map((i) => i.draftId)).toEqual([recent]);
  });
});

describe("decide", () => {
  let sess: OwnerSession;
  beforeEach(async () => {
    sess = await signIn(A);
  });

  it("approves a draft as written and audits edited=no and minutes to approve", async () => {
    const id = await draft(A, { createdAt: new Date(NOW.getTime() - 95 * MIN) });
    expect(await decide(sess, id, { action: "approve" }, { now: NOW })).toEqual({
      ok: true,
      status: "approved",
      edited: false,
    });
    const d = await draftRow(id);
    expect(d).toMatchObject({ status: "approved", approvedSessionId: sess.sessionId, approvedAt: NOW });
    expect(d.finalText).toBe(d.draftText);
    expect(d.postedAt).toBeNull(); // approval never posts by itself
    const [log] = await audit(id);
    expect(log).toMatchObject({
      action: "approved",
      actor: `owner_session:${sess.sessionId}`,
      detail: "edited=no;minutes=95;flagged=no",
    });
  });

  it("saves the owner's edit as the reply and audits edited=yes without the text", async () => {
    const id = await draft(A);
    const r = await decide(
      sess,
      id,
      { action: "edit", text: "  Thank you, Sam!\r\nSee you next time.  " },
      { now: NOW },
    );
    expect(r).toEqual({ ok: true, status: "approved", edited: true });
    expect((await draftRow(id)).finalText).toBe("Thank you, Sam!\nSee you next time.");
    const [log] = await audit(id);
    expect(log.detail).toBe("edited=yes;minutes=60;flagged=no");
    expect(JSON.stringify(log)).not.toContain("Sam");
  });

  it("counts an unchanged edit as not edited", async () => {
    const id = await draft(A);
    const r = await decide(sess, id, { action: "edit", text: "Thanks, Sam! We're glad the repair went well." });
    expect(r).toMatchObject({ ok: true, edited: false });
  });

  it("rejects empty or over-long edits", async () => {
    const id = await draft(A);
    expect(await decide(sess, id, { action: "edit", text: " \n " })).toEqual({ ok: false, reason: "empty_text" });
    expect(await decide(sess, id, { action: "edit", text: "x".repeat(4001) })).toEqual({
      ok: false,
      reason: "too_long",
    });
    // Under 4,000 characters but over Google's 4,096 bytes (FR-15 would refuse it after approval).
    expect(await decide(sess, id, { action: "edit", text: "é".repeat(2049) })).toEqual({
      ok: false,
      reason: "too_long",
    });
    expect((await draftRow(id)).status).toBe("awaiting_owner");
    expect(await decide(sess, id, { action: "edit", text: "é".repeat(2048) })).toMatchObject({ ok: true });
  });

  it("rejects a draft so it is never posted", async () => {
    const id = await draft(A);
    expect(await decide(sess, id, { action: "reject" }, { now: NOW })).toEqual({
      ok: true,
      status: "rejected",
      edited: false,
    });
    const d = await draftRow(id);
    expect(d).toMatchObject({ status: "rejected", approvedAt: null, finalText: null });
    expect((await audit(id))[0]).toMatchObject({ action: "rejected", detail: "minutes=60;flagged=no" });
  });

  it("gives a held (flagged) draft no one-tap approve: it needs a confirmed Approve anyway or an edit", async () => {
    const id = await draft(A, { status: "held", rating: 2, flags: ["low_rating"] });
    expect(await decide(sess, id, { action: "approve" })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await decide(sess, id, { action: "approve_anyway", confirmed: false })).toEqual({
      ok: false,
      reason: "needs_confirmation",
    });
    expect((await draftRow(id)).status).toBe("held");
    expect(await decide(sess, id, { action: "approve_anyway", confirmed: true }, { now: NOW })).toMatchObject({
      ok: true,
      status: "approved",
    });
    expect((await audit(id))[0].detail).toBe("edited=no;minutes=60;flagged=yes");

    const id2 = await draft(A, { status: "held", flags: ["legal"] });
    expect(await decide(sess, id2, { action: "edit", text: "Please call us." })).toMatchObject({ ok: true });
  });

  it("does not let an unchanged edit approve a held draft without the Approve anyway confirmation", async () => {
    const id = await draft(A, { status: "held", rating: 1, flags: ["low_rating", "legal"] });
    const [{ draftText }] = await db
      .select({ draftText: s.replyDrafts.draftText })
      .from(s.replyDrafts)
      .where(eq(s.replyDrafts.id, id));
    for (const text of [draftText, `  ${draftText}\n`, draftText.replace(/\n/g, "\r\n")])
      expect(await decide(sess, id, { action: "edit", text })).toEqual({ ok: false, reason: "needs_confirmation" });
    expect(await draftRow(id)).toMatchObject({ status: "held", approvedAt: null, finalText: null });
    expect(await audit(id)).toEqual([]);
    // A real edit still approves it, and so does a confirmed Approve anyway.
    expect(await decide(sess, id, { action: "edit", text: `${draftText} Please call us.` })).toMatchObject({
      ok: true,
      edited: true,
    });
  });

  it("never approves a reply the owner has to write until they write one (AI could not draft)", async () => {
    const id = await draft(A, { status: "held", rating: 1, flags: ["low_rating"], draftText: "" });
    for (const decision of [
      { action: "approve_anyway", confirmed: true },
      { action: "edit", text: "", confirmed: true },
      { action: "edit", text: " \n ", confirmed: true },
    ] as const)
      expect(await decide(sess, id, decision)).toEqual({ ok: false, reason: "empty_text" });
    expect(await decide(sess, id, { action: "approve" })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await draftRow(id)).toMatchObject({ status: "held", finalText: null, approvedAt: null });
    expect(await audit(id)).toEqual([]);

    // Typing the reply is the owner's own text, so no "Approve anyway" confirmation is asked.
    expect(await decide(sess, id, { action: "edit", text: "Please call us." }, { now: NOW })).toEqual({
      ok: true,
      status: "approved",
      edited: true,
    });
    expect(await draftRow(id)).toMatchObject({ status: "approved", finalText: "Please call us." });

    const other = await draft(A, { status: "held", draftText: "" });
    expect(await decide(sess, other, { action: "reject" })).toMatchObject({ ok: true, status: "rejected" });
  });

  it("shows an empty box to write in, with no confirmation box, for a reply the AI could not draft", async () => {
    await draft(A, { status: "held", rating: 1, flags: ["low_rating", "risk_check_failed"], draftText: "" });
    const page = await inboxPage(await listInbox(sess, { now: NOW }), null).text();
    expect(page).toContain("Please write this reply yourself.");
    expect(page).toContain("Rating of 2 stars or lower");
    expect(page).toContain("Write a reply</span>");
    expect(page).toMatch(/<textarea [^>]*required[^>]*><\/textarea>/);
    expect(page).toContain('value="approve">Approve and post to Google');
    expect(page).toContain("Don't reply</button>");
    expect(page).not.toMatch(/name="confirm"|Suggested reply|Approve anyway/);
  });

  it("pins the phone buttons only when no note pushes the reply down behind them", async () => {
    const id = await draft(A);
    expect(await inboxPage(await listInbox(sess, { now: NOW }), null).text()).toContain('<div class="ib-actions">');
    await decide(sess, id, { action: "reject" });
    await draft(A, { status: "held", rating: 1, flags: ["low_rating"] });
    expect(await inboxPage(await listInbox(sess, { now: NOW }), null).text()).toContain(
      '<div class="ib-actions unpinned">',
    );
  });

  it("does not offer Approve anyway for an unflagged draft", async () => {
    const id = await draft(A);
    expect(await decide(sess, id, { action: "approve_anyway", confirmed: true })).toEqual({
      ok: false,
      reason: "not_allowed",
    });
  });

  it("decides a draft only once, even with concurrent submits", async () => {
    const id = await draft(A);
    const results = await Promise.all([
      decide(sess, id, { action: "approve" }),
      decide(sess, id, { action: "reject" }),
      decide(sess, id, { action: "edit", text: "Other" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await audit(id)).toHaveLength(1);
    expect(await decide(sess, id, { action: "reject" })).toEqual({ ok: false, reason: "not_allowed" });
  });

  it("never lets a session touch another location's draft", async () => {
    const theirs = await draft(B);
    for (const decision of [{ action: "approve" }, { action: "reject" }, { action: "edit", text: "hi" }] as const)
      expect(await decide(sess, theirs, decision)).toEqual({ ok: false, reason: "not_found" });
    expect((await draftRow(theirs)).status).toBe("awaiting_owner");
    expect(await audit(theirs)).toEqual([]);
  });

  it("treats a malformed draft ID as not found", async () => {
    expect(await decide(sess, "not-a-uuid", { action: "approve" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("cannot approve already posted, rejected or not-yet-ready drafts", async () => {
    for (const status of ["posted", "rejected", "draft", "failed", "approved"] as const) {
      const id = await draft(A, { status: status === "posted" ? "awaiting_owner" : status });
      if (status === "posted") {
        await decide(sess, id, { action: "approve" });
        await db.update(s.replyDrafts).set({ status: "posted", postedAt: NOW }).where(eq(s.replyDrafts.id, id));
      }
      expect(await decide(sess, id, { action: "approve" })).toEqual({ ok: false, reason: "not_allowed" });
    }
  });
});

describe("an approved reply that was not posted (D-21)", () => {
  let sess: OwnerSession;
  beforeEach(async () => {
    sess = await signIn(A);
  });
  // Approved with an edit, then failed with this code.
  async function failed(code: string, flags: string[] = []) {
    const id = await draft(A, { status: flags.length ? "held" : "awaiting_owner", flags });
    await decide(sess, id, { action: "edit", text: "My own words." }, { now: NOW });
    await db.update(s.replyDrafts).set({ status: "failed" }).where(eq(s.replyDrafts.id, id));
    await db.insert(s.auditLog).values({
      locationId: A,
      entity: "reply_draft",
      entityId: id,
      action: "reply_post_failed",
      actor: "test",
      detail: `code=${code}`,
      at: NOW,
    });
    return id;
  }
  const page = async (id: string) =>
    (await inboxPage(await listInbox(sess, { now: NOW }), null, null, { tab: "waiting", draftId: id })).text();

  it("is back in the owner's inbox with the reason and the text they approved", async () => {
    const refused = await failed("rejected");
    const blocked = await failed("no_access");
    const inbox = await listInbox(sess, { now: NOW });
    expect(inbox.pending.map((i) => [i.draftId, i.problem, i.overdue])).toEqual(
      expect.arrayContaining([
        [refused, "refused", false],
        [blocked, "not_posted", false],
      ]),
    );
    expect(inbox.approved).toEqual([]);
    expect((await waitingCounts([A])).get(A)).toBe(2);
    const html = await page(refused);
    expect(html).toContain("Google didn't accept this reply.");
    expect(html).toContain(">My own words.</textarea>");
    expect(html).toContain("Not posted");
    expect(await page(blocked)).toContain("We tried for 3 days");
  });

  it("can be changed and approved again, or rejected; the second approval is not a new approval in the report", async () => {
    const id = await failed("rejected");
    expect(await decide(sess, id, { action: "edit", text: "Shorter." }, { now: NOW })).toMatchObject({ ok: true });
    expect(await draftRow(id)).toMatchObject({ status: "approved", finalText: "Shorter.", approvedAt: NOW });
    expect((await audit(id)).filter((a) => a.action === "approved")).toHaveLength(1);
    expect((await audit(id)).filter((a) => a.action === "approved_again")).toHaveLength(1);

    const same = await failed("no_access");
    await decide(sess, same, { action: "edit", text: "My own words." }, { now: NOW });
    expect(await draftRow(same)).toMatchObject({ status: "approved", finalText: "My own words." });

    const no = await failed("rejected");
    await decide(sess, no, { action: "reject" });
    expect((await draftRow(no)).status).toBe("rejected");
  });

  it("still needs the confirmation when the review was flagged", async () => {
    const id = await failed("no_access", ["legal"]);
    expect(await page(id)).toContain('name="confirm"');
    expect(await decide(sess, id, { action: "edit", text: "My own words." })).toEqual({
      ok: false,
      reason: "needs_confirmation",
    });
    expect(await decide(sess, id, { action: "edit", text: "My own words.", confirmed: true })).toMatchObject({
      ok: true,
    });
  });
});
