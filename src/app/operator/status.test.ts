// Operator status actions through the real route handlers (SPEC Flow 1 step 5, FR-20), against the Postgres in
// DATABASE_URL. Fake data only.
import { and, eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as business from "./businesses/[id]/route";
import * as status from "./businesses/[id]/status/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-status@operator.example.test";
const PW = "operator status test password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
// Start well away from routes.test.ts's steps; codes work once per operator.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 5000;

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
const get = (cookie: string, path: string) => new Request(`${BASE}${path}`, { headers: { cookie } });

async function signedIn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

async function newBusiness(st: "onboarding" | "live" | "paused" = "onboarding") {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: "Status Route Test Lawn", vertical: "landscaping", status: st })
    .returning({ id: s.businesses.id });
  return b.id;
}
const statusOf = async (id: string) =>
  (await db.select({ status: s.businesses.status }).from(s.businesses).where(eq(s.businesses.id, id)))[0].status;
const page = async (cookie: string, id: string, query = "") => {
  const r = await business.GET(get(cookie, `/operator/businesses/${id}${query}`), ctx({ id }));
  return { status: r.status, body: await r.text() };
};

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
  await db.delete(s.businesses).where(like(s.businesses.name, "Status Route Test%"));
  await db.delete(s.operatorSessions);
});

describe("operator status actions", () => {
  it("needs an operator session and a same-origin post", async () => {
    const id = await newBusiness();
    const none = await status.POST(post({ from: "onboarding", to: "live" }), ctx({ id }));
    expect(none.status).toBe(303);
    expect(none.headers.get("location")).toBe("/operator/sign-in");
    const cookie = await signedIn();
    const cross = await status.POST(
      post({ from: "onboarding", to: "live" }, { cookie, origin: "https://evil.example" }),
      ctx({ id }),
    );
    expect(cross.status).toBe(403);
    expect(await statusOf(id)).toBe("onboarding");
  });

  it("switches a business in onboarding to live, with the Flow 1 checklist shown first", async () => {
    const cookie = await signedIn();
    const id = await newBusiness();
    const before = await page(cookie, id);
    expect(before.body).toContain(`action="/operator/businesses/${id}/status"`);
    expect(before.body).toContain("Switch to live");
    expect(before.body).toContain("10DLC brand and campaign are approved");
    expect(before.body).not.toContain("Pause business");
    const r = await status.POST(post({ from: "onboarding", to: "live" }, { cookie }), ctx({ id }));
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe(`/operator/businesses/${id}?saved=live`);
    expect(await statusOf(id)).toBe("live");
    const after = await page(cookie, id, "?saved=live");
    expect(after.body).toContain("The business is live.");
    expect(after.body).toContain("Pause business");
    expect(after.body).not.toContain("Switch to live");
  });

  it("refuses to go live with a texting number and no consent attestation, and says what to do", async () => {
    const cookie = await signedIn();
    const id = await newBusiness();
    await db.insert(s.locations).values({
      businessId: id,
      name: "Clifton",
      reviewLink: "https://g.page/r/status-route/review",
      timezone: "America/New_York",
      smsNumber: "+12015550163",
    });
    const refused = await status.POST(post({ from: "onboarding", to: "live" }, { cookie }), ctx({ id }));
    expect(refused.status).toBe(400);
    const body = await refused.text();
    expect(body).toContain('<p class="form-error" role="alert">A location has a texting number');
    expect(body).toContain("Record a consent attestation");
    expect(body).not.toContain("+12015550163");
    expect(await statusOf(id)).toBe("onboarding");
    await db.insert(s.consentAttestations).values({
      businessId: id,
      signedAt: new Date("2026-12-01T00:00:00Z"),
      documentRef: "DOC-ROUTE-1",
      listDescription: "Signed estimates",
    });
    const ok = await status.POST(post({ from: "onboarding", to: "live" }, { cookie }), ctx({ id }));
    expect(ok.status).toBe(303);
    expect(await statusOf(id)).toBe("live");
  });

  it("pauses and resumes a live business", async () => {
    const cookie = await signedIn();
    const id = await newBusiness("live");
    expect((await status.POST(post({ from: "live", to: "paused" }, { cookie }), ctx({ id }))).status).toBe(303);
    expect(await statusOf(id)).toBe("paused");
    const paused = await page(cookie, id, "?saved=paused");
    expect(paused.body).toContain("The business is paused.");
    expect(paused.body).toContain("Resume business");
    expect((await status.POST(post({ from: "paused", to: "live" }, { cookie }), ctx({ id }))).status).toBe(303);
    expect(await statusOf(id)).toBe("live");
  });

  it("shows the current status after a stale post (409) and refuses a move that does not exist (400)", async () => {
    const cookie = await signedIn();
    const id = await newBusiness("paused");
    const stale = await status.POST(post({ from: "onboarding", to: "live" }, { cookie }), ctx({ id }));
    expect(stale.status).toBe(409);
    const body = await stale.text();
    expect(body).toContain("status changed after the page loaded");
    expect(body).toContain("Resume business");
    const bad = await status.POST(post({ from: "paused", to: "onboarding" }, { cookie }), ctx({ id }));
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("not possible from here");
    expect(await statusOf(id)).toBe("paused");
  });

  it("offboards only with the box ticked, then shows the business read-only with no status actions", async () => {
    const cookie = await signedIn();
    const id = await newBusiness("live");
    const unconfirmed = await status.POST(post({ from: "live", to: "offboarded" }, { cookie }), ctx({ id }));
    expect(unconfirmed.status).toBe(400);
    const ub = await unconfirmed.text();
    expect(ub).toContain("Tick the box to confirm before offboarding.");
    expect(ub).toContain('aria-invalid="true"');
    expect(await statusOf(id)).toBe("live");
    const r = await status.POST(post({ from: "live", to: "offboarded", confirm: "yes" }, { cookie }), ctx({ id }));
    expect(r.status).toBe(303);
    expect(await statusOf(id)).toBe("offboarded");
    const after = await page(cookie, id, "?saved=offboarded");
    expect(after.body).toContain("read-only");
    expect(after.body).toContain("The business is offboarded.");
    expect(after.body).not.toContain("/status");
    const again = await status.POST(post({ from: "offboarded", to: "live" }, { cookie }), ctx({ id }));
    expect(again.status).toBe(409);
    expect(await statusOf(id)).toBe("offboarded");
  });

  it("shows a double-clicked change as done, not as an error, and applies it once", async () => {
    const cookie = await signedIn();
    const id = await newBusiness();
    const first = await status.POST(post({ from: "onboarding", to: "live" }, { cookie }), ctx({ id }));
    const second = await status.POST(post({ from: "onboarding", to: "live" }, { cookie }), ctx({ id }));
    for (const r of [first, second]) {
      expect(r.status).toBe(303);
      expect(r.headers.get("location")).toBe(`/operator/businesses/${id}?saved=live`);
    }
    const rows = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.entityId, id), eq(s.auditLog.action, "status_changed")));
    expect(rows).toHaveLength(1);
  });

  it("reports a refused change at the top of the page, before the forms", async () => {
    const cookie = await signedIn();
    const id = await newBusiness("live");
    const r = await status.POST(post({ from: "live", to: "offboarded" }, { cookie }), ctx({ id }));
    const body = await r.text();
    const top = body.indexOf('<p class="form-error" role="alert">Tick the box');
    expect(top).toBeGreaterThan(-1);
    expect(top).toBeLessThan(body.indexOf(`<form method="post" action="/operator/businesses/${id}">`));
    expect(body).toContain('aria-describedby="offboard-confirm-hint offboard-confirm-error"');
  });

  it("answers 404 for an unknown business", async () => {
    const cookie = await signedIn();
    const id = "00000000-0000-4000-8000-00000000beef";
    const r = await status.POST(post({ from: "onboarding", to: "live" }, { cookie }), ctx({ id }));
    expect(r.status).toBe(404);
  });
});
