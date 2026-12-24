// End-to-end tests of the operator texting-number page (SPEC FR-1, FR-6, FR-8) through the real route handlers, against the
// Postgres in DATABASE_URL. Fake data only (555 numbers); nothing here calls Twilio.
import { eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as smsNumber from "./businesses/[id]/locations/[locationId]/sms-number/route";
import * as business from "./businesses/[id]/route";
import * as newBusiness from "./businesses/new/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-number@operator.example.test";
const PW = "operator number test password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
// Far from routes.test.ts's steps, so the two files never share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 12000;

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const headers = (extra: Record<string, string>) => ({ origin: BASE, "x-real-ip": `10.12.${RUN}.${ip}`, ...extra });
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
        name: "Number Route Test Plumbing",
        vertical: "plumbing",
        languages: ["en"],
        toneNotes: "",
        approvedFacts: "",
        "location.name": "Jersey City",
        "location.reviewLink": "https://g.page/r/number-test/review",
        "location.timezone": "America/New_York",
      },
      { cookie },
    ),
  );
  const id = /\/operator\/businesses\/([0-9a-f-]{36})\?/.exec(res.headers.get("location")!)![1];
  const [loc] = await db.select().from(s.locations).where(eq(s.locations.businessId, id));
  return { id, locationId: loc.id };
}

const N1 = "+12015550176";
const N2 = "+12015550177";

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
  vi.stubEnv("TWILIO_ACCOUNT_SID", `AC${"0".repeat(32)}`);
  vi.stubEnv("TWILIO_AUTH_TOKEN", "fake-token");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
afterAll(async () => {
  await db.delete(s.businesses).where(like(s.businesses.name, "Number Route Test%"));
  await db.delete(s.operatorSessions);
});

const stored = async (locationId: string) =>
  (await db.select().from(s.locations).where(eq(s.locations.id, locationId)))[0].smsNumber;

it("needs an operator session, and a same-origin post", async () => {
  const cookie = await signedIn();
  const { id, locationId } = await created(cookie);
  const c = ctx({ id, locationId });
  for (const res of [await smsNumber.GET(get(), c), await smsNumber.POST(post({ smsNumber: N1 }), c)]) {
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/operator/sign-in");
  }
  const other = await smsNumber.POST(post({ smsNumber: N1 }, { cookie, origin: "https://evil.example.test" }), c);
  expect(other.status).toBe(403);
  expect(await stored(locationId)).toBeNull();
});

it("links from the business page, then saves, shows and clears the number", async () => {
  const cookie = await signedIn();
  const { id, locationId } = await created(cookie);
  const c = ctx({ id, locationId });
  const path = `/operator/businesses/${id}/locations/${locationId}/sms-number`;
  expect(await (await business.GET(get(cookie), ctx({ id }))).text()).toContain(`href="${path}"`);

  const empty = await (await smsNumber.GET(get(cookie), c)).text();
  expect(empty).toContain("10DLC campaign is approved");
  expect(empty).not.toContain("Texting is not set up on this server yet");

  const saved = await smsNumber.POST(post({ smsNumber: "(201) 555-0176" }, { cookie }), c);
  expect(saved.status).toBe(303);
  expect(saved.headers.get("location")).toBe(`${path}?saved=set`); // never the number in a URL
  expect(await stored(locationId)).toBe(N1);
  const view = await (await smsNumber.GET(get(cookie, `${path}?saved=set`), c)).text();
  expect(view).toContain("Texting number saved.");
  expect(view).toContain(`value="${N1}"`);

  // A form without the field is refused; an empty field clears the number.
  expect((await smsNumber.POST(post({}, { cookie }), c)).status).toBe(400);
  expect(await stored(locationId)).toBe(N1);
  const cleared = await smsNumber.POST(post({ smsNumber: "" }, { cookie }), c);
  expect(cleared.headers.get("location")).toBe(`${path}?saved=cleared`);
  expect(await stored(locationId)).toBeNull();
});

it("shows field errors and keeps what was typed, escaped", async () => {
  const cookie = await signedIn();
  const a = await created(cookie);
  const b = await created(cookie);
  const bad = await smsNumber.POST(post({ smsNumber: '"><b>123' }, { cookie }), ctx(a));
  expect(bad.status).toBe(400);
  const badPage = await bad.text();
  expect(badPage).toContain('id="sms-smsNumber-error">Enter a US phone number');
  expect(badPage).toContain('value="&quot;&gt;&lt;b&gt;123"');

  await smsNumber.POST(post({ smsNumber: N2 }, { cookie }), ctx(a));
  const taken = await smsNumber.POST(post({ smsNumber: N2 }, { cookie }), ctx(b));
  expect(taken.status).toBe(400);
  expect(await taken.text()).toContain("Another location already uses this number.");
  expect(await stored(b.locationId)).toBeNull();
});

it("refuses a number for a live business with no consent attestation, keeping what was typed", async () => {
  const cookie = await signedIn();
  const a = await created(cookie);
  await db.update(s.businesses).set({ status: "live" }).where(eq(s.businesses.id, a.id));
  const refused = await smsNumber.POST(post({ smsNumber: N2 }, { cookie }), ctx(a));
  expect(refused.status).toBe(400);
  const page = await refused.text();
  expect(page).toContain('id="sms-smsNumber-error">This business is live and has no consent attestation.');
  expect(page).toContain(`value="${N2}"`);
  expect(await stored(a.locationId)).toBeNull();
});

it("refuses a number while Twilio is not set up, because texts would wait instead of going by email", async () => {
  const cookie = await signedIn();
  const a = await created(cookie);
  await smsNumber.POST(post({ smsNumber: N1 }, { cookie }), ctx(a));

  vi.stubEnv("TWILIO_ACCOUNT_SID", "");
  const page = await (await smsNumber.GET(get(cookie), ctx(a))).text();
  expect(page).toContain("Texting is not set up on this server yet");
  expect(page).toContain("Remove the number below");
  const refused = await smsNumber.POST(post({ smsNumber: N2 }, { cookie }), ctx(a));
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain('id="sms-smsNumber-error">Texting is not set up on this server yet');
  expect(await stored(a.locationId)).toBe(N1);

  // Clearing still works.
  expect((await smsNumber.POST(post({ smsNumber: "" }, { cookie }), ctx(a))).status).toBe(303);
  expect(await stored(a.locationId)).toBeNull();
});

it("is not found for another business's location, and read-only once offboarded", async () => {
  const cookie = await signedIn();
  const a = await created(cookie);
  const b = await created(cookie);
  const crossed = ctx({ id: a.id, locationId: b.locationId });
  expect((await smsNumber.GET(get(cookie), crossed)).status).toBe(404);
  expect((await smsNumber.POST(post({ smsNumber: N1 }, { cookie }), crossed)).status).toBe(404);

  await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, b.id));
  expect((await smsNumber.GET(get(cookie), ctx(b))).status).toBe(409);
  expect((await smsNumber.POST(post({ smsNumber: N1 }, { cookie }), ctx(b))).status).toBe(409);
  expect(await stored(b.locationId)).toBeNull();
});
