// End-to-end tests of the operator's page for one customer's request for a copy of their data (SPEC FR-20) through the real
// route handlers, against the Postgres in DATABASE_URL. Fake data only.
import { eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as copy from "./businesses/[id]/customer-copy/route";
import * as business from "./businesses/[id]/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-custcopy@operator.example.test";
const PW = "operator customer copy password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
// Far from the other operator route tests' steps, so no two files share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 52000;

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const post = (fields: Record<string, string | string[]>, extra: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, x);
  return new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: {
      origin: BASE,
      "x-real-ip": `10.28.${RUN}.${ip}`,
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

const NAME = `Customer Copy Route ${RUN}`;
let k = 0;
async function setup(status: "live" | "offboarded" = "live") {
  const [b] = await db.insert(s.businesses).values({ name: NAME, vertical: "plumbing", status }).returning();
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Newark", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
    .returning();
  const email = `custcopy-route-${RUN}-${++k}@example.test`;
  const [c] = await db
    .insert(s.customers)
    .values({ businessId: b.id, locationId: l.id, name: "<b>Pat</b>", email, normalizedEmail: email })
    .returning();
  return { id: b.id, customerId: c.id, email };
}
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

const audits = (id: string) => db.select().from(s.auditLog).where(eq(s.auditLog.entityId, id));

describe("a copy of one customer's data (FR-20)", () => {
  it("needs an operator session and a same-origin post", async () => {
    const b = await setup();
    const submit = { ...form(b.email), step: "download", shown: b.customerId, include: b.customerId, confirm: "yes" };
    for (const r of [await copy.GET(get(), ctx({ id: b.id })), await copy.POST(post(submit), ctx({ id: b.id }))])
      expect(r.headers.get("location")).toBe("/operator/sign-in");
    const cookie = await signedIn();
    const cross = post(submit, { cookie, origin: "https://evil.example" });
    expect((await copy.POST(cross, ctx({ id: b.id }))).status).toBe(403);
    const unknown = ctx({ id: crypto.randomUUID() });
    expect((await copy.GET(get(cookie), unknown)).status).toBe(404);
    expect((await copy.POST(post(submit, { cookie }), unknown)).status).toBe(404);
    expect(await audits(b.customerId)).toEqual([]);
  });

  it.each(["live", "offboarded"] as const)("find, tick, confirm, download on a %s business", async (status) => {
    const cookie = await signedIn();
    const b = await setup(status);
    const c = ctx({ id: b.id });
    const url = `/operator/businesses/${b.id}/customer-copy`;
    expect(await (await business.GET(get(cookie), c)).text()).toContain(`href="${url}"`);
    expect(await (await copy.GET(get(cookie), c)).text()).toContain(`action="${url}"`);

    const found = await copy.POST(post({ ...form(b.email), step: "find" }, { cookie }), c);
    expect(found.status).toBe(200);
    expect(found.headers.get("cache-control")).toBe("no-store");
    const text = await found.text();
    expect(text).toContain("&lt;b&gt;Pat&lt;/b&gt;");
    expect(text).toContain(`name="include" value="${b.customerId}">`); // never ticked for the operator

    const submit = { ...form(b.email), step: "download", shown: b.customerId, include: b.customerId };
    const unconfirmed = await copy.POST(post(submit, { cookie }), c);
    expect(unconfirmed.status).toBe(400);
    const again = await unconfirmed.text();
    expect(again).toContain('id="cc-confirm-error"');
    expect(again).toContain(`value="${b.customerId}" checked`); // the ticks are kept
    const none = await copy.POST(post({ ...submit, include: [], confirm: "yes" }, { cookie }), c);
    expect(none.status).toBe(400);
    expect(await none.text()).toContain('id="cc-include-error"');
    const notShown = await copy.POST(post({ ...submit, shown: [], confirm: "yes" }, { cookie }), c);
    expect(notShown.status).toBe(409);
    expect(await notShown.text()).toContain("Nothing was downloaded");
    expect(await audits(b.customerId)).toEqual([]);

    const file = await copy.POST(post({ ...submit, confirm: "yes" }, { cookie }), c);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(file.headers.get("cache-control")).toBe("no-store");
    expect(file.headers.get("content-disposition")).toMatch(/^attachment; filename="your-data-\d{4}-\d\d-\d\d\.csv"$/);
    expect(await file.text()).toContain(b.email);
    expect(await audits(b.customerId)).toHaveLength(1);
  });

  it("marks a bad field, keeps what was typed, and says when nothing is stored", async () => {
    const cookie = await signedIn();
    const c = ctx({ id: (await setup()).id });
    const bad = await copy.POST(post({ ...form("x@example.test"), receivedOn: "soon" }, { cookie }), c);
    expect(bad.status).toBe(400);
    const text = await bad.text();
    expect(text).toContain('id="cd-receivedOn-error"');
    expect(text).toContain('value="x@example.test"');
    const none = await (await copy.POST(post(form("x@example.test"), { cookie }), c)).text();
    expect(none).toContain("Nothing is stored for x@example.test");
    expect(none).not.toContain("Download the copy");
  });

  // Audit O-221-1: the page is read before any box is ticked, so it must hold whether or not the record is ticked.
  it("says when what is kept for the phone is in the file, and leaves it out for a record not ticked", async () => {
    const cookie = await signedIn();
    const b = await setup();
    const c = ctx({ id: b.id });
    const phone = `+1201555${String(1000 + RUN)}`;
    const consentAt = new Date("2026-06-01T14:00:00Z");
    const [l] = await db.select().from(s.locations).where(eq(s.locations.businessId, b.id));
    const [att] = await db
      .insert(s.consentAttestations)
      .values({ businessId: b.id, signedAt: consentAt, documentRef: "attest.pdf", listDescription: "estimates" })
      .returning();
    await db
      .update(s.customers)
      .set({
        phone,
        normalizedPhone: phone,
        consentMethod: "signed_estimate",
        consentWordingVersion: "v1",
        consentAt,
        consentEvidenceRef: "estimate.pdf",
        attestationId: att.id,
      })
      .where(eq(s.customers.id, b.customerId));
    await db
      .insert(s.smsOptIns)
      .values({ businessId: b.id, locationId: l.id, normalizedPhone: phone, consentWordingVersion: "v1", consentAt });

    const asked = { ...form(""), phone };
    const ask = async (fields: Record<string, string | string[]>) =>
      copy.POST(post({ ...asked, ...fields }, { cookie }), c);
    const exception =
      "except what a location keeps for a phone number or email that is also on a record there you leave unticked";
    const found = await (await ask({ step: "find" })).text();
    expect(found).toContain("is also kept for the phone number or email they gave");
    expect(found).toContain(exception);

    const submit = { step: "download", shown: b.customerId, confirm: "yes" };
    const ticked = await ask({ ...submit, include: b.customerId });
    expect(await ticked.text()).toContain("Opt-in page sign-up 1");
    // Not theirs, and nothing else to give: the sign-up is kept, so the page must not say nothing is.
    const none = await ask({ ...submit, none: "yes" });
    expect(none.status).toBe(400);
    const text = await none.text();
    expect(text).toContain("If none of these records is theirs, there is nothing to put in the file.");
    expect(text).not.toContain("Nothing else is kept");

    // Phone and email on two people's records at one location: only what is kept for the unticked one's is left out.
    const email = `custcopy-route-${RUN}-both@example.test`;
    const [own] = await db
      .insert(s.customers)
      .values({ businessId: b.id, locationId: l.id, name: "Sam", email, normalizedEmail: email })
      .returning();
    await db.insert(s.suppressionList).values([
      { locationId: l.id, channel: "email", address: email, source: "unsubscribe" },
      { locationId: l.id, channel: "sms", address: phone, source: "customer_sms" },
    ]);
    const mixed = await ask({ ...submit, email, shown: [b.customerId, own.id], include: own.id });
    const csv = await mixed.text();
    expect(csv).toContain(`Opt-out 1,Newark,Phone or email,${email}`);
    expect(csv).not.toContain("Opt-out 2");
    expect(csv).not.toContain("Opt-in page sign-up");
    expect(csv).toContain(`Do not contact,,Yes,${phone}`);
    await db.delete(s.customers).where(eq(s.customers.id, own.id));

    // With no record to leave unticked, everything kept for the phone is in the file, and the page says only that.
    await db.delete(s.customers).where(eq(s.customers.id, b.customerId));
    const alone = await (await ask({ step: "find" })).text();
    expect(alone).toContain("The file includes it.");
    expect(alone).not.toContain(exception);
    expect(await (await ask({ step: "download", confirm: "yes" })).text()).toContain("Opt-in page sign-up 1");
  });
});
