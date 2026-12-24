// End-to-end tests of the operator's page for one customer's deletion request (SPEC FR-20) through the real
// route handlers, against the Postgres in DATABASE_URL. Fake data only.
import { eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as deletion from "./businesses/[id]/customer-deletion/route";
import * as business from "./businesses/[id]/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-custdel@operator.example.test";
const PW = "operator customer deletion password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
// Far from the other operator route tests' steps, so no two files share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 45000;

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const post = (fields: Record<string, string | string[]>, extra: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, x);
  return new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: {
      origin: BASE,
      "x-real-ip": `10.27.${RUN}.${ip}`,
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

const NAME = `Customer Deletion Route ${RUN}`;
let k = 0;
async function setup(status: "live" | "offboarded" = "live") {
  const [b] = await db.insert(s.businesses).values({ name: NAME, vertical: "plumbing", status }).returning();
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Newark", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
    .returning();
  const email = `custdel-route-${RUN}-${++k}@example.test`;
  const [c] = await db
    .insert(s.customers)
    .values({ businessId: b.id, locationId: l.id, name: "<b>Pat</b>", email, normalizedEmail: email })
    .returning();
  return { id: b.id, customerId: c.id, email };
}
const stored = async (id: string) => (await db.select().from(s.customers).where(eq(s.customers.businessId, id))).length;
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

describe("one customer's deletion request (FR-20)", () => {
  it("needs an operator session and a same-origin post", async () => {
    const b = await setup();
    for (const r of [
      await deletion.GET(get(), ctx({ id: b.id })),
      await deletion.POST(post({ ...form(b.email), step: "delete", confirm: "yes" }), ctx({ id: b.id })),
    ])
      expect(r.headers.get("location")).toBe("/operator/sign-in");
    const cookie = await signedIn();
    const cross = post(
      { ...form(b.email), step: "delete", confirm: "yes" },
      { cookie, origin: "https://evil.example" },
    );
    expect((await deletion.POST(cross, ctx({ id: b.id }))).status).toBe(403);
    const unknown = ctx({ id: crypto.randomUUID() });
    expect((await deletion.GET(get(cookie), unknown)).status).toBe(404);
    expect((await deletion.POST(post(form(b.email), { cookie }), unknown)).status).toBe(404);
    expect(await stored(b.id)).toBe(1);
  });

  it.each(["live", "offboarded"] as const)("find, check, confirm on a %s business", async (status) => {
    const cookie = await signedIn();
    const b = await setup(status);
    const c = ctx({ id: b.id });
    const url = `/operator/businesses/${b.id}/customer-deletion`;
    expect(await (await business.GET(get(cookie), c)).text()).toContain(`href="${url}"`);
    expect(await (await deletion.GET(get(cookie), c)).text()).toContain("Find customer");

    const found = await deletion.POST(post({ ...form(b.email), step: "find" }, { cookie }), c);
    expect(found.status).toBe(200);
    expect(found.headers.get("cache-control")).toBe("no-store");
    const text = await found.text();
    expect(text).toContain("&lt;b&gt;Pat&lt;/b&gt;");
    expect(text).toContain(`name="shown" value="${b.customerId}"`);
    expect(await stored(b.id)).toBe(1); // finding deletes nothing

    const submit = { ...form(b.email), step: "delete", shown: [b.customerId] };
    const unticked = await deletion.POST(post(submit, { cookie }), c);
    expect(unticked.status).toBe(400);
    expect(await unticked.text()).toContain('id="cd-confirm-error"');
    const notShown = await deletion.POST(post({ ...submit, shown: [], confirm: "yes" }, { cookie }), c);
    expect(notShown.status).toBe(409);
    expect(await notShown.text()).toContain("Nothing was deleted");
    expect(await stored(b.id)).toBe(1);

    const done = await deletion.POST(post({ ...submit, confirm: "yes" }, { cookie }), c);
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(`${url}?done=1`); // no address in the URL
    expect(await stored(b.id)).toBe(0);
    expect(await (await deletion.GET(get(cookie, `${url}?done=1`), c)).text()).toContain('role="status"');
    // The same form again changes nothing and lands on the same page.
    expect((await deletion.POST(post({ ...submit, confirm: "yes" }, { cookie }), c)).status).toBe(303);
  });

  it("marks a bad field, keeps what was typed, and offers a block when nothing is stored", async () => {
    const cookie = await signedIn();
    const b = await setup();
    const c = ctx({ id: b.id });
    const bad = await deletion.POST(post({ ...form("x@example.test"), receivedOn: "soon" }, { cookie }), c);
    expect(bad.status).toBe(400);
    const text = await bad.text();
    expect(text).toContain('id="cd-receivedOn-error"');
    expect(text).toContain('value="x@example.test"');
    const none = await deletion.POST(post(form("x@example.test"), { cookie }), c);
    expect(await none.text()).toContain("Nothing is stored for x@example.test");
  });
});
