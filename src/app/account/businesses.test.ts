// Multi-business owner accounts (SPEC FR-25, D-14 to D-18) through the real route handlers, against the Postgres in
// DATABASE_URL. Fake data only: @fr25.example.test emails, a fake email provider and a fake breach checker.
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountOverview,
  getAccountSession,
  linkBusinessToAccount,
  openInbox as openAccountInbox,
  setNickname,
} from "../../accounts/accounts";
import { routeDeps } from "../../accounts/http";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import type { EmailMessage } from "../../email/provider";
import { sendSignInLink } from "../../inbox/auth";
import { inboxContext } from "../../inbox/inbox";
import { requestSignInLinks } from "../../inbox/linkRequest";
import * as inbox from "../inbox/route";
import * as inboxSignOut from "../inbox/sign-out/route";
import * as useLink from "../inbox/sign-in/[token]/route";
import * as nickname from "./businesses/[businessId]/nickname/route";
import * as openInbox from "./inbox/[locationId]/route";
import * as register from "./register/route";
import * as resetReq from "./reset/route";
import * as reset from "./reset/[token]/route";
import * as home from "./route";
import * as settings from "./settings/route";
import * as verify from "./verify/[token]/route";

const BASE = "https://reviews.example.test";
const DOMAIN = "@fr25.example.test";
const PW = "a long good password";
const ctx = <K extends string>(key: K, value: string) =>
  ({ params: Promise.resolve({ [key]: value }) }) as unknown as RouteContext<never>;
let ip = 0;
const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`${BASE}/x`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
      "x-real-ip": `10.25.0.${ip}`,
      ...headers,
    },
    body: new URLSearchParams(fields),
  });
const get = (cookie = "", path = "/x") => new Request(`${BASE}${path}`, { headers: cookie ? { cookie } : {} });
const nav = (cookie: string, path = "/account") =>
  new Request(`${BASE}${path}`, {
    headers: { cookie, "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
  });
const cookieOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0];
const linkIn = (m: EmailMessage, path: string) => new RegExp(`${BASE}${path}/([\\w-]{43})`).exec(m.text)![1];

let sent: EmailMessage[];
beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
beforeEach(() => {
  ip++;
  sent = [];
  vi.stubEnv("APP_BASE_URL", BASE);
  vi.stubEnv("SIGNUP_OPEN", "true");
  vi.spyOn(routeDeps, "make").mockImplementation(() => ({
    email: { send: async (m: EmailMessage) => void sent.push(m) },
    breach: { isBreached: async () => false },
    baseUrl: BASE,
  }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await db.delete(s.businesses).where(like(s.businesses.ownerEmail, `%${DOMAIN}`));
  await db.delete(s.authAttempts);
});
afterAll(() => db.$client.end());

// Registers and verifies an owner; returns the account cookie and its own business.
async function owner(local: string, businessName = "Pat Plumbing") {
  const email = `${local}${DOMAIN}`;
  const res = await register.POST(post({ name: "Pat Owner", businessName, email, password: PW, terms: "yes" }));
  expect(res.status).toBe(200);
  const v = await verify.POST(
    post({}),
    ctx(
      "token",
      linkIn(
        sent.find((m) => m.to === email)!,
        "/account/verify",
      ),
    ),
  );
  const [a] = await db.select().from(s.ownerAccounts).where(eq(s.ownerAccounts.normalizedEmail, email));
  return { email, cookie: cookieOf(v), accountId: a.id, businessId: a.businessId };
}

// A business the operator set up (no login of its own), in onboarding unless said otherwise.
async function business(name: string, ownerEmail: string, status: "onboarding" | "live" = "onboarding") {
  const [b] = await db
    .insert(s.businesses)
    .values({ name, vertical: "home_services", ownerName: "Pat Owner", ownerEmail, status })
    .returning();
  return b.id;
}
const location = async (businessId: string, name: string) =>
  (
    await db
      .insert(s.locations)
      .values({ businessId, name, timezone: "America/New_York", reviewLink: "https://g.page/r/fr25" })
      .returning()
  )[0].id;

let n = 0;
async function draft(locationId: string) {
  const [r] = await db
    .insert(s.reviews)
    .values({ locationId, googleReviewId: `fr25-${locationId}-${n++}`, rating: 5, text: "Great", reviewerName: "Sam" })
    .returning();
  await db.insert(s.replyDrafts).values({
    reviewId: r.id,
    locationId,
    draftText: `Reply for ${locationId}`,
    status: "awaiting_owner",
    model: "m",
    promptVersion: 1,
  });
}

async function openInboxFor(cookie: string, locationId: string) {
  const res = await openInbox.POST(post({}, { cookie }), ctx("locationId", locationId));
  expect(res.status).toBe(303);
  return cookieOf(res);
}

// A fake authorization reference (D-18).
const AUTH = { authorizationRef: "AUTH-FR25-0001" };

const linkRows = (accountId: string) =>
  db.select().from(s.accountBusinesses).where(eq(s.accountBusinesses.accountId, accountId));

describe("linking businesses to a login (D-14)", () => {
  it("sign-up links the login to its own business, with no nickname", async () => {
    const o = await owner("signup");
    expect(await linkRows(o.accountId)).toEqual([
      expect.objectContaining({ accountId: o.accountId, businessId: o.businessId, nickname: null }),
    ]);
  });

  it("the operator links an onboarding business once, audited with IDs only; refuses live, unknown or disabled", async () => {
    const o = await owner("link");
    const second = await business("Second Co", `second${DOMAIN}`);
    expect(await linkBusinessToAccount(o.accountId, second, AUTH)).toEqual({ ok: true, alreadyLinked: false });
    expect(await linkBusinessToAccount(o.accountId, second, AUTH)).toEqual({ ok: true, alreadyLinked: true });
    expect(await linkBusinessToAccount(o.accountId, o.businessId, AUTH)).toEqual({ ok: true, alreadyLinked: true });
    expect((await linkRows(o.accountId)).map((r) => r.businessId).sort()).toEqual([o.businessId, second].sort());
    const audits = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.entityId, o.accountId), eq(s.auditLog.action, "business_linked")));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: "operator", detail: `business=${second} authorization_ref=recorded` });

    const live = await business("Live Co", `live${DOMAIN}`, "live");
    expect(await linkBusinessToAccount(o.accountId, live, AUTH)).toEqual({ ok: false, reason: "not_onboarding" });
    expect(await linkBusinessToAccount(o.accountId, crypto.randomUUID(), AUTH)).toEqual({
      ok: false,
      reason: "no_business",
    });
    await db.update(s.ownerAccounts).set({ disabledAt: new Date() }).where(eq(s.ownerAccounts.id, o.accountId));
    const third = await business("Third Co", `third${DOMAIN}`);
    expect(await linkBusinessToAccount(o.accountId, third, AUTH)).toEqual({ ok: false, reason: "no_account" });
  });

  it("a login's own business still counts without a link row (code and data from before migration 0021)", async () => {
    const o = await owner("legacy");
    const loc = await location(o.businessId, "Main");
    await db.delete(s.accountBusinesses).where(eq(s.accountBusinesses.accountId, o.accountId));
    expect(await (await home.GET(get(o.cookie))).text()).toContain("Open inbox: Main");
    await openInboxFor(o.cookie, loc);
    expect(await setNickname({ ...o, sessionId: "x" }, o.businessId, "Home")).toEqual({ ok: true, nickname: "Home" });
    expect((await linkRows(o.accountId))[0].nickname).toBe("Home");
  });
});

describe("/account business and location picker (FR-25)", () => {
  it("an account with several businesses opens the location with the most drafts waiting", async () => {
    const o = await owner("picker", "Pat Plumbing");
    const second = await business("Acme Heating", `acme${DOMAIN}`);
    await linkBusinessToAccount(o.accountId, second, AUTH);
    await location(o.businessId, "Main");
    const busy = await location(second, "Downtown");
    await draft(busy);

    const res = await home.GET(nav(o.cookie));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/inbox");
    const [sess] = await db.select().from(s.ownerSessions).where(eq(s.ownerSessions.locationId, busy));
    expect(sess).toMatchObject({ accountId: o.accountId, openedFromAccount: true });

    // Not a real navigation (no fetch metadata): no session, a button that POSTs instead.
    const plain = await home.GET(get(o.cookie));
    expect(plain.status).toBe(200);
    expect(plain.headers.get("set-cookie")).toBeNull();
    const body = await plain.text();
    expect(body).toContain(`action="/account/inbox/${busy}"`);
    expect(body).toContain("Open inbox: Downtown");
  });

  it("?business= and ?location= choose within the account; anything else is a 404 like a made-up one", async () => {
    const o = await owner("choose");
    const second = await business("Acme Heating", `acme2${DOMAIN}`);
    await linkBusinessToAccount(o.accountId, second, AUTH);
    const north = await location(second, "North");
    const south = await location(second, "South");
    const stranger = await owner("stranger", "Stranger Co");
    const theirs = await location(stranger.businessId, "Theirs");

    const byBusiness = await (await home.GET(get(o.cookie, `/account?business=${second}`))).text();
    expect(byBusiness).toContain(`action="/account/inbox/${north}"`);
    const byLocation = await (await home.GET(get(o.cookie, `/account?location=${south}`))).text();
    expect(byLocation).toContain(`action="/account/inbox/${south}"`);

    for (const q of [
      `business=${stranger.businessId}`,
      `business=${crypto.randomUUID()}`,
      "business=nope",
      `location=${theirs}`,
      `location=${crypto.randomUUID()}`,
      "location=nope",
    ]) {
      const res = await home.GET(nav(o.cookie, `/account?${q}`));
      expect(res.status).toBe(404);
      expect(res.headers.get("set-cookie")).toBeNull();
      const text = await res.text();
      expect(text).not.toContain("Stranger Co");
      expect(text).not.toContain("Theirs");
    }
  });

  it("opens the inbox of any linked business's location, and only those (Week 2 gate)", async () => {
    const o = await owner("open");
    const second = await business("Acme Heating", `acme3${DOMAIN}`);
    await linkBusinessToAccount(o.accountId, second, AUTH);
    const own = await location(o.businessId, "Main");
    const linked = await location(second, "Downtown");
    const stranger = await owner("stranger2", "Stranger Co");
    const theirs = await location(stranger.businessId, "Theirs");
    const notLinked = await business("Not Linked Co", `nl${DOMAIN}`);
    const notLinkedLoc = await location(notLinked, "Elsewhere");
    for (const l of [own, linked, theirs, notLinkedLoc]) await draft(l);

    const linkedInbox = await openInboxFor(o.cookie, linked);
    const page = await (await inbox.GET(get(linkedInbox))).text();
    expect(page).toContain(`Reply for ${linked}`);
    for (const other of [own, theirs, notLinkedLoc]) expect(page).not.toContain(`Reply for ${other}`);
    const [sess] = await db.select().from(s.ownerSessions).where(eq(s.ownerSessions.locationId, linked));
    expect(sess).toMatchObject({ accountId: o.accountId, ownerEmail: o.email, openedFromAccount: true });

    for (const l of [theirs, notLinkedLoc]) {
      const res = await openInbox.POST(post({}, { cookie: o.cookie }), ctx("locationId", l));
      expect(res.status).toBe(404);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("an emailed link for another location hands an account-opened inbox to the account, which checks it", async () => {
    const o = await owner("handoff");
    const second = await business("Acme Heating", `acme5${DOMAIN}`);
    await linkBusinessToAccount(o.accountId, second, AUTH);
    const own = await location(o.businessId, "Main");
    const linked = await location(second, "Downtown");
    const stranger = await owner("stranger5", "Stranger Co");
    const theirs = await location(stranger.businessId, "Theirs");
    const cookie = await openInboxFor(o.cookie, own);

    const res = await inbox.GET(get(cookie, `/inbox?location=${linked}`));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/account?location=${linked}`);
    const opened = await home.GET(nav(o.cookie, `/account?location=${linked}`));
    expect(opened.headers.get("location")).toBe("/inbox");
    expect(await db.select().from(s.ownerSessions).where(eq(s.ownerSessions.locationId, linked))).toHaveLength(1);

    // Another account's location: the account route refuses it like a made-up one.
    expect((await inbox.GET(get(cookie, `/inbox?location=${theirs}`))).headers.get("location")).toBe(
      `/account?location=${theirs}`,
    );
    const refused = await home.GET(nav(o.cookie, `/account?location=${theirs}`));
    expect(refused.status).toBe(404);
    expect(refused.headers.get("set-cookie")).toBeNull();
  });

  it("a single business with one location still goes straight to its inbox", async () => {
    const o = await owner("single");
    await location(o.businessId, "Only");
    const res = await home.GET(nav(o.cookie));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/inbox");
  });
});

describe("nicknames (D-16)", () => {
  const setNick = (cookie: string, businessId: string, value: string, headers: Record<string, string> = {}) =>
    nickname.POST(post({ nickname: value }, { cookie, ...headers }), ctx("businessId", businessId));

  it("is trimmed, shown on the picker and the inbox, and leaves the official name for customers and Google", async () => {
    const o = await owner("nick", "Pat Plumbing LLC");
    const second = await business("Acme Heating", `acme4${DOMAIN}`);
    await linkBusinessToAccount(o.accountId, second, AUTH);
    const loc = await location(second, "Downtown");

    const res = await setNick(o.cookie, second, "  Acme (Ma's)  ");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/account/settings?business=${second}&done=nickname`);
    const [row] = await db
      .select()
      .from(s.accountBusinesses)
      .where(and(eq(s.accountBusinesses.accountId, o.accountId), eq(s.accountBusinesses.businessId, second)));
    expect(row.nickname).toBe("Acme (Ma's)");

    const saved = await (
      await settings.GET(get(o.cookie, `/account/settings?business=${second}&done=nickname`))
    ).text();
    expect(saved).toContain("Name saved.");
    expect(saved).toContain('value="Acme (Ma&#39;s)"');
    expect(saved).toContain("<dd>Acme Heating</dd>"); // the official name, read-only

    const inboxPage = await (await inbox.GET(get(await openInboxFor(o.cookie, loc)))).text();
    expect(inboxPage).toContain("Acme (Ma&#39;s) · Downtown");
    expect(inboxPage).toContain('<p class="switcher-grp">Acme (Ma&#39;s)</p>'); // the business switcher
    expect(inboxPage).toContain(`href="/account/settings?business=${second}">Settings</a>`);

    // Customer-facing and Google-facing names never change.
    const [b] = await db.select().from(s.businesses).where(eq(s.businesses.id, second));
    expect(b.name).toBe("Acme Heating");
    await sendSignInLink(loc, { send: async (m) => void sent.push(m) }, { baseUrl: BASE });
    expect(sent.at(-1)!.subject).toContain("Acme Heating");
    expect(sent.at(-1)!.text).not.toContain("Ma's");

    const audits = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.entityId, o.accountId), eq(s.auditLog.action, "nickname_set")));
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toBe(`business=${second}`); // never the nickname itself
  });

  it("belongs to one login: another login linked to the same business sees the official name", async () => {
    const a = await owner("nicka");
    const shared = await business("Shared Co", `shared${DOMAIN}`);
    const loc = await location(shared, "Main");
    const b = await owner("nickb");
    await linkBusinessToAccount(a.accountId, shared, AUTH);
    await linkBusinessToAccount(b.accountId, shared, AUTH);
    await setNick(a.cookie, shared, "Mine");
    expect(await (await inbox.GET(get(await openInboxFor(a.cookie, loc)))).text()).toContain("Mine · Main");
    expect(await (await inbox.GET(get(await openInboxFor(b.cookie, loc)))).text()).toContain("Shared Co · Main");
  });

  it("an empty value clears it; the official name shows again", async () => {
    const o = await owner("clear", "Pat Plumbing");
    await setNick(o.cookie, o.businessId, "Home");
    const res = await setNick(o.cookie, o.businessId, "   ");
    expect(res.headers.get("location")).toBe(`/account/settings?business=${o.businessId}&done=nickname_cleared`);
    expect((await linkRows(o.accountId))[0].nickname).toBeNull();
    const page = await (await home.GET(get(o.cookie))).text();
    expect(page).toContain("<h1>Pat Plumbing</h1>");
  });

  it("refuses more than 40 characters and control or invisible characters, keeping the old one", async () => {
    const o = await owner("long");
    await setNick(o.cookie, o.businessId, "Kept");
    const ok40 = "é".repeat(40); // characters, not bytes
    expect((await setNick(o.cookie, o.businessId, ok40)).status).toBe(303);
    await setNick(o.cookie, o.businessId, "Kept");
    for (const [bad, msg] of [
      ["x".repeat(41), "40 characters or fewer"],
      ["Line\nbreak", "letters, numbers and punctuation"],
      ["Tab\there", "letters, numbers and punctuation"],
      ["Bidi‮evil", "letters, numbers and punctuation"],
      ["Zero​width", "letters, numbers and punctuation"],
    ]) {
      const res = await setNick(o.cookie, o.businessId, bad);
      expect(res.status).toBe(400);
      const body = await res.text();
      expect(body).toContain(msg);
      expect(body).toContain('aria-invalid="true"');
    }
    expect((await linkRows(o.accountId))[0].nickname).toBe("Kept");
  });

  it("the database refuses a nickname that skips the checks", async () => {
    const o = await owner("dbcheck");
    for (const bad of ["x".repeat(41), " padded", "", "a\u0007b"])
      await expect(
        db.update(s.accountBusinesses).set({ nickname: bad }).where(eq(s.accountBusinesses.accountId, o.accountId)),
      ).rejects.toThrow();
  });

  it("only for a business on the account, from our own site, while signed in", async () => {
    const o = await owner("guard");
    const stranger = await owner("guard2", "Stranger Co");
    for (const id of [stranger.businessId, crypto.randomUUID(), "nope"])
      expect((await setNick(o.cookie, id, "Hijack")).status).toBe(404);
    expect((await linkRows(stranger.accountId))[0].nickname).toBeNull();
    expect(
      await db.select().from(s.accountBusinesses).where(eq(s.accountBusinesses.businessId, stranger.businessId)),
    ).toHaveLength(1); // no link row was created for the other login
    expect((await setNick(o.cookie, o.businessId, "X", { origin: "https://evil.example" })).status).toBe(403);
    const signedOut = await nickname.POST(post({ nickname: "X" }), ctx("businessId", o.businessId));
    expect(signedOut.headers.get("location")).toBe("/account/sign-in");
    expect((await linkRows(o.accountId))[0].nickname).toBeNull();
  });
});

describe("sessions across businesses (D-17)", () => {
  it("a password reset ends the inbox sessions opened from the account for every linked business", async () => {
    const o = await owner("reset");
    const second = await business("Acme Heating", `acme5${DOMAIN}`);
    await linkBusinessToAccount(o.accountId, second, AUTH);
    const own = await openInboxFor(o.cookie, await location(o.businessId, "Main"));
    const linked = await openInboxFor(o.cookie, await location(second, "Downtown"));
    for (const c of [own, linked]) expect((await inbox.GET(get(c))).status).toBe(200);

    await resetReq.POST(post({ email: o.email }));
    const token = linkIn(sent.at(-1)!, "/account/reset");
    expect((await reset.POST(post({ password: "another long password" }), ctx("token", token))).status).toBe(303);
    for (const c of [own, linked]) expect((await inbox.GET(get(c))).status).toBe(401);
    expect((await home.GET(get(o.cookie))).status).toBe(303); // the old account session too
  });

  it("an emailed sign-in link for a linked business signs out only that inbox (Security, A-78-1)", async () => {
    const o = await owner("emailed");
    const second = await business("Acme Heating", o.email); // the operator named the same owner email
    await linkBusinessToAccount(o.accountId, second, AUTH);
    const loc = await location(second, "Downtown");
    const deps = { email: { send: async (m: EmailMessage) => void sent.push(m) }, baseUrl: BASE };
    await requestSignInLinks(o.email, `10.25.1.${ip}`, deps, db);
    const [sess] = await db.select().from(s.ownerSessions).where(eq(s.ownerSessions.locationId, loc));
    expect(sess).toMatchObject({ accountId: null, openedFromAccount: false }); // not opened from the account

    const mail = sent.find((m) => m.text.includes("/inbox/sign-in/") && m.subject.includes("Acme"))!;
    const cookie = cookieOf(await useLink.POST(post({}), ctx("token", linkIn(mail, "/inbox/sign-in"))));
    expect(await (await inbox.GET(get(cookie))).text()).toContain("Acme Heating · Downtown");
    const out = await inboxSignOut.POST(post({}, { cookie }));
    expect(out.headers.get("location")).not.toBe("/account/sign-out");
    expect((await home.GET(get(o.cookie))).status).toBe(200); // the account session on this device stays
  });

  it("a disabled login gets no emailed link for any business linked to it", async () => {
    const o = await owner("disabled");
    await location(o.businessId, "Main");
    const second = await business("Acme Heating", o.email);
    await linkBusinessToAccount(o.accountId, second, AUTH);
    const loc = await location(second, "Downtown");
    const unlinked = await business("Unlinked Co", o.email);
    const unlinkedLoc = await location(unlinked, "Far");
    await db.update(s.ownerAccounts).set({ disabledAt: new Date() }).where(eq(s.ownerAccounts.id, o.accountId));
    sent = [];
    const deps = { email: { send: async (m: EmailMessage) => void sent.push(m) }, baseUrl: BASE };
    await requestSignInLinks(o.email, `10.25.2.${ip}`, deps, db);
    expect(sent.map((m) => m.subject)).toEqual([expect.stringContaining("Unlinked Co")]);
    const sessions = await db
      .select()
      .from(s.ownerSessions)
      .where(inArray(s.ownerSessions.locationId, [loc, unlinkedLoc]));
    expect(sessions.map((x) => x.locationId)).toEqual([unlinkedLoc]);
  });
});

describe("before migration 0021 runs (code live first)", () => {
  // Hides the table for the test (test files run one at a time, fileParallelism: false) and always puts it back.
  async function withoutTable(fn: (tx: typeof db) => Promise<void>) {
    await db.execute(sql`alter table account_businesses rename to account_businesses_hidden`);
    try {
      await fn(db);
    } finally {
      await db.execute(sql`alter table account_businesses_hidden rename to account_businesses`);
    }
  }

  it("sign-up, the login's own business and the inbox heading still work", async () => {
    let o: Awaited<ReturnType<typeof owner>> | undefined;
    await withoutTable(async () => {
      o = await owner("premigration"); // sign-up skips the link row in a savepoint
    });
    if (!o) throw new Error("sign-up failed");
    const own = o;
    expect(await linkRows(own.accountId)).toEqual([]);
    const loc = await location(own.businessId, "Main");
    const session = (await getAccountSession(own.cookie.split("=")[1]))!;
    await withoutTable(async (tx) => {
      const bs = await accountOverview(session, tx);
      expect(bs.map((b) => [b.id, b.label])).toEqual([[own.businessId, "Pat Plumbing"]]);
      const opened = (await openAccountInbox(session, loc, {}, tx))!;
      const [row] = await tx.select().from(s.ownerSessions).where(eq(s.ownerSessions.accountId, own.accountId));
      expect(opened).toBeTruthy();
      expect(await inboxContext({ sessionId: row.id, locationId: loc }, tx)).toEqual({
        label: "Pat Plumbing",
        locationName: "Main",
        fromAccount: true,
        accountId: own.accountId,
        businessId: own.businessId,
      });
    });
  });
});

describe("settings and the business switcher", () => {
  it("shows Settings only for a business on the account, and the login's email", async () => {
    const o = await owner("settings", "Pat Plumbing");
    const stranger = await business("Stranger Co", `stranger9${DOMAIN}`);
    const page = await (await settings.GET(get(o.cookie, "/account/settings"))).text(); // the only business
    expect(page).toContain("<h1>Business</h1>");
    expect(page).toContain("<dd>Pat Plumbing</dd>");
    const login = await (
      await settings.GET(get(o.cookie, `/account/settings?business=${o.businessId}&section=login`))
    ).text();
    expect(login).toContain(`settings${DOMAIN}`);
    expect(login).toContain('action="/account/reset"');
    for (const id of [stranger, "not-a-uuid"]) {
      const res = await settings.GET(get(o.cookie, `/account/settings?business=${id}`));
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("Stranger Co");
    }
    expect((await settings.GET(get(undefined, "/account/settings"))).headers.get("location")).toBe("/account/sign-in");
  });

  it("asks a login with several businesses to pick one first", async () => {
    const o = await owner("pickfirst");
    const second = await business("Acme Heating", `acme9${DOMAIN}`);
    await linkBusinessToAccount(o.accountId, second, AUTH);
    expect((await settings.GET(get(o.cookie, "/account/settings"))).headers.get("location")).toBe("/account");
  });

  it("lists the login's businesses and locations in the inbox switcher, with waiting counts, and no one else's", async () => {
    const o = await owner("switch", "Pat Plumbing");
    const here = await location(o.businessId, "Main");
    const second = await business("Acme Heating", `acme8${DOMAIN}`);
    await linkBusinessToAccount(o.accountId, second, AUTH);
    const north = await location(second, "North");
    const stranger = await business("Stranger Co", `stranger8${DOMAIN}`);
    const theirs = await location(stranger, "Theirs");
    const [r] = await db
      .insert(s.reviews)
      .values({ locationId: north, googleReviewId: `sw-${north}`, rating: 5, text: "Fine", reviewerName: "Sam" })
      .returning();
    await db.insert(s.replyDrafts).values({
      reviewId: r.id,
      locationId: north,
      draftText: "Thanks",
      status: "awaiting_owner",
      model: "m",
      promptVersion: 1,
    });

    const page = await (await inbox.GET(get(await openInboxFor(o.cookie, here)))).text();
    const menu = page.slice(page.indexOf('<details class="switcher">'), page.indexOf("</details>"));
    expect(menu).toContain('aria-current="true"><span class="switcher-name">Main</span>');
    expect(menu).toContain(`action="/account/inbox/${north}"`);
    expect(menu).toContain('<span class="switcher-name">North</span><span class="badge">1</span>');
    expect(menu).toContain("Acme Heating");
    expect(menu).not.toContain(theirs);
    expect(menu).not.toContain("Stranger Co");
  });
});

describe("escaping", () => {
  it("renders a nickname with markup as text on every owner page", async () => {
    const o = await owner("xss");
    const loc = await location(o.businessId, "Main");
    await location(o.businessId, "Second");
    expect(
      (await nickname.POST(post({ nickname: `<b>"x'&` }, { cookie: o.cookie }), ctx("businessId", o.businessId)))
        .status,
    ).toBe(303);
    const esc = "&lt;b&gt;&quot;x&#39;&amp;";
    const page = await (await home.GET(get(o.cookie))).text();
    expect(page).not.toContain("<b>");
    expect(page).toContain(`<title>${esc}</title>`);
    const settingsPage = await (await settings.GET(get(o.cookie, "/account/settings"))).text();
    expect(settingsPage).not.toContain("<b>");
    expect(settingsPage).toContain(`value="${esc}"`);
    const inboxPage = await (await inbox.GET(get(await openInboxFor(o.cookie, loc)))).text();
    expect(inboxPage).toContain(`${esc} · Main`);
    expect(inboxPage).not.toContain("<b>");
  });
});
