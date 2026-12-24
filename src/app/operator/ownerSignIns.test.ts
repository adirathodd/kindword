// The operator signs everyone out of a business (SPEC Security: "the operator can revoke them"; Sign-out scope), through
// the real route handlers and the library, against the Postgres in DATABASE_URL. Fake data only.
import { and, eq, inArray, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccountSession, openInbox, verifyEmail } from "../../accounts/accounts";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { createSignInLink, getOwnerSession, newSecret, redeemSignInToken, sha256 } from "../../inbox/auth";
import { endOwnerSignIns, ownerSignIns } from "../../operator/ownerSignIns";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as business from "./businesses/[id]/route";
import * as signIns from "./businesses/[id]/sign-ins/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-signins@operator.example.test";
const PW = "operator owner sign-ins test password";
const TOTP = generateTotpSecret();
const RUN = crypto.randomUUID().slice(0, 8);
const NAME = `Sign-ins Test ${RUN}`;
const SESSION = { sessionId: "00000000-0000-4000-8000-000000000009" };
const DAY = 24 * 60 * 60 * 1000;
const IP = `10.9.${Math.floor(Math.random() * 250)}`;
let ip = 0;
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 1500; // clear of the other operator test files' steps
let n = 0;

const ctx = (id: string) => ({ params: Promise.resolve({ id }) }) as unknown as RouteContext<never>;
const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
      "x-real-ip": `${IP}.${ip}`,
      ...headers,
    },
    body: new URLSearchParams(fields),
  });
const page = async (cookie: string, id: string) =>
  (await business.GET(new Request(`${BASE}/operator/x`, { headers: { cookie } }), ctx(id))).text();

async function operator() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

async function makeBusiness(status: (typeof s.businessStatus.enumValues)[number] = "live", locs = 1) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: NAME, vertical: "hvac", status, ownerEmail: `owner-${RUN}-${++n}@example.test` })
    .returning();
  const rows = await db
    .insert(s.locations)
    .values(
      Array.from({ length: locs }, (_, i) => ({
        businessId: b.id,
        name: `Location ${i}`,
        timezone: "America/New_York",
        reviewLink: "https://g.page/r/t",
      })),
    )
    .returning();
  return { id: b.id, locs: rows.map((l) => l.id) };
}
async function makeLogin(businessId: string, linked: string[] = []) {
  const email = `login-${RUN}-${++n}@example.test`;
  const [a] = await db
    .insert(s.ownerAccounts)
    .values({
      businessId,
      name: "Pat Example",
      email,
      normalizedEmail: email,
      passwordHash: "x",
      termsVersion: "t",
      termsAcceptedAt: new Date(),
      emailVerifiedAt: new Date(),
    })
    .returning();
  for (const id of linked)
    await db.insert(s.accountBusinesses).values({ accountId: a.id, businessId: id, authorizationRef: "agreement-1" });
  return a.id;
}
async function accountSession(accountId: string, expiresAt = new Date(Date.now() + 30 * DAY)) {
  const secret = newSecret();
  await db.insert(s.accountSessions).values({ accountId, sessionTokenHash: sha256(secret), expiresAt });
  return secret;
}
const link = async (loc: string) => (await createSignInLink(loc, { baseUrl: BASE })).url.split("/").pop()!;
const emailed = async (loc: string) => (await redeemSignInToken(await link(loc)))!;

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

describe("Sign everyone out (route)", () => {
  it("ends every inbox session, unused link and login session, and says so", async () => {
    const cookie = await operator();
    const b = await makeBusiness("live", 2);
    const login = await makeLogin(b.id);
    const account = await accountSession(login);
    const a = (await getAccountSession(account))!;
    const viaEmail = await emailed(b.locs[0]);
    const viaAccount = (await openInbox(a, b.locs[1]))!;
    const unused = await link(b.locs[1]);

    const before = await page(cookie, b.id);
    expect(before).toContain("Open now: 2 open inboxes, 1 owner login session, 1 unused emailed link.");
    expect(before).toContain(`action="/operator/businesses/${b.id}/sign-ins"`);

    const res = await signIns.POST(post({}, { cookie }), ctx(b.id));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/operator/businesses/${b.id}?saved=signed-out`);
    expect(await getOwnerSession(viaEmail.secret)).toBeNull();
    expect(await getOwnerSession(viaAccount.secret)).toBeNull();
    expect(await redeemSignInToken(unused)).toBeNull();
    expect(await getAccountSession(account)).toBeNull();

    const after = await page(cookie, b.id);
    expect(after).toContain("No one is signed in for this business.");
    expect(after).not.toContain("/sign-ins");

    // A second submit is harmless, and the owner can sign in again.
    expect((await signIns.POST(post({}, { cookie }), ctx(b.id))).status).toBe(303);
    expect(await getOwnerSession((await emailed(b.locs[0])).secret)).not.toBeNull();
    expect(await getAccountSession(await accountSession(login))).not.toBeNull();
  });

  it("works on an offboarded business", async () => {
    const cookie = await operator();
    const b = await makeBusiness("offboarded");
    const inbox = await emailed(b.locs[0]);
    const shown = await page(cookie, b.id);
    expect(shown).toContain("Open now: 1 open inbox.");
    expect(shown).toContain("emailed sign-in links are not sent for an offboarded business");
    expect((await signIns.POST(post({}, { cookie }), ctx(b.id))).status).toBe(303);
    expect(await getOwnerSession(inbox.secret)).toBeNull();
  });

  it("needs a signed-in operator and a same-origin post, and 404s for an unknown business", async () => {
    const b = await makeBusiness();
    const inbox = await emailed(b.locs[0]);
    const out = await signIns.POST(post({}), ctx(b.id));
    expect(out.headers.get("location")).toBe("/operator/sign-in");
    const cookie = await operator();
    const foreign = await signIns.POST(post({}, { cookie, origin: "https://evil.example.test" }), ctx(b.id));
    expect(foreign.status).toBe(403);
    expect(await getOwnerSession(inbox.secret)).not.toBeNull();
    for (const id of ["nope", crypto.randomUUID()])
      expect((await signIns.POST(post({}, { cookie }), ctx(id))).status).toBe(404);
  });
});

describe("endOwnerSignIns", () => {
  it("reaches logins linked to the business, and leaves other businesses' inboxes and logins alone", async () => {
    const other = await makeBusiness();
    const b = await makeBusiness("onboarding");
    const login = await makeLogin(other.id, [b.id]); // signed up with other, linked to b
    const stranger = await makeLogin((await makeBusiness()).id, [other.id]); // reaches other, not b
    const account = await accountSession(login);
    const strangerAccount = await accountSession(stranger);
    const a = (await getAccountSession(account))!;
    const here = (await openInbox(a, b.locs[0]))!;
    const there = (await openInbox(a, other.locs[0]))!;

    expect(await ownerSignIns(b.id)).toEqual({ inboxes: 1, links: 0, accounts: 1 });
    expect(await endOwnerSignIns(SESSION, b.id)).toEqual({ ended: 2 });
    expect(await getOwnerSession(here.secret)).toBeNull();
    expect(await getAccountSession(account)).toBeNull();
    expect(await getOwnerSession(there.secret)).not.toBeNull();
    expect(await getAccountSession(strangerAccount)).not.toBeNull();
    expect(await ownerSignIns(b.id)).toEqual({ inboxes: 0, links: 0, accounts: 0 });
  });

  it("ends unused confirm-your-email and password-reset links, which would sign their holder in", async () => {
    const b = await makeBusiness();
    const login = await makeLogin(b.id);
    const token = newSecret();
    const expiresAt = new Date(Date.now() + DAY);
    await db.insert(s.accountTokens).values([
      { accountId: login, purpose: "verify_email", tokenHash: sha256(token), expiresAt },
      { accountId: login, purpose: "reset_password", tokenHash: sha256(newSecret()), expiresAt },
    ]);
    expect(await ownerSignIns(b.id)).toEqual({ inboxes: 0, links: 2, accounts: 0 });
    expect(await endOwnerSignIns(SESSION, b.id)).toEqual({ ended: 2 });
    expect(await verifyEmail(token)).toBeNull();
    expect(await ownerSignIns(b.id)).toEqual({ inboxes: 0, links: 0, accounts: 0 });
  });

  it("leaves no inbox open when one is being opened from the account at the same moment", async () => {
    const b = await makeBusiness();
    const login = await makeLogin(b.id);
    for (let i = 0; i < 15; i++) {
      const a = (await getAccountSession(await accountSession(login)))!;
      await Promise.all([openInbox(a, b.locs[0]), endOwnerSignIns(SESSION, b.id)]);
      expect(await ownerSignIns(b.id)).toEqual({ inboxes: 0, links: 0, accounts: 0 });
      expect(await openInbox(a, b.locs[0])).toBeNull(); // an ended account session opens nothing
    }
  });

  it("does not count or touch what has already expired", async () => {
    const b = await makeBusiness();
    await emailed(b.locs[0]);
    await link(b.locs[0]);
    await accountSession(await makeLogin(b.id));
    const later = new Date(Date.now() + 31 * DAY);
    expect(await ownerSignIns(b.id, { now: later })).toEqual({ inboxes: 0, links: 0, accounts: 0 });
    expect(await endOwnerSignIns(SESSION, b.id, { now: later })).toEqual({ ended: 0 });
    expect(await ownerSignIns(b.id)).toEqual({ inboxes: 1, links: 1, accounts: 1 });
  });

  it("writes one IDs-only audit row per session ended, naming the operator session", async () => {
    const b = await makeBusiness();
    const login = await makeLogin(b.id);
    await accountSession(login);
    const inbox = await emailed(b.locs[0]);
    const now = new Date();
    await endOwnerSignIns(SESSION, b.id, { now });
    const [acct] = await db.select().from(s.accountSessions).where(eq(s.accountSessions.accountId, login));
    const rows = await db
      .select()
      .from(s.auditLog)
      .where(and(inArray(s.auditLog.entityId, [inbox.session.sessionId, acct.id]), eq(s.auditLog.action, "revoked")));
    const actor = `operator_session:${SESSION.sessionId}`;
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.entity === "owner_session")).toMatchObject({ locationId: b.locs[0], actor, at: now });
    expect(rows.find((r) => r.entity === "account_session")).toMatchObject({
      entityId: acct.id,
      actor,
      detail: `account=${login},business=${b.id}`,
      at: now,
    });
    expect(JSON.stringify(rows)).not.toContain("@");
  });
});
