// End-to-end tests of the operator's texting-registration page (SPEC FR-23, Flow 1 step 2) through the real route
// handlers, against the Postgres in DATABASE_URL. Fake data only (555 numbers); nothing here calls Twilio.
import { eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { SMS_TERMS_VERSION } from "../../compliance/compliance";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { runReviewRequestJobs } from "../../requests/requests";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import { GET as optInPage } from "../sms/[locationId]/route";
import { GET as privacyPage } from "../sms/[locationId]/privacy/route";
import { GET as termsPage } from "../sms/[locationId]/terms/route";
import * as registration from "./businesses/[id]/locations/[locationId]/texting-registration/route";
import * as business from "./businesses/[id]/route";
import * as newBusiness from "./businesses/new/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-registration@operator.example.test";
const PW = "operator registration test password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
// Far from routes.test.ts's steps, so the two files never share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 14000;

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const headers = (extra: Record<string, string>) => ({ origin: BASE, "x-real-ip": `10.14.${RUN}.${ip}`, ...extra });
const post = (fields: Record<string, string | string[]>, extra: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
  return new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: headers({ "content-type": "application/x-www-form-urlencoded", ...extra }),
    body,
  });
};
const text = async (res: Response) => unescape(await res.text());
// The page's text as a reader copies it.
const unescape = (h: string) =>
  h
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const get = (cookie = "", path = "/operator/x") => new Request(`${BASE}${path}`, { headers: cookie ? { cookie } : {} });

async function signedIn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

async function created(cookie: string, name = "Registration Route Test Plumbing") {
  const res = await newBusiness.POST(
    post(
      {
        name,
        vertical: "plumbing",
        languages: ["en"],
        toneNotes: "",
        approvedFacts: "",
        "location.name": "Jersey City",
        "location.reviewLink": "https://g.page/r/registration-test/review",
        "location.timezone": "America/New_York",
      },
      { cookie },
    ),
  );
  const id = /\/operator\/businesses\/([0-9a-f-]{36})\?/.exec(res.headers.get("location")!)![1];
  const [loc] = await db.select().from(s.locations).where(eq(s.locations.businessId, id));
  return { id, locationId: loc.id };
}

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
  await db.delete(s.consentEvidence).where(like(s.consentEvidence.businessName, "Registration Route Test%"));
  await db.delete(s.businesses).where(like(s.businesses.name, "Registration Route Test%"));
  await db.delete(s.operatorSessions);
});

it("links from the business page and shows the addresses of pages that open", async () => {
  const cookie = await signedIn();
  const { id, locationId } = await created(cookie);
  const href = `/operator/businesses/${id}/locations/${locationId}/texting-registration`;
  expect(await text(await business.GET(get(cookie), ctx({ id })))).toContain(`href="${href}"`);

  const res = await registration.GET(get(cookie, href), ctx({ id, locationId }));
  expect(res.status).toBe(200);
  const body = await text(res);
  for (const [path, page] of [
    [`/sms/${locationId}`, optInPage],
    [`/sms/${locationId}/terms`, termsPage],
    [`/sms/${locationId}/privacy`, privacyPage],
  ] as const) {
    expect(body).toContain(`<a href="${BASE}${path}">${BASE}${path}</a>`);
    expect((await page(get("", path), ctx({ locationId }))).status).toBe(200);
  }
});

it("shows the opt-in page's own consent wording and version, and says it is a draft", async () => {
  const cookie = await signedIn();
  const { id, locationId } = await created(cookie);
  const body = await text(await registration.GET(get(cookie), ctx({ id, locationId })));
  const optIn = await text(await optInPage(get(), ctx({ locationId })));
  const wording = /I agree to receive text messages from .*? opt out at any time\./.exec(body)![0];
  expect(wording).toContain("Registration Route Test Plumbing (Jersey City)");
  expect(optIn).toContain(wording);
  const version = /<dt>Wording version<\/dt><dd>([^<]+)</.exec(body)![1];
  expect(optIn).toContain(`Wording version ${version}`);
  expect(body.includes("still a draft")).toBe([version, SMS_TERMS_VERSION].some((v) => v.endsWith("-draft")));
});

it("shows the request and reminder exactly as they are sent, in both languages", async () => {
  const cookie = await signedIn();
  const { id, locationId } = await created(cookie, `Registration Route Test "A & B" <Sons>`);
  const raw = await (await registration.GET(get(cookie), ctx({ id, locationId }))).text();
  expect(raw).not.toContain("<Sons>");
  const page = unescape(raw);

  // The same business really sends: one English and one Spanish customer, the request and then the reminder.
  await db.update(s.businesses).set({ status: "live" }).where(eq(s.businesses.id, id));
  await db.update(s.locations).set({ smsNumber: "+12015550193" }).where(eq(s.locations.id, locationId));
  const visitAt = new Date("2026-12-01T15:00:00Z"); // 10 a.m. in New York
  const [att] = await db
    .insert(s.consentAttestations)
    .values({ businessId: id, signedAt: visitAt, documentRef: "ATT-R", listDescription: "Web form." })
    .returning();
  for (const [i, language] of ["en", "es"].entries()) {
    const phone = `+1201555019${i + 4}`;
    const [c] = await db
      .insert(s.customers)
      .values({
        locationId,
        businessId: id,
        attestationId: att.id,
        phone,
        normalizedPhone: phone,
        language,
        consentMethod: "web_form",
        consentWordingVersion: "test",
        consentAt: visitAt,
        consentEvidenceRef: "test",
      })
      .returning({ id: s.customers.id });
    await db
      .insert(s.visits)
      .values({ customerId: c.id, locationId, visitAt, source: "csv", externalVisitId: `r${i}` });
  }
  const sent: string[] = [];
  const providers = {
    sms: { send: async (from: string, _to: string, body: string) => void (from === "+12015550193" && sent.push(body)) },
    email: { send: async () => {} },
  } as unknown as Parameters<typeof runReviewRequestJobs>[0];
  const config = { baseUrl: BASE, postalAddress: "1 Test St" };
  // The visit day, 3 days later when the reminder is set up, and the next afternoon.
  for (const at of ["2026-12-01T18:00:00Z", "2026-12-04T19:00:00Z", "2026-12-05T19:00:00Z"]) {
    await runReviewRequestJobs(providers, { now: new Date(at), config });
  }
  expect(sent).toHaveLength(4);
  const anyLink = (t: string) => t.replace(/\/r\/[0-9a-f-]{36}/g, "/r/ID");
  for (const body of sent) expect(anyLink(page)).toContain(`<dd>${anyLink(body)}</dd>`);
});

it("shows nothing for another business's location or an offboarded business", async () => {
  const cookie = await signedIn();
  const a = await created(cookie);
  const b = await created(cookie);
  for (const params of [
    { id: a.id, locationId: b.locationId },
    { id: a.id, locationId: "x" },
  ])
    expect((await registration.GET(get(cookie), ctx(params))).status).toBe(404);

  await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, a.id));
  const res = await registration.GET(get(cookie), ctx(a));
  const body = await text(res);
  expect(body).toContain("This business is offboarded, so it is read-only.");
  expect(body).not.toContain(`/sms/${a.locationId}`);
});
