// End-to-end tests of deleting an offboarded business's customer data on request (SPEC FR-20) through the real route
// handlers, against the Postgres in DATABASE_URL. Fake data only: example.test emails, 555-01xx numbers.
import { eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as customerExport from "./businesses/[id]/customer-data/export/route";
import * as customerData from "./businesses/[id]/customer-data/route";
import * as business from "./businesses/[id]/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-custdata@operator.example.test";
const PW = "operator customer data test password";
const ASKED = { confirm: "yes", requestedOn: "2026-01-05", requestedBy: "Dana <Owner>" };
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
const NAME = `Customer Data Route Test ${crypto.randomUUID().slice(0, 8)}`;
let ip = 0;
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 500; // clear of the other operator test file's steps
let n = 0;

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
const get = (cookie: string) => new Request(`${BASE}/operator/x`, { headers: { cookie } });

async function signedIn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

// A business with `count` customers (phone with consent, plus email), each with one visit.
async function businessWith(status: (typeof s.businessStatus.enumValues)[number], count: number) {
  const [b] = await db.insert(s.businesses).values({ name: NAME, vertical: "hvac", status }).returning();
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Newark", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
    .returning();
  const [att] = await db
    .insert(s.consentAttestations)
    .values({ businessId: b.id, signedAt: new Date(), documentRef: "attest.pdf", listDescription: "estimates" })
    .returning();
  for (let i = 0; i < count; i++) {
    const k = ++n;
    const phone = `+1973555${String(100 + (k % 100)).padStart(4, "0")}`;
    const [c] = await db
      .insert(s.customers)
      .values({
        locationId: l.id,
        businessId: b.id,
        name: "Pat Example",
        phone,
        normalizedPhone: phone,
        email: `custdata-route-${RUN}-${k}@example.test`,
        normalizedEmail: `custdata-route-${RUN}-${k}@example.test`,
        consentMethod: "signed_estimate",
        consentWordingVersion: "v1",
        consentAt: new Date(),
        consentEvidenceRef: "estimate.pdf",
        attestationId: att.id,
      })
      .returning();
    await db
      .insert(s.visits)
      .values({ customerId: c.id, locationId: l.id, visitAt: new Date(), source: "csv", externalVisitId: `r-${k}` });
  }
  return b.id;
}
const stored = async (id: string) =>
  (await db.select({ id: s.customers.id }).from(s.customers).where(eq(s.customers.businessId, id))).length;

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
  await db.delete(s.businesses).where(like(s.businesses.name, NAME));
  await db.delete(s.operatorSessions);
});

describe("customer data on an offboarded business (FR-20)", () => {
  it("shows how many customers are stored, deletes them after the ticked box, then says none are stored", async () => {
    const cookie = await signedIn();
    const id = await businessWith("offboarded", 2);
    const page = await business.GET(get(cookie), ctx({ id }));
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain("Customer data");
    expect(body).toContain("2 customers are still stored");
    expect(body).toContain(`action="/operator/businesses/${id}/customer-data"`);

    const res = await customerData.POST(post(ASKED, { cookie }), ctx({ id }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/operator/businesses/${id}#customer-data`);
    expect(await stored(id)).toBe(0);
    const after = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(after).toContain("No customer records are stored for this business.");
    expect(after).not.toContain('/customer-data"');
    expect(after).toContain("asked for on 2026-01-05 by Dana &lt;Owner&gt;");

    // A second submit (double click, back button) changes nothing and lands on the same page, with or without the box.
    const again = await customerData.POST(post(ASKED, { cookie }), ctx({ id }));
    expect(again.status).toBe(303);
    const unticked = await customerData.POST(post({}, { cookie }), ctx({ id }));
    expect(unticked.status).toBe(303);
  });

  it("refuses without the ticked box (400) and deletes nothing", async () => {
    const cookie = await signedIn();
    const id = await businessWith("offboarded", 1);
    const res = await customerData.POST(post({ ...ASKED, confirm: "" }, { cookie }), ctx({ id }));
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body.match(/aria-invalid="true"/g)).toHaveLength(1);
    expect(body.match(/value="Dana &lt;Owner&gt;"/g)).toHaveLength(1); // kept in the deletion form only
    expect(body).toContain("Tick the box to confirm the business asked for this.");
    expect(body).toContain('aria-invalid="true"');
    expect(await stored(id)).toBe(1);
  });

  it("refuses without the date and the name (400), with an error under each, and deletes nothing", async () => {
    const cookie = await signedIn();
    const id = await businessWith("offboarded", 1);
    const res = await customerData.POST(post({ confirm: "yes" }, { cookie }), ctx({ id }));
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain('id="customer-data-on-error"');
    expect(body).toContain('id="customer-data-by-error"');
    expect(body).not.toContain('id="customer-export-on-error"');
    expect(await stored(id)).toBe(1);
  });

  it("refuses a business that is not offboarded (409), deletes nothing, and shows no section", async () => {
    const cookie = await signedIn();
    for (const status of ["onboarding", "live", "paused"] as const) {
      const id = await businessWith(status, 1);
      const res = await customerData.POST(post(ASKED, { cookie }), ctx({ id }));
      expect(res.status).toBe(409);
      expect(await stored(id)).toBe(1);
      expect(await (await business.GET(get(cookie), ctx({ id }))).text()).not.toContain("Customer data");
    }
  });

  it("answers 404 for an unknown business, and needs a signed-in operator and a same-origin post", async () => {
    const cookie = await signedIn();
    const missing = await customerData.POST(post(ASKED, { cookie }), ctx({ id: crypto.randomUUID() }));
    expect(missing.status).toBe(404);

    const id = await businessWith("offboarded", 1);
    const anon = await customerData.POST(post(ASKED), ctx({ id }));
    expect(anon.status).toBe(303);
    expect(anon.headers.get("location")).toBe("/operator/sign-in");
    const cross = await customerData.POST(post(ASKED, { cookie, origin: "https://evil.example" }), ctx({ id }));
    expect(cross.status).toBe(403);
    expect(await stored(id)).toBe(1);
  });
});

describe("exporting an offboarded business's customer data (FR-20)", () => {
  it("downloads a CSV after the ticked box, uncached, and changes nothing", async () => {
    const cookie = await signedIn();
    const id = await businessWith("offboarded", 2);
    const page = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(page).toContain(`action="/operator/businesses/${id}/customer-data/export"`);

    const res = await customerExport.POST(post(ASKED, { cookie }), ctx({ id }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="customer-data-[\d-]{10}\.csv"$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // Excel reads the file as UTF-8
    expect(bytes.toString().trim().split("\r\n")).toHaveLength(3); // header and two customers
    expect(await stored(id)).toBe(2);
    // The page then lists the copy, with who asked and when, escaped.
    const after = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(after).toContain("Copies downloaded");
    expect(after).toContain("Dana &lt;Owner&gt;");
    expect(after).toContain("2026-01-05");
  });

  it("refuses without the ticked box (400), keeping what was typed, with the error on the export form only", async () => {
    const cookie = await signedIn();
    const id = await businessWith("offboarded", 1);
    const res = await customerExport.POST(post({ ...ASKED, confirm: "" }, { cookie }), ctx({ id }));
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("Tick the box to confirm the business asked for a copy.");
    expect(body.match(/aria-invalid="true"/g)).toHaveLength(1);
    expect(body).toContain('value="Dana &lt;Owner&gt;"');
    expect(body).toContain('value="2026-01-05"');
    expect(body).not.toContain("custdata-route-");
  });

  it("refuses without the date and the name (400), with an error under each", async () => {
    const cookie = await signedIn();
    const id = await businessWith("offboarded", 1);
    const res = await customerExport.POST(post({ confirm: "yes" }, { cookie }), ctx({ id }));
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain('id="customer-export-on-error"');
    expect(body).toContain('id="customer-export-by-error"');
  });

  it("refuses other statuses (409), unknown businesses (404), signed-out and cross-site posts", async () => {
    const cookie = await signedIn();
    const yes = ASKED;
    for (const status of ["onboarding", "live", "paused"] as const) {
      const res = await customerExport.POST(post(yes, { cookie }), ctx({ id: await businessWith(status, 1) }));
      expect(res.status).toBe(409);
      expect(await res.text()).not.toContain("custdata-route-");
    }
    expect((await customerExport.POST(post(yes, { cookie }), ctx({ id: crypto.randomUUID() }))).status).toBe(404);
    const id = await businessWith("offboarded", 1);
    const anon = await customerExport.POST(post(yes), ctx({ id }));
    expect(anon.headers.get("location")).toBe("/operator/sign-in");
    const cross = await customerExport.POST(post(yes, { cookie, origin: "https://evil.example" }), ctx({ id }));
    expect(cross.status).toBe(403);
  });

  it("goes back to the page when nothing is stored", async () => {
    const cookie = await signedIn();
    const id = await businessWith("offboarded", 0);
    const res = await customerExport.POST(post(ASKED, { cookie }), ctx({ id }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/operator/businesses/${id}#customer-data`);
  });
});
