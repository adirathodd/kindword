// End-to-end tests of the operator's manual review paste (SPEC FR-11 fallback) through the real route handlers,
// against the Postgres in DATABASE_URL. Fake data only.
import { eq, inArray, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as reviewsRoute from "./businesses/[id]/locations/[locationId]/reviews/route";
import * as business from "./businesses/[id]/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-paste@operator.example.test";
const PW = "operator paste test password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 1000; // clear of the other operator test file's codes

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
      "x-real-ip": `10.8.${RUN}.${ip}`,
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

async function setup(status: "onboarding" | "live" | "paused" | "offboarded" = "live") {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: "Paste Route Test <Co>", vertical: "roofing", status })
    .returning({ id: s.businesses.id });
  const [l] = await db
    .insert(s.locations)
    .values({
      businessId: b.id,
      name: "Clifton",
      reviewLink: "https://g.page/r/paste/review",
      timezone: "America/New_York",
    })
    .returning({ id: s.locations.id });
  return { id: b.id, locationId: l.id };
}
const form = (over: Record<string, string> = {}) => ({
  rating: "2",
  reviewerName: "Sam <script>",
  text: "Late & messy.",
  postedOn: "11/29/2026",
  noReply: "yes",
  ...over,
});
const reviewsAt = (locationId: string) => db.select().from(s.reviews).where(eq(s.reviews.locationId, locationId));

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
  await db.delete(s.businesses).where(like(s.businesses.name, "Paste Route Test%"));
  await db.delete(s.operatorSessions);
});

describe("manual review paste routes", () => {
  it("sends the page and the form to sign-in without an operator session, and refuses cross-site posts", async () => {
    const { id, locationId } = await setup();
    for (const cookie of ["", "owner_session=" + "a".repeat(43), "operator_session=x"]) {
      for (const r of [
        await reviewsRoute.GET(get(cookie), ctx({ id, locationId })),
        await reviewsRoute.POST(post(form(), { cookie }), ctx({ id, locationId })),
      ]) {
        expect(r.status).toBe(303);
        expect(r.headers.get("location")).toBe("/operator/sign-in");
      }
    }
    const cookie = await signedIn();
    const cross = await reviewsRoute.POST(
      post(form(), { cookie, origin: "https://evil.example" }),
      ctx({ id, locationId }),
    );
    expect(cross.status).toBe(403);
    expect(await reviewsAt(locationId)).toEqual([]);
  });

  it("links each location from the business page and shows the escaped form", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await setup();
    const biz = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(biz).toContain(`href="/operator/businesses/${id}/locations/${locationId}/reviews">Add a review by hand</a>`);
    const res = await reviewsRoute.GET(get(cookie), ctx({ id, locationId }));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("<h1>Add a review by hand</h1>");
    expect(body).toContain("Paste Route Test &lt;Co&gt; · Clifton");
    expect(body).toContain(`action="/operator/businesses/${id}/locations/${locationId}/reviews"`);
    expect(body).toContain('name="noReply" value="yes" required');
    expect(body).not.toContain("<script");
  });

  it("adds a review, redirects with a fixed notice, and stores nothing twice", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await setup();
    const res = await reviewsRoute.POST(post(form(), { cookie }), ctx({ id, locationId }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/operator/businesses/${id}/locations/${locationId}/reviews?saved=review`);
    const [row] = await reviewsAt(locationId);
    expect(row).toMatchObject({
      rating: 2,
      reviewerName: "Sam <script>",
      text: "Late & messy.",
      postedAt: new Date("2026-11-29T12:00:00Z"),
      hasReply: false,
    });
    expect(row.googleReviewId).toMatch(/^manual:[0-9a-f]{64}$/);
    const page = await (
      await reviewsRoute.GET(get(cookie, `/operator/x?saved=review`), ctx({ id, locationId }))
    ).text();
    expect(page).toContain("Review added.");
    const unknown = await (
      await reviewsRoute.GET(get(cookie, `/operator/x?saved=<b>x`), ctx({ id, locationId }))
    ).text();
    expect(unknown).not.toContain('class="notice"');

    const again = await reviewsRoute.POST(post(form(), { cookie }), ctx({ id, locationId }));
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("already added for this location");
    expect(await reviewsAt(locationId)).toHaveLength(1);
  });

  // Audit F-159-1: Postgres refuses a NUL in text (22021), and drizzle's error quotes every query value, so an uncaught
  // insert failure put the review text and reviewer name in the application log (CLAUDE.md hard constraint).
  it("stores a paste holding a NUL character without it", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await setup();
    const res = await reviewsRoute.POST(
      post(form({ reviewerName: "Sam\u0000 R", text: "Late\u0000 & messy." }), { cookie }),
      ctx({ id, locationId }),
    );
    expect(res.status).toBe(303);
    const [row] = await reviewsAt(locationId);
    expect(row).toMatchObject({ reviewerName: "Sam R", text: "Late & messy." });
  });

  it("never lets a database error carrying the review text or name out of the route", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await setup();
    const spy = vi
      .spyOn(db, "transaction")
      .mockRejectedValueOnce(new Error("Failed query: insert into reviews\nparams: Late & messy.,Sam <script>"));
    let thrown: unknown;
    try {
      await reviewsRoute.POST(post(form(), { cookie }), ctx({ id, locationId }));
    } catch (e) {
      thrown = e;
    } finally {
      spy.mockRestore();
    }
    expect(thrown).toBeInstanceOf(Error);
    const e = thrown as Error;
    expect(`${e.message} ${String(e.cause ?? "")} ${e.stack ?? ""}`).not.toMatch(/messy|Sam/);
    expect(await reviewsAt(locationId)).toHaveLength(0);
  });

  it("names the bad fields with 400, keeps what was typed (escaped) and stores nothing", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await setup();
    const res = await reviewsRoute.POST(
      post(form({ rating: "9", postedOn: "2026-02-30", noReply: "" }), { cookie }),
      ctx({ id, locationId }),
    );
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("Fix the fields marked below.");
    expect(body).toContain('id="r-rating-error"');
    expect(body).toContain('id="r-postedOn-error"');
    expect(body).toContain('id="r-noReply-error"');
    expect(body).toContain('value="Sam &lt;script&gt;"');
    expect(body).toContain("Late &amp; messy.</textarea>");
    expect(await reviewsAt(locationId)).toEqual([]);
  });

  it("says a paused business's review waits for resume", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await setup("paused");
    expect(await (await reviewsRoute.GET(get(cookie), ctx({ id, locationId }))).text()).toContain(
      "gets its reply draft only after the business is resumed",
    );
    const res = await reviewsRoute.POST(post(form(), { cookie }), ctx({ id, locationId }));
    expect(res.headers.get("location")).toContain("?saved=reviewPaused");
  });

  it("refuses an offboarded business and a location the poll reads (409, no form, nothing stored)", async () => {
    const cookie = await signedIn();
    const off = await setup("offboarded");
    const offPage = await reviewsRoute.GET(get(cookie), ctx(off));
    expect(offPage.status).toBe(200);
    const offBody = await offPage.text();
    expect(offBody).toContain("offboarded");
    expect(offBody).not.toContain('<form method="post" action="/operator/businesses');
    expect((await reviewsRoute.POST(post(form(), { cookie }), ctx(off))).status).toBe(409);
    expect(await reviewsAt(off.locationId)).toEqual([]);

    const polled = await setup();
    await db.update(s.locations).set({ googleLocationId: "locations/9" }).where(eq(s.locations.id, polled.locationId));
    await db
      .insert(s.oauthTokens)
      .values({ locationId: polled.locationId, encryptedRefreshToken: "x", scopes: ["business.manage"] });
    const polledBody = await (await reviewsRoute.GET(get(cookie), ctx(polled))).text();
    expect(polledBody).toContain("This location is connected to Google");
    expect(polledBody).not.toContain('name="rating"');
    expect((await reviewsRoute.POST(post(form(), { cookie }), ctx(polled))).status).toBe(409);
    expect(await reviewsAt(polled.locationId)).toEqual([]);

    // A failed connection: pasting is open again, with a warning about the second draft after reconnecting.
    await db
      .update(s.oauthTokens)
      .set({ status: "refresh_failed" })
      .where(eq(s.oauthTokens.locationId, polled.locationId));
    const failedBody = await (await reviewsRoute.GET(get(cookie), ctx(polled))).text();
    expect(failedBody).toContain('name="rating"');
    expect(failedBody).toContain("gets a second draft");
  });

  it("does not find a location through another business", async () => {
    const cookie = await signedIn();
    const a = await setup();
    const b = await setup();
    for (const r of [
      await reviewsRoute.GET(get(cookie), ctx({ id: a.id, locationId: b.locationId })),
      await reviewsRoute.POST(post(form(), { cookie }), ctx({ id: a.id, locationId: b.locationId })),
      await reviewsRoute.GET(get(cookie), ctx({ id: "x", locationId: "y" })),
    ])
      expect(r.status).toBe(404);
    expect(
      await db
        .select()
        .from(s.reviews)
        .where(inArray(s.reviews.locationId, [b.locationId])),
    ).toEqual([]);
  });
});
