// End-to-end tests of the operator's page for one customer's correction request (SPEC FR-20, FR-23) through the real
// route handlers, against the Postgres in DATABASE_URL. Fake data only.
import { eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as correction from "./businesses/[id]/customer-correction/route";
import * as business from "./businesses/[id]/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-custcor@operator.example.test";
const PW = "operator customer correction password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
// Far from the other operator route tests' steps, so no two files share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 65000;

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const post = (fields: Record<string, string | string[]>, extra: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, x);
  return new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: {
      origin: BASE,
      "x-real-ip": `10.31.${RUN}.${ip}`,
      "content-type": "application/x-www-form-urlencoded",
      ...extra,
    },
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

const NAME = `Customer Correction Route ${RUN}`;
let k = 0;
async function setup(status: "live" | "offboarded" = "live") {
  const [b] = await db.insert(s.businesses).values({ name: NAME, vertical: "plumbing", status }).returning();
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Newark", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
    .returning();
  const email = `custcor-route-${RUN}-${++k}@example.test`;
  const [c] = await db
    .insert(s.customers)
    .values({ businessId: b.id, locationId: l.id, name: "<b>Pat</b>", email, normalizedEmail: email })
    .returning();
  return { id: b.id, customerId: c.id, email };
}
const stored = async (id: string) => (await db.select().from(s.customers).where(eq(s.customers.id, id)))[0];
const form = (email: string) => ({ email, phone: "", receivedOn: "2026-12-01", requestedBy: "customer" });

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

describe("one customer's correction request (FR-20, FR-23)", () => {
  it("needs an operator session and a same-origin post", async () => {
    const b = await setup();
    const save = {
      ...form(b.email),
      step: "save",
      record: b.customerId,
      newName: "X",
      newEmail: b.email,
      confirm: "yes",
    };
    for (const r of [
      await correction.GET(get(), ctx({ id: b.id })),
      await correction.POST(post(save), ctx({ id: b.id })),
    ])
      expect(r.headers.get("location")).toBe("/operator/sign-in");
    const cookie = await signedIn();
    const cross = post(save, { cookie, origin: "https://evil.example" });
    expect((await correction.POST(cross, ctx({ id: b.id }))).status).toBe(403);
    const unknown = ctx({ id: crypto.randomUUID() });
    expect((await correction.GET(get(cookie), unknown)).status).toBe(404);
    expect((await correction.POST(post(save, { cookie }), unknown)).status).toBe(404);
    expect((await stored(b.customerId)).name).toBe("<b>Pat</b>");
  });

  it.each(["live", "offboarded"] as const)("find, correct, confirm on a %s business", async (status) => {
    const cookie = await signedIn();
    const b = await setup(status);
    const c = ctx({ id: b.id });
    const url = `/operator/businesses/${b.id}/customer-correction`;
    expect(await (await business.GET(get(cookie), c)).text()).toContain(`href="${url}"`);
    expect(await (await correction.GET(get(cookie), c)).text()).toContain("Find customer");

    // One record: straight to its form, with what is stored, escaped.
    const found = await correction.POST(post({ ...form(b.email), step: "find" }, { cookie }), c);
    expect(found.status).toBe(200);
    expect(found.headers.get("cache-control")).toBe("no-store");
    const text = await found.text();
    expect(text).toContain('name="newName" type="text" value="&lt;b&gt;Pat&lt;/b&gt;"');
    expect(text).toContain(`name="record" value="${b.customerId}"`);
    expect(text).toContain("No phone number is stored");

    const to = `new-${b.email}`;
    const save = { ...form(b.email), step: "save", record: b.customerId, newName: "Pat", newEmail: to };
    const unticked = await correction.POST(post(save, { cookie }), c);
    expect(unticked.status).toBe(400);
    const again = await unticked.text();
    expect(again).toContain('id="cr-confirm-error"');
    expect(again).toContain(`value="${to}"`); // what was typed stays
    const bad = await correction.POST(post({ ...save, newEmail: "nope", confirm: "yes" }, { cookie }), c);
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('id="cr-email-error"');
    const cleared = await correction.POST(post({ ...save, newEmail: "", confirm: "yes" }, { cookie }), c);
    expect(cleared.status).toBe(400);
    expect(await cleared.text()).toContain('id="cr-email-error"');
    expect((await stored(b.customerId)).email).toBe(b.email);

    for (let i = 0; i < 2; i++) {
      // The same form again changes nothing and lands on the same page.
      const done = await correction.POST(post({ ...save, confirm: "yes" }, { cookie }), c);
      expect(done.status).toBe(303);
      expect(done.headers.get("location")).toBe(`${url}?done=1`); // no address in the URL
    }
    expect(await stored(b.customerId)).toMatchObject({ name: "Pat", email: to, normalizedEmail: to });
    expect(await (await correction.GET(get(cookie, `${url}?done=1`), c)).text()).toContain('role="status"');
    // A stale form for a record no longer under that address.
    const stale = await correction.POST(post({ ...save, newName: "Other", confirm: "yes" }, { cookie }), c);
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain("Nothing was changed");
  });

  it("asks which record when several match, and says when none does", async () => {
    const cookie = await signedIn();
    const b = await setup();
    const c = ctx({ id: b.id });
    const [l] = await db
      .insert(s.locations)
      .values({ businessId: b.id, name: "Hoboken", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
      .returning();
    const [second] = await db
      .insert(s.customers)
      .values({ businessId: b.id, locationId: l.id, name: "Pat", email: b.email, normalizedEmail: b.email })
      .returning();
    const text = await (await correction.POST(post({ ...form(b.email), step: "find" }, { cookie }), c)).text();
    expect(text).toContain(`type="radio" name="record" value="${b.customerId}"`);
    expect(text).toContain(`type="radio" name="record" value="${second.id}"`);
    const unpicked = await correction.POST(post({ ...form(b.email), step: "edit" }, { cookie }), c);
    expect(unpicked.status).toBe(400);
    expect(await unpicked.text()).toContain("Choose the record to correct.");
    const edit = await correction.POST(post({ ...form(b.email), step: "edit", record: second.id }, { cookie }), c);
    expect(await edit.text()).toContain("Record at Hoboken");

    const none = await correction.POST(post(form("x@example.test"), { cookie }), c);
    expect(await none.text()).toContain("There is no customer record for x@example.test");
    const invalid = await correction.POST(post({ ...form("x@example.test"), receivedOn: "soon" }, { cookie }), c);
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain('id="cd-receivedOn-error"');
  });
});
