// End-to-end tests of the operator area (SPEC FR-1, Security: operator password plus two-factor) through the real
// route handlers, against the Postgres in DATABASE_URL. Fake data only.
import { eq, inArray, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as location from "./businesses/[id]/locations/[locationId]/route";
import * as locations from "./businesses/[id]/locations/route";
import * as logins from "./businesses/[id]/logins/route";
import * as business from "./businesses/[id]/route";
import * as newBusiness from "./businesses/new/route";
import * as dashboard from "./dashboard/route";
import * as home from "./route";
import * as signIn from "./sign-in/route";
import * as signOut from "./sign-out/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops@operator.example.test";
const PW = "operator route test password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S);

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const post = (fields: Record<string, string | string[]>, headers: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
  return new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
      "x-real-ip": `10.7.${RUN}.${ip}`,
      ...headers,
    },
    body,
  });
};
const get = (cookie = "", path = "/operator/x") => new Request(`${BASE}${path}`, { headers: cookie ? { cookie } : {} });
const cookieOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0];

// Each sign-in uses the next time step's code, so no code is reused (codes work once).
async function signedIn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return cookieOf(res);
}

const bizForm = (over: Record<string, string | string[]> = {}) => ({
  name: "Route Test HVAC",
  vertical: "hvac",
  languages: ["en"],
  toneNotes: "Casual.",
  approvedFacts: "",
  "location.name": "Newark",
  "location.reviewLink": "https://g.page/r/route-test/review",
  "location.timezone": "America/New_York",
  ...over,
});
const created = async (cookie: string, over: Record<string, string | string[]> = {}) => {
  const res = await newBusiness.POST(post(bizForm(over), { cookie }));
  expect(res.status).toBe(303);
  return /\/operator\/businesses\/([0-9a-f-]{36})\?saved=created$/.exec(res.headers.get("location")!)![1];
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
  await db.delete(s.businesses).where(like(s.businesses.name, "Route Test%"));
  await db.delete(s.operatorSessions);
});

describe("operator sign-in", () => {
  it("is off (503) when any operator setting is missing", async () => {
    vi.stubEnv("OPERATOR_TOTP_SECRET", "");
    expect((await signIn.GET()).status).toBe(503);
    expect((await signIn.POST(post({ email: EMAIL, password: PW, code: "123456" }))).status).toBe(503);
  });

  it("sets a strict, HttpOnly, Secure cookie for /operator only", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
    const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/operator");
    const c = res.headers.get("set-cookie")!;
    for (const part of ["Path=/operator", "HttpOnly", "SameSite=Strict", "Secure"]) expect(c).toContain(part);
  });

  it("refuses a wrong code with the same message as a wrong password, and refuses cross-site posts", async () => {
    const wrongCode = await signIn.POST(post({ email: EMAIL, password: PW, code: "000000" }));
    const wrongPw = await signIn.POST(post({ email: EMAIL, password: "nope nope nope", code: "000000" }));
    expect(wrongCode.status).toBe(401);
    expect(await wrongCode.text()).toBe(await wrongPw.text());
    const cross = await signIn.POST(
      post({ email: EMAIL, password: PW, code: "000000" }, { origin: "https://evil.example" }),
    );
    expect(cross.status).toBe(403);
  });

  it("uses the brand's sign-in layout: the wordmark, a back link and one card", async () => {
    const body = await (await signIn.GET()).text();
    expect(body).toContain('<body class="auth">');
    expect(body).toContain('class="wordmark"');
    expect(body).toContain('<div class="panel"><a class="back" href="/">');
  });

  it("signs out", async () => {
    const cookie = await signedIn();
    expect((await home.GET(get(cookie))).status).toBe(200);
    const out = await signOut.POST(post({}, { cookie }));
    expect(out.headers.get("location")).toBe("/operator/sign-in");
    expect((await home.GET(get(cookie))).status).toBe(303);
  });
});

describe("access control", () => {
  it("sends every operator page and form to sign-in without an operator session, even with an owner cookie", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    for (const cookie of [
      "",
      "account_session=" + "a".repeat(43),
      "owner_session=" + "a".repeat(43),
      "operator_session=x",
    ]) {
      const responses = [
        await home.GET(get(cookie)),
        await dashboard.GET(get(cookie)),
        await newBusiness.GET(get(cookie)),
        await newBusiness.POST(post(bizForm(), { cookie })),
        await business.GET(get(cookie), ctx({ id })),
        await business.POST(post(bizForm(), { cookie }), ctx({ id })),
        await locations.POST(post({}, { cookie }), ctx({ id })),
        await location.POST(post({}, { cookie }), ctx({ id, locationId: id })),
        await logins.POST(post({}, { cookie }), ctx({ id })),
      ];
      for (const r of responses) {
        expect(r.status, cookie).toBe(303);
        expect(r.headers.get("location")).toBe("/operator/sign-in");
      }
    }
    expect(await db.select().from(s.businesses).where(eq(s.businesses.name, "Route Test HVAC"))).toEqual([]);
  });

  it("refuses cross-site form posts even with a valid session", async () => {
    const cookie = await signedIn();
    const r = await newBusiness.POST(post(bizForm(), { cookie, origin: "https://evil.example" }));
    expect(r.status).toBe(403);
  });
});

describe("businesses and locations", () => {
  it("creates a business with its first location, then lists and shows it", async () => {
    const cookie = await signedIn();
    expect((await newBusiness.GET(get(cookie))).status).toBe(200);
    const id = await created(cookie, { name: "Route Test <b>Air</b>" });
    const page = await business.GET(get(cookie, `/operator/businesses/${id}?saved=created`), ctx({ id }));
    const body = await page.text();
    expect(page.status).toBe(200);
    expect(body).toContain("Route Test &lt;b&gt;Air&lt;/b&gt;");
    expect(body).not.toContain("<b>Air</b>");
    expect(body).toContain("Business added.");
    for (const saved of ["constructor", "__proto__", "toString", "<b>x</b>"]) {
      const r = await business.GET(
        get(cookie, `/operator/businesses/${id}?saved=${encodeURIComponent(saved)}`),
        ctx({ id }),
      );
      expect(r.status, saved).toBe(200);
      expect(await r.text()).not.toContain("<b>x</b>");
    }
    expect(body).toContain("https://g.page/r/route-test/review");
    const list = await (await home.GET(get(cookie))).text();
    expect(list).toContain(`/operator/businesses/${id}`);
    expect(list).toContain("Onboarding");
  });

  it("shows field errors and creates nothing for bad input", async () => {
    const cookie = await signedIn();
    const r = await newBusiness.POST(
      post(bizForm({ name: "Route Test Bad", "location.reviewLink": "https://evil.example/r", languages: [] }), {
        cookie,
      }),
    );
    expect(r.status).toBe(400);
    const body = await r.text();
    expect(body).toContain("Google review link");
    expect(body).toContain("Choose English, Spanish or both.");
    expect(body).toContain('value="Route Test Bad"'); // keeps what was typed
    // BRAND.md: the error sits under its field, in the error style, tied to the field
    expect(body).toContain('aria-invalid="true" autofocus');
    expect(body).toContain('<p class="field-error" id="l-reviewLink-error">');
    expect(body).toContain('<p class="field-error" id="b-languages-error">');
    expect(await db.select().from(s.businesses).where(eq(s.businesses.name, "Route Test Bad"))).toEqual([]);
  });

  it("edits the business, adds a location and edits it", async () => {
    const cookie = await signedIn();
    const id = await created(cookie);
    const saved = await business.POST(
      post(bizForm({ name: "Route Test HVAC Co", languages: ["en", "es"] }), { cookie }),
      ctx({ id }),
    );
    expect(saved.headers.get("location")).toBe(`/operator/businesses/${id}?saved=business`);

    const add = await locations.POST(
      post({ name: "Jersey City", reviewLink: "https://g.page/r/jc/review", timezone: "America/New_York" }, { cookie }),
      ctx({ id }),
    );
    expect(add.status).toBe(303);
    const locs = await db.select().from(s.locations).where(eq(s.locations.businessId, id));
    const jc = locs.find((l) => l.name === "Jersey City")!;

    const edit = await location.POST(
      post({ name: "Jersey City", reviewLink: "https://g.page/r/jc2/review", timezone: "America/Chicago" }, { cookie }),
      ctx({ id, locationId: jc.id }),
    );
    expect(edit.status).toBe(303);
    const [row] = await db.select().from(s.locations).where(eq(s.locations.id, jc.id));
    expect(row).toMatchObject({ reviewLink: "https://g.page/r/jc2/review", timezone: "America/Chicago" });
    const [b] = await db.select().from(s.businesses).where(eq(s.businesses.id, id));
    expect(b).toMatchObject({ name: "Route Test HVAC Co", languages: ["en", "es"], status: "onboarding" });
  });

  it("sets the owner's name and email on the new-business and edit forms, and keeps what was typed on an error", async () => {
    const cookie = await signedIn();
    const row = async (id: string) => (await db.select().from(s.businesses).where(eq(s.businesses.id, id)).limit(1))[0];
    const bad = await newBusiness.POST(
      post(bizForm({ name: "Route Test Owner Bad", ownerName: "Pat", ownerEmail: "pat@nowhere" }), { cookie }),
    );
    expect(bad.status).toBe(400);
    const badPage = await bad.text();
    expect(badPage).toContain('<p class="field-error" id="b-ownerEmail-error">Enter one valid email address.</p>');
    expect(badPage).toContain('value="pat@nowhere"');
    expect(await db.select().from(s.businesses).where(eq(s.businesses.name, "Route Test Owner Bad"))).toEqual([]);

    // No reference to the signed document (D-22): nothing is saved, and what was typed stays.
    const address = { ownerName: "Pat <Owner>", ownerEmail: "Pat@route-test.example.test" };
    const noRef = await newBusiness.POST(post(bizForm({ name: "Route Test Owner Bad", ...address }), { cookie }));
    expect(noRef.status).toBe(400);
    const noRefPage = await noRef.text();
    expect(noRefPage).toContain('id="b-ownerEmailAuthorizationRef-error"');
    expect(noRefPage).toContain('value="Pat@route-test.example.test"');
    expect(await db.select().from(s.businesses).where(eq(s.businesses.name, "Route Test Owner Bad"))).toEqual([]);

    const id = await created(cookie, { ...address, ownerEmailAuthorizationRef: "DOC <7>" });
    expect(await row(id)).toMatchObject({ ownerName: "Pat <Owner>", ownerEmail: "pat@route-test.example.test" });
    const view = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(view).toContain('value="pat@route-test.example.test"');
    expect(view).toContain('value="Pat &lt;Owner&gt;"');
    expect(view).toContain("On file now: DOC &lt;7&gt;.");
    const change = await business.POST(
      post(bizForm({ ownerName: "", ownerEmail: "new@route-test.example.test" }), { cookie }),
      ctx({ id }),
    );
    expect(change.status).toBe(400);
    expect(await change.text()).toContain('id="b-ownerEmailAuthorizationRef-error"');
    expect((await row(id)).ownerEmail).toBe("pat@route-test.example.test");

    // A form opened before these fields existed does not clear them.
    expect((await business.POST(post(bizForm(), { cookie }), ctx({ id }))).status).toBe(303);
    expect((await row(id)).ownerEmail).toBe("pat@route-test.example.test");
    const cleared = await business.POST(post(bizForm({ ownerName: "", ownerEmail: "" }), { cookie }), ctx({ id }));
    expect(cleared.status).toBe(303);
    expect(await row(id)).toMatchObject({ ownerName: null, ownerEmail: null });
  });

  it("does not let one business's page edit another business's location", async () => {
    const cookie = await signedIn();
    const a = await created(cookie, { name: "Route Test A" });
    const b = await created(cookie, { name: "Route Test B" });
    const [la] = await db.select().from(s.locations).where(eq(s.locations.businessId, a));
    const r = await location.POST(
      post({ name: "Hijacked", reviewLink: "https://g.page/r/x/review", timezone: "America/New_York" }, { cookie }),
      ctx({ id: b, locationId: la.id }),
    );
    expect(r.status).toBe(404);
    const [still] = await db
      .select()
      .from(s.locations)
      .where(inArray(s.locations.id, [la.id]));
    expect(still.name).toBe("Newark");
  });

  it("answers 404 for an unknown or malformed business ID", async () => {
    const cookie = await signedIn();
    for (const id of ["00000000-0000-4000-8000-00000000beef", "nope"])
      expect((await business.GET(get(cookie), ctx({ id }))).status).toBe(404);
  });
});

describe("dashboard (FR-18)", () => {
  it("is linked from the business list and shows jobs, problems and the business with no script", async () => {
    const cookie = await signedIn();
    const id = await created(cookie, { name: "Route Test Dashboard" });
    expect(await (await home.GET(get(cookie))).text()).toContain('href="/operator/dashboard"');
    const res = await dashboard.GET(get(cookie));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    for (const text of ["Problems", "Scheduled jobs", "Check Google reviews", "Newark", "Review requests waiting"])
      expect(body).toContain(text);
    expect(body).toContain(`href="/operator/businesses/${id}"`);
    expect(body).not.toContain("<script");
  });
});

describe("owner logins and offboarded businesses", () => {
  it("links a business in onboarding to an existing login, with an authorization reference", async () => {
    const cookie = await signedIn();
    const own = await created(cookie, { name: "Route Test Own" });
    const email = `owner.${Date.now()}@route-test.example.test`;
    await db.insert(s.ownerAccounts).values({
      businessId: own,
      name: "Pat Owner",
      email,
      normalizedEmail: email,
      passwordHash: "not-a-real-hash",
      termsVersion: "test",
      termsAcceptedAt: new Date(),
    });
    const id = await created(cookie, { name: "Route Test Second" });

    const noRef = await logins.POST(post({ email, authorizationRef: "" }, { cookie }), ctx({ id }));
    expect(noRef.status).toBe(400);
    expect(await noRef.text()).toContain('id="link-authorizationRef-error"');
    const unknown = await logins.POST(
      post({ email: "nobody@route-test.example.test", authorizationRef: "Doc 9" }, { cookie }),
      ctx({ id }),
    );
    expect(await unknown.text()).toContain("No Kindword login uses this email.");

    const ok = await logins.POST(post({ email, authorizationRef: "Doc 9" }, { cookie }), ctx({ id }));
    expect(ok.headers.get("location")).toBe(`/operator/businesses/${id}?saved=login`);
    const page = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(page).toContain(`<li>${email}</li>`);
  });

  it("shows an offboarded business read-only and refuses every form post (409)", async () => {
    const cookie = await signedIn();
    const id = await created(cookie, { name: "Route Test Gone" });
    const [loc] = await db.select().from(s.locations).where(eq(s.locations.businessId, id));
    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, id));

    const view = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(view).toContain("read-only");
    expect(view).not.toContain('<form method="post" action="/operator/businesses/');
    const posts = [
      await business.POST(post(bizForm({ name: "Route Test Revived" }), { cookie }), ctx({ id })),
      await locations.POST(
        post({ name: "New", reviewLink: "https://g.page/r/n/review", timezone: "America/New_York" }, { cookie }),
        ctx({ id }),
      ),
      await location.POST(
        post({ name: "Moved", reviewLink: "https://g.page/r/m/review", timezone: "America/New_York" }, { cookie }),
        ctx({ id, locationId: loc.id }),
      ),
      await logins.POST(post({ email: "x@route-test.example.test", authorizationRef: "Doc" }, { cookie }), ctx({ id })),
    ];
    for (const r of posts) expect(r.status).toBe(409);
    const [b] = await db.select().from(s.businesses).where(eq(s.businesses.id, id));
    expect(b.name).toBe("Route Test Gone");
    expect(await db.select().from(s.locations).where(eq(s.locations.businessId, id))).toHaveLength(1);
  });
});

// Audit F-51-1 and F-51-2 (audit-2026-12-02-01).
describe("audit fixes for #51", () => {
  it("saves a self-serve business whose name is as long as sign-up allows (200), without renaming it", async () => {
    const cookie = await signedIn();
    // As signUp creates it: up to 200 characters, the default vertical, no location.
    const name = `Route Test ${"Long Name ".repeat(19)}`.slice(0, 200);
    expect(name).toHaveLength(200);
    const [{ id }] = await db
      .insert(s.businesses)
      .values({ name, vertical: "home_services" })
      .returning({ id: s.businesses.id });
    const view = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(view).toContain('maxlength="200"');

    const res = await business.POST(
      post(bizForm({ name, vertical: "home_services", toneNotes: "Formal." }), { cookie }),
      ctx({ id }),
    );
    expect(res.status).toBe(303);
    const [b] = await db.select().from(s.businesses).where(eq(s.businesses.id, id));
    expect(b.name).toBe(name);
    expect(b.toneNotes).toBe("Formal.");

    const tooLong = await business.POST(post(bizForm({ name: `${name}x` }), { cookie }), ctx({ id }));
    expect(tooLong.status).toBe(400);
    expect(await tooLong.text()).toContain("Enter a name of up to 200 characters.");
  });

  it("shows a time zone the database refuses as a field error, not a server error, and saves nothing", async () => {
    const cookie = await signedIn();
    // Intl takes any letter case; the database trigger (migration 0014) takes only the exact Postgres name.
    const refused = "america/new_york";

    const before = (await db.select().from(s.businesses).where(like(s.businesses.name, "Route Test Zone%"))).length;
    const add = await newBusiness.POST(
      post(bizForm({ name: "Route Test Zone", "location.timezone": refused }), { cookie }),
    );
    expect(add.status).toBe(400);
    const addPage = await add.text();
    expect(addPage).toContain("Choose a time zone such as America/New_York.");
    expect(addPage).toContain(
      'id="l-timezone" aria-describedby="l-timezone-hint l-timezone-error" aria-invalid="true"',
    );
    expect(addPage).toContain('value="Route Test Zone"'); // the operator's input is kept
    expect(await db.select().from(s.businesses).where(like(s.businesses.name, "Route Test Zone%"))).toHaveLength(
      before,
    );

    const id = await created(cookie, { name: "Route Test Zone Kept" });
    const [loc] = await db.select().from(s.locations).where(eq(s.locations.businessId, id));
    const more = await locations.POST(
      post({ name: "Jersey City", reviewLink: "https://g.page/r/jc/review", timezone: refused }, { cookie }),
      ctx({ id }),
    );
    expect(more.status).toBe(400);
    expect(await more.text()).toContain('<p class="field-error" id="new-timezone-error">');
    const edit = await location.POST(
      post({ name: "Newark", reviewLink: "https://g.page/r/route-test/review", timezone: refused }, { cookie }),
      ctx({ id, locationId: loc.id }),
    );
    expect(edit.status).toBe(400);
    expect(await edit.text()).toContain('<p class="field-error" id="loc0-timezone-error">');
    const locs = await db.select().from(s.locations).where(eq(s.locations.businessId, id));
    expect(locs).toHaveLength(1);
    expect(locs[0].timezone).toBe("America/New_York");
  });
});
