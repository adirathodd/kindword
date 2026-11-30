// D-18: linking a further business to a login needs an authorization reference, stored with the link, in the
// function and in the database (migration 0022). Against the Postgres in DATABASE_URL. Fake data only: logins are
// inserted directly with a placeholder password hash, and every reference is made up.
import { and, eq, like, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { AUTHORIZATION_REF_MAX, cleanAuthorizationRef, linkBusinessToAccount, setNickname } from "./accounts";

const DOMAIN = "@d18.example.test";
let n = 0;

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterEach(() => db.delete(s.businesses).where(like(s.businesses.ownerEmail, `%${DOMAIN}`)));
afterAll(() => db.$client.end());

async function business(status: "onboarding" | "live" = "onboarding") {
  const [b] = await db
    .insert(s.businesses)
    .values({
      name: `D18 Co ${n}`,
      vertical: "home_services",
      ownerName: "Pat",
      ownerEmail: `b${n++}${DOMAIN}`,
      status,
    })
    .returning({ id: s.businesses.id });
  return b.id;
}

// A login with its own sign-up business and the sign-up link row (no reference, as sign-up writes it).
async function login() {
  const businessId = await business();
  const email = `owner${n++}${DOMAIN}`;
  const [a] = await db
    .insert(s.ownerAccounts)
    .values({
      businessId,
      name: "Pat Owner",
      email,
      normalizedEmail: email,
      passwordHash: "not-a-real-hash",
      termsVersion: "test",
      termsAcceptedAt: new Date(),
    })
    .returning({ id: s.ownerAccounts.id });
  await db.insert(s.accountBusinesses).values({ accountId: a.id, businessId });
  return { accountId: a.id, businessId };
}

const row = async (accountId: string, businessId: string) =>
  (
    await db
      .select()
      .from(s.accountBusinesses)
      .where(and(eq(s.accountBusinesses.accountId, accountId), eq(s.accountBusinesses.businessId, businessId)))
  )[0];

// Drizzle wraps the driver error; the Postgres error is the cause.
const pgError = async (p: Promise<unknown>) => {
  const e = (await p.then(
    () => null,
    (err: unknown) => err,
  )) as { cause?: { code?: string; constraint?: string } } | null;
  return e?.cause ?? e;
};

describe("cleanAuthorizationRef", () => {
  it("trims and accepts plain text up to the limit", () => {
    expect(cleanAuthorizationRef("  DOC-2026-0042  ")).toBe("DOC-2026-0042");
    expect(cleanAuthorizationRef("x".repeat(AUTHORIZATION_REF_MAX))).toBe("x".repeat(AUTHORIZATION_REF_MAX));
  });

  it("refuses empty, too long, control or invisible characters, and non-strings", () => {
    for (const bad of [
      "",
      "   ",
      "x".repeat(AUTHORIZATION_REF_MAX + 1),
      "DOC\n1",
      "DOC\u00001",
      "DOC\u202e1",
      "A\u200bB",
    ])
      expect(cleanAuthorizationRef(bad)).toBeNull();
    expect(cleanAuthorizationRef(undefined)).toBeNull();
    expect(cleanAuthorizationRef(42)).toBeNull();
  });
});

describe("linkBusinessToAccount needs an authorization reference (D-18)", () => {
  it("stores the trimmed reference with the link and audits only that one was recorded", async () => {
    const o = await login();
    const second = await business();
    expect(await linkBusinessToAccount(o.accountId, second, { authorizationRef: "  DOC-2026-0042 " })).toEqual({
      ok: true,
      alreadyLinked: false,
    });
    expect(await row(o.accountId, second)).toMatchObject({ authorizationRef: "DOC-2026-0042", nickname: null });
    const audits = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.entityId, o.accountId), eq(s.auditLog.action, "business_linked")));
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toBe(`business=${second} authorization_ref=recorded`);
    expect(audits[0].detail).not.toContain("DOC-2026-0042");

    // Already linked: a no-op that keeps the first reference.
    expect(await linkBusinessToAccount(o.accountId, second, { authorizationRef: "DOC-OTHER" })).toEqual({
      ok: true,
      alreadyLinked: true,
    });
    expect((await row(o.accountId, second)).authorizationRef).toBe("DOC-2026-0042");
  });

  it("refuses a missing or malformed reference before linking anything", async () => {
    const o = await login();
    const second = await business();
    for (const bad of ["", "  ", "DOC\n1", "DOC\u202e1", "x".repeat(AUTHORIZATION_REF_MAX + 1)])
      expect(await linkBusinessToAccount(o.accountId, second, { authorizationRef: bad })).toEqual({
        ok: false,
        reason: "bad_authorization_ref",
      });
    expect(await linkBusinessToAccount(o.accountId, second, {} as unknown as { authorizationRef: string })).toEqual({
      ok: false,
      reason: "bad_authorization_ref",
    });
    expect(await row(o.accountId, second)).toBeUndefined();
    const audits = await db
      .select()
      .from(s.auditLog)
      .where(and(eq(s.auditLog.entityId, o.accountId), eq(s.auditLog.action, "business_linked")));
    expect(audits).toHaveLength(0);
  });
});

describe("the database enforces the reference (migration 0022)", () => {
  it("refuses a link row for a further business without a reference", async () => {
    const o = await login();
    const second = await business();
    const e = await pgError(db.insert(s.accountBusinesses).values({ accountId: o.accountId, businessId: second }));
    expect(e).toMatchObject({ code: "23514", constraint: "account_businesses_authorization_ref" });
    expect(await row(o.accountId, second)).toBeUndefined();
  });

  it("lets the login's own sign-up business have none, and refuses clearing a further business's reference", async () => {
    const o = await login();
    expect((await row(o.accountId, o.businessId)).authorizationRef).toBeNull();
    const second = await business();
    await db
      .insert(s.accountBusinesses)
      .values({ accountId: o.accountId, businessId: second, authorizationRef: "D-1" });
    const e = await pgError(
      db
        .update(s.accountBusinesses)
        .set({ authorizationRef: null })
        .where(and(eq(s.accountBusinesses.accountId, o.accountId), eq(s.accountBusinesses.businessId, second))),
    );
    expect(e).toMatchObject({ code: "23514", constraint: "account_businesses_authorization_ref" });
    expect((await row(o.accountId, second)).authorizationRef).toBe("D-1");
  });

  it("checks the text: trimmed, 1 to 200 characters, no control characters", async () => {
    const o = await login();
    for (const bad of [" D-1", "", "D\n1", "x".repeat(201)]) {
      const second = await business();
      const e = await pgError(
        db.insert(s.accountBusinesses).values({ accountId: o.accountId, businessId: second, authorizationRef: bad }),
      );
      expect(e).toMatchObject({ code: "23514", constraint: "authorization_ref_plain_text" });
    }
  });

  it("setting a nickname on a linked further business still works (the upsert's update path)", async () => {
    const o = await login();
    const second = await business();
    await linkBusinessToAccount(o.accountId, second, { authorizationRef: "DOC-7" });
    const session = { sessionId: crypto.randomUUID(), accountId: o.accountId, businessId: o.businessId };
    expect(await setNickname(session, second, "North")).toEqual({ ok: true, nickname: "North" });
    expect(await setNickname(session, o.businessId, "Home")).toEqual({ ok: true, nickname: "Home" });
    expect(await row(o.accountId, second)).toMatchObject({ nickname: "North", authorizationRef: "DOC-7" });
  });

  it("a link row from before 0022 without a reference is not re-checked when only its nickname changes", async () => {
    const o = await login();
    const second = await business();
    // Simulate a pre-0022 row: write it with the trigger off for this transaction only.
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.insert(s.accountBusinesses).values({ accountId: o.accountId, businessId: second });
    });
    const session = { sessionId: crypto.randomUUID(), accountId: o.accountId, businessId: o.businessId };
    expect(await setNickname(session, second, "Legacy")).toEqual({ ok: true, nickname: "Legacy" });
  });
});
