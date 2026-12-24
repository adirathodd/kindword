// Operator sends a test review request to the owner's own email (SPEC Flow 1 step 4, FR-6, FR-7), so the wording and
// the review link can be checked before the business goes live. It is the email a customer gets (src/requests/
// messages.ts) marked as a test, sent to the business's owner email and to nobody else. The operator cannot type an
// address, so this can never reach a customer of a business that is not live.
//
// No customer, visit or review request is stored, so the 90-day rule, reminders, click counts and the monthly report
// are not affected; the button opens the location's review link directly instead of our counting redirect.
// The test text to the owner's phone is not built: it needs owner_phone with its consent reference.
//
// Idempotent (SPEC Reliability): the form carries a one-time send ID. It is claimed with an audit row, committed
// before the provider is called, so a double click or a resubmitted form never sends twice; the same ID is the
// provider's idempotency key. Audit rows and logs carry IDs, the language and codes only, never the address.
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { normalizeEmail } from "../accounts/accounts";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, locations, ownerAccounts } from "../db/schema";
import type { EmailProvider } from "../email/provider";
import { lockLocation, recipients } from "../notifications/ownerEmails";
import { isSuppressed, unsubscribeToken } from "../optout/optout";
import { pickLanguage, reviewEmail, type Lang } from "../requests/messages";
import type { SendConfig } from "../requests/requests";
import type { OperatorSession } from "./auth";

const ENTITY = "test_request";
// The test's unsubscribe link names no real location, so using it records the platform-wide opt-out only (optOutEmail).
// That stops every review request to the address (FR-8), and the owner is not counted as one of the location's
// customers who opted out in the monthly report (FR-17).
const NO_LOCATION = "00000000-0000-0000-0000-000000000000";
const isUuid = (s: string) => z.uuid().safeParse(s).success;

export type TestRequestTarget = {
  businessId: string;
  businessName: string;
  status: string;
  languages: Lang[]; // the business's languages that have request wording; English when it has none
  location: { id: string; name: string; timezone: string; reviewLink: string };
  ownerEmail: string | null; // null: none on file, or the owner's login is disabled
  unverified: boolean; // the owner signed up with this address and has not confirmed it yet
  lastSentAt: Date | null;
};

// The location of this business, or null (a location of another business is not found).
export async function testRequestTarget(
  businessId: string,
  locationId: string,
  db: Pick<Db, "select"> = defaultDb,
): Promise<TestRequestTarget | null> {
  if (!isUuid(businessId) || !isUuid(locationId)) return null;
  const [row] = await db
    .select({ business: businesses, location: locations })
    .from(locations)
    .innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)));
  if (!row) return null;
  const { business: b, location: l } = row;
  // Same rule as every other owner email: not offboarded, and no disabled login.
  const [to] = await recipients(db, [l.id]);
  // Owner 2026-12-23: a mistyped sign-up address must not get a test, so it waits for the owner to confirm it. An
  // address the operator typed is not a login's address, and needs no confirmation.
  const [pending] = to
    ? await db
        .select({ id: ownerAccounts.id })
        .from(ownerAccounts)
        .where(
          and(
            eq(ownerAccounts.businessId, b.id),
            eq(ownerAccounts.normalizedEmail, normalizeEmail(to.ownerEmail)),
            isNull(ownerAccounts.emailVerifiedAt),
          ),
        )
    : [];
  const [last] = await db
    .select({ at: auditLog.at })
    .from(auditLog)
    .where(and(eq(auditLog.locationId, l.id), eq(auditLog.entity, ENTITY), eq(auditLog.action, "sent")))
    .orderBy(desc(auditLog.at))
    .limit(1);
  return {
    businessId: b.id,
    businessName: b.name,
    status: b.status,
    languages: b.languages.length ? [...new Set(b.languages.map(pickLanguage))] : ["en"],
    location: { id: l.id, name: l.name, timezone: l.timezone, reviewLink: l.reviewLink },
    ownerEmail: to?.ownerEmail ?? null,
    unverified: !!pending,
    lastSentAt: last?.at ?? null,
  };
}

export type TestRequestError =
  | "not_found"
  | "offboarded"
  | "bad_form" // no valid send ID, or a language the business does not use
  | "no_owner_email"
  | "unverified"
  | "opted_out"
  | "already_used" // this form was submitted before
  | "not_sent" // the provider refused it
  | "unknown"; // a timeout or outage: it may have gone out
export type TestRequestOutcome = { ok: true } | { ok: false; error: TestRequestError };

export async function sendTestRequest(
  session: OperatorSession,
  businessId: string,
  locationId: string,
  input: { sendId: string; language: string },
  sender: { email: EmailProvider; config: SendConfig },
  db: Db = defaultDb,
): Promise<TestRequestOutcome> {
  const { sendId, language } = input;
  const audit = (q: Pick<Db, "insert">, action: string, error?: string) =>
    q.insert(auditLog).values({
      locationId,
      entity: ENTITY,
      entityId: sendId,
      action,
      actor: `operator_session:${session.sessionId}`,
      detail: `channel=email;lang=${language}${error ? `;error=${error}` : ""}`,
    });

  const claim = await db.transaction(async (tx) => {
    if (!isUuid(businessId) || !isUuid(locationId)) return "not_found" as const;
    // Held until the claim commits, so an offboarding either waits for it or is seen here (as in sendDueRequests).
    await tx.select({ id: businesses.id }).from(businesses).where(eq(businesses.id, businessId)).for("key share");
    const t = await testRequestTarget(businessId, locationId, tx);
    if (!t) return "not_found" as const;
    if (t.status === "offboarded") return "offboarded" as const;
    if (!isUuid(sendId) || !t.languages.some((l) => l === language)) return "bad_form" as const;
    if (!t.ownerEmail) return "no_owner_email" as const;
    if (t.unverified) return "unverified" as const;
    await lockLocation(tx, ENTITY, sendId); // two submits of one form run one after the other
    const [used] = await tx
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.entity, ENTITY), eq(auditLog.entityId, sendId)))
      .limit(1);
    if (used) return "already_used" as const;
    if (await isSuppressed(locationId, "email", t.ownerEmail, tx)) return "opted_out" as const; // FR-8
    await audit(tx, "requested");
    return { ...t, ownerEmail: t.ownerEmail };
  });
  if (typeof claim === "string") return { ok: false, error: claim };

  let error: "not_sent" | "unknown" | null = null;
  try {
    await sender.email.send({
      ...reviewEmail({
        lang: language as Lang, // checked against the business's languages above
        attempt: 1,
        business: claim.businessName,
        to: claim.ownerEmail,
        link: claim.location.reviewLink,
        unsubscribeUrl: `${sender.config.baseUrl}/u/${unsubscribeToken(NO_LOCATION, claim.ownerEmail)}`,
        postalAddress: sender.config.postalAddress,
        test: true,
      }),
      idempotencyKey: `test-request/${sendId}`,
    });
  } catch (e) {
    // Provider errors can echo the recipient, so only this flag is read (as in src/requests/requests.ts).
    error = (e as { refused?: unknown } | null)?.refused === true ? "not_sent" : "unknown";
  }
  // The email's outcome is already decided: a failed write here must not tell the operator otherwise.
  await audit(
    db,
    error ? "failed" : "sent",
    error ? (error === "not_sent" ? "provider_rejected" : "outcome_unknown") : undefined,
  ).catch((e) =>
    console.error(`test_request: outcome not recorded id=${sendId} error=${e instanceof Error ? e.name : "unknown"}`),
  );
  return error ? { ok: false, error } : { ok: true };
}
