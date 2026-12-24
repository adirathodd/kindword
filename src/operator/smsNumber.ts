// Operator sets the Twilio number a location texts from (SPEC FR-1, FR-6, FR-8; data model locations.sms_number).
// While it is empty, new requests go by email when there is one, and a customer with only a phone waits
// (src/requests/requests.ts); an inbound STOP is matched to its location by this number (src/optout/optout.ts). It is
// our own Twilio number, never a customer's. Audit rows and errors carry IDs, field names and codes only, no number.
import { and, eq } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, locations } from "../db/schema";
import { normalizePhone } from "../intake/normalize";
import { twilioConfigFromEnv } from "../sms/twilio";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import { hasAttestation } from "./status";

export type SmsNumberTarget = {
  businessId: string;
  businessName: string;
  status: string;
  location: { id: string; name: string; smsNumber: string | null };
};

// The location of this business, or null (a location of another business is not found).
export async function smsNumberTarget(
  businessId: string,
  locationId: string,
  db: Db = defaultDb,
): Promise<SmsNumberTarget | null> {
  if (!UUID_RE.test(businessId) || !UUID_RE.test(locationId)) return null;
  const [row] = await db
    .select({
      businessId: businesses.id,
      businessName: businesses.name,
      status: businesses.status,
      location: { id: locations.id, name: locations.name, smsNumber: locations.smsNumber },
    })
    .from(locations)
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)));
  return row ?? null;
}

// Whether the review-requests job can text at all: without Twilio settings, a request already set to go by text waits.
export function twilioReady() {
  try {
    twilioConfigFromEnv();
    return true;
  } catch {
    return false;
  }
}

// E.164, null when left empty (which clears the number), or undefined when it is not a US number.
export function parseSmsNumber(raw: string): string | null | undefined {
  if (!raw.trim()) return null;
  return normalizePhone(raw) ?? undefined;
}

export type SaveSmsNumberOutcome =
  | { ok: true; change: "set" | "cleared" | "unchanged" }
  | { ok: false; reason: "not_found" | "offboarded" | "in_use" | "needs_attestation" };

// The Postgres error code and constraint, found on the error or its cause.
function pgError(e: unknown): { code: string; constraint?: unknown } {
  for (let x: unknown = e, i = 0; x instanceof Error && i < 4; x = x.cause, i++) {
    const { code, constraint } = x as { code?: unknown; constraint?: unknown };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return { code, constraint };
  }
  return { code: "unknown" };
}

// The business row is locked so an offboarding cannot commit in between (as saveSheetSource does). The unique
// constraint decides whether another location has the number, so two saves at once cannot both get it. A save that
// changes nothing writes nothing. A live business needs a recorded consent attestation before it gets a number, the same
// rule as going live with one (./status.ts, owner decision 2026-12-23); clearing a number always works.
export async function saveSmsNumber(
  session: OperatorSession,
  businessId: string,
  locationId: string,
  smsNumber: string | null,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
): Promise<SaveSmsNumberOutcome> {
  if (!UUID_RE.test(businessId) || !UUID_RE.test(locationId)) return { ok: false, reason: "not_found" };
  try {
    return await db.transaction(async (tx): Promise<SaveSmsNumberOutcome> => {
      const [biz] = await tx
        .select({ status: businesses.status })
        .from(businesses)
        .where(eq(businesses.id, businessId))
        .for("update");
      if (!biz) return { ok: false, reason: "not_found" };
      const [old] = await tx
        .select({ smsNumber: locations.smsNumber })
        .from(locations)
        .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)))
        .for("update");
      if (!old) return { ok: false, reason: "not_found" };
      if (biz.status === "offboarded") return { ok: false, reason: "offboarded" };
      if (old.smsNumber === smsNumber) return { ok: true, change: "unchanged" };
      if (smsNumber && biz.status === "live" && !(await hasAttestation(businessId, tx)))
        return { ok: false, reason: "needs_attestation" };
      await tx.update(locations).set({ smsNumber }).where(eq(locations.id, locationId));
      await tx.insert(auditLog).values({
        locationId,
        entity: "location",
        entityId: locationId,
        action: "updated",
        actor: `operator_session:${session.sessionId}`,
        detail: "fields=smsNumber",
        at: opts.now ?? new Date(),
      });
      return { ok: true, change: smsNumber ? "set" : "cleared" };
    });
  } catch (e) {
    const { code, constraint } = pgError(e);
    if (code === "23505" && constraint === "locations_sms_number_unique") return { ok: false, reason: "in_use" };
    // A database error quotes the query's values; rethrow one that does not, so no number reaches the runtime log.
    throw new Error(`saving the texting number failed (${code})`);
  }
}
