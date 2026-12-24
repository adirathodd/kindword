// Operator changes a business's status (SPEC Flow 1 step 5 "Switch the business to live", FR-20 offboarding, data
// model businesses.status). Only these moves exist:
//   onboarding -> live            Flow 1 step 5; review requests start going out (src/requests sends only when live)
//   live       -> paused          sends stop; imports continue (decided 2026-11-29, Import while paused)
//   paused     -> live            sends resume; anything past 72 hours since the visit goes stale (Flow 2 step 2)
//   onboarding | live | paused -> offboarded
//                                 FR-20: every send stops, intake refuses the business, its Sheet is no longer read,
//                                 review polling skips it, and the database trigger sets offboarded_at, which starts
//                                 the 30-day deletion (Security, Retention). The operator area then shows the business
//                                 read-only (D-22), so there is no way back from here.
// The page posts the status it showed (`from`); a change is applied only if the business still has that status, so a
// second submit or a stale tab never applies a move the operator did not see. Owner 2026-12-23: going live or resuming
// with a texting number at any location needs a recorded consent attestation (without a number, requests go by email);
// offboarding needs the business name typed, and signs its owners out in the same transaction. Audit rows carry IDs
// and the two statuses only.
import { and, eq, isNotNull } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, businessStatus, locations } from "../db/schema";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import { hasAttestation } from "./intake";
import { endOwnerSignIns } from "./ownerSignIns";

export type BusinessStatus = (typeof businessStatus.enumValues)[number];

export const STATUS_MOVES: Record<BusinessStatus, readonly BusinessStatus[]> = {
  onboarding: ["live", "offboarded"],
  live: ["paused", "offboarded"],
  paused: ["live", "offboarded"],
  offboarded: [],
};

const isStatus = (v: string): v is BusinessStatus => (businessStatus.enumValues as readonly string[]).includes(v);

export const canMove = (from: string, to: string) => isStatus(from) && isStatus(to) && STATUS_MOVES[from].includes(to);

// typedName: the business name the operator typed; read only when offboarding.
export type StatusChange = { from: string; to: string; typedName?: string };

// Capitals and extra spaces do not matter.
const plainName = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

export type StatusResult =
  | { ok: true; from: BusinessStatus; to: BusinessStatus }
  // no_business: unknown ID. stale: the business no longer has the status the page showed. not_allowed: no such move.
  // needs_confirmation: offboarding without the business name typed. needs_attestation: texting without one on file.
  | { ok: false; reason: "no_business" | "stale" | "not_allowed" | "needs_confirmation" | "needs_attestation" };

export async function changeBusinessStatus(
  session: OperatorSession,
  businessId: string,
  change: StatusChange,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<StatusResult> {
  if (!UUID_RE.test(businessId)) return { ok: false, reason: "no_business" };
  const { from, to } = change;
  if (!canMove(from, to)) return { ok: false, reason: "not_allowed" };
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    // The row lock orders this change with intake, which re-checks the status under a share lock (#97), and with any
    // other status change.
    const [biz] = await tx
      .select({ status: businesses.status, name: businesses.name })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("update");
    if (!biz) return { ok: false, reason: "no_business" } as const;
    if (biz.status !== from) return { ok: false, reason: "stale" } as const;
    if (to === "offboarded" && plainName(change.typedName ?? "") !== plainName(biz.name))
      return { ok: false, reason: "needs_confirmation" } as const;
    if (to === "live") {
      // Saving a number locks the business too (./smsNumber.ts), so none can be added in between.
      const texting = await tx.$count(
        locations,
        and(eq(locations.businessId, businessId), isNotNull(locations.smsNumber)),
      );
      if (texting && !(await hasAttestation(businessId, tx)))
        return { ok: false, reason: "needs_attestation" } as const;
    }
    await tx
      .update(businesses)
      .set({ status: to as BusinessStatus })
      .where(and(eq(businesses.id, businessId), eq(businesses.status, from as BusinessStatus)));
    await tx.insert(auditLog).values({
      entity: "business",
      entityId: businessId,
      action: "status_changed",
      actor: `operator_session:${session.sessionId}`,
      detail: `from=${from},to=${to}`,
      at: now,
    });
    if (to === "offboarded") await endOwnerSignIns(session, businessId, { now }, tx);
    return { ok: true, from: from as BusinessStatus, to: to as BusinessStatus } as const;
  });
}
