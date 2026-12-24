// Runs against the Postgres in DATABASE_URL. Fake data only: example.test emails, 555-01xx numbers.
import { createHash, randomBytes } from "node:crypto";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getAccountSession, linkedBusinessIds } from "../accounts/accounts";
import { db } from "../db/client";
import * as s from "../db/schema";
import { purgeOffboardedBusinesses } from "./businesses";
import { MAX_CONSECUTIVE_FAILURES, RetentionPurgeIncompleteError } from "./incomplete";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY);
const RUN = crypto.randomUUID().slice(0, 8); // platform-wide opt-outs outlive the test businesses

const businessIds: string[] = [];
let n = 0;

async function business(status: "onboarding" | "live" | "offboarded" = "live", offboardedAt?: Date) {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: `Offboard Test Roofing ${++n}`, vertical: "roofing", status, offboardedAt })
    .returning();
  businessIds.push(b.id);
  return b;
}
const get = async (id: string) => (await db.select().from(s.businesses).where(eq(s.businesses.id, id)))[0];

// A business with one of everything that hangs off it.
async function fullBusiness(offboardedDaysAgo: number) {
  const b = await business("offboarded", daysAgo(offboardedDaysAgo));
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Main", timezone: "America/New_York", reviewLink: "https://g.page/r/test" })
    .returning();
  const [att] = await db
    .insert(s.consentAttestations)
    .values({ businessId: b.id, signedAt: daysAgo(90), documentRef: "attest.pdf", listDescription: "estimates" })
    .returning();
  const phone = `+1201555${String(100 + n).padStart(4, "0")}`;
  const email = `offboard-${RUN}-${n}@example.test`;
  const [c] = await db
    .insert(s.customers)
    .values({
      locationId: l.id,
      businessId: b.id,
      name: "Pat Example",
      phone,
      normalizedPhone: phone,
      email,
      normalizedEmail: email,
      consentMethod: "signed_estimate",
      consentWordingVersion: "v1",
      consentAt: daysAgo(60),
      consentEvidenceRef: "estimate.pdf",
      attestationId: att.id,
    })
    .returning();
  const [v] = await db
    .insert(s.visits)
    .values({ customerId: c.id, locationId: l.id, visitAt: daysAgo(50), source: "csv", externalVisitId: `v-${n}` })
    .returning();
  await db
    .insert(s.reviewRequests)
    .values({ visitId: v.id, scheduledFor: daysAgo(50), channel: "sms", attempt: 1, status: "sent" });
  const [r] = await db
    .insert(s.reviews)
    .values({ locationId: l.id, googleReviewId: `offboard-${RUN}-${n}`, rating: 5, text: "Great roof." })
    .returning();
  await db
    .insert(s.replyDrafts)
    .values({ reviewId: r.id, locationId: l.id, draftText: "Thank you.", model: "test", promptVersion: 1 });
  await db.insert(s.ownerSessions).values({
    locationId: l.id,
    ownerEmail: "owner@example.test",
    loginTokenHash: `offboard-${RUN}-${n}`,
    tokenExpiresAt: NOW,
  });
  await db.insert(s.oauthTokens).values({
    locationId: l.id,
    encryptedRefreshToken: "not-a-real-token",
    scopes: ["https://www.googleapis.com/auth/business.manage"],
  });
  await db.insert(s.sheetSources).values({ locationId: l.id, sheetId: "fake-sheet" });
  await db.insert(s.smsOptIns).values({
    locationId: l.id,
    businessId: b.id,
    normalizedPhone: phone,
    consentWordingVersion: "v1",
    consentAt: daysAgo(60),
  });
  await db.insert(s.ownerAccounts).values({
    businessId: b.id,
    name: "Owner",
    email: `owner-${RUN}-${n}@example.test`,
    normalizedEmail: `owner-${RUN}-${n}@example.test`,
    passwordHash: "not-a-real-hash",
    termsVersion: "test",
    termsAcceptedAt: daysAgo(90),
  });
  await db.insert(s.suppressionList).values([
    { locationId: l.id, channel: "sms", address: phone, source: "test" },
    { locationId: null, channel: "email", address: email, source: `offboard-${RUN}` },
  ]);
  return { businessId: b.id, locationId: l.id, customerId: c.id, reviewId: r.id, email };
}

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  await db.delete(s.suppressionList).where(like(s.suppressionList.source, `offboard-${RUN}`));
  if (businessIds.length) {
    await db.delete(s.offboardedOptOuts).where(inArray(s.offboardedOptOuts.businessId, businessIds));
    await db.delete(s.offboardedAttestations).where(inArray(s.offboardedAttestations.businessId, businessIds));
  }
  const left = businessIds.length
    ? await db.select({ id: s.businesses.id }).from(s.businesses).where(inArray(s.businesses.id, businessIds))
    : [];
  if (left.length)
    await db.delete(s.businesses).where(
      inArray(
        s.businesses.id,
        left.map((b) => b.id),
      ),
    );
  await db.$client.end();
});

describe("offboarded_at trigger", () => {
  it("stamps the time when a business becomes offboarded and clears it when it leaves", async () => {
    const b = await business("live");
    expect((await get(b.id)).offboardedAt).toBeNull();

    const before = Date.now();
    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, b.id));
    const stamped = (await get(b.id)).offboardedAt!;
    expect(stamped).toBeInstanceOf(Date);
    expect(Math.abs(stamped.getTime() - before)).toBeLessThan(60_000);

    // Another update while offboarded keeps the original time.
    await db.update(s.businesses).set({ name: "Renamed" }).where(eq(s.businesses.id, b.id));
    expect((await get(b.id)).offboardedAt).toEqual(stamped);

    await db.update(s.businesses).set({ status: "live" }).where(eq(s.businesses.id, b.id));
    expect((await get(b.id)).offboardedAt).toBeNull();
  });

  it("stamps an insert straight into offboarded, and never sets the time for other statuses", async () => {
    const off = await business("offboarded");
    expect((await get(off.id)).offboardedAt).toBeInstanceOf(Date);
    const live = await business("live", daysAgo(5)); // a stray value is cleared
    expect((await get(live.id)).offboardedAt).toBeNull();
  });
});

// FR-25 helpers: a login inserted directly (no password hashing), its links, sessions and a location with an inbox.
async function login(businessId: string) {
  const email = `login-${RUN}-${++n}@example.test`;
  const [a] = await db
    .insert(s.ownerAccounts)
    .values({
      businessId,
      name: "Owner",
      email,
      normalizedEmail: email,
      passwordHash: "not-a-real-hash",
      termsVersion: "test",
      termsAcceptedAt: daysAgo(90),
    })
    .returning();
  await link(a.id, businessId, daysAgo(90)); // signUp writes this row too
  return a.id;
}
// A further business needs an authorization reference (D-18, migration 0023); the sign-up row may carry one too.
const link = (accountId: string, businessId: string, createdAt: Date) =>
  db
    .insert(s.accountBusinesses)
    .values({ accountId, businessId, createdAt, authorizationRef: "authorization-test.pdf" });
async function accountSession(accountId: string) {
  const secret = randomBytes(32).toString("base64url");
  await db.insert(s.accountSessions).values({
    accountId,
    sessionTokenHash: createHash("sha256").update(secret).digest("hex"),
    expiresAt: new Date(NOW.getTime() + DAY),
  });
  return secret;
}
async function inbox(businessId: string, accountId: string) {
  const [l] = await db
    .insert(s.locations)
    .values({ businessId, name: "Main", timezone: "America/New_York", reviewLink: "https://g.page/r/test" })
    .returning();
  await db.insert(s.ownerSessions).values({
    locationId: l.id,
    ownerEmail: "owner@example.test",
    loginTokenHash: `inbox-${RUN}-${++n}`,
    tokenExpiresAt: NOW,
    accountId,
  });
  return l.id;
}
const account = async (id: string) => (await db.select().from(s.ownerAccounts).where(eq(s.ownerAccounts.id, id)))[0];
const accountAudits = (id: string) =>
  db
    .select({ action: s.auditLog.action, actor: s.auditLog.actor, detail: s.auditLog.detail })
    .from(s.auditLog)
    .where(and(eq(s.auditLog.entity, "owner_account"), eq(s.auditLog.entityId, id)));

describe("purgeOffboardedBusinesses: a login on the deleted business (FR-25, owner 2026-11-30)", () => {
  it("moves the login to its oldest other linked business, keeping its links and sessions there", async () => {
    const gone = await business("offboarded", daysAgo(40));
    const older = await business("live");
    const newer = await business("live");
    const a = await login(gone.id);
    await link(a, newer.id, daysAgo(5));
    await link(a, older.id, daysAgo(20));
    const secret = await accountSession(a);
    const goneLoc = await inbox(gone.id, a);
    const keptLoc = await inbox(older.id, a);

    await purgeOffboardedBusinesses({ now: NOW });

    expect(await get(gone.id)).toBeUndefined();
    expect((await account(a)).businessId).toBe(older.id);
    expect(await linkedBusinessIds(a)).toEqual(new Set([older.id, newer.id]));
    expect(await getAccountSession(secret)).toMatchObject({ accountId: a, businessId: older.id });
    expect(await db.select().from(s.ownerSessions).where(eq(s.ownerSessions.locationId, goneLoc))).toHaveLength(0);
    expect(await db.select().from(s.ownerSessions).where(eq(s.ownerSessions.locationId, keptLoc))).toHaveLength(1);
    expect(await accountAudits(a)).toEqual([
      { action: "sign_up_business_moved", actor: "system:retention", detail: `from=${gone.id} to=${older.id}` },
    ]);

    // A retry or the next run finds nothing more to do.
    await purgeOffboardedBusinesses({ now: NOW });
    expect((await account(a)).businessId).toBe(older.id);
    expect(await accountAudits(a)).toHaveLength(1);
  });

  it("prefers a business that is not offboarded, and never picks one this purge deletes or another login's", async () => {
    const gone = await business("offboarded", daysAgo(40));
    const alsoDue = await business("offboarded", daysAgo(35));
    const leaving = await business("offboarded", daysAgo(3)); // offboarded, not yet due
    const taken = await business("live");
    const live = await business("onboarding");
    await login(taken.id); // another login signed up with it
    const a = await login(gone.id);
    await link(a, alsoDue.id, daysAgo(80));
    await link(a, taken.id, daysAgo(70));
    await link(a, leaving.id, daysAgo(60));
    await link(a, live.id, daysAgo(1));

    await purgeOffboardedBusinesses({ now: NOW });
    expect((await account(a)).businessId).toBe(live.id);
    expect(await linkedBusinessIds(a)).toEqual(new Set([taken.id, leaving.id, live.id]));
  });

  it("moves to an offboarded business not yet due when that is the only one left", async () => {
    const gone = await business("offboarded", daysAgo(40));
    const leaving = await business("offboarded", daysAgo(3));
    const a = await login(gone.id);
    await link(a, leaving.id, daysAgo(10));

    await purgeOffboardedBusinesses({ now: NOW });
    expect((await account(a)).businessId).toBe(leaving.id);
    expect(await get(leaving.id)).toBeDefined();
  });

  it("deletes a login with no other business it can move to, with its sessions, and audits it by ID", async () => {
    const gone = await business("offboarded", daysAgo(40));
    const alsoDue = await business("offboarded", daysAgo(50));
    const taken = await business("live");
    await login(taken.id);
    const a = await login(gone.id);
    await link(a, alsoDue.id, daysAgo(30));
    await link(a, taken.id, daysAgo(30));
    await accountSession(a);

    await purgeOffboardedBusinesses({ now: NOW });
    expect(await account(a)).toBeUndefined();
    expect(await db.select().from(s.accountSessions).where(eq(s.accountSessions.accountId, a))).toHaveLength(0);
    expect(await db.select().from(s.accountBusinesses).where(eq(s.accountBusinesses.accountId, a))).toHaveLength(0);
    expect(await get(taken.id)).toBeDefined();
    expect(await accountAudits(a)).toEqual([
      {
        action: "purged",
        actor: "system:retention",
        detail: `reason=sign_up_business_purged business=${gone.id}`,
      },
    ]);
  });

  it("rolls the move back with a failed delete, and moves the login on the retry", async () => {
    const gone = await business("offboarded", daysAgo(40));
    const other = await business("live");
    const a = await login(gone.id);
    await link(a, other.id, daysAgo(10));
    const fn = `test_block_move_${RUN}`;
    await db.execute(
      sql.raw(`create function ${fn}() returns trigger language plpgsql as $$ begin
        if old.id = '${gone.id}' then raise exception 'blocked'; end if;
        return old; end $$;
        create trigger ${fn} before delete on businesses for each row execute function ${fn}();`),
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(purgeOffboardedBusinesses({ now: NOW })).rejects.toBeInstanceOf(RetentionPurgeIncompleteError);
      expect((await account(a)).businessId).toBe(gone.id);
      expect(await accountAudits(a)).toHaveLength(0);
    } finally {
      errors.mockRestore();
      await db.execute(sql.raw(`drop trigger if exists ${fn} on businesses; drop function if exists ${fn}();`));
    }
    await purgeOffboardedBusinesses({ now: NOW });
    expect((await account(a)).businessId).toBe(other.id);
    expect(await accountAudits(a)).toHaveLength(1);
  });
});

describe("purgeOffboardedBusinesses", () => {
  it("deletes everything for a business offboarded 29 days ago or more, keeping platform-wide opt-outs", async () => {
    const f = await fullBusiness(29);
    const r = await purgeOffboardedBusinesses({ now: NOW });
    expect(r.businesses).toBeGreaterThanOrEqual(1);

    expect(await get(f.businessId)).toBeUndefined();
    const count = async (rows: Promise<unknown[]>) => (await rows).length;
    expect(await count(db.select().from(s.locations).where(eq(s.locations.businessId, f.businessId)))).toBe(0);
    expect(await count(db.select().from(s.customers).where(eq(s.customers.id, f.customerId)))).toBe(0);
    expect(await count(db.select().from(s.reviews).where(eq(s.reviews.id, f.reviewId)))).toBe(0);
    expect(await count(db.select().from(s.replyDrafts).where(eq(s.replyDrafts.locationId, f.locationId)))).toBe(0);
    expect(await count(db.select().from(s.ownerSessions).where(eq(s.ownerSessions.locationId, f.locationId)))).toBe(0);
    expect(await count(db.select().from(s.oauthTokens).where(eq(s.oauthTokens.locationId, f.locationId)))).toBe(0);
    expect(await count(db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, f.locationId)))).toBe(0);
    expect(await count(db.select().from(s.smsOptIns).where(eq(s.smsOptIns.businessId, f.businessId)))).toBe(0);
    expect(await count(db.select().from(s.ownerAccounts).where(eq(s.ownerAccounts.businessId, f.businessId)))).toBe(0);
    expect(
      await count(db.select().from(s.consentAttestations).where(eq(s.consentAttestations.businessId, f.businessId))),
    ).toBe(0);
    expect(await count(db.select().from(s.suppressionList).where(eq(s.suppressionList.locationId, f.locationId)))).toBe(
      0,
    );
    // Its own opt-out and attestation outlive it (O-158-3), with who they were for.
    const [optOut, ...moreOptOuts] = await db
      .select()
      .from(s.offboardedOptOuts)
      .where(eq(s.offboardedOptOuts.businessId, f.businessId));
    expect(moreOptOuts).toEqual([]); // not the platform-wide one
    expect(optOut).toMatchObject({
      locationId: f.locationId,
      channel: "sms",
      source: "test",
      offboardedAt: daysAgo(29),
    });
    expect(optOut.address).toMatch(/^\+1201555/);
    expect(optOut.businessName).toMatch(/^Offboard Test Roofing/);
    const attestations = await db
      .select()
      .from(s.offboardedAttestations)
      .where(eq(s.offboardedAttestations.businessId, f.businessId));
    expect(attestations).toEqual([
      expect.objectContaining({ documentRef: "attest.pdf", signedAt: daysAgo(90), offboardedAt: daysAgo(29) }),
    ]);
    // The platform-wide opt-out for this customer's email still blocks every other business.
    expect(await count(db.select().from(s.suppressionList).where(eq(s.suppressionList.address, f.email)))).toBe(1);

    const audits = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, f.businessId));
    expect(audits).toEqual([
      expect.objectContaining({
        entity: "business",
        action: "purged",
        actor: "system:retention",
        detail: "reason=offboarded_30d",
      }),
    ]);
  });

  it("keeps a business offboarded less than 29 days ago, and live or onboarding businesses", async () => {
    const recent = await fullBusiness(27);
    const live = await business("live");
    const onboarding = await business("onboarding");
    await purgeOffboardedBusinesses({ now: NOW });
    expect(await get(recent.businessId)).toBeDefined();
    expect(await get(live.id)).toBeDefined();
    expect(await get(onboarding.id)).toBeDefined();
  });

  it("keeps a business switched back to live before the deadline, even if it was offboarded long ago", async () => {
    const b = await business("offboarded", daysAgo(40));
    await db.update(s.businesses).set({ status: "live" }).where(eq(s.businesses.id, b.id));
    await purgeOffboardedBusinesses({ now: NOW });
    expect(await get(b.id)).toBeDefined();
  });

  it("is idempotent: a second run deletes nothing more and writes no second audit row", async () => {
    const b = await business("offboarded", daysAgo(45));
    await purgeOffboardedBusinesses({ now: NOW });
    const again = await purgeOffboardedBusinesses({ now: NOW });
    expect(again.businesses).toBe(0);
    expect(await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, b.id))).toHaveLength(1);
  });

  // Audit O-59-1: one business whose delete fails must not keep the others past their deadline.
  it("deletes the other due businesses when one fails, then reports the failure and deletes it on a later run", async () => {
    const stuck = await fullBusiness(60); // oldest, so it is tried first
    const next = await fullBusiness(45);
    const fn = `test_block_delete_${RUN}`;
    // A database error on deleting this one business only. Its message quotes a fake email, which must not be logged.
    await db.execute(
      sql.raw(`create function ${fn}() returns trigger language plpgsql as $$ begin
        if old.id = '${stuck.businessId}' then raise exception 'blocked for owner-${RUN}@example.test'; end if;
        return old; end $$;
        create trigger ${fn} before delete on businesses for each row execute function ${fn}();`),
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = await purgeOffboardedBusinesses({ now: NOW }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RetentionPurgeIncompleteError);
      expect(err).toMatchObject({ purge: "businesses", failed: 1 });
      expect((err as RetentionPurgeIncompleteError).deleted).toBeGreaterThanOrEqual(1);
      expect((err as Error).message).not.toMatch(/example\.test/);

      expect(await get(next.businessId)).toBeUndefined();
      expect(await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, next.businessId))).toHaveLength(1);
      // The failed business is rolled back whole: still there with its customer, and not audited as purged.
      expect(await get(stuck.businessId)).toBeDefined();
      expect(await db.select().from(s.customers).where(eq(s.customers.id, stuck.customerId))).toHaveLength(1);
      expect(await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, stuck.businessId))).toHaveLength(0);
      // Nor are its opt-outs copied yet, so the later run copies them once (O-158-3).
      expect(
        await db.select().from(s.offboardedOptOuts).where(eq(s.offboardedOptOuts.businessId, stuck.businessId)),
      ).toHaveLength(0);

      const lines = errors.mock.calls.map((c) => c.join(" "));
      // P0001: the SQLSTATE of a plpgsql raise, from the pg error drizzle wraps.
      expect(lines).toContain(`retention: business failed id=${stuck.businessId} error=P0001`);
      expect(lines.join("\n")).not.toMatch(/example\.test|blocked/);
    } finally {
      errors.mockRestore();
      await db.execute(sql.raw(`drop trigger if exists ${fn} on businesses; drop function if exists ${fn}();`));
    }

    // Once the cause is gone, the next run (or the queue retry) deletes it.
    expect((await purgeOffboardedBusinesses({ now: NOW })).businesses).toBeGreaterThanOrEqual(1);
    expect(await get(stuck.businessId)).toBeUndefined();
    expect(await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, stuck.businessId))).toHaveLength(1);
  });

  it("keeps going past any number of businesses that fail with an SQL error", async () => {
    const stuck = [];
    for (let i = 0; i <= MAX_CONSECUTIVE_FAILURES + 1; i++) stuck.push(await business("offboarded", daysAgo(200 - i)));
    const later = await business("offboarded", daysAgo(40)); // newer than every stuck one, so tried after them
    const fn = `test_block_many_${RUN}`;
    const ids = stuck.map((b) => `'${b.id}'`).join(",");
    await db.execute(
      sql.raw(`create function ${fn}() returns trigger language plpgsql as $$ begin
        if old.id in (${ids}) then raise exception 'blocked'; end if;
        return old; end $$;
        create trigger ${fn} before delete on businesses for each row execute function ${fn}();`),
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = await purgeOffboardedBusinesses({ now: NOW }).catch((e: unknown) => e);
      expect(err).toMatchObject({ failed: stuck.length });
      expect(errors).toHaveBeenCalledTimes(stuck.length);
      expect(await get(later.id)).toBeUndefined();
    } finally {
      errors.mockRestore();
      await db.execute(sql.raw(`drop trigger if exists ${fn} on businesses; drop function if exists ${fn}();`));
    }
    await purgeOffboardedBusinesses({ now: NOW });
    for (const b of stuck) expect(await get(b.id)).toBeUndefined();
  });

  it("stops after 3 lost connections in a row and counts the businesses it did not try as failed", async () => {
    // A stand-in database: the due list comes back, then every transaction fails the way a dropped connection does
    // (a Node socket error: a code, but no Postgres severity).
    const due = Array.from({ length: 5 }, () => ({ id: crypto.randomUUID() }));
    const chain = { from: () => chain, where: () => chain, orderBy: async () => due };
    let tries = 0;
    const fake = {
      select: () => chain,
      transaction: async () => {
        tries++;
        throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      },
    } as unknown as Parameters<typeof purgeOffboardedBusinesses>[1];
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = await purgeOffboardedBusinesses({ now: NOW }, fake).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RetentionPurgeIncompleteError);
      expect(err).toMatchObject({ failed: 5, deleted: 0 });
      expect(tries).toBe(MAX_CONSECUTIVE_FAILURES);
      expect(errors.mock.calls.map((c) => c.join(" "))).toContain(
        `retention: business failed id=${due[0].id} error=Error`,
      );
    } finally {
      errors.mockRestore();
    }
  });

  it("rejects a margin outside 0 to 30 days", async () => {
    await expect(purgeOffboardedBusinesses({ marginMs: -1 })).rejects.toThrow(/marginMs/);
    await expect(purgeOffboardedBusinesses({ marginMs: 30 * DAY })).rejects.toThrow(/marginMs/);
  });
});
