// Operator setup of businesses and locations (SPEC FR-1, Flow 1 step 1): name, Google review link, time zone,
// languages and tone notes, plus the approved facts the reply drafter may use (src/reviews/draft.ts) and the owner's
// name and email, where owner emails and emailed sign-in links go (D-15). A new business
// starts in onboarding; nothing here changes a business's status (going live is Flow 1 step 5, its own item). An
// offboarded business is read-only (owner 2026-12-01, D-22): its data is being deleted (Security, Retention).
// Every function takes the operator session (src/operator/auth.ts); audit rows carry IDs and field names only.
import { and, asc, count, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import { cleanAuthorizationRef, linkBusinessToAccount, normalizeEmail, type LinkResult } from "../accounts/accounts";
import { accountBusinesses, auditLog, businesses, locations, ownerAccounts, ownerSessions } from "../db/schema";
import { SENDABLE_EMAIL_RE } from "../email/resend";
import { copyEmailBlocks } from "../optout/emailBlock";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import { listAttestations } from "./intake";
import { ownerSignIns } from "./ownerSignIns";

// Home services only (SPEC Decisions: no healthcare or finance). home_services is the self-serve sign-up default.
export const VERTICALS = [
  { id: "hvac", label: "HVAC" },
  { id: "plumbing", label: "Plumbing" },
  { id: "electrical", label: "Electrical" },
  { id: "roofing", label: "Roofing" },
  { id: "cleaning", label: "Cleaning" },
  { id: "landscaping", label: "Landscaping" },
  { id: "pest_control", label: "Pest control" },
  { id: "home_services", label: "Other home service" },
] as const;
// Languages review requests and replies support (src/requests/messages.ts).
export const LANGUAGES = [
  { id: "en", label: "English" },
  { id: "es", label: "Spanish" },
] as const;
// Where a Google review link may point: short links anywhere on their host, and on the main Google hosts only the
// write-review page and Maps (not, say, www.google.com/url?q=..., a redirect to any site).
const REVIEW_LINKS: Record<string, RegExp> = {
  "g.page": /^\//,
  "g.co": /^\//,
  "maps.app.goo.gl": /^\//,
  "search.google.com": /^\/local\/writereview(\/|$)/,
  "www.google.com": /^\/maps(\/|$)/,
};
const MAX_NAME = 120; // location names
// The same limit as self-serve sign-up (src/accounts/accounts.ts signUp), so the operator can save a signed-up
// business without renaming it (Flow 1 step 1, D-22; audit F-51-1).
export const MAX_BUSINESS_NAME = 200;
export const MAX_OWNER_NAME = 200; // as self-serve sign-up
export const MAX_OWNER_EMAIL = 254;
const MAX_TONE = 1000;
const MAX_FACTS = 2000;
const MAX_LINK = 500;

export type Fields = { get(name: string): string; all(name: string): string[] };
export type BusinessInput = {
  name: string;
  vertical: string;
  languages: string[];
  toneNotes: string | null;
  approvedFacts: string | null;
  // The owner's contact: where the digest, low-rating email, monthly report and emailed sign-in links go (D-15).
  // Left out when the form did not have the field, so what is stored stays; null clears it.
  ownerName?: string | null;
  ownerEmail?: string | null;
  // The reference to the signed document naming that address (D-22). Left out when the box was empty: what is stored
  // then stays, unless the address changes.
  ownerEmailAuthorizationRef?: string | null;
};
export type LocationInput = { name: string; reviewLink: string; timezone: string };
type Parsed<T> = { ok: true; value: T } | { ok: false; errors: Partial<Record<keyof T, string>> };

export const AUTHORIZATION_REF_ERROR = "Enter the document's reference: 1 to 200 characters on one line.";
export const OWNER_EMAIL_REF_NEEDED =
  "Enter the reference of the signed document that names this address. Nothing was saved.";
// Setting or changing an owner email needs a reference to the signed authorization (D-22, owner 2026-12-23), because
// whoever reads that inbox can approve replies. Thrown before anything is stored; the routes show it on the field.
export class OwnerEmailReferenceNeeded extends Error {}

// Not allowed in a name or address (a NUL also makes the database refuse the row).
const CONTROL_RE = /\p{Cc}/u;

const text = (s: string) => s.replace(/\r\n/g, "\n").trim();
const optional = (s: string) => text(s) || null;

export function parseBusinessInput(f: Fields): Parsed<BusinessInput> {
  const errors: Partial<Record<keyof BusinessInput, string>> = {};
  const name = text(f.get("name"));
  if (!name || name.length > MAX_BUSINESS_NAME) errors.name = `Enter a name of up to ${MAX_BUSINESS_NAME} characters.`;
  const vertical = f.get("vertical");
  if (!VERTICALS.some((v) => v.id === vertical)) errors.vertical = "Choose the type of home service.";
  const chosen = new Set(f.all("languages"));
  const languages = LANGUAGES.map((l) => l.id).filter((id) => chosen.has(id));
  if (!languages.length || [...chosen].some((l) => !LANGUAGES.some((x) => x.id === l)))
    errors.languages = "Choose English, Spanish or both.";
  const toneNotes = optional(f.get("toneNotes"));
  if (toneNotes && toneNotes.length > MAX_TONE) errors.toneNotes = `Keep tone notes under ${MAX_TONE} characters.`;
  const approvedFacts = optional(f.get("approvedFacts"));
  if (approvedFacts && approvedFacts.length > MAX_FACTS)
    errors.approvedFacts = `Keep approved facts under ${MAX_FACTS} characters.`;
  const owner: Pick<BusinessInput, "ownerName" | "ownerEmail" | "ownerEmailAuthorizationRef"> = {};
  if (f.all("ownerName").length) {
    owner.ownerName = optional(f.get("ownerName"));
    if (owner.ownerName && (owner.ownerName.length > MAX_OWNER_NAME || CONTROL_RE.test(owner.ownerName)))
      errors.ownerName = `Enter a name of up to ${MAX_OWNER_NAME} characters.`;
  }
  if (f.all("ownerEmail").length) {
    // Lower case, as sign-up stores it; the address must be one the email sender accepts.
    owner.ownerEmail = normalizeEmail(f.get("ownerEmail")) || null;
    const m = owner.ownerEmail;
    if (m && (m.length > MAX_OWNER_EMAIL || CONTROL_RE.test(m) || !SENDABLE_EMAIL_RE.test(m)))
      errors.ownerEmail = "Enter one valid email address.";
    const ref = f.get("ownerEmailAuthorizationRef");
    if (m && ref.trim()) {
      const clean = cleanAuthorizationRef(ref);
      if (clean) owner.ownerEmailAuthorizationRef = clean;
      else errors.ownerEmailAuthorizationRef = AUTHORIZATION_REF_ERROR;
    }
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { name, vertical, languages, toneNotes, approvedFacts, ...owner } };
}

export const TIME_ZONE_ERROR = "Choose a time zone such as America/New_York.";

// True when the database refused a location's time zone (trigger locations_timezone_valid, migration 0014: the zone
// must be listed by Postgres, exactly). isTimeZone asks Intl, which also takes zones Postgres does not list, such as
// another letter case ("america/new_york") or an alias missing from the server's time zone data. The routes show
// TIME_ZONE_ERROR for it instead of a server error (audit F-51-2).
export function isRefusedTimeZone(e: unknown) {
  for (let x: unknown = e, i = 0; x instanceof Error && i < 4; x = x.cause, i++)
    if ((x as { constraint?: unknown }).constraint === "locations_timezone_valid") return true;
  return false;
}

// Any zone the runtime knows, including aliases supportedValuesOf leaves out (UTC, Asia/Kolkata). Area/City or UTC
// only, so offsets like "+05:00" (which Intl also accepts) are refused.
export function isTimeZone(tz: string) {
  if (!/^(UTC|Etc\/UTC|[A-Za-z_]+(\/[A-Za-z0-9_+-]+){1,2})$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function parseLocationInput(f: Fields): Parsed<LocationInput> {
  const errors: Partial<Record<keyof LocationInput, string>> = {};
  const name = text(f.get("name"));
  if (!name || name.length > MAX_NAME) errors.name = `Enter a location name of up to ${MAX_NAME} characters.`;
  const reviewLink = f.get("reviewLink").trim();
  let url: URL | null = null;
  try {
    url = reviewLink.length <= MAX_LINK ? new URL(reviewLink) : null;
  } catch {
    url = null;
  }
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !Object.hasOwn(REVIEW_LINKS, url.hostname) ||
    !REVIEW_LINKS[url.hostname].test(url.pathname)
  )
    errors.reviewLink = "Enter the business's Google review link (https://g.page/..., search.google.com or Maps).";
  const timezone = f.get("timezone").trim();
  if (!isTimeZone(timezone)) errors.timezone = TIME_ZONE_ERROR;
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { name, reviewLink, timezone } };
}

const actor = (s: OperatorSession) => `operator_session:${s.sessionId}`;

export async function listBusinesses(db: Db = defaultDb) {
  return db
    .select({
      id: businesses.id,
      name: businesses.name,
      vertical: businesses.vertical,
      status: businesses.status,
      locations: count(locations.id),
    })
    .from(businesses)
    .leftJoin(locations, eq(locations.businessId, businesses.id))
    .groupBy(businesses.id)
    .orderBy(asc(businesses.status), asc(businesses.name));
}

export async function getBusiness(id: string, db: Db = defaultDb) {
  if (!UUID_RE.test(id)) return null;
  const [b] = await db
    .select({
      id: businesses.id,
      name: businesses.name,
      vertical: businesses.vertical,
      languages: businesses.languages,
      toneNotes: businesses.toneNotes,
      approvedFacts: businesses.approvedFacts,
      ownerName: businesses.ownerName,
      ownerEmail: businesses.ownerEmail,
      ownerEmailAuthorizationRef: businesses.ownerEmailAuthorizationRef,
      status: businesses.status,
    })
    .from(businesses)
    .where(eq(businesses.id, id));
  if (!b) return null;
  const locs = await db
    .select({
      id: locations.id,
      name: locations.name,
      reviewLink: locations.reviewLink,
      timezone: locations.timezone,
    })
    .from(locations)
    .where(eq(locations.businessId, id))
    .orderBy(asc(locations.name));
  return {
    ...b,
    locations: locs,
    logins: await linkedLogins(id, db),
    signIns: await ownerSignIns(id, {}, db),
    attestations: await listAttestations(id, db),
  };
}

export async function createBusinessWithLocation(
  session: OperatorSession,
  b: BusinessInput,
  l: LocationInput,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
) {
  if (b.ownerEmail && !b.ownerEmailAuthorizationRef) throw new OwnerEmailReferenceNeeded();
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const [biz] = await tx.insert(businesses).values(b).returning({ id: businesses.id });
    const [loc] = await tx
      .insert(locations)
      .values({ businessId: biz.id, ...l })
      .returning({ id: locations.id });
    await tx.insert(auditLog).values([
      { entity: "business", entityId: biz.id, action: "created", actor: actor(session), at: now },
      { locationId: loc.id, entity: "location", entityId: loc.id, action: "created", actor: actor(session), at: now },
    ]);
    return { businessId: biz.id, locationId: loc.id };
  });
}

// Ends the business's inbox sessions and unused sign-in links that were emailed to an address other than its owner
// email now, so a replaced contact without a login can no longer approve replies. Inboxes opened from an owner login
// (/account) stay: those follow the login's link to the business, not this address.
async function endSessionsOfOldAddress(
  session: OperatorSession,
  businessId: string,
  ownerEmail: string | null,
  now: Date,
  tx: Pick<Db, "select" | "update" | "insert">,
) {
  const rows = await tx
    .update(ownerSessions)
    .set({ revokedAt: now })
    .where(
      and(
        inArray(
          ownerSessions.locationId,
          tx.select({ id: locations.id }).from(locations).where(eq(locations.businessId, businessId)),
        ),
        eq(ownerSessions.openedFromAccount, false),
        ownerEmail ? ne(ownerSessions.ownerEmail, ownerEmail) : undefined,
        isNull(ownerSessions.revokedAt),
        or(gt(ownerSessions.sessionExpiresAt, now), gt(ownerSessions.tokenExpiresAt, now)),
      ),
    )
    .returning({ id: ownerSessions.id, locationId: ownerSessions.locationId });
  if (rows.length)
    await tx.insert(auditLog).values(
      rows.map((r) => ({
        locationId: r.locationId,
        entity: "owner_session",
        entityId: r.id,
        action: "revoked",
        actor: actor(session),
        detail: "reason=owner_email_changed",
        at: now,
      })),
    );
}

// True when the business exists and is not offboarded. Status is never changed here. A changed or cleared owner email
// also ends the sessions and links emailed to the old address, and its reference goes with it.
export async function updateBusiness(
  session: OperatorSession,
  id: string,
  input: BusinessInput,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
) {
  if (!UUID_RE.test(id)) return false;
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const [old] = await tx.select().from(businesses).where(eq(businesses.id, id)).for("update");
    if (!old || old.status === "offboarded") return false;
    const emailChanged =
      input.ownerEmail !== undefined && normalizeEmail(old.ownerEmail ?? "") !== (input.ownerEmail ?? "");
    if (emailChanged && input.ownerEmail && !input.ownerEmailAuthorizationRef) throw new OwnerEmailReferenceNeeded();
    const b = input.ownerEmail === null ? { ...input, ownerEmailAuthorizationRef: null } : input;
    const changed = (Object.keys(b) as (keyof BusinessInput)[]).filter(
      (k) => JSON.stringify(old[k]) !== JSON.stringify(b[k]),
    );
    await tx.update(businesses).set(b).where(eq(businesses.id, id));
    if (emailChanged && old.ownerEmail) await endSessionsOfOldAddress(session, id, b.ownerEmail ?? null, now, tx);
    await tx.insert(auditLog).values({
      entity: "business",
      entityId: id,
      action: "updated",
      actor: actor(session),
      detail: `fields=${changed.join(",") || "none"}`,
      at: now,
    });
    return true;
  });
}

// The new location's ID, or null when the business does not exist or is offboarded.
export async function addLocation(
  session: OperatorSession,
  businessId: string,
  l: LocationInput,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
) {
  if (!UUID_RE.test(businessId)) return null;
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const [biz] = await tx
      .select({ status: businesses.status })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("update");
    if (!biz || biz.status === "offboarded") return null;
    const [loc] = await tx
      .insert(locations)
      .values({ businessId, ...l })
      .returning({ id: locations.id });
    await copyEmailBlocks(tx, businessId, loc.id); // FR-8: bounces and complaints apply at the whole business
    await tx.insert(auditLog).values({
      locationId: loc.id,
      entity: "location",
      entityId: loc.id,
      action: "created",
      actor: actor(session),
      at: now,
    });
    return loc.id;
  });
}

// True when the location exists, belongs to this business and the business is not offboarded.
export async function updateLocation(
  session: OperatorSession,
  businessId: string,
  locationId: string,
  l: LocationInput,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
) {
  if (!UUID_RE.test(businessId) || !UUID_RE.test(locationId)) return false;
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const [biz] = await tx
      .select({ status: businesses.status })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("update");
    if (!biz || biz.status === "offboarded") return false;
    const [old] = await tx
      .select()
      .from(locations)
      .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)))
      .for("update");
    if (!old) return false;
    const changed = (Object.keys(l) as (keyof LocationInput)[]).filter((k) => old[k] !== l[k]);
    await tx.update(locations).set(l).where(eq(locations.id, locationId));
    await tx.insert(auditLog).values({
      locationId,
      entity: "location",
      entityId: locationId,
      action: "updated",
      actor: actor(session),
      detail: `fields=${changed.join(",") || "none"}`,
      at: now,
    });
    return true;
  });
}

// The owner logins that reach this business: the one that signed up with it, and any linked to it (FR-25, D-14).
export async function linkedLogins(businessId: string, db: Db = defaultDb) {
  if (!UUID_RE.test(businessId)) return [];
  const own = await db
    .select({ email: ownerAccounts.email })
    .from(ownerAccounts)
    .where(eq(ownerAccounts.businessId, businessId));
  const linked = await db
    .select({ email: ownerAccounts.email })
    .from(accountBusinesses)
    .innerJoin(ownerAccounts, eq(ownerAccounts.id, accountBusinesses.accountId))
    .where(eq(accountBusinesses.businessId, businessId));
  return [...new Set([...own, ...linked].map((r) => r.email))].sort();
}

// Flow 1 step 1: link a business in onboarding to an owner's existing login, with the reference to the written
// authorization naming that person as an approver (D-18). linkBusinessToAccount checks the rest.
export async function linkExistingLogin(
  session: OperatorSession,
  businessId: string,
  input: { email: string; authorizationRef: string },
  db: Db = defaultDb,
): Promise<LinkResult> {
  if (!UUID_RE.test(businessId)) return { ok: false, reason: "no_business" };
  const [a] = await db
    .select({ id: ownerAccounts.id })
    .from(ownerAccounts)
    .where(eq(ownerAccounts.normalizedEmail, normalizeEmail(input.email)));
  if (!a) return { ok: false, reason: "no_account" };
  return linkBusinessToAccount(
    a.id,
    businessId,
    { authorizationRef: input.authorizationRef, actor: actor(session) },
    db,
  );
}
