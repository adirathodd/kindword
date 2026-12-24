// Operator status changes (SPEC Flow 1 step 5, FR-20). Runs against the Postgres in DATABASE_URL. Fake data only.
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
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
      expect(await changeBusinessStatus(SESSION, id, { from, to, confirmed: false }, { now: NOW })).toEqual({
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

  it("offboards only with the confirmation, and the database then starts the 30-day deletion clock", async () => {
    const id = await business("live");
    expect(await changeBusinessStatus(SESSION, id, { from: "live", to: "offboarded", confirmed: false })).toEqual({
      ok: false,
      reason: "needs_confirmation",
    });
    expect((await statusOf(id)).status).toBe("live");
    expect((await statusOf(id)).offboardedAt).toBeNull();
    expect((await changeBusinessStatus(SESSION, id, { from: "live", to: "offboarded", confirmed: true })).ok).toBe(
      true,
    );
    const after = await statusOf(id);
    expect(after.status).toBe("offboarded");
    expect(after.offboardedAt).toBeInstanceOf(Date);
    // No way back.
    expect(await changeBusinessStatus(SESSION, id, { from: "offboarded", to: "live", confirmed: true })).toEqual({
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
      expect(await changeBusinessStatus(SESSION, id, { from, to, confirmed: true })).toEqual({
        ok: false,
        reason: "not_allowed",
      });
    expect((await statusOf(id)).status).toBe("onboarding");
    expect(await audits(id)).toEqual([]);
  });

  it("refuses a change made from a stale page (the business no longer has the status shown)", async () => {
    const id = await business("paused");
    // The page still showed onboarding when the operator clicked "Switch to live".
    expect(await changeBusinessStatus(SESSION, id, { from: "onboarding", to: "live", confirmed: false })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect((await statusOf(id)).status).toBe("paused");
    expect(await audits(id)).toEqual([]);
  });

  it("applies a double submit once", async () => {
    const id = await business("onboarding");
    const both = await Promise.all(
      [1, 2].map(() => changeBusinessStatus(SESSION, id, { from: "onboarding", to: "live", confirmed: false })),
    );
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "stale" }]);
    expect(await audits(id)).toHaveLength(1);
  });

  describe("going live with texting needs a recorded consent attestation (owner decision 2026-12-23)", () => {
    const addLocation = async (businessId: string, smsNumber: string | null) =>
      void (await db.insert(s.locations).values({
        businessId,
        name: "Clifton",
        reviewLink: "https://g.page/r/status/review",
        timezone: "America/New_York",
        smsNumber,
      }));
    const attest = async (businessId: string) =>
      void (await db.insert(s.consentAttestations).values({
        businessId,
        signedAt: new Date("2026-12-01T00:00:00Z"),
        documentRef: "DOC-STATUS-1",
        listDescription: "Signed estimates",
      }));
    const move = (id: string, from: string, to: string) =>
      changeBusinessStatus(SESSION, id, { from, to, confirmed: true }, { now: NOW });

    it("refuses to go live, changing nothing, until one is recorded for this business", async () => {
      const id = await business("onboarding");
      await addLocation(id, null);
      await addLocation(id, "+12015550161"); // one location with a number is enough
      const refused = { ok: false, reason: "needs_attestation" };
      expect(await move(id, "onboarding", "live")).toEqual(refused);
      await attest(await business()); // another business's attestation does not count
      expect(await move(id, "onboarding", "live")).toEqual(refused);
      expect((await statusOf(id)).status).toBe("onboarding");
      expect(await audits(id)).toEqual([]);
      await attest(id);
      expect((await move(id, "onboarding", "live")).ok).toBe(true);
    });

    it("lets a business with no texting number go live by email only", async () => {
      const id = await business("onboarding");
      await addLocation(id, null);
      expect((await move(id, "onboarding", "live")).ok).toBe(true);
    });

    it("applies to resuming, but never blocks pausing or offboarding", async () => {
      const id = await business("live");
      await addLocation(id, "+12015550162");
      expect((await move(id, "live", "paused")).ok).toBe(true);
      expect(await move(id, "paused", "live")).toEqual({ ok: false, reason: "needs_attestation" });
      expect((await move(id, "paused", "offboarded")).ok).toBe(true);
    });
  });

  it("answers no_business for an unknown or malformed ID", async () => {
    const change = { from: "onboarding", to: "live", confirmed: false };
    expect(await changeBusinessStatus(SESSION, "00000000-0000-4000-8000-00000000dead", change)).toEqual({
      ok: false,
      reason: "no_business",
    });
    expect(await changeBusinessStatus(SESSION, "not-a-uuid", change)).toEqual({ ok: false, reason: "no_business" });
  });
});
