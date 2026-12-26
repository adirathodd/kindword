// The operator records an opt-out received by email or phone (SPEC FR-8), through the real route handlers and the
// real send job, against the Postgres in DATABASE_URL. Fake data only; providers are fakes.
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { deleteCustomerOnRequest } from "../../operator/customerDeletion";
import { loadDashboard } from "../../operator/dashboard";
import { recordOptOut } from "../../operator/optOut";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import { optOut } from "../../optout/optout";
import { ownFigures } from "../../reports/monthly";
import { runReviewRequestJobs } from "../../requests/requests";
import * as business from "./businesses/[id]/route";
import * as optOutRoute from "./opt-out/route";
import * as operator from "./route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-optout@operator.example.test";
const PW = "operator opt-out page password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
const URL_ = "/operator/opt-out";
let ip = 0;
// Far from the other operator route tests' steps, so no two files share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 60000;

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const post = (fields: Record<string, string>, extra: Record<string, string> = {}) =>
  new Request(`${BASE}${URL_}`, {
    method: "POST",
    headers: {
      origin: BASE,
      "x-real-ip": `10.31.${RUN}.${ip}`,
      "content-type": "application/x-www-form-urlencoded",
      ...extra,
    },
    body: new URLSearchParams(fields),
  });
const get = (cookie = "", path = URL_) => new Request(`${BASE}${path}`, { headers: cookie ? { cookie } : {} });

async function signedIn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

const NAME = `Opt-out Route ${RUN}`;
const used: string[] = [];
let k = 0;
function person() {
  const n = ++k;
  const p = { phone: `+1732555${String(100 + n).padStart(4, "0")}`, email: `optout-route-${RUN}-${n}@example.test` };
  used.push(p.phone, p.email);
  return p;
}
async function setup(status: "live" | "offboarded" = "live", locationNames = ["Newark"]) {
  const [b] = await db.insert(s.businesses).values({ name: NAME, vertical: "plumbing", status }).returning();
  const locs = [];
  for (const name of locationNames)
    locs.push(
      (
        await db
          .insert(s.locations)
          .values({ businessId: b.id, name, timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
          .returning()
      )[0].id,
    );
  return { id: b.id, locs };
}
async function customer(b: { id: string; locs: string[] }, email: string, loc = b.locs[0]) {
  const [c] = await db
    .insert(s.customers)
    .values({ businessId: b.id, locationId: loc, name: "Pat", email, normalizedEmail: email })
    .returning();
  return c.id;
}
const suppressed = (address: string) =>
  db.select().from(s.suppressionList).where(eq(s.suppressionList.address, address));
const audits = (locationId: string) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.locationId, locationId), eq(s.auditLog.action, "opted_out")));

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
  await db.delete(s.businesses).where(like(s.businesses.name, `${NAME}%`));
  if (used.length) await db.delete(s.suppressionList).where(inArray(s.suppressionList.address, used));
  await db.delete(s.operatorSessions);
});

describe("recording an opt-out by hand (FR-8)", () => {
  it("needs an operator session and a same-origin post", async () => {
    const b = await setup();
    const p = person();
    const form = { phone: "", email: p.email, location: b.locs[0] };
    for (const r of [await optOutRoute.GET(get()), await optOutRoute.POST(post(form))])
      expect(r.headers.get("location")).toBe("/operator/sign-in");
    const cookie = await signedIn();
    expect((await optOutRoute.POST(post(form, { cookie, origin: "https://evil.example" }))).status).toBe(403);
    expect(await suppressed(p.email)).toEqual([]);
  });

  it("records both addresses at the location and platform-wide, once, and marks the customer", async () => {
    const cookie = await signedIn();
    const b = await setup();
    const p = person();
    const id = await customer(b, p.email);
    const form = { phone: "(732) 555-0" + p.phone.slice(-3), email: ` ${p.email.toUpperCase()} `, location: b.locs[0] };
    for (let i = 0; i < 2; i++) {
      const res = await optOutRoute.POST(post(form, { cookie }));
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`${URL_}?done=1&no-phone`); // no address in the URL
      for (const a of [p.phone, p.email]) {
        const rows = await suppressed(a);
        expect(rows.map((r) => r.locationId).sort()).toEqual([b.locs[0], null].sort());
        expect(rows.every((r) => r.source === "operator")).toBe(true);
      }
    }
    const [c] = await db.select().from(s.customers).where(eq(s.customers.id, id));
    expect(c.optedOutAt).not.toBeNull();
    const rows = await audits(b.locs[0]);
    expect(rows.map((r) => r.detail).sort()).toEqual([
      "channel=email;scope=location,platform;person=repeat", // one person, so counted once
      "channel=sms;scope=location,platform",
    ]);
    expect(rows.every((r) => r.actor.startsWith("operator_session:"))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(p.email);
    expect(JSON.stringify(rows)).not.toContain(p.phone.slice(2));
    // No confirmation is queued for an opt-out that was not a text.
    const ids = (await suppressed(p.phone)).map((r) => r.id);
    expect(await db.$count(s.optOutConfirmations, inArray(s.optOutConfirmations.suppressionId, ids))).toBe(0);
  });

  it("stops a request already scheduled, at another business too", async () => {
    const p = person();
    const VISIT = new Date("2026-11-23T15:00:00Z");
    const DUE = new Date("2026-11-23T17:00:00Z"); // noon in New York
    const [asked, other] = [await setup(), await setup()];
    const control = person();
    const visits: string[] = [];
    for (const [b, email] of [
      [asked, p.email],
      [other, p.email],
      [other, control.email],
    ] as const) {
      const [v] = await db
        .insert(s.visits)
        .values({
          customerId: await customer(b, email),
          locationId: b.locs[0],
          visitAt: VISIT,
          source: "csv",
          externalVisitId: `oo-${RUN}-${++k}`,
        })
        .returning();
      visits.push(v.id);
    }
    const sent: string[] = [];
    const providers = {
      sms: { parseInbound: async () => null, send: async () => "SM1" },
      email: { send: async (m: { to: string }) => `em_${sent.push(m.to)}` },
    };
    vi.stubEnv("UNSUBSCRIBE_SECRET", "test-only-secret-0123456789abcdef0123");
    const run = (now: Date) =>
      runReviewRequestJobs(providers as never, {
        now,
        config: { baseUrl: BASE, postalAddress: "PO Box 1, Hoboken, NJ 07030" },
      });
    await run(VISIT);
    const requests = () => db.select().from(s.reviewRequests).where(inArray(s.reviewRequests.visitId, visits));
    expect((await requests()).map((r) => r.status)).toEqual(["scheduled", "scheduled", "scheduled"]);

    const cookie = await signedIn();
    await optOutRoute.POST(post({ phone: "", email: p.email, location: asked.locs[0] }, { cookie }));
    await run(DUE);
    expect(sent.filter((to) => [p.email, control.email].includes(to))).toEqual([control.email]);
    expect((await requests()).filter((r) => r.skipReason === "opted_out")).toHaveLength(2);
  });

  it("records platform-wide only when the business is not known, and says when nobody has the address", async () => {
    const cookie = await signedIn();
    const p = person();
    const res = await optOutRoute.POST(post({ phone: "", email: p.email, location: "unknown" }, { cookie }));
    expect(res.headers.get("location")).toBe(`${URL_}?done=1&no-email`);
    expect((await suppressed(p.email)).map((r) => r.locationId)).toEqual([null]);
    expect(await (await optOutRoute.GET(get(cookie, `${URL_}?done=1&no-email`))).text()).toContain(
      "No customer on file has this email.",
    );
    expect(await (await optOutRoute.GET(get(cookie, `${URL_}?done=1`))).text()).not.toContain(
      "No customer on file has this email.",
    );
  });

  it("marks bad fields and keeps what was typed", async () => {
    const cookie = await signedIn();
    const empty = await optOutRoute.POST(post({ phone: "", email: "", location: "" }, { cookie }));
    expect(empty.status).toBe(400);
    const text = await empty.text();
    expect(text).toContain('id="oo-phone-error"');
    expect(text).toContain('id="oo-location-error"');
    const p = person();
    const bad = await optOutRoute.POST(post({ phone: "12", email: p.email, location: "unknown" }, { cookie }));
    expect(bad.status).toBe(400);
    const badText = await bad.text();
    expect(badText).toContain(`value="${p.email}"`);
    expect(badText).toMatch(/value="unknown" selected/);
    const gone = await optOutRoute.POST(post({ phone: "", email: p.email, location: crypto.randomUUID() }, { cookie }));
    expect(gone.status).toBe(409);
    expect(await gone.text()).toContain('id="oo-location-error"');
    expect(await suppressed(p.email)).toEqual([]); // nothing was recorded by any of these
  });

  it.each(["live", "offboarded"] as const)("is linked from the pages, and picks a %s business", async (status) => {
    const cookie = await signedIn();
    expect(await (await operator.GET(get(cookie))).text()).toContain(`href="${URL_}"`);
    const one = await setup(status);
    const two = await setup(status, ["Newark", "<b>Union</b>"]);
    const link = `${URL_}?business=${one.id}`;
    expect(await (await business.GET(get(cookie), ctx({ id: one.id }))).text()).toContain(`href="${link}"`);
    const single = await (await optOutRoute.GET(get(cookie, link))).text();
    expect(single).toContain(`value="${one.locs[0]}" selected`);
    expect(single).toContain(`href="/operator/businesses/${one.id}"`);
    const several = await (await optOutRoute.GET(get(cookie, `${URL_}?business=${two.id}`))).text();
    expect(several).not.toContain(" selected"); // two locations: the operator chooses
    expect(several).toContain("&lt;b&gt;Union&lt;/b&gt;");
  });

  it("adds an opt-out to a deletion block without lifting it", async () => {
    const b = await setup();
    const p = person();
    const session = { sessionId: crypto.randomUUID() };
    await deleteCustomerOnRequest(
      session,
      b.id,
      { email: p.email, receivedOn: "2026-12-01", requestedBy: "customer" },
      [],
    );
    await recordOptOut(session, { email: p.email, locationId: b.locs[0] });
    const rows = await suppressed(p.email);
    expect(rows.find((r) => r.locationId === b.locs[0])?.source).toBe("operator,deletion_request");
    expect(rows.some((r) => r.locationId === null)).toBe(true);
  });

  it("keeps an earlier STOP's record", async () => {
    const b = await setup();
    const p = person();
    await db.transaction((tx) => optOut(tx, b.locs[0], "sms", p.phone, "customer_sms"));
    const before = await suppressed(p.phone);
    await recordOptOut({ sessionId: crypto.randomUUID() }, { phone: p.phone, locationId: b.locs[0] });
    expect(await suppressed(p.phone)).toEqual(before);
    const [platform] = await db
      .select()
      .from(s.suppressionList)
      .where(and(eq(s.suppressionList.address, p.phone), isNull(s.suppressionList.locationId)));
    expect(platform.source).toBe("customer_sms");
  });

  it.each([false, true])("a later STOP text counts as the customer's first (deletion block: %s)", async (block) => {
    const b = await setup();
    const p = person();
    const session = { sessionId: crypto.randomUUID() };
    if (block)
      await deleteCustomerOnRequest(
        session,
        b.id,
        { phone: p.phone, receivedOn: "2026-12-01", requestedBy: "customer" },
        [],
      );
    await recordOptOut(session, { phone: p.phone, locationId: b.locs[0] });
    const stop = () => db.transaction((tx) => optOut(tx, b.locs[0], "sms", p.phone, "customer_sms"));
    expect(await stop()).toBe(true); // so it is confirmed, and moves the consent record's last text (D-13)
    const sources = Object.fromEntries((await suppressed(p.phone)).map((r) => [r.locationId ?? "all", r.source]));
    expect(sources).toEqual({
      [b.locs[0]]: block ? "customer_sms,deletion_request" : "customer_sms",
      all: "customer_sms",
    });
    expect(await stop()).toBe(false);
    // And the operator recording it again does not take the STOP over.
    await recordOptOut(session, { phone: p.phone, locationId: b.locs[0] });
    expect((await suppressed(p.phone)).some((r) => r.source.startsWith("operator"))).toBe(false);
  });

  describe("the figures count people, not addresses (FR-17, FR-18)", () => {
    const session = { sessionId: crypto.randomUUID() };
    const byText = (loc: string, phone: string) =>
      db.transaction((tx) => optOut(tx, loc, "sms", phone, "customer_sms"));
    const byLink = (loc: string, email: string) =>
      db.transaction((tx) => optOut(tx, loc, "email", email, "customer_email"));
    async function counted(b: { id: string; locs: string[] }, loc = b.locs[0]) {
      const now = new Date(Date.now() + 1000);
      const report = await ownFigures(db, loc, new Date(now.getTime() - 60 * 60 * 1000), now);
      const shown = (await loadDashboard(now)).businesses.find((x) => x.id === b.id)!;
      const figures = shown.locations.find((l) => l.id === loc)!.sent;
      expect(figures.days7.optOuts).toBe(report.optOuts);
      expect(figures.days30.optOuts).toBe(report.optOuts);
      return report.optOuts;
    }
    async function withPhone(b: { id: string; locs: string[] }, p: { phone: string; email: string }) {
      const [a] = await db
        .insert(s.consentAttestations)
        .values({ businessId: b.id, signedAt: new Date(), documentRef: "a.pdf", listDescription: "signed estimates" })
        .returning();
      await db.insert(s.customers).values({
        businessId: b.id,
        locationId: b.locs[0],
        ...p,
        normalizedPhone: p.phone,
        normalizedEmail: p.email,
        consentMethod: "signed_estimate",
        consentWordingVersion: "v1",
        consentAt: new Date(),
        consentEvidenceRef: "form-1",
        attestationId: a.id,
      });
    }

    it("counts a phone and an email entered together once, whether or not a customer has them", async () => {
      const b = await setup();
      const [p, q] = [person(), person()];
      await recordOptOut(session, { ...p, locationId: b.locs[0] });
      expect(await counted(b)).toBe(1);
      await recordOptOut(session, { ...p, locationId: b.locs[0] }); // submitted again
      expect(await counted(b)).toBe(1);
      await recordOptOut(session, { email: q.email, locationId: b.locs[0] });
      expect(await counted(b)).toBe(2); // someone else
    });

    it("counts once when only one of the two was already opted out", async () => {
      const b = await setup();
      const [p, q] = [person(), person()];
      await byText(b.locs[0], p.phone);
      await byLink(b.locs[0], q.email);
      await recordOptOut(session, { ...p, locationId: b.locs[0] });
      await recordOptOut(session, { ...q, locationId: b.locs[0] });
      expect(await counted(b)).toBe(2);
    });

    it("counts a customer who texts STOP and also unsubscribes once, even at the same moment", async () => {
      const b = await setup();
      const [p, q] = [person(), person()];
      for (const c of [p, q]) await withPhone(b, c);
      await byText(b.locs[0], p.phone);
      await byLink(b.locs[0], p.email);
      expect(await counted(b)).toBe(1);
      await Promise.all([byText(b.locs[0], q.phone), byLink(b.locs[0], q.email)]);
      expect(await counted(b)).toBe(2);
    });

    it("counts once when the customer on file has one of the two and already opted out another way", async () => {
      const b = await setup();
      const [p, q, extra] = [person(), person(), person()];
      for (const c of [p, q]) await withPhone(b, c);
      await byText(b.locs[0], p.phone);
      await byLink(b.locs[0], q.email);
      await recordOptOut(session, { phone: extra.phone, email: p.email, locationId: b.locs[0] });
      await recordOptOut(session, { phone: q.phone, email: extra.email, locationId: b.locs[0] });
      expect(await counted(b)).toBe(2);
    });

    it("counts once when a STOP arrives while the operator's entry is being saved", async () => {
      const b = await setup();
      const p = person();
      let stop: Promise<boolean> | undefined;
      await db.transaction(async (tx) => {
        await optOut(tx, b.locs[0], "sms", p.phone, "operator");
        stop = byText(b.locs[0], p.phone);
        await new Promise((done) => setTimeout(done, 200)); // the STOP is now waiting for this transaction
      });
      expect(await stop).toBe(true);
      expect(await counted(b)).toBe(1);
    });

    it.each([false, true])(
      "counts a later STOP in the month the operator recorded the opt-out, not again (deletion block: %s)",
      async (block) => {
        const b = await setup();
        const p = person();
        await recordOptOut(session, { phone: p.phone, locationId: b.locs[0] });
        if (block)
          await deleteCustomerOnRequest(
            session,
            b.id,
            { phone: p.phone, receivedOn: "2026-12-01", requestedBy: "customer" },
            [],
          );
        const [{ at }] = await audits(b.locs[0]);
        const monthEnd = new Date(at.getTime() + 1); // the first report ends just after the operator's entry
        await new Promise((done) => setTimeout(done, 5));
        expect(await byText(b.locs[0], p.phone)).toBe(true); // still new for the confirmation
        const optOuts = async (from: Date, to: Date) => (await ownFigures(db, b.locs[0], from, to)).optOuts;
        const HOUR = 60 * 60 * 1000;
        expect(await optOuts(new Date(at.getTime() - HOUR), monthEnd)).toBe(1);
        expect(await optOuts(monthEnd, new Date(at.getTime() + HOUR))).toBe(0);
        expect(await counted(b)).toBe(1);
      },
    );

    it("leaves a deletion request out, and counts a STOP after one", async () => {
      const b = await setup();
      const p = person();
      await deleteCustomerOnRequest(session, b.id, { ...p, receivedOn: "2026-12-01", requestedBy: "customer" }, []);
      expect(await counted(b)).toBe(0);
      await byText(b.locs[0], p.phone);
      expect(await counted(b)).toBe(1);
    });

    it("counts one person at each location they opt out of", async () => {
      const b = await setup("live", ["Newark", "Union"]);
      const p = person();
      for (const loc of b.locs) await byText(loc, p.phone);
      expect(await counted(b, b.locs[0])).toBe(1);
      expect(await counted(b, b.locs[1])).toBe(1);
    });
  });

  it("throws database errors without the address in them", async () => {
    const p = person();
    const broken = {
      transaction: async () => {
        throw new Error(`Failed query, params: ${p.email}`, {
          cause: Object.assign(new Error(p.email), { code: "22012" }),
        });
      },
    } as unknown as typeof db;
    const err = await recordOptOut({ sessionId: "x" }, { email: p.email, locationId: null }, broken).catch((e) => e);
    expect(String(err)).toBe("Error: recording an opt-out failed (22012)");
    expect(err.cause).toBeUndefined();
  });
});
