// Operator status changes (SPEC Flow 1 step 5, FR-20). Runs against the Postgres in DATABASE_URL. Fake data only.
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import { ownerSignIns } from "./ownerSignIns";
import { STATUS_MOVES, canMove, changeBusinessStatus, type BusinessStatus } from "./status";

const SESSION = { sessionId: "00000000-0000-4000-8000-000000000002" };
const NOW = new Date("2026-12-02T15:00:00Z");
const ids: string[] = [];

async function business(status: BusinessStatus = "onboarding") {
  const [b] = await db
    .insert(s.businesses)
    .values({ name: "Status Test Roofing", vertical: "roofing", status })
    .returning({ id: s.businesses.id });
  ids.push(b.id);
  return b.id;
}
const statusOf = async (id: string) => (await db.select().from(s.businesses).where(eq(s.businesses.id, id)))[0];
const audits = (id: string) =>
  db
    .select({ detail: s.auditLog.detail, actor: s.auditLog.actor })
    .from(s.auditLog)
    .where(and(eq(s.auditLog.entityId, id), eq(s.auditLog.action, "status_changed")));

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
});
afterAll(async () => {
  if (ids.length) await db.delete(s.businesses).where(inArray(s.businesses.id, ids)); // the audit log is append-only
});

describe("canMove", () => {
  it("allows only go live, pause, resume and offboard", () => {
    const all = s.businessStatus.enumValues;
    const allowed = all.flatMap((f) => all.filter((t) => canMove(f, t)).map((t) => `${f}>${t}`));
    expect(allowed.sort()).toEqual(
      [
        "onboarding>live",
        "onboarding>offboarded",
        "live>paused",
        "live>offboarded",
        "paused>live",
        "paused>offboarded",
      ].sort(),
    );
    expect(STATUS_MOVES.offboarded).toEqual([]);
    expect(canMove("onboarding", "deleted")).toBe(false);
    expect(canMove("constructor", "live")).toBe(false);
  });
});

describe("changeBusinessStatus", () => {
  it("switches a business in onboarding to live, then pauses and resumes it, with an IDs-only audit row each", async () => {
    const id = await business();
    for (const [from, to] of [
      ["onboarding", "live"],
      ["live", "paused"],
      ["paused", "live"],
    ] as const) {
      expect(await changeBusinessStatus(SESSION, id, { from, to }, { now: NOW })).toEqual({
        ok: true,
        from,
        to,
      });
      expect((await statusOf(id)).status).toBe(to);
    }
    const rows = await audits(id);
    expect(rows.map((r) => r.detail).sort()).toEqual(
      ["from=onboarding,to=live", "from=live,to=paused", "from=paused,to=live"].sort(),
    );
    expect(rows.every((r) => r.actor === `operator_session:${SESSION.sessionId}`)).toBe(true);
  });

  it("offboards only with the business name typed, and the database then starts the 30-day deletion clock", async () => {
    const id = await business("live");
    for (const typedName of [undefined, "", "yes", "Status Test"])
      expect(await changeBusinessStatus(SESSION, id, { from: "live", to: "offboarded", typedName })).toEqual({
        ok: false,
        reason: "needs_confirmation",
      });
    expect((await statusOf(id)).status).toBe("live");
    expect((await statusOf(id)).offboardedAt).toBeNull();
    expect(
      (await changeBusinessStatus(SESSION, id, { from: "live", to: "offboarded", typedName: " status test  Roofing " }))
        .ok,
    ).toBe(true);
    const after = await statusOf(id);
    expect(after.status).toBe("offboarded");
    expect(after.offboardedAt).toBeInstanceOf(Date);
    // No way back.
    expect(await changeBusinessStatus(SESSION, id, { from: "offboarded", to: "live" })).toEqual({
      ok: false,
      reason: "not_allowed",
    });
    expect((await statusOf(id)).status).toBe("offboarded");
  });

  it("refuses moves that do not exist, without changing anything", async () => {
    const id = await business("onboarding");
    for (const [from, to] of [
      ["onboarding", "paused"],
      ["onboarding", "onboarding"],
      ["live", "onboarding"],
      ["onboarding", "bogus"],
      ["", "live"],
    ])
      expect(await changeBusinessStatus(SESSION, id, { from, to })).toEqual({
        ok: false,
        reason: "not_allowed",
      });
    expect((await statusOf(id)).status).toBe("onboarding");
    expect(await audits(id)).toEqual([]);
  });

  it("refuses a change made from a stale page (the business no longer has the status shown)", async () => {
    const id = await business("paused");
    // The page still showed onboarding when the operator clicked "Switch to live".
    expect(await changeBusinessStatus(SESSION, id, { from: "onboarding", to: "live" })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect((await statusOf(id)).status).toBe("paused");
    expect(await audits(id)).toEqual([]);
  });

  it("applies a double submit once", async () => {
    const id = await business("onboarding");
    const both = await Promise.all(
      [1, 2].map(() => changeBusinessStatus(SESSION, id, { from: "onboarding", to: "live" })),
    );
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "stale" }]);
    expect(await audits(id)).toHaveLength(1);
  });

  it("answers no_business for an unknown or malformed ID", async () => {
    const change = { from: "onboarding", to: "live" };
    expect(await changeBusinessStatus(SESSION, "00000000-0000-4000-8000-00000000dead", change)).toEqual({
      ok: false,
      reason: "no_business",
    });
    expect(await changeBusinessStatus(SESSION, "not-a-uuid", change)).toEqual({ ok: false, reason: "no_business" });
  });
});

describe("texting needs a consent attestation (owner 2026-12-23)", () => {
  const texting = async (status: BusinessStatus, smsNumber: string | null) => {
    const id = await business(status);
    await db.insert(s.locations).values([
      { businessId: id, name: "By email", reviewLink: "https://g.page/r/status/review", timezone: "America/New_York" },
      {
        businessId: id,
        name: "By text",
        reviewLink: "https://g.page/r/status/review",
        timezone: "America/New_York",
        smsNumber,
      },
    ]);
    return id;
  };

  it("does not go live or resume with a texting number until an attestation is recorded", async () => {
    for (const [from, number] of [
      ["onboarding", "+12015550181"],
      ["paused", "+12015550182"],
    ] as const) {
      const id = await texting(from, number);
      // Another business's attestation does not count.
      const other = await business();
      const signed = { signedAt: NOW, documentRef: "doc-1", listDescription: "Signed estimates" };
      await db.insert(s.consentAttestations).values({ businessId: other, ...signed });
      expect(await changeBusinessStatus(SESSION, id, { from, to: "live" })).toEqual({
        ok: false,
        reason: "needs_attestation",
      });
      expect((await statusOf(id)).status).toBe(from);
      expect(await audits(id)).toEqual([]);
      await db.insert(s.consentAttestations).values({ businessId: id, ...signed });
      expect((await changeBusinessStatus(SESSION, id, { from, to: "live" })).ok).toBe(true);
    }
  });

  it("goes live by email only without one, and a business that lacks one can still be paused or offboarded", async () => {
    const id = await texting("onboarding", null);
    expect((await changeBusinessStatus(SESSION, id, { from: "onboarding", to: "live" })).ok).toBe(true);
    const old = await texting("live", "+12015550183");
    expect((await changeBusinessStatus(SESSION, old, { from: "live", to: "paused" })).ok).toBe(true);
    const typedName = "Status Test Roofing";
    expect((await changeBusinessStatus(SESSION, old, { from: "paused", to: "offboarded", typedName })).ok).toBe(true);
  });
});

describe("offboarding signs the owners out (owner 2026-12-23)", () => {
  it("ends inbox sessions, emailed links and account sessions, and only when the offboarding goes through", async () => {
    const id = await business("live");
    const later = new Date(NOW.getTime() + 86_400_000);
    const tag = crypto.randomUUID();
    const [loc] = await db
      .insert(s.locations)
      .values({
        businessId: id,
        name: "Main",
        reviewLink: "https://g.page/r/status/review",
        timezone: "America/New_York",
      })
      .returning({ id: s.locations.id });
    const email = `${tag}@status.example.test`;
    const [acct] = await db
      .insert(s.ownerAccounts)
      .values({
        businessId: id,
        name: "Olive Owner",
        email,
        normalizedEmail: email,
        passwordHash: "x",
        termsVersion: "t",
        termsAcceptedAt: NOW,
      })
      .returning({ id: s.ownerAccounts.id });
    await db.insert(s.accountSessions).values({ accountId: acct.id, sessionTokenHash: `a-${tag}`, expiresAt: later });
    const link = { locationId: loc.id, ownerEmail: email, tokenExpiresAt: later };
    await db.insert(s.ownerSessions).values([
      { ...link, loginTokenHash: `l1-${tag}` },
      { ...link, loginTokenHash: `l2-${tag}`, sessionTokenHash: `s-${tag}`, sessionExpiresAt: later },
    ]);
    const change = { from: "live", to: "offboarded" };
    await changeBusinessStatus(SESSION, id, { ...change, typedName: "wrong" }, { now: NOW });
    expect(await ownerSignIns(id, { now: NOW })).toEqual({ inboxes: 1, links: 1, accounts: 1 });
    await changeBusinessStatus(SESSION, id, { ...change, typedName: "Status Test Roofing" }, { now: NOW });
    expect(await ownerSignIns(id, { now: NOW })).toEqual({ inboxes: 0, links: 0, accounts: 0 });
  });
});
