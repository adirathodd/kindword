// End-to-end tests of the operator's test request page (SPEC Flow 1 step 4) through the real route handlers, against the
// Postgres in DATABASE_URL. Fake data and a fake email provider only; nothing is sent.
import { eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import type { EmailMessage } from "../../email/provider";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as testRequest from "./businesses/[id]/locations/[locationId]/test-request/route";
import * as business from "./businesses/[id]/route";
import * as newBusiness from "./businesses/new/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-testreq@operator.example.test";
const PW = "operator test request password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
// Far from routes.test.ts's steps, so the two files never share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 15000;

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const headers = (extra: Record<string, string>) => ({ origin: BASE, "x-real-ip": `10.17.${RUN}.${ip}`, ...extra });
const post = (fields: Record<string, string | string[]>, extra: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
  return new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: headers({ "content-type": "application/x-www-form-urlencoded", ...extra }),
    body,
  });
};
const get = (cookie = "", path = "/operator/x") => new Request(`${BASE}${path}`, { headers: cookie ? { cookie } : {} });

async function signedIn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

async function created(cookie: string) {
  const res = await newBusiness.POST(
    post(
      {
        name: "Test Request Route Plumbing",
        vertical: "plumbing",
        languages: ["en"],
        toneNotes: "",
        approvedFacts: "",
        "location.name": "Jersey City",
        "location.reviewLink": "https://g.page/r/test-request/review",
        "location.timezone": "America/New_York",
      },
      { cookie },
    ),
  );
  const id = /\/operator\/businesses\/([0-9a-f-]{36})\?/.exec(res.headers.get("location")!)![1];
  const [loc] = await db.select().from(s.locations).where(eq(s.locations.businessId, id));
  return { id, locationId: loc.id };
}

// The route builds its sender from the environment; here it is a fake (ready false: not set up).
const fake = vi.hoisted(() => ({ ready: true, mail: [] as EmailMessage[] }));
vi.mock("../../operator/testRequestSender", () => ({
  testRequestSenderFromEnv: () =>
    fake.ready
      ? {
          email: { send: async (m: EmailMessage) => void fake.mail.push(m) },
          config: { baseUrl: "https://app.example.test", postalAddress: "PO Box 1, Hoboken, NJ 07030" },
        }
      : null,
}));

const OWNER = "owner@test-request-route.example.test";
const setOwner = (id: string, ownerEmail: string | null) =>
  db.update(s.businesses).set({ ownerEmail }).where(eq(s.businesses.id, id));
const sendIdOn = (html: string) => /name="sendId" value="([0-9a-f-]{36})"/.exec(html)?.[1];

let passwordHash: string;
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  passwordHash = await hashPassword(PW);
});
beforeEach(() => {
  ip++;
  fake.ready = true;
  fake.mail = [];
  vi.stubEnv("APP_BASE_URL", BASE);
  vi.stubEnv("UNSUBSCRIBE_SECRET", "test-only-secret-0123456789abcdefghij");
  vi.stubEnv("OPERATOR_EMAIL", EMAIL);
  vi.stubEnv("OPERATOR_PASSWORD_HASH", passwordHash);
  vi.stubEnv("OPERATOR_TOTP_SECRET", TOTP);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
afterAll(async () => {
  await db.delete(s.businesses).where(like(s.businesses.name, "Test Request Route%"));
  await db.delete(s.operatorSessions);
});

describe("access control", () => {
  it("needs an operator session, a same-origin post and the business's own location", async () => {
    const zero = "00000000-0000-4000-8000-000000000001";
    for (const r of [
      await testRequest.GET(get(), ctx({ id: zero, locationId: zero })),
      await testRequest.POST(post({}), ctx({ id: zero, locationId: zero })),
    ]) {
      expect(r.status).toBe(303);
      expect(r.headers.get("location")).toBe("/operator/sign-in");
    }
    const cookie = await signedIn();
    const [a, b] = [await created(cookie), await created(cookie)];
    await setOwner(a.id, OWNER);
    const cross = post({}, { cookie, origin: "https://evil.example" });
    expect((await testRequest.POST(cross, ctx(a))).status).toBe(403);
    const mixed = { id: a.id, locationId: b.locationId };
    expect((await testRequest.GET(get(cookie), ctx(mixed))).status).toBe(404);
    expect((await testRequest.POST(post({}, { cookie }), ctx(mixed))).status).toBe(404);
    expect(fake.mail).toHaveLength(0);
  });
});

describe("test request page", () => {
  it("is linked from the business page, sends once per form and confirms after a redirect", async () => {
    const cookie = await signedIn();
    const c = await created(cookie);
    await setOwner(c.id, OWNER);
    const path = `/operator/businesses/${c.id}/locations/${c.locationId}/test-request`;
    expect(await (await business.GET(get(cookie), ctx({ id: c.id }))).text()).toContain(`href="${path}"`);

    const page = await testRequest.GET(get(cookie), ctx(c));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(OWNER);
    expect(html).toContain("None yet");
    const form = { sendId: sendIdOn(html)!, language: "en" };

    const res = await testRequest.POST(post(form, { cookie }), ctx(c));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${path}?sent=1`);
    expect(fake.mail.map((m) => m.to)).toEqual([OWNER]);
    const after = await (await testRequest.GET(get(cookie, `${path}?sent=1`), ctx(c))).text();
    expect(after).toContain("Test email sent.");
    expect(after).not.toContain("None yet");
    expect(sendIdOn(after)).not.toBe(form.sendId);

    const again = await testRequest.POST(post(form, { cookie }), ctx(c));
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("already submitted");
    expect(fake.mail).toHaveLength(1);
  });

  it("offers no form without an owner email or email settings, and a post then sends nothing", async () => {
    const cookie = await signedIn();
    const c = await created(cookie);
    const form = { sendId: "00000000-0000-4000-8000-0000000000aa", language: "en" };
    const none = await (await testRequest.GET(get(cookie), ctx(c))).text();
    expect(none).toContain("There is no owner email to send to");
    expect(sendIdOn(none)).toBeUndefined();
    expect((await testRequest.POST(post(form, { cookie }), ctx(c))).status).toBe(409);

    await setOwner(c.id, OWNER);
    fake.ready = false;
    const off = await (await testRequest.GET(get(cookie), ctx(c))).text();
    expect(off).toContain("not set up on this server");
    expect(sendIdOn(off)).toBeUndefined();
    expect((await testRequest.POST(post(form, { cookie }), ctx(c))).status).toBe(503);
    expect(fake.mail).toHaveLength(0);
  });

  it("offers no form while a self-serve owner has not confirmed their address", async () => {
    const cookie = await signedIn();
    const c = await created(cookie);
    const email = `unconfirmed-${c.id}@example.test`;
    await setOwner(c.id, email);
    await db.insert(s.ownerAccounts).values({
      businessId: c.id,
      name: "Test Owner",
      email,
      normalizedEmail: email,
      passwordHash: "x",
      termsVersion: "t",
      termsAcceptedAt: new Date(),
    });
    const page = await (await testRequest.GET(get(cookie), ctx(c))).text();
    expect(page).toContain("has not confirmed this address yet");
    expect(sendIdOn(page)).toBeUndefined();
    const form = { sendId: "00000000-0000-4000-8000-0000000000ab", language: "en" };
    const res = await testRequest.POST(post(form, { cookie }), ctx(c));
    expect(res.status).toBe(409);
    expect((await res.text()).match(/has not confirmed this address yet/g)).toHaveLength(1);
    expect(fake.mail).toHaveLength(0);
  });

  it("shows the read-only page for an offboarded business", async () => {
    const cookie = await signedIn();
    const c = await created(cookie);
    await setOwner(c.id, OWNER);
    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, c.id));
    expect((await testRequest.GET(get(cookie), ctx(c))).status).toBe(409);
    expect((await testRequest.POST(post({}, { cookie }), ctx(c))).status).toBe(409);
    expect(fake.mail).toHaveLength(0);
  });
});
