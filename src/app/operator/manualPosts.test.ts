// The operator posts approved replies by hand and records them (SPEC FR-15 manual-posting fallback, FR-14, D-6): which
// replies are listed, the two outcomes, the refusals, and the pages through the real route handlers. Runs against the
// Postgres in DATABASE_URL. Fake data only.
import { and, eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { listInbox } from "../../inbox/inbox";
import { recordManualPost, repliesToPost, repliesWaiting } from "../../operator/manualPosts";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import { ownFigures } from "../../reports/monthly";
import { purgeExpiredReviews } from "../../reviews/purge";
import * as repliesRoute from "./businesses/[id]/locations/[locationId]/replies/route";
import * as reviewsRoute from "./businesses/[id]/locations/[locationId]/reviews/route";
import * as business from "./businesses/[id]/route";
import * as home from "./route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-replies@operator.example.test";
const PW = "operator replies test password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
const SESSION = { sessionId: "00000000-0000-4000-8000-0000000000ab" };
const NOW = new Date("2026-12-10T15:00:00Z");
let ip = 0;
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 3000; // clear of the other operator test files' codes
let n = 0;

type Status = "onboarding" | "live" | "paused" | "offboarded";
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
      "x-real-ip": `10.11.${RUN}.${ip}`,
      ...headers,
    },
    body: new URLSearchParams(fields),
  });
const get = (cookie = "", path = "/operator/x") => new Request(`${BASE}${path}`, { headers: cookie ? { cookie } : {} });

async function signedIn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

// signUp: a login that signed up for this business and confirmed its email (the authorization, D-20).
async function setup(status: Status = "live", { signUp = true } = {}) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: "Post Route Test <Co>", vertical: "roofing", status })
    .returning({ id: s.businesses.id });
  const [l] = await db
    .insert(s.locations)
    .values({
      businessId: b.id,
      name: "Nutley",
      reviewLink: "https://g.page/r/post/review",
      timezone: "America/New_York",
    })
    .returning({ id: s.locations.id });
  const [o] = await db
    .insert(s.ownerSessions)
    .values({
      locationId: l.id,
      ownerEmail: "owner-post@example.test",
      loginTokenHash: `post-by-hand-${l.id}`,
      tokenExpiresAt: NOW,
    })
    .returning({ id: s.ownerSessions.id });
  if (signUp) await addLogin(b.id, { emailVerifiedAt: NOW });
  return { id: b.id, locationId: l.id, ownerSessionId: o.id };
}
async function addLogin(businessId: string, extra: Partial<typeof s.ownerAccounts.$inferInsert> = {}) {
  const email = `owner-post-${businessId}@example.test`;
  const [a] = await db
    .insert(s.ownerAccounts)
    .values({
      businessId,
      name: "Pat Owner",
      email,
      normalizedEmail: email,
      passwordHash: "not-a-real-hash",
      termsVersion: "test",
      termsAcceptedAt: NOW,
      ...extra,
    })
    .returning({ id: s.ownerAccounts.id });
  return a.id;
}
type Target = Awaited<ReturnType<typeof setup>>;

async function addDraft(
  t: Target,
  o: {
    manual?: boolean;
    status?: (typeof s.replyDrafts.$inferInsert)["status"];
    approvedAt?: Date;
    finalText?: string | null;
    hasReply?: boolean;
  } = {},
) {
  const status = o.status ?? "approved";
  const [r] = await db
    .insert(s.reviews)
    .values({
      locationId: t.locationId,
      googleReviewId: `${o.manual === false ? "google" : "manual"}:post-${t.locationId}-${++n}`,
      rating: 4,
      text: "Fixed <fast> & clean.",
      reviewerName: "Robin <b>",
      postedAt: new Date("2026-12-08T12:00:00Z"),
      fetchedAt: NOW,
      hasReply: o.hasReply ?? false,
    })
    .returning({ id: s.reviews.id });
  const approved = status === "approved" || status === "posted";
  const [d] = await db
    .insert(s.replyDrafts)
    .values({
      reviewId: r.id,
      locationId: t.locationId,
      draftText: "Drafted reply.",
      finalText: approved ? (o.finalText === undefined ? "Thanks <Robin> & come again." : o.finalText) : null,
      status,
      model: "fake",
      promptVersion: 1,
      ...(approved ? { approvedSessionId: t.ownerSessionId, approvedAt: o.approvedAt ?? NOW } : {}),
      ...(status === "posted" ? { postedAt: NOW } : {}),
    })
    .returning({ id: s.replyDrafts.id });
  return { draftId: d.id, reviewId: r.id };
}
async function connect(t: Target, status: "active" | "refresh_failed" | "revoked" = "active") {
  await db
    .update(s.locations)
    .set({ googleLocationId: `locations/post-${t.locationId}` })
    .where(eq(s.locations.id, t.locationId));
  await db
    .insert(s.oauthTokens)
    .values({ locationId: t.locationId, encryptedRefreshToken: "x", scopes: ["business.manage"], status });
}
const draft = async (id: string) => (await db.select().from(s.replyDrafts).where(eq(s.replyDrafts.id, id)))[0];
const review = async (id: string) => (await db.select().from(s.reviews).where(eq(s.reviews.id, id)))[0];
const auditOf = (id: string) => db.select().from(s.auditLog).where(eq(s.auditLog.entityId, id));
const record = (t: Target, draftId: string, outcome: "posted" | "answered" = "posted") =>
  recordManualPost(SESSION, t.id, t.locationId, draftId, outcome, { now: NOW });

let passwordHash: string;
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  passwordHash = await hashPassword(PW);
});
beforeEach(() => {
  ip++;
  vi.stubEnv("APP_BASE_URL", BASE);
  vi.stubEnv("OPERATOR_EMAIL", EMAIL);
  vi.stubEnv("OPERATOR_PASSWORD_HASH", passwordHash);
  vi.stubEnv("OPERATOR_TOTP_SECRET", TOTP);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
afterAll(async () => {
  await db.delete(s.businesses).where(like(s.businesses.name, "Post Route Test%"));
  await db.delete(s.operatorSessions);
});

describe("replies to post by hand", () => {
  it("lists only approved, unposted replies, oldest approval first, with the text the owner approved", async () => {
    const t = await setup();
    const later = await addDraft(t, { finalText: "Edited by the owner." });
    const first = await addDraft(t, { approvedAt: new Date("2026-12-09T15:00:00Z"), finalText: null });
    for (const status of [
      "draft",
      "awaiting_owner",
      "held",
      "rejected",
      "posted",
      "failed",
      "answered_on_google",
    ] as const)
      await addDraft(t, { status });
    await addDraft(t, { hasReply: true }); // Google already shows a reply (D-6)
    const other = await setup();
    await addDraft(other);

    const list = await repliesToPost(t.locationId);
    expect(list.map((r) => [r.draftId, r.reply])).toEqual([
      [first.draftId, "Drafted reply."],
      [later.draftId, "Edited by the owner."],
    ]);
    expect(await repliesWaiting(t.id)).toEqual([
      {
        businessId: t.id,
        businessName: "Post Route Test <Co>",
        locationId: t.locationId,
        locationName: "Nutley",
        replies: 2,
        postBy: list[0].postBy,
        authorized: true,
        accessRemoved: false,
      },
    ]);
  });

  it("leaves a connected location's own reviews to automatic posting", async () => {
    const t = await setup();
    const manual = await addDraft(t);
    const google = await addDraft(t, { manual: false });
    await connect(t);
    expect((await repliesToPost(t.locationId)).map((r) => r.draftId)).toEqual([manual.draftId]);
    expect(await record(t, google.draftId)).toEqual({ ok: false, reason: "not_waiting" });
    expect(await draft(google.draftId)).toMatchObject({ status: "approved", postedAt: null });
  });

  // D-20 (owner 2026-12-23): when Google access is removed, posting stops, by hand too.
  it("puts replies on hold while Google access is removed, and lists them again once the owner reconnects", async () => {
    const t = await setup();
    const manual = await addDraft(t);
    const google = await addDraft(t, { manual: false });
    await connect(t);
    const setToken = (v: Partial<typeof s.oauthTokens.$inferInsert>) =>
      db.update(s.oauthTokens).set(v).where(eq(s.oauthTokens.locationId, t.locationId));
    const cookie = await signedIn();
    const params = { id: t.id, locationId: t.locationId };
    for (const lost of [
      { status: "refresh_failed", revokedAt: null },
      { status: "revoked", revokedAt: null },
      { status: "active", revokedAt: NOW },
    ] as const) {
      await setToken(lost);
      expect(await repliesWaiting(t.id)).toMatchObject([{ replies: 2, authorized: true, accessRemoved: true }]);
      for (const outcome of ["posted", "answered"] as const)
        for (const d of [manual, google])
          expect(await record(t, d.draftId, outcome)).toEqual({ ok: false, reason: "access_removed" });
      expect((await draft(manual.draftId)).status).toBe("approved");
      expect(await auditOf(manual.draftId)).toEqual([]);
    }
    const html = await (await repliesRoute.GET(get(cookie), ctx(params))).text();
    expect(html).toContain("on hold until the owner reconnects. 2 approved replies wait here.");
    expect(html).toContain("deleted with its review after 2027-01-07");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("Robin");
    const refused = await repliesRoute.POST(
      post({ draftId: manual.draftId, outcome: "posted" }, { cookie }),
      ctx(params),
    );
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("access for this location was removed, so nothing was recorded.");
    expect(await (await business.GET(get(cookie), ctx({ id: t.id }))).text()).toContain(
      "2 approved replies on hold until the owner reconnects Google: Nutley",
    );

    await setToken({ status: "active", revokedAt: null });
    expect(await repliesWaiting(t.id)).toMatchObject([{ replies: 1, accessRemoved: false }]);
    expect(await record(t, manual.draftId)).toEqual({ ok: true });
  });

  // Owner 2026-12-23: the purge deletes an unposted reply with its review, so the page says how long there is.
  it("gives a post-by day that ends before the purge can take the reply", async () => {
    const t = await setup();
    const { draftId } = await addDraft(t);
    const [r] = await repliesToPost(t.locationId);
    expect(r.postBy).toEqual(new Date(NOW.getTime() + 28 * 24 * 60 * 60 * 1000));
    const lastMoment = new Date(`${r.postBy.toISOString().slice(0, 10)}T23:59:59Z`);
    await purgeExpiredReviews({ now: lastMoment });
    expect(await draft(draftId)).toBeDefined();
    const html = await (
      await repliesRoute.GET(get(await signedIn()), ctx({ id: t.id, locationId: t.locationId }))
    ).text();
    expect(html).toContain(`<dt>Post by</dt><dd>${r.postBy.toISOString().slice(0, 10)}</dd>`);
  });

  it("counts waiting replies only for live businesses", async () => {
    for (const status of ["onboarding", "paused", "offboarded"] as const) {
      const t = await setup(status);
      await addDraft(t);
      expect(await repliesWaiting(t.id)).toEqual([]);
    }
  });
});

describe("recordManualPost", () => {
  it("records a posted reply once: the owner sees it as posted, the monthly report counts it, and the audit row holds IDs only", async () => {
    const t = await setup();
    const { draftId, reviewId } = await addDraft(t);
    expect(await record(t, draftId)).toEqual({ ok: true });
    expect(await draft(draftId)).toMatchObject({
      status: "posted",
      postedAt: NOW,
      finalText: "Thanks <Robin> & come again.",
      approvedSessionId: t.ownerSessionId,
    });
    expect(await review(reviewId)).toMatchObject({ hasReply: true, fetchedAt: NOW }); // the 30-day purge date stays
    const audit = await auditOf(draftId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      locationId: t.locationId,
      entity: "reply_draft",
      action: "reply_posted",
      actor: `operator_session:${SESSION.sessionId}`,
      detail: "via=manual",
    });
    const inbox = await listInbox({ sessionId: t.ownerSessionId, locationId: t.locationId }, { now: NOW });
    expect(inbox.approved).toEqual([]);
    expect(inbox.posted.map((i) => i.draftId)).toEqual([draftId]);
    const [start, end] = [new Date("2026-12-01T05:00:00Z"), new Date("2027-01-01T05:00:00Z")];
    const month = await ownFigures(db, t.locationId, start, end);
    expect(month.repliesPosted).toBe(1);

    for (const outcome of ["posted", "answered"] as const)
      expect(await record(t, draftId, outcome)).toEqual({ ok: false, reason: "not_waiting" });
    expect(await auditOf(draftId)).toHaveLength(1);
    expect(await repliesToPost(t.locationId)).toEqual([]);
    await purgeExpiredReviews({ now: new Date("2027-01-20T15:00:00Z") });
    expect(await draft(draftId)).toBeUndefined();
    expect((await ownFigures(db, t.locationId, start, end)).repliesPosted).toBe(1); // still counted after the purge
  });

  it("closes the reply as answered on Google when the business had already replied (D-6)", async () => {
    const t = await setup();
    const { draftId, reviewId } = await addDraft(t);
    expect(await record(t, draftId, "answered")).toEqual({ ok: true });
    expect(await draft(draftId)).toMatchObject({ status: "answered_on_google", postedAt: null });
    expect((await review(reviewId)).hasReply).toBe(true); // so the drafting job does not draft it again
    expect(await auditOf(draftId)).toMatchObject([{ action: "closed", detail: "reason=answered_on_google" }]);
  });

  it("records one outcome when two submits race", async () => {
    const t = await setup();
    const { draftId } = await addDraft(t);
    const results = await Promise.all([record(t, draftId), record(t, draftId, "answered"), record(t, draftId)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await auditOf(draftId)).toHaveLength(1);
  });

  it("never records a reply the owner has not approved", async () => {
    const t = await setup();
    for (const status of ["draft", "awaiting_owner", "held", "rejected", "failed"] as const) {
      const { draftId } = await addDraft(t, { status });
      expect(await record(t, draftId)).toEqual({ ok: false, reason: "not_waiting" });
      expect((await draft(draftId)).status).toBe(status);
      expect(await auditOf(draftId)).toEqual([]);
    }
  });

  it("refuses a business that is not live, another business's location or draft, and malformed IDs", async () => {
    for (const status of ["onboarding", "paused", "offboarded"] as const) {
      const t = await setup(status);
      const { draftId } = await addDraft(t);
      expect(await record(t, draftId)).toEqual({ ok: false, reason: "not_live" });
      expect((await draft(draftId)).status).toBe("approved");
    }
    const a = await setup();
    const b = await setup();
    const { draftId } = await addDraft(b);
    expect(await recordManualPost(SESSION, a.id, b.locationId, draftId, "posted")).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await record(a, draftId)).toEqual({ ok: false, reason: "not_waiting" });
    expect(await record(b, "nope")).toEqual({ ok: false, reason: "not_waiting" });
    expect(await recordManualPost(SESSION, "nope", b.locationId, draftId, "posted")).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect((await draft(draftId)).status).toBe("approved");
  });
});

// D-20 (owner 2026-12-23): posting by hand needs the same authorization as automatic posting.
describe("written authorization", () => {
  it("records nothing without one: no login, an unconfirmed email, a disabled login, or a link with no reference", async () => {
    const none = await setup("live", { signUp: false });
    const unconfirmed = await setup("live", { signUp: false });
    await addLogin(unconfirmed.id);
    const disabled = await setup("live", { signUp: false });
    await addLogin(disabled.id, { emailVerifiedAt: NOW, disabledAt: NOW });
    const nicknameOnly = await setup("live", { signUp: false });
    // The login's own business may have a link row with no reference; it holds only the nickname.
    await db
      .insert(s.accountBusinesses)
      .values({ accountId: await addLogin(nicknameOnly.id), businessId: nicknameOnly.id, nickname: "Shop" });
    for (const t of [none, unconfirmed, disabled, nicknameOnly]) {
      const { draftId, reviewId } = await addDraft(t);
      expect(await repliesWaiting(t.id)).toMatchObject([{ replies: 1, authorized: false }]);
      for (const outcome of ["posted", "answered"] as const)
        expect(await record(t, draftId, outcome)).toEqual({ ok: false, reason: "not_authorized" });
      expect(await draft(draftId)).toMatchObject({ status: "approved", postedAt: null });
      expect((await review(reviewId)).hasReply).toBe(false);
      expect(await auditOf(draftId)).toEqual([]);
    }
  });

  it("accepts a login linked with a reference to the signed document, for that business only", async () => {
    const own = await setup("live", { signUp: false });
    const linked = await setup("live", { signUp: false });
    const accountId = await addLogin(own.id); // never confirmed its email, so it does not authorize its own business
    await db
      .insert(s.accountBusinesses)
      .values({ accountId, businessId: linked.id, authorizationRef: "signed-doc-17" });
    const a = await addDraft(linked);
    const b = await addDraft(own);
    expect(await repliesWaiting(linked.id)).toMatchObject([{ authorized: true }]);
    expect(await record(linked, a.draftId)).toEqual({ ok: true });
    expect(await record(own, b.draftId)).toEqual({ ok: false, reason: "not_authorized" });
  });

  it("shows no reply on the page, says why, and names the waiting count on the business pages", async () => {
    const cookie = await signedIn();
    const t = await setup("live", { signUp: false });
    const { draftId } = await addDraft(t);
    const url = `/operator/businesses/${t.id}/locations/${t.locationId}/replies`;
    const link = `<a href="${url}">1 approved reply cannot be posted without a written authorization: Nutley</a>`;
    expect(await (await home.GET(get(cookie))).text()).toContain(link);
    expect(await (await business.GET(get(cookie), ctx(t))).text()).toContain(link);
    const body = await (await repliesRoute.GET(get(cookie), ctx(t))).text();
    expect(body).toContain("No written authorization to reply on Google is on record");
    expect(body).toContain("1 approved reply waits here.");
    for (const hidden of ["come again", "Fixed", "Robin", draftId]) expect(body).not.toContain(hidden);
    const res = await repliesRoute.POST(post({ draftId, outcome: "posted" }, { cookie }), ctx(t));
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("so nothing was recorded.");
    expect((await draft(draftId)).status).toBe("approved");
  });
});

describe("post replies by hand routes", () => {
  it("needs an operator session and a same-origin post", async () => {
    const t = await setup();
    const { draftId } = await addDraft(t);
    const body = { draftId, outcome: "posted" };
    for (const cookie of ["", "owner_session=" + "a".repeat(43), "operator_session=x"])
      for (const r of [
        await repliesRoute.GET(get(cookie), ctx(t)),
        await repliesRoute.POST(post(body, { cookie }), ctx(t)),
      ]) {
        expect(r.status).toBe(303);
        expect(r.headers.get("location")).toBe("/operator/sign-in");
      }
    const cookie = await signedIn();
    const cross = await repliesRoute.POST(post(body, { cookie, origin: "https://evil.example" }), ctx(t));
    expect(cross.status).toBe(403);
    expect((await draft(draftId)).status).toBe("approved");
  });

  it("links waiting replies from the business list, the business page and the paste page, and escapes the page", async () => {
    const cookie = await signedIn();
    const t = await setup();
    const url = `/operator/businesses/${t.id}/locations/${t.locationId}/replies`;
    expect(await (await business.GET(get(cookie), ctx(t))).text()).not.toContain(url);
    const { draftId } = await addDraft(t);
    const link = `<a href="${url}">Post 1 approved reply by hand: Nutley</a>`;
    expect(await (await home.GET(get(cookie))).text()).toContain(link);
    expect(await (await business.GET(get(cookie), ctx(t))).text()).toContain(link);
    expect(await (await reviewsRoute.GET(get(cookie), ctx(t))).text()).toContain(
      `<a href="${url}">Post approved replies by hand</a>`,
    );

    const res = await repliesRoute.GET(get(cookie), ctx(t));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("<h1>Post replies by hand</h1>");
    expect(body).toContain("Thanks &lt;Robin&gt; &amp; come again.</textarea>");
    expect(body).toContain("Fixed &lt;fast&gt; &amp; clean.");
    expect(body).toContain("Robin &lt;b&gt;");
    expect(body).toContain(`action="${url}"`);
    expect(body).toContain(`name="draftId" value="${draftId}"`);
    expect(body).not.toContain("<script");
  });

  it("records the outcome, redirects with a fixed notice, and refuses a second submit", async () => {
    const cookie = await signedIn();
    const t = await setup();
    const a = await addDraft(t);
    const b = await addDraft(t);
    for (const [d, outcome, text] of [
      [a, "posted", "Recorded as posted."],
      [b, "answered", "reply on Google stands"],
    ] as const) {
      const res = await repliesRoute.POST(post({ draftId: d.draftId, outcome }, { cookie }), ctx(t));
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(
        `/operator/businesses/${t.id}/locations/${t.locationId}/replies?saved=${outcome}`,
      );
      expect(await (await repliesRoute.GET(get(cookie, `/x?saved=${outcome}`), ctx(t))).text()).toContain(text);
    }
    expect((await draft(a.draftId)).status).toBe("posted");
    expect((await draft(b.draftId)).status).toBe("answered_on_google");
    const again = await repliesRoute.POST(post({ draftId: a.draftId, outcome: "posted" }, { cookie }), ctx(t));
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("no longer waiting to be posted by hand");
    expect(await (await repliesRoute.GET(get(cookie, "/x?saved=<b>x"), ctx(t))).text()).not.toContain('class="notice"');
  });

  it("asks what happened when no outcome is chosen, and records nothing", async () => {
    const cookie = await signedIn();
    const t = await setup();
    const { draftId } = await addDraft(t);
    for (const fields of [{ draftId }, { draftId, outcome: "approve" }]) {
      const res = await repliesRoute.POST(post(fields as Record<string, string>, { cookie }), ctx(t));
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(`id="p-${draftId}-error">Choose what happened on Google.`);
    }
    expect((await draft(draftId)).status).toBe("approved");
  });

  it("shows no reply and records nothing while the business is not live", async () => {
    const cookie = await signedIn();
    for (const status of ["onboarding", "paused", "offboarded"] as const) {
      const t = await setup(status);
      const { draftId } = await addDraft(t);
      const page = await repliesRoute.GET(get(cookie), ctx(t));
      expect(page.status).toBe(200);
      const body = await page.text();
      expect(body).toContain(status === "offboarded" ? "offboarded" : "1 approved reply waits here until then.");
      expect(body).not.toContain("come again");
      const res = await repliesRoute.POST(post({ draftId, outcome: "posted" }, { cookie }), ctx(t));
      expect(res.status).toBe(409);
      expect((await draft(draftId)).status).toBe("approved");
    }
  });

  it("does not find a location through another business", async () => {
    const cookie = await signedIn();
    const a = await setup();
    const b = await setup();
    const { draftId } = await addDraft(b);
    const mixed = ctx({ id: a.id, locationId: b.locationId });
    expect((await repliesRoute.GET(get(cookie), mixed)).status).toBe(404);
    for (const fields of [
      { draftId, outcome: "posted" },
      { draftId, outcome: "" },
    ])
      expect((await repliesRoute.POST(post(fields, { cookie }), mixed)).status).toBe(404);
    expect((await draft(draftId)).status).toBe("approved");
    expect(
      await db
        .select()
        .from(s.auditLog)
        .where(and(eq(s.auditLog.entityId, draftId), eq(s.auditLog.action, "reply_posted"))),
    ).toEqual([]);
  });
});
